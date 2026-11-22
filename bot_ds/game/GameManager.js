/**
 * Modulo GameManager - Gestisce il flusso principale del gioco di indovinelli
 * Caratteristiche: connessione al canale vocale, stream audio, gestione round, tracciamento punteggi
 */

const { joinVoiceChannel, entersState, VoiceConnectionStatus } = require('@discordjs/voice');
const { createAudioPlayer, createAudioResource, AudioPlayerStatus } = require('@discordjs/voice');
const path = require('path');
const database = require('../db/firestore');
const YouTube = require('./YouTubeSearch');
const RoundHandler = require('./RoundHandler');
const LocalMusicManager = require('./LocalMusicManager');
const AiOpponent = require('./AiOpponent');
const { buildQuestion, isCorrectAnswer } = require('./questions');
const {
    MAX_ROUNDS, preparePool, loadPool, validateSource, describeSource,
    avoidSetFor, pickTrack,
} = require('./trackPool');


// una partita per server: prima ce n'era una sola globale e due server non potevano
// giocare insieme
/** @type {Map<string, Object>} guildId -> gameState */
const games = new Map();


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
 * Prova a ottenere l'audio per una track (Spotify preview / iTunes / Deezer / YouTube,
 * a seconda di DEPLOY_ENV — vedi YouTubeSearch.createAudioStreamSmart). Se lo stream
 * non e' disponibile ripiega su una canzone locale casuale, ma solo in modalita' "song"
 * fuori dalla sfida del giorno: in "artist" e "year" il file locale non ha ne' artista
 * ne' anno affidabili, e nella daily tutti devono sentire gli stessi brani.
 * @returns {Promise<{resource, currentSong, replay: () => Promise<Object>}|null>}
 */
async function resolveTrackAudio(track, gameState) {
    const query = `${track.name} ${track.artists[0].name}`;
    console.log('[GameManager] Searching for:', query);
    try {
        const audioStream = await YouTube.createAudioStreamSmart(query);
        return {
            resource: createAudioResource(audioStream.stream, { inputType: audioStream.type }),
            currentSong: buildQuestion(track, gameState.mode, audioStream.source),
            // uno stream si consuma riproducendolo: per il replay se ne apre uno nuovo
            replay: async () => {
                const again = await YouTube.createAudioStreamSmart(query);
                return createAudioResource(again.stream, { inputType: again.type });
            },
        };
    } catch (error) {
        console.warn('[GameManager] Stream non disponibile:', error.message);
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
}

/** Prova qualche traccia prima di arrendersi: una sola senza audio non blocca la partita. */
async function nextPlayableAudio(guildId, gameState) {
    const MAX_TRACK_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_TRACK_ATTEMPTS; attempt++) {
        const track = pickTrack(guildId, gameState);
        if (!track) return null; // sfida del giorno: brani finiti
        const audio = await resolveTrackAudio(track, gameState);
        if (audio) return audio;
    }
    return null;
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
 * Avvia una partita. Non serve piu' /auth: il quiz usa solo le credenziali client di
 * Spotify, /auth resta per i comandi di controllo della riproduzione.
 * @param {Object} interaction
 * @param {Object} options - { source, mode, opponent, daily }
 *   source: { artist?, genre?, decade? } | daily: { date, tracks }
 * @returns {Promise<boolean>} true se la partita e' partita
 */
async function startGame(interaction, { source = {}, mode = 'song', opponent = null, daily = null }) {
    const fail = async message => {
        await interaction.editReply(message);
        return false;
    };

    const guild = interaction.guild || interaction.client.guilds.cache.get(interaction.guildId);
    if (!guild) return fail('Error: Could not access server.');

    if (games.has(guild.id)) {
        return fail('A game is already running here! Use `/quiz_stop` first.');
    }

    if (opponent && !AiOpponent.isConfigured()) {
        return fail("The AI opponent isn't configured on this bot.");
    }

    if (!daily) {
        const invalid = validateSource(source, mode);
        if (invalid) return fail(invalid);
    }

    const channel = voiceChannelOf(interaction);
    if (!channel) return fail(JOIN_VOICE_FIRST);

    // Il pool si carica PRIMA di entrare nel canale vocale: se l'artista non esiste
    // non ha senso far entrare e uscire il bot.
    let tracks;
    if (daily) {
        tracks = daily.tracks;
    } else {
        const raw = await loadPool(source);
        if (raw === null) return fail(`Artist not found: **${source.artist}**`);
        tracks = preparePool(raw, mode);
        if (!tracks.length) return fail(`No tracks found for **${describeSource(source)}**.`);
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

    const gameState = {
        connection,
        player: null,
        currentSong: null,
        tracks,
        playedTracks: [],
        avoidTitles: daily ? new Set() : avoidSetFor(guild.id),
        fixedOrder: Boolean(daily),
        maxRounds: daily ? tracks.length : MAX_ROUNDS,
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
    };

    // Da qui in poi qualsiasi eccezione (Spotify down, stream non disponibile...) deve
    // comunque liberare la connessione voice, altrimenti il bot resta nel canale.
    let audio = null;
    try {
        audio = await nextPlayableAudio(guild.id, gameState);
    } catch (err) {
        console.error('[startGame] Failed before playback started:', err);
    }
    if (!audio) {
        connection.destroy();
        return fail("Couldn't find any playable song right now, try another artist, genre or decade.");
    }

    gameState.player = createPlayer();
    gameState.player.play(audio.resource);
    connection.subscribe(gameState.player);
    gameState.currentSong = audio.currentSong;
    gameState.replay = audio.replay;
    games.set(guild.id, gameState);

    const title = daily ? "📅 **Today's challenge** — " : '';
    const vsAi = opponent ? ` — vs 🤖 AI (${opponent})` : '';
    await interaction.editReply(`${title}Round 1/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}${vsAi}`);

    RoundHandler.startRound(interaction, module.exports, gameState);
    return true;
}


/**
 * Ferma la partita corrente, interrompe la riproduzione audio e rimuove il bot dal canale vocale
 */
function stopGame(guildId) {
    const gameState = games.get(guildId);
    if (!gameState) return;
    RoundHandler.stopRound(guildId);
    gameState.player?.stop();
    gameState.connection?.destroy();
    games.delete(guildId);
}


/**
 * Avanza al round successivo. Chi la chiama da fuori dal RoundHandler (es. /quiz_skip)
 * passa comunque da qui, che chiude il round corrente prima di aprirne un altro.
 */
async function nextRound(interaction) {
    const guildId = interaction.guildId;
    const gameState = games.get(guildId);
    if (!gameState) return;

    if (gameState.roundNumber >= gameState.maxRounds) {
        await endGame(interaction, gameState);
        return;
    }

    RoundHandler.stopRound(guildId);
    gameState.player.stop();

    const audio = await nextPlayableAudio(guildId, gameState);
    // la partita puo' essere stata fermata mentre si cercava l'audio
    if (games.get(guildId) !== gameState) return;
    if (!audio) {
        if (gameState.fixedOrder) {
            await endGame(interaction, gameState);
            return;
        }
        await interaction.channel.send("Couldn't find any playable song right now — ending the game.");
        stopGame(guildId);
        return;
    }

    const player = createPlayer();
    player.play(audio.resource);
    gameState.connection.subscribe(player);

    gameState.roundNumber += 1;
    gameState.player = player;
    gameState.currentSong = audio.currentSong;
    gameState.replay = audio.replay;
    gameState.replayUsed = false;

    await interaction.channel.send(`Round ${gameState.roundNumber}/${gameState.maxRounds} - ${roundPrompt(gameState.mode)}`);
    RoundHandler.startRound(interaction, module.exports, gameState);
}

async function endGame(interaction, gameState) {
    const guildId = interaction.guildId;
    let text;
    if (gameState.opponent) {
        text = `🤖 **Humans ${gameState.humanScore} — AI ${gameState.aiScore}**`;
    } else {
        const scores = await database.getLeaderboard(guildId);
        text = scores.length
            ? scores.slice(0, 10).map(([userId, points], i) => `${i + 1}. <@${userId}> — ${points} points`).join('\n')
            : 'No scores yet!';
    }
    const dailyLink = gameState.daily && process.env.SITE_URL
        ? `\n\nEveryone's results for today: ${process.env.SITE_URL}/daily`
        : '';
    await interaction.channel.send({
        content: `🎮 **Game Over!**\n\n🏆 **Final Leaderboard**\n${text}${dailyLink}`,
        allowedMentions: { parse: [] },   // classifica: niente ping a tutti i giocatori
    });
    stopGame(guildId);
}


/**
 * Riascolta la clip del round corrente, una volta per round. Il timer del round non
 * si ferma.
 * @returns {Promise<string|null>} messaggio d'errore per l'utente, null se parte
 */
async function replay(guildId) {
    const gameState = games.get(guildId);
    if (!gameState) return 'No game running here.';
    if (gameState.replayUsed) return 'Replay already used this round.';
    gameState.replayUsed = true;

    const round = gameState.roundNumber;
    const resource = await gameState.replay();
    // mentre lo stream si apriva il round puo' essere finito: niente clip vecchia
    // sopra la canzone nuova
    if (games.get(guildId) !== gameState || gameState.roundNumber !== round) return 'Round already over.';
    if (!resource) return 'Replay not available for this clip.';
    gameState.player.play(resource);
    return null;
}


/**
 * Controlla la risposta. Volutamente sincrona (nessun await, nessuna scrittura su db):
 * RoundHandler la usa come lock atomico (vedi claimRound).
 */
function isCorrectGuess(userId, guess, guildId) {
    const gameState = games.get(guildId);
    if (!gameState) return false;
    return isCorrectAnswer(guess, gameState.currentSong);
}

function getToGuess(guildId) {
    const gameState = games.get(guildId);
    return gameState ? gameState.currentSong.answer : null;
}

function getCurrentSong(guildId) {
    const gameState = games.get(guildId);
    return gameState ? gameState.currentSong : null;
}

function getGameState(guildId) {
    return games.get(guildId) ?? null;
}

function isGameActive(guildId) {
    return games.has(guildId);
}


module.exports = {
    startGame, stopGame, nextRound, isCorrectGuess, getToGuess, getCurrentSong,
    getGameState, isGameActive, replay, voiceChannelOf, JOIN_VOICE_FIRST,
};
