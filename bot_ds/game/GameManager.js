/**
 * Modulo GameManager - Gestisce il flusso principale del gioco di indovinelli
 * Caratteristiche: connessione al canale vocale, stream audio, gestione round, tracciamento punteggi
 */

const { joinVoiceChannel, entersState, VoiceConnectionStatus } = require('@discordjs/voice');
const { createAudioPlayer, createAudioResource, AudioPlayerStatus } = require('@discordjs/voice');
const path = require('path');
const { MessageFlags, PermissionFlagsBits, ChannelType } = require('discord.js');
const database = require('../db/firestore');
const YouTube = require('./YouTubeSearch');
const RoundHandler = require('./RoundHandler');
const { buildGameOverCard } = require('./statsUI');
const LocalMusicManager = require('./LocalMusicManager');
const AiOpponent = require('./AiOpponent');
const { buildQuestion, isCorrectAnswer } = require('./questions');
const {
    preparePool, loadPool, loadErrorMessage, roundsFor, validateSource, describeSource,
    avoidSetFor, pickTrack,
} = require('./trackPool');


// una partita per server: prima ce n'era una sola globale e due server non potevano
// giocare insieme
/** @type {Map<string, Object>} guildId -> gameState */
const games = new Map();

// Controllo anti-partita bloccata: se il round non avanza per STUCK_MS la partita si
// chiude da sola, cosi' il bot esce dal canale e /quiz_start torna disponibile.
const WATCHDOG_INTERVAL_MS = 15_000;
const STUCK_MS = 90_000;
// Nessun umano nel canale vocale per piu' di EMPTY_MS: la partita si chiude (il controllo
// gira col watchdog, quindi lo stop arriva tra 60 e 75 secondi).
const EMPTY_MS = 60_000;
// Dopo un Disconnected la connessione ha RECONNECT_MS per tornare a Signalling/Connecting
// (es. bot spostato in un altro canale); se non succede la partita si chiude.
const RECONNECT_MS = 5_000;

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';


const MUSIC_DIR = path.join(__dirname, '../music');
const localMusic = new LocalMusicManager(MUSIC_DIR);
localMusic.loadSongs();


/**
 * Crea un AudioPlayer con i listener di base già agganciati. Fondamentale il listener
 * 'error': un player senza .on('error', ...) fa sì che un errore di stream/ffmpeg
 * (playback fallito a metà round) butti giù l'intero processo Node invece di restare
 * confinato alla singola partita — vedi @discordjs/voice, gli EventEmitter senza
 * listener su 'error' rilanciano come eccezione non gestita.
 */
function createPlayer() {
    const player = createAudioPlayer();
    player.on('error', err => console.error('[Player Error]', err));
    player.on('stateChange', (old, newState) => {
        console.log(`[Player State] ${old.status} -> ${newState.status}`);
    });
    player.on(AudioPlayerStatus.Idle, () => console.log('Audio idle'));
    return player;
}

/**
 * Prova a ottenere l'audio esatto per una track (preview Deezer/iTunes, poi YouTube
 * a seconda di DEPLOY_ENV — vedi YouTubeSearch.createAudioStreamSmart).
 * @returns {Promise<{resource, currentSong, replay: () => Promise<Object>}|null>}
 */
async function resolveTrackAudio(track, gameState) {
    try {
        const audioStream = await YouTube.createAudioStreamSmart(track);
        return {
            resource: createAudioResource(audioStream.stream, { inputType: audioStream.type }),
            currentSong: buildQuestion(track, gameState.mode, audioStream.source),
            url: spotifyUrl(track),
            // uno stream si consuma riproducendolo: per il replay se ne apre uno nuovo
            replay: async () => {
                const again = await YouTube.createAudioStreamSmart(track);
                return createAudioResource(again.stream, { inputType: again.type });
            },
        };
    } catch (error) {
        console.warn('[GameManager] Stream non disponibile:', error.message);
        return null;
    }
}

/**
 * Ultima spiaggia: una canzone locale casuale, ma solo in modalita' "song" fuori
 * dalla sfida del giorno: in "artist" e "year" il file locale non ha ne' artista ne'
 * anno affidabili, e nella daily tutti devono sentire gli stessi brani.
 */
function localAudio(gameState) {
    if (gameState.mode !== 'song' || gameState.fixedOrder || localMusic.songs.length === 0) return null;

    const randomSong = localMusic.getRandomSong();
    const resource = localMusic.createAudioResourceFromFile(randomSong.filePath);
    if (!resource) return null;

    return {
        resource,
        currentSong: buildQuestion({ name: randomSong.name, artists: [{ name: 'Local' }] }, 'song', 'local'),
        replay: async () => localMusic.createAudioResourceFromFile(randomSong.filePath),
    };
}

// Tracce da provare prima del file locale: senza una preview che corrisponda si passa
// alla successiva invece di far sentire una canzone diversa.
const MAX_TRACK_ATTEMPTS = 5;

/** Prova qualche traccia prima di arrendersi: una sola senza audio non blocca la partita. */
async function nextPlayableAudio(guildId, gameState) {
    for (let attempt = 0; attempt < MAX_TRACK_ATTEMPTS; attempt++) {
        const track = pickTrack(guildId, gameState);
        if (!track) return null; // sfida del giorno: brani finiti
        const audio = await resolveTrackAudio(track, gameState);
        if (audio) return audio;
    }
    return localAudio(gameState);
}

/** Link Spotify del brano per il recap di fine partita (la daily salva solo l'id). */
function spotifyUrl(track) {
    return track.external_urls?.spotify ?? (track.id ? `https://open.spotify.com/track/${track.id}` : null);
}

/** Mette in gioco l'audio del round: brano corrente, replay e voce nel recap. */
function applyAudio(gameState, audio) {
    gameState.currentSong = audio.currentSong;
    gameState.replay = audio.replay;
    gameState.replayUsed = false;
    gameState.history.push({
        title: audio.currentSong.title, artist: audio.currentSong.artist, url: audio.url ?? null, winner: null,
    });
}

/**
 * Clip pronta che non suonera' piu' (partita fermata o round finito mentre si
 * caricava). Chiudere lo stream chiude anche ffmpeg e il download: lasciata li',
 * ffmpeg resta bloccato a scrivere su una pipe piena finche' il bot non riparte.
 */
function discardResource(resource) {
    resource?.playStream?.destroy();
}

/** Umani nel canale vocale in cui sta suonando il bot (i bot non contano). */
function humansInVoice(gameState) {
    const channelId = gameState.connection?.joinConfig?.channelId ?? gameState.voiceChannel?.id;
    const channel = gameState.guild?.channels?.cache?.get(channelId) ?? gameState.voiceChannel;
    if (!channel?.members) return null; // non si sa: meglio non chiudere la partita
    return channel.members.filter(member => !member.user?.bot).size;
}

/**
 * Chiude la partita dall'interno (watchdog, voce persa) con un messaggio in chat. Non
 * fa niente se nel frattempo la partita e' gia' finita o e' stata sostituita.
 */
function abortGame(guildId, gameState, channel, message) {
    if (games.get(guildId) !== gameState) return;
    stopGame(guildId);
    channel?.send(message).catch(() => {});
}

function startWatchdog(guildId, gameState, channel) {
    let lastRound = gameState.roundNumber;
    let lastChange = Date.now();
    let emptySince = null; // primo controllo che ha trovato il canale senza umani
    gameState.watchdog = setInterval(() => {
        if (games.get(guildId) !== gameState) {
            clearInterval(gameState.watchdog);
            return;
        }

        const humans = humansInVoice(gameState);
        if (humans !== 0) emptySince = null;
        else if (emptySince === null) emptySince = Date.now();
        else if (Date.now() - emptySince >= EMPTY_MS) {
            console.log(`[watchdog] nobody in voice in ${guildId}, stopping the game`);
            abortGame(guildId, gameState, channel,
                '👋 Nobody is in the voice channel anymore, so the game was stopped. Start a new one with `/quiz_start`.');
            return;
        }

        if (gameState.roundNumber !== lastRound) {
            lastRound = gameState.roundNumber;
            lastChange = Date.now();
            return;
        }
        if (Date.now() - lastChange < STUCK_MS) return;
        console.error(`[watchdog] game in ${guildId} stuck on round ${lastRound}, stopping it`);
        abortGame(guildId, gameState, channel,
            '⚠️ The game got stuck and was stopped. Start a new one with `/quiz_start`.');
    }, WATCHDOG_INTERVAL_MS);
    gameState.watchdog.unref?.();
}

/**
 * Voce persa a partita in corso (bot espulso dal canale, canale cancellato, rete): se
 * entro RECONNECT_MS la connessione non riparte, la partita si chiude invece di
 * continuare a far girare round che nessuno sente.
 */
function watchConnection(guildId, gameState, channel) {
    const { connection } = gameState;
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
            // Signalling/Connecting = si sta gia' riconnettendo (es. spostato di canale)
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, RECONNECT_MS),
                entersState(connection, VoiceConnectionStatus.Connecting, RECONNECT_MS),
            ]);
        } catch {
            console.warn(`[voice] disconnected in ${guildId}, stopping the game`);
            abortGame(guildId, gameState, channel,
                '🔌 I lost the connection to the voice channel, so the game was stopped. Start a new one with `/quiz_start`.');
        }
    });
}

function roundPrompt(mode) {
    if (mode === 'artist') return 'Guess the artist! 🎤';
    if (mode === 'year') return 'Guess the release year! 📅';
    return 'Guess the song! 🎵';
}

/** Canale vocale di chi ha lanciato il comando, null se non e' in vocale. */
function voiceChannelOf(interaction) {
    const guild = interaction.guild || interaction.client.guilds.cache.get(interaction.guildId);
    return guild?.voiceStates.cache.get(interaction.user.id)?.channel ?? null;
}

const JOIN_VOICE_FIRST =
    'Join a voice channel first, then run the command again: the bot plays the clip there and you type your guesses here.';

/**
 * Controlla che il bot possa davvero suonare nel canale vocale, PRIMA di entrarci:
 * senza Connect il join resta appeso 30 s, senza Speak la partita gira in silenzio.
 * @returns {string|null} il problema da mostrare all'utente, null se e' tutto a posto
 */
function voiceProblem(channel) {
    const where = `<#${channel.id}>`;
    if (channel.type === ChannelType.GuildStageVoice) {
        return `${where} is a stage channel: I can't play there. Join a regular voice channel and try again.`;
    }
    const me = channel.guild?.members?.me ?? channel.client?.user;
    const perms = me ? channel.permissionsFor(me) : null;
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
        return `I can't join ${where}: I need the **View Channel** and **Connect** permissions there.`;
    }
    if (channel.full && !perms.has(PermissionFlagsBits.MoveMembers)) {
        return `${where} is full. Make room or raise its user limit, then try again.`;
    }
    if (!perms.has(PermissionFlagsBits.Speak)) {
        return `I can join ${where} but I can't play the clip: I need the **Speak** permission there.`;
    }
    // joinable/speakable coprono anche il timeout del bot
    if (channel.joinable === false || channel.speakable === false) {
        return `I can't play in ${where} right now. Check that I'm not timed out and try again.`;
    }
    return null;
}

/**
 * Canale vocale pronto per una partita, oppure il motivo per cui non lo e'.
 * @returns {{channel: Object|null, problem: string|null}}
 */
function checkVoice(interaction) {
    const channel = voiceChannelOf(interaction);
    if (!channel) return { channel: null, problem: JOIN_VOICE_FIRST };
    return { channel, problem: voiceProblem(channel) };
}

/**
 * Avvia una partita. Non serve piu' /auth: il quiz usa solo le credenziali client di
 * Spotify, /auth resta per i comandi di controllo della riproduzione.
 * @param {Object} interaction
 * @param {Object} options - { source, mode, opponent, daily }
 *   source: { artist?, genre?, decade? } | daily: { date, tracks }
 * @returns {Promise<boolean>} true se la partita e' partita
 */
async function startGame(interaction, options) {
    const guild = interaction.guild || interaction.client.guilds.cache.get(interaction.guildId);
    if (!guild) {
        await interaction.editReply('Error: Could not access server.');
        return false;
    }
    if (games.has(guild.id)) {
        await interaction.editReply('A game is already running here! Use `/quiz_stop` first.');
        return false;
    }

    // Lock del server PRIMA del primo await: due /quiz_start ravvicinati non devono
    // poter entrare entrambi nel canale vocale. Se l'avvio fallisce il segnaposto si
    // toglie nel finally.
    const placeholder = { status: 'starting' };
    games.set(guild.id, placeholder);
    let started = false;
    try {
        started = await setupGame(interaction, guild, placeholder, options);
        return started;
    } finally {
        if (!started && games.get(guild.id) === placeholder) games.delete(guild.id);
    }
}

/**
 * Corpo di startGame, gia' sotto lock. Dopo ogni await controlla che il segnaposto sia
 * ancora quello del server: un /quiz_stop durante l'avvio lo toglie e l'avvio si annulla.
 */
async function setupGame(interaction, guild, placeholder, { source = {}, mode = 'song', opponent = null, daily = null }) {
    const fail = async message => {
        // il nome dell'artista lo scrive l'utente: "@everyone" non deve diventare un ping
        await interaction.editReply({ content: message, allowedMentions: { parse: [] } });
        return false;
    };
    const cancelled = () => games.get(guild.id) !== placeholder;

    if (opponent && !AiOpponent.isConfigured()) {
        return fail("The AI opponent isn't configured on this bot.");
    }

    if (!daily) {
        const invalid = validateSource(source, mode);
        if (invalid) return fail(invalid);
    }

    // di solito quiz.js ha gia' controllato prima del deferReply (risposta ephemeral):
    // qui resta il controllo per chi chiama startGame direttamente
    const { channel, problem } = checkVoice(interaction);
    if (problem) return fail(problem);

    // Il pool si carica PRIMA di entrare nel canale vocale: se l'artista non esiste
    // non ha senso far entrare e uscire il bot.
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
            return fail(cancelled() ? 'Game stopped.' : loadErrorMessage(err));
        }
        if (cancelled()) return fail('Game stopped.');
        if (raw === null) return fail(`Artist not found: **${source.artist}**`);
        tracks = preparePool(raw, mode);
        if (!tracks.length) return fail(`No tracks found for **${describeSource(source)}**.`);
        length = roundsFor(tracks.length, source);
    }

    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false,
    });
    connection.on('error', err => console.error('[Voice Error]', err));

    // senza aspettare Ready la connessione resta in signalling e l'audio non parte
    try {
        await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    } catch (err) {
        console.error('[startGame] Voice connection failed:', err.message);
        connection.destroy();
        return fail('Could not connect to voice channel! Check bot permissions.');
    }
    if (cancelled()) {
        connection.destroy();
        return fail('Game stopped.');
    }

    const gameState = {
        connection,
        guild,
        voiceChannel: channel,
        textChannel: interaction.channel, // round, hint e recap restano qui
        player: null,
        currentSong: null,
        tracks,
        playedTracks: [],
        avoidTitles: daily ? new Set() : avoidSetFor(guild.id),
        fixedOrder: Boolean(daily),
        maxRounds: daily ? tracks.length : length.rounds,
        mode: daily ? 'song' : mode,
        sourceLabel: daily ? null : describeSource(source),
        serverName: guild.name,
        opponent,          // null | 'easy' | 'medium' | 'hard'
        aiScore: 0,
        humanScore: 0,
        daily: daily?.date ?? null,
        replay: null,
        replayUsed: false,
        roundNumber: 1,
        advancing: false,      // nextRound in corso: niente secondo avanzamento in parallelo
        scores: new Map(),     // userId -> punti di QUESTA partita
        streaks: new Map(),    // userId -> round vinti di fila in questa partita
        bestStreaks: new Map(),
        participants: new Set(), // chi ha scritto almeno un messaggio durante la partita
        history: [],           // { title, artist, url, winner } per il recap finale
        watchdog: null,
    };

    // Da qui in poi qualsiasi eccezione (Spotify down, stream non disponibile...) deve
    // comunque liberare la connessione voice, altrimenti il bot resta nel canale.
    let audio = null;
    try {
        audio = await nextPlayableAudio(guild.id, gameState);
    } catch (err) {
        console.error('[startGame] Failed before playback started:', err);
    }
    if (cancelled()) {
        discardResource(audio?.resource);
        connection.destroy();
        return fail('Game stopped.');
    }
    if (!audio) {
        connection.destroy();
        return fail("Couldn't find any playable song right now, try another artist, genre or decade.");
    }

    gameState.player = createPlayer();
    gameState.player.play(audio.resource);
    connection.subscribe(gameState.player);
    applyAudio(gameState, audio);
    games.set(guild.id, gameState);
    startWatchdog(guild.id, gameState, gameState.textChannel);
    watchConnection(guild.id, gameState, gameState.textChannel);

    const title = daily ? "📅 **Today's challenge** — " : '';
    const vsAi = opponent ? ` — vs 🤖 AI (${opponent})` : '';
    const notice = length?.notice ? `⚠️ ${length.notice}\n` : '';
    await interaction.editReply(`${notice}${title}Round 1/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}${vsAi}`)
        .catch(err => console.error('[startGame] reply failed:', err.message));

    // /quiz_stop mentre partiva la risposta: niente round (hint, "Time's up", punti) per
    // una partita gia' chiusa, come in nextRound
    if (games.get(guild.id) === gameState) RoundHandler.startRound(module.exports, gameState);
    return true;
}


/**
 * Ferma la partita corrente, interrompe la riproduzione audio e rimuove il bot dal canale vocale.
 * Durante l'avvio toglie solo il segnaposto: startGame se ne accorge e annulla.
 */
function stopGame(guildId) {
    const gameState = games.get(guildId);
    if (!gameState) return;
    games.delete(guildId);
    if (gameState.status === 'starting') return;
    clearInterval(gameState.watchdog);
    RoundHandler.stopRound(guildId);
    gameState.player?.stop(true);
    try {
        gameState.connection?.destroy();
    } catch (err) {
        console.warn('[stopGame] voice destroy failed:', err.message);
    }
}


/**
 * Avanza al round successivo. Chi la chiama da fuori dal RoundHandler (/quiz_skip) deve
 * prima prendere il round con claimSkip, lo stesso lock di risposte, AI e tempo scaduto.
 * Un solo avanzamento alla volta (gameState.advancing): una risposta giusta e uno
 * /quiz_skip quasi insieme altrimenti aprivano due round e lasciavano un player orfano.
 * I messaggi vanno nel canale della partita, mai in quello dell'ultimo comando.
 * @param {string} guildId
 */
async function nextRound(guildId) {
    const gameState = getGameState(guildId);
    if (!gameState || gameState.advancing) return;
    gameState.advancing = true;
    const channel = gameState.textChannel;

    try {
        if (gameState.roundNumber >= gameState.maxRounds) {
            await endGame(guildId, gameState);
            return;
        }

        RoundHandler.stopRound(guildId);
        gameState.player?.stop(true);

        let audio = null;
        try {
            audio = await nextPlayableAudio(guildId, gameState);
        } catch (err) {
            console.error('[nextRound] audio lookup failed:', err);
        }
        // la partita puo' essere stata fermata mentre si cercava l'audio
        if (games.get(guildId) !== gameState) {
            discardResource(audio?.resource);
            return;
        }
        if (!audio) {
            if (gameState.fixedOrder) {
                await endGame(guildId, gameState);
                return;
            }
            stopGame(guildId);
            await RoundHandler.safeSend(channel, "Couldn't find any playable song right now — ending the game.");
            return;
        }

        // il vecchio player si ferma prima di essere sostituito: altrimenti resta vivo
        // con la sua risorsa e non lo ferma piu' nessuno
        gameState.player?.stop(true);
        const player = createPlayer();
        player.play(audio.resource);
        gameState.connection.subscribe(player);

        gameState.roundNumber += 1;
        gameState.player = player;
        applyAudio(gameState, audio);

        await RoundHandler.safeSend(channel, `Round ${gameState.roundNumber}/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}`);
        if (games.get(guildId) !== gameState) return;
        RoundHandler.startRound(module.exports, gameState);
    } finally {
        gameState.advancing = false;
    }
}

/**
 * Fine partita: podio e recap di QUESTA partita. La partita si chiude prima di
 * scrivere in chat, cosi' un invio fallito non lascia il bot nel canale vocale.
 */
/**
 * Esito della partita contro l'AI nel record di chi ha giocato (vittorie/sconfitte per
 * difficolta'). Solo per le partite arrivate in fondo: uno /quiz_stop non conta.
 */
function recordAiGame(guildId, gameState) {
    if (!gameState.opponent) return;
    const players = new Set([...gameState.participants, ...gameState.scores.keys()]);
    const { humanScore: h, aiScore: ai } = gameState;
    const outcome = h > ai ? 'wins' : h < ai ? 'losses' : 'draws';
    database.recordVsAi([...players], guildId, gameState.opponent, outcome)
        .catch(err => console.error('[endGame] recordVsAi failed:', err.message));
}

async function endGame(guildId, gameState) {
    const card = buildGameOverCard({
        scores: [...gameState.scores.entries()].sort((a, b) => b[1] - a[1]),
        bestStreaks: gameState.bestStreaks,
        history: gameState.history,
        opponent: gameState.opponent,
        humanScore: gameState.humanScore,
        aiScore: gameState.aiScore,
        daily: Boolean(gameState.daily),
        siteUrl: SITE_URL,
    });
    stopGame(guildId);
    recordAiGame(guildId, gameState);
    await RoundHandler.safeSend(gameState.textChannel, {
        components: [card],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },   // podio: niente ping a tutti i giocatori
    });
}


/**
 * Riascolta la clip del round corrente, una volta per round. Il timer del round non
 * si ferma.
 * @returns {Promise<string|null>} messaggio d'errore per l'utente, null se parte
 */
async function replay(guildId) {
    const gameState = getGameState(guildId);
    if (!gameState) return 'No game running here.';
    if (gameState.replayUsed) return 'Replay already used this round.';
    gameState.replayUsed = true;

    const round = gameState.roundNumber;
    const resource = await gameState.replay();
    // mentre lo stream si apriva il round puo' essere finito: niente clip vecchia
    // sopra la canzone nuova
    if (games.get(guildId) !== gameState || gameState.roundNumber !== round) {
        discardResource(resource);
        return 'Round already over.';
    }
    if (!resource) return 'Replay not available for this clip.';
    gameState.player.play(resource);
    return null;
}


/**
 * Controlla la risposta. Volutamente sincrona (nessun await, nessuna scrittura su db):
 * RoundHandler la usa come lock atomico (vedi claimRound).
 */
function isCorrectGuess(userId, guess, guildId) {
    const gameState = getGameState(guildId);
    if (!gameState) return false;
    return isCorrectAnswer(guess, gameState.currentSong);
}

function getToGuess(guildId) {
    const gameState = getGameState(guildId);
    return gameState ? gameState.currentSong.answer : null;
}

function getCurrentSong(guildId) {
    const gameState = getGameState(guildId);
    return gameState ? gameState.currentSong : null;
}

/** Partita in corso, null se non c'e' o se e' ancora in avvio. */
function getGameState(guildId) {
    const gameState = games.get(guildId);
    return gameState && gameState.status !== 'starting' ? gameState : null;
}

/**
 * /quiz_skip: prende il round in corso con lo stesso lock di risposte, AI e tempo
 * scaduto. Con true il round e' di chi ha chiesto lo skip, che deve poi chiamare nextRound.
 * @returns {boolean} false se il round e' gia' chiuso o non e' ancora partito
 */
function claimSkip(guildId) {
    return RoundHandler.claimSkip(guildId);
}

/** true anche durante l'avvio: serve a non lanciare una seconda partita (o la daily). */
function isGameActive(guildId) {
    return games.has(guildId);
}


module.exports = {
    startGame, stopGame, nextRound, claimSkip, isCorrectGuess, getToGuess, getCurrentSong,
    getGameState, isGameActive, replay, voiceChannelOf, checkVoice, JOIN_VOICE_FIRST,
};
