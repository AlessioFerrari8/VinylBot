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
const {
    preparePool, loadPool, roundsFor, validateSource, describeSource,
    avoidSetFor, pickTrack,
} = require('./trackPool');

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

/**
 * Avvia una partita.
 * @param {Object} params - { client, channelId, teamId, source, mode, opponent, daily }
 *   source: { artist?, genre?, decade? } | daily: { date, tracks }
 * @returns {Promise<boolean>} true se la partita e' partita
 */
async function startGame({ client, channelId, teamId, source = {}, mode = 'song', opponent = null, daily = null }) {
    const fail = async text => {
        await client.chat.postMessage({ channel: channelId, text });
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
        const raw = await loadPool(source);
        if (raw === null) return fail(`Artist not found: *${escapeSlackText(source.artist)}*`);
        tracks = preparePool(raw, mode);
        if (!tracks.length) return fail(`No tracks found for *${escapeSlackText(describeSource(source))}*`);
        length = roundsFor(tracks.length, source);
    }

    const gameState = {
        teamId,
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
    };

    // prenoto il canale subito: due /quiz_start ravvicinati non devono avviare due
    // partite mentre la prima sta ancora cercando l'audio
    games.set(channelId, gameState);

    const audio = await nextPlayableAudio(channelId, gameState);
    if (!audio) {
        games.delete(channelId);
        return fail("Couldn't find any playable song right now, try another artist, genre or decade.");
    }

    gameState.currentSong = audio.currentSong;

    const title = daily ? "📅 *Today's challenge* — " : '';
    const vsAi = opponent ? ` — vs 🤖 AI (${opponent})` : '';
    const notice = length?.notice ? `⚠️ ${escapeSlackText(length.notice)}\n` : '';
    await postClip(client, channelId, audio, `${notice}${title}Round 1/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}${vsAi}`);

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

async function endGame(client, channelId, gameState) {
    let text;
    if (gameState.opponent) {
        text = `🤖 *Humans ${gameState.humanScore} — AI ${gameState.aiScore}*`;
    } else {
        const scores = await database.getLeaderboard(gameState.teamId);
        text = scores.length
            ? scores.slice(0, 10).map(([userId, points], i) => `${i + 1}. <@${userId}> — ${points} points`).join('\n')
            : 'No scores yet!';
    }
    const dailyLink = gameState.daily && process.env.SITE_URL
        ? `\n\nEveryone's results for today: ${process.env.SITE_URL}/daily`
        : '';
    await client.chat.postMessage({
        channel: channelId,
        text: `🎮 *Game Over!*\n\n🏆 *Final Leaderboard*\n${text}${dailyLink}`,
    });
    stopGame(channelId);
}

/**
 * Avanza al round successivo.
 */
async function nextRound({ client, channelId }) {
    const gameState = games.get(channelId);
    if (!gameState) return;

    if (gameState.roundNumber >= gameState.maxRounds) {
        await endGame(client, channelId, gameState);
        return;
    }

    RoundHandler.stopRound(channelId);

    const audio = await nextPlayableAudio(channelId, gameState);
    // la partita puo' essere stata fermata mentre si cercava l'audio
    if (games.get(channelId) !== gameState) return;
    if (!audio) {
        if (gameState.fixedOrder) {
            await endGame(client, channelId, gameState);
            return;
        }
        await client.chat.postMessage({
            channel: channelId,
            text: "Couldn't find any playable song right now — ending the game.",
        });
        stopGame(channelId);
        return;
    }

    gameState.roundNumber += 1;
    gameState.currentSong = audio.currentSong;

    await postClip(client, channelId, audio, `Round ${gameState.roundNumber}/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}`);

    RoundHandler.startRound({ client, channelId, gameManager: module.exports, gameState });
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

function isGameActive(channelId) {
    return games.has(channelId);
}

function getTeamId(channelId) {
    const gameState = games.get(channelId);
    return gameState ? gameState.teamId : null;
}

module.exports = {
    startGame, stopGame, nextRound, isCorrectGuess, getToGuess, getCurrentSong,
    getGameState, isGameActive, getTeamId, escapeSlackText,
};
