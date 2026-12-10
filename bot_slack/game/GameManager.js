/**
 * Modulo GameManager - Gestisce il flusso principale del gioco di indovinelli su Slack.
 * Niente canale vocale: l'estratto audio viene caricato come file nel canale e gli
 * utenti indovinano scrivendo normalmente in chat.
 */

const fs = require('fs');
const path = require('path');
const database = require('../db/firestore');
const YouTube = require('./YouTubeSearch');
const RoundHandler = require('./RoundHandler');
const LocalMusicManager = require('./LocalMusicManager');
const AiOpponent = require('./AiOpponent');
const { buildQuestion, isCorrectAnswer } = require('./questions');
const { reply, errorText, isNotInChannel, INVITE_TEXT } = require('../util/slack');
const {
    preparePool, loadPool, loadErrorMessage, roundsFor, validateSource, describeSource,
    avoidSetFor, pickTrack,
} = require('./trackPool');

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';

/** @type {Map<string, Object>} Stato di gioco per canale Slack (channelId -> gameState) */
const games = new Map();

const MUSIC_DIR = path.join(__dirname, '../music');
const localMusic = new LocalMusicManager(MUSIC_DIR);
localMusic.loadSongs();

/**
 * Escapa i caratteri speciali di Slack prima di interpolare testo utente in un messaggio
 * non-ephemeral: senza questo, un artistName tipo "<!channel>" o "<!here>" verrebbe
 * interpretato da Slack come mention broadcast, permettendo di pingare tutto il canale.
 */
function escapeSlackText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Prova a ottenere l'estratto audio esatto per una track (vedi
 * YouTubeSearch.createAudioClipSmart).
 * @returns {Promise<{filePath: string, isTemp: boolean, currentSong: Object}|null>}
 */
async function resolveTrackAudio(track, gameState) {
    try {
        const clip = await YouTube.createAudioClipSmart(track);
        return {
            filePath: clip.filePath,
            isTemp: true,
            currentSong: buildQuestion(track, gameState.mode, clip.source),
        };
    } catch (error) {
        console.warn('[GameManager] Estratto non disponibile:', error.message);
        return null;
    }
}

/**
 * Ultima spiaggia: una canzone locale casuale, ma solo in modalita' "song" fuori
 * dalla sfida del giorno: in "artist" e "year" il file locale non ha ne' artista ne'
 * anno affidabili, e nella daily tutti devono sentire gli stessi brani.
 */
function localAudio(gameState) {
    if (gameState.mode !== 'song' || gameState.fixedOrder) return null;

    const randomSong = localMusic.getRandomSong();
    if (!randomSong) return null;

    return {
        filePath: randomSong.filePath,
        isTemp: false,
        currentSong: buildQuestion({ name: randomSong.name, artists: [{ name: 'Local' }] }, 'song', 'local'),
    };
}

// Tracce da provare prima del file locale: senza una preview che corrisponda si passa
// alla successiva invece di far sentire una canzone diversa.
const MAX_TRACK_ATTEMPTS = 5;

/** Prova qualche traccia prima di arrendersi: una sola senza audio non blocca la partita. */
async function nextPlayableAudio(channelId, gameState) {
    for (let attempt = 0; attempt < MAX_TRACK_ATTEMPTS; attempt++) {
        const track = pickTrack(channelId, gameState);
        if (!track) return null; // sfida del giorno: brani finiti
        const audio = await resolveTrackAudio(track, gameState);
        if (audio) return audio;
    }
    return localAudio(gameState);
}

function roundPrompt(mode) {
    if (mode === 'artist') return 'Guess the artist! 🎤';
    if (mode === 'year') return 'Guess the release year! 📅';
    return 'Guess the song! 🎵';
}

/**
 * Carica l'estratto audio nel canale Slack e cancella il file temporaneo dopo l'upload.
 */
async function postClip(client, channelId, audio, comment) {
    try {
        await client.files.uploadV2({
            channel_id: channelId,
            file: fs.createReadStream(audio.filePath),
            // MAI il titolo della canzone nel filename: Slack lo mostra nel player, spoilerebbe la risposta
            filename: `clip-round.mp3`,
            initial_comment: comment,
        });
    } finally {
        // ripulisco anche se l'upload fallisce, altrimenti il file resta orfano in tmpdir
        if (audio.isTemp) fs.unlink(audio.filePath, () => { });
    }
}

/** Cancella il file temporaneo di un estratto che non verra' caricato. */
function discardAudio(audio) {
    if (audio?.isTemp) fs.unlink(audio.filePath, () => { });
}

/**
 * Upload fallito: la partita si ferma (altrimenti resta "in corso" senza round e
 * blocca il canale) e chi l'ha avviata riceve il motivo via response_url, che
 * funziona anche quando il bot non e' nel canale.
 */
async function clipFailed(channelId, gameState, err) {
    console.error('[GameManager] clip upload failed:', err.data?.error || err.message);
    if (games.get(channelId) === gameState) stopGame(channelId);
    await reply(gameState.respond, errorText(err, "Couldn't post the audio clip, so the game was stopped. Try again in a moment."));
}

/** postMessage che non lancia: un messaggio perso non deve fermare la partita. */
async function say(client, channelId, text) {
    try {
        await client.chat.postMessage({ channel: channelId, text });
        return true;
    } catch (err) {
        console.error('[GameManager] postMessage failed:', err.data?.error || err.message);
        return false;
    }
}

/**
 * Avvia una partita.
 * @param {Object} params - { client, channelId, teamId, source, mode, opponent, daily, respond }
 *   source: { artist?, genre?, decade? } | daily: { date, tracks }
 *   respond: respond() di Bolt del comando, per gli errori anche fuori dal canale
 * @returns {Promise<boolean>} true se la partita e' partita
 */
async function startGame({ client, channelId, teamId, source = {}, mode = 'song', opponent = null, daily = null, respond = null }) {
    // i messaggi d'errore vanno nel canale; se il bot non c'e', a chi ha lanciato il comando
    const fail = async text => {
        try {
            await client.chat.postMessage({ channel: channelId, text });
        } catch (err) {
            await reply(respond, isNotInChannel(err) ? INVITE_TEXT : text);
        }
        return false;
    };

    if (games.has(channelId)) {
        return fail('A game is already running in this channel! Use `/vinylbot-quiz_stop` first.');
    }
    if (opponent && !AiOpponent.isConfigured()) {
        return fail("The AI opponent isn't configured on this bot.");
    }
    if (!daily) {
        const invalid = validateSource(source, mode);
        if (invalid) return fail(invalid);
    }

    let tracks;
    let length = null;
    if (daily) {
        tracks = daily.tracks;
    } else {
        let raw;
        try {
            raw = await loadPool(source);
        } catch (err) {
            // Spotify in rate limit o irraggiungibile: non e' "artista inesistente"
            console.error('[startGame] song pool failed:', err.code ?? err.message);
            return fail(loadErrorMessage(err));
        }
        if (raw === null) return fail(`Artist not found: *${escapeSlackText(source.artist)}*`);
        tracks = preparePool(raw, mode);
        if (!tracks.length) return fail(`No tracks found for *${escapeSlackText(describeSource(source))}*`);
        length = roundsFor(tracks.length, source);
    }
    // loadPool e' asincrona: nel frattempo puo' essere partita un'altra partita
    if (games.has(channelId)) {
        return fail('A game is already running in this channel! Use `/vinylbot-quiz_stop` first.');
    }

    const gameState = {
        teamId,
        respond,
        currentSong: null,
        tracks,
        playedTracks: [],
        avoidTitles: daily ? new Set() : avoidSetFor(channelId),
        fixedOrder: Boolean(daily),
        maxRounds: daily ? tracks.length : length.rounds,
        mode: daily ? 'song' : mode,
        sourceLabel: daily ? null : describeSource(source),
        opponent,          // null | 'easy' | 'medium' | 'hard'
        aiScore: 0,
        humanScore: 0,
        daily: daily?.date ?? null,
        roundNumber: 1,
        advancing: false,       // nextRound in corso: niente secondo avanzamento in parallelo
        scores: new Map(),      // userId -> punti di QUESTA partita
        names: new Map(),       // userId -> nome, per il Game Over senza menzioni
        streaks: new Map(),     // userId -> risposte giuste di fila in questa partita
        bestStreaks: new Map(),
        participants: new Set(), // chi ha scritto almeno un messaggio durante un round
    };

    // prenoto il canale subito: due /quiz_start ravvicinati non devono avviare due
    // partite mentre la prima sta ancora cercando l'audio
    games.set(channelId, gameState);

    let audio = null;
    try {
        audio = await nextPlayableAudio(channelId, gameState);
    } catch (err) {
        console.error('[startGame] audio lookup failed:', err);
    }
    // /quiz_stop durante la ricerca dell'audio (ed eventualmente una partita nuova
    // nel frattempo): questa partita non deve piu' aprire round ne' caricare clip
    if (games.get(channelId) !== gameState) {
        discardAudio(audio);
        return false;
    }
    if (!audio) {
        games.delete(channelId);
        return fail("Couldn't find any playable song right now, try another artist, genre or decade.");
    }

    const title = daily ? "📅 *Today's challenge* — " : '';
    const vsAi = opponent ? ` — vs 🤖 AI (${opponent})` : '';
    const notice = length?.notice ? `⚠️ ${escapeSlackText(length.notice)}\n` : '';
    try {
        await postClip(client, channelId, audio, `${notice}${title}Round 1/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}${vsAi}`);
    } catch (err) {
        await clipFailed(channelId, gameState, err);
        return false;
    }
    if (games.get(channelId) !== gameState) return false; // fermata durante l'upload

    // la canzone entra in gioco con la clip nel canale: fino a qui uno skip si sente
    // dire che la partita sta partendo, non che il round e' gia' finito
    gameState.currentSong = audio.currentSong;
    RoundHandler.startRound({ client, channelId, gameManager: module.exports, gameState });
    return true;
}

/**
 * Ferma la partita corrente sul canale.
 */
function stopGame(channelId) {
    RoundHandler.stopRound(channelId);
    games.delete(channelId);
}

const MEDALS = ['🥇', '🥈', '🥉'];
const pts = n => `${n} ${n === 1 ? 'point' : 'points'}`;

/**
 * Riepilogo di fine partita: i punti di QUESTA partita (non la classifica di sempre)
 * con i nomi salvati invece delle menzioni, per non mandare una notifica a ognuno.
 */
function gameOverText(gameState) {
    const lines = [gameState.daily ? "📅 *Today's challenge — Game Over!*" : '🎮 *Game Over!*', ''];
    const name = id => escapeSlackText(gameState.names.get(id) ?? 'Player');

    if (gameState.opponent) {
        const { humanScore: h, aiScore: ai } = gameState;
        const verdict = h > ai ? 'Humans win! 🎉' : h < ai ? 'The AI wins 🤖' : "It's a draw";
        lines.push(`🤖 *Humans ${h} — AI ${ai}* · ${verdict}`);
    }

    const scores = [...gameState.scores.entries()].sort((a, b) => b[1] - a[1]);
    if (scores.length) {
        const [winnerId, top] = scores[0];
        const tie = scores.length > 1 && scores[1][1] === top;
        lines.push(tie ? `🏆 *It's a tie* at ${pts(top)}!` : `🏆 *Winner: ${name(winnerId)}* with ${pts(top)}`);
        lines.push(gameState.daily ? "*Today's points*" : '*This game*');
        scores.slice(0, 10).forEach(([id, points], i) => {
            const best = gameState.bestStreaks.get(id) ?? 0;
            lines.push(`${MEDALS[i] ?? `${i + 1}.`} ${name(id)} — *${points}* pts${best > 1 ? ` · 🔥 best streak ${best}` : ''}`);
        });
    } else if (!gameState.opponent) {
        lines.push('Nobody scored this time!');
    }

    lines.push('', gameState.daily
        ? `Everyone's results for today: ${SITE_URL}/daily`
        : `Workspace leaderboard: ${SITE_URL}/s/slack/${gameState.teamId}`);
    return lines.join('\n');
}

/**
 * Esito della partita contro l'AI nel record di chi ha giocato (vittorie/sconfitte per
 * difficolta'). Solo per le partite arrivate in fondo: uno /quiz_stop non conta.
 */
function recordAiGame(gameState) {
    if (!gameState.opponent) return;
    const players = new Set([...gameState.participants, ...gameState.scores.keys()]);
    const { humanScore: h, aiScore: ai } = gameState;
    const outcome = h > ai ? 'wins' : h < ai ? 'losses' : 'draws';
    database.recordVsAi([...players], gameState.teamId, gameState.opponent, outcome)
        .catch(err => console.error('[endGame] recordVsAi failed:', err.message));
}

async function endGame(client, channelId, gameState) {
    if (games.get(channelId) !== gameState) return; // gia' chiusa: niente doppio Game Over
    stopGame(channelId);
    recordAiGame(gameState);
    await say(client, channelId, gameOverText(gameState));
}

/**
 * Avanza al round successivo. Chi la chiama da fuori dal RoundHandler
 * (/vinylbot-quiz_skip) deve prima prendere il round con claimSkip, lo stesso lock di
 * risposte, AI e tempo scaduto. Un solo avanzamento alla volta (gameState.advancing):
 * una risposta giusta e un /quiz_skip quasi insieme caricavano due clip e saltavano
 * un round. Il lock si prende prima di qualsiasi await.
 * @param {Object} params - { client, channelId, announce? } announce: messaggio da
 *   mandare dopo aver chiuso il round corrente (es. la soluzione di uno skip)
 * @returns {Promise<boolean>} false se non c'e' partita o un avanzamento e' gia' in corso
 */
async function nextRound({ client, channelId, announce = null }) {
    const gameState = games.get(channelId);
    if (!gameState || gameState.advancing) return false;
    gameState.advancing = true;

    try {
        RoundHandler.stopRound(channelId);
        if (announce) await say(client, channelId, announce);

        if (gameState.roundNumber >= gameState.maxRounds) {
            await endGame(client, channelId, gameState);
            return true;
        }

        let audio = null;
        try {
            audio = await nextPlayableAudio(channelId, gameState);
        } catch (err) {
            console.error('[nextRound] audio lookup failed:', err);
        }
        // la partita puo' essere stata fermata mentre si cercava l'audio
        if (games.get(channelId) !== gameState) {
            discardAudio(audio);
            return true;
        }
        if (!audio) {
            if (gameState.fixedOrder) {
                await endGame(client, channelId, gameState);
                return true;
            }
            stopGame(channelId);
            await say(client, channelId, "Couldn't find any playable song right now — ending the game.");
            return true;
        }

        // mai oltre maxRounds, qualunque cosa sia successa durante l'await
        if (gameState.roundNumber >= gameState.maxRounds) {
            discardAudio(audio);
            await endGame(client, channelId, gameState);
            return true;
        }
        gameState.roundNumber += 1;
        gameState.currentSong = audio.currentSong;

        try {
            await postClip(client, channelId, audio, `Round ${gameState.roundNumber}/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}`);
        } catch (err) {
            await clipFailed(channelId, gameState, err);
            return true;
        }
        if (games.get(channelId) !== gameState) return true;

        RoundHandler.startRound({ client, channelId, gameManager: module.exports, gameState });
        return true;
    } finally {
        gameState.advancing = false;
    }
}

/**
 * Controlla la risposta. Volutamente sincrona (nessun await): RoundHandler la usa come
 * lock atomico per evitare che due risposte corrette quasi simultanee vengano
 * processate entrambe.
 */
function isCorrectGuess(guess, channelId) {
    const gameState = games.get(channelId);
    return gameState ? isCorrectAnswer(guess, gameState.currentSong) : false;
}

function getToGuess(channelId) {
    const gameState = games.get(channelId);
    return gameState?.currentSong ? gameState.currentSong.answer : null;
}

function getCurrentSong(channelId) {
    const gameState = games.get(channelId);
    return gameState ? gameState.currentSong : null;
}

function getGameState(channelId) {
    return games.get(channelId) ?? null;
}

/**
 * /vinylbot-quiz_skip: prende il round in corso con lo stesso lock di risposte, AI e
 * tempo scaduto. Con true il round e' di chi ha chiesto lo skip, che deve poi chiamare
 * nextRound.
 * @returns {boolean} false se il round e' gia' chiuso o non e' ancora partito
 */
function claimSkip(channelId) {
    return RoundHandler.claimSkip(channelId);
}

function isGameActive(channelId) {
    return games.has(channelId);
}

function getTeamId(channelId) {
    const gameState = games.get(channelId);
    return gameState ? gameState.teamId : null;
}

module.exports = {
    startGame, stopGame, nextRound, claimSkip, isCorrectGuess, getToGuess, getCurrentSong,
    getGameState, isGameActive, getTeamId, escapeSlackText, SITE_URL,
};
