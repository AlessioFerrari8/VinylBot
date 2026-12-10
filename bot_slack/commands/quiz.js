/**
 * Modulo Comandi Quiz - Registra tutti gli slash command del quiz su Bolt.
 * I nomi dei comandi vanno configurati anche lato Slack (api.slack.com/apps ->
 * Slash Commands), qui li registriamo solo lato codice.
 */

const database = require('../db/firestore');
const daily = require('../db/daily');
const GameManager = require('../game/GameManager');
const { GENRES, DECADES, validateSource, isRateLimit, loadErrorMessage } = require('../game/trackPool');
const { unescapeSlack, reply, errorText, isNotInChannel } = require('../util/slack');

const { escapeSlackText } = GameManager;

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';
const CARD_BASE_URL = process.env.CARD_BASE_URL || 'https://vinylbot-ds.alessio.hackclub.app';

const MODES = ['song', 'artist', 'year'];
const OPPONENTS = ['easy', 'medium', 'hard'];

/**
 * Decade come la scrivono le persone: "1990", "90", "90s", "1990s". Due cifre:
 * 50-90 -> 1950-1990, 00-20 -> 2000-2020.
 * @returns {number|null} null se il formato non e' riconosciuto
 */
function parseDecade(value) {
    const m = /^(\d{2}|\d{4})'?s?$/i.exec(value.trim());
    if (!m) return null;
    const n = parseInt(m[1], 10);
    if (m[1].length === 4) return n;
    return n >= 50 ? 1900 + n : 2000 + n;
}

/**
 * Slack non ha opzioni tipizzate come Discord: si leggono dal testo come chiave:valore
 * (valori con spazi tra virgolette); quello che resta e' il nome dell'artista.
 *   /vinylbot-quiz_start coldplay mode:year
 *   /vinylbot-quiz_start genre:"indie rock" decade:90s mode:artist opponent:hard
 * Il testo deve arrivare gia' senza l'escape di Slack (unescapeSlack).
 * @returns {Object|null} null se mode, opponent o decade hanno un valore non valido
 */
function parseQuizArgs(text) {
    const opts = {};
    const rest = text
        .replace(/[“”]/g, '"') // Slack su mobile trasforma le virgolette in tipografiche
        .replace(/(\w+):(?:"([^"]*)"|(\S+))/g, (_, key, quoted, bare) => {
            opts[key.toLowerCase()] = (quoted ?? bare).trim();
            return '';
        })
        .trim();

    const mode = opts.mode?.toLowerCase();
    const opponent = opts.opponent?.toLowerCase();
    const decade = opts.decade ? parseDecade(opts.decade) : undefined;
    // un valore scritto male non deve diventare in silenzio il default
    if (mode !== undefined && !MODES.includes(mode)) return null;
    if (opponent !== undefined && !OPPONENTS.includes(opponent)) return null;
    if (decade === null) return null;

    return {
        source: {
            artist: rest || undefined,
            genre: opts.genre?.toLowerCase() || undefined,
            decade,
        },
        mode: mode ?? 'song',
        opponent: opponent ?? null,
    };
}

const USAGE = [
    'Usage: `/vinylbot-quiz_start <artist>` or with options:',
    `• \`genre:<name>\` — one of: ${GENRES.join(', ')} (quote names with spaces: \`genre:"indie rock"\`)`,
    `• \`decade:<year>\` — ${DECADES.join(', ')} (\`90s\` works too)`,
    '• `mode:song|artist|year` (what to guess)',
    '• `opponent:easy|medium|hard` (play against the AI)',
].join('\n');

/** Classifica testuale: nomi salvati invece di <@id>, cosi' nessuno riceve una notifica. */
function leaderboardLines(leaderboard) {
    return leaderboard.slice(0, 10)
        .map(([, points, name], i) => `${i + 1}. ${escapeSlackText(name || 'Player')} — ${points} pts ${database.getBadge(points).emoji}`)
        .join('\n');
}

const AI_LEVELS = [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']];

/**
 * Record contro l'AI su una riga: "🤖 vs AI: Easy *3W 1L* · Hard *0W 2L 1D*".
 * @param {Object|null} vsAi - { easy: {wins, losses, draws}, ... } (vedi firestore.normalizeRecord)
 * @returns {string|null} null se non ha mai giocato contro l'AI
 */
function vsAiText(vsAi) {
    if (!vsAi) return null;
    const parts = AI_LEVELS.filter(([key]) => vsAi[key]).map(([key, label]) => {
        const { wins, losses, draws } = vsAi[key];
        return `${label} *${wins}W ${losses}L${draws ? ` ${draws}D` : ''}*`;
    });
    return parts.length ? `🤖 vs AI: ${parts.join(' · ')}` : null;
}

function register(app) {
    app.command('/vinylbot-quiz_start', async ({ command, ack, client, respond }) => {
        await ack();
        const args = parseQuizArgs(unescapeSlack(command.text).trim());
        if (!args) {
            await reply(respond, USAGE);
            return;
        }

        const invalid = validateSource(args.source, args.mode);
        if (invalid) {
            await reply(respond, `${invalid}\n\n${USAGE}`);
            return;
        }
        if (GameManager.isGameActive(command.channel_id)) {
            await reply(respond, 'A game is already running in this channel! Use `/vinylbot-quiz_stop` first.');
            return;
        }

        try {
            await GameManager.startGame({
                client, channelId: command.channel_id, teamId: command.team_id, respond, ...args,
            });
        } catch (err) {
            console.error('[vinylbot-quiz_start]', err);
            await reply(respond, errorText(err, 'Error starting game.'));
        }
    });

    app.command('/vinylbot-quiz_stop', async ({ command, ack, client, respond }) => {
        await ack();
        try {
            if (!GameManager.isGameActive(command.channel_id)) {
                await reply(respond, 'No game running in this channel.');
                return;
            }
            GameManager.stopGame(command.channel_id);
            await client.chat.postMessage({ channel: command.channel_id, text: 'Game stopped!' });
        } catch (err) {
            console.error('[vinylbot-quiz_stop]', err);
            // la partita e' gia' ferma: manca solo l'annuncio nel canale
            await reply(respond, isNotInChannel(err) ? 'Game stopped!' : errorText(err));
        }
    });

    app.command('/vinylbot-quiz_skip', async ({ command, ack, client, respond }) => {
        await ack();
        const channelId = command.channel_id;
        try {
            const gameState = GameManager.getGameState(channelId);
            if (!gameState) {
                await reply(respond, 'No game running in this channel.');
                return;
            }
            // un avanzamento e' gia' in corso (risposta giusta o altro skip): un secondo
            // salterebbe un round in piu'
            if (gameState.advancing) {
                await reply(respond, 'Already skipping');
                return;
            }
            const song = gameState.currentSong;
            if (!song) {
                await reply(respond, 'The game is still starting, try again in a moment.');
                return;
            }
            const announce = `⏭️ Skipped — it was *${escapeSlackText(song.title)}* by _${escapeSlackText(song.artist)}_`;
            // nextRound prende il lock prima di qualsiasi await: se due skip arrivano
            // insieme il secondo trova advancing gia' attivo e ritorna false
            if (!(await GameManager.nextRound({ client, channelId, announce }))) {
                await reply(respond, 'Already skipping');
            }
        } catch (err) {
            console.error('[vinylbot-quiz_skip]', err);
            await reply(respond, errorText(err, 'Error skipping round.'));
        }
    });

    app.command('/vinylbot-leaderboard', async ({ command, ack, client, respond }) => {
        await ack();
        try {
            const arg = command.text.trim().toLowerCase();
            const workspaceLink = `${SITE_URL}/s/slack/${command.team_id}`;
            if (arg === 'web') {
                await reply(respond, `🏆 Workspace leaderboard on the website: ${workspaceLink}`);
                return;
            }

            const global = arg === 'global';
            const leaderboard = global
                ? await database.getGlobalLeaderboard()
                : await database.getLeaderboard(command.team_id);

            if (!leaderboard.length) {
                await client.chat.postMessage({ channel: command.channel_id, text: 'No scores yet!' });
                return;
            }

            const link = global ? `${SITE_URL}/leaderboard` : workspaceLink;
            await client.chat.postMessage({
                channel: command.channel_id,
                text: `🏆 *${global ? 'Global' : 'Workspace'} Leaderboard*\n${leaderboardLines(leaderboard)}\n\nFull leaderboard: ${link}`,
            });
        } catch (err) {
            console.error('[vinylbot-leaderboard]', err);
            await reply(respond, errorText(err, "Couldn't load the leaderboard, try again in a moment."));
        }
    });

    app.command('/vinylbot-stats', async ({ command, ack, respond }) => {
        await ack();
        try {
            const userId = command.user_id;
            const teamId = command.team_id;

            const points = await database.getScore(userId, teamId);
            const badge = database.getBadge(points);
            const leaderboard = await database.getLeaderboard(teamId);
            const rank = leaderboard.findIndex(([id]) => id === userId) + 1;
            const streak = await database.getStreak(userId, teamId);
            const maxStreak = await database.getMaxStreak(userId, teamId);
            // il record contro l'AI non deve far saltare le stats se Firestore fa i capricci
            const vsAi = await database.getVsAiRecord(userId, teamId).catch(err => {
                console.error('[vinylbot-stats] vs AI record:', err.message);
                return null;
            });

            const tierThresholds = [5, 10, 20, 50, 100];
            const nextTier = tierThresholds.find(t => points < t) ?? Infinity;
            const nextTierText = Number.isFinite(nextTier)
                ? `${nextTier - points} points to next tier`
                : 'max tier!';
            const rankText = rank > 0 ? `#${rank} of ${leaderboard.length}` : 'unranked';

            const aiText = vsAiText(vsAi);
            await reply(respond, `${badge.emoji} *${badge.name}* — ${points} points (${rankText})\n🔥 Streak: ${streak} (best: ${maxStreak})${aiText ? `\n${aiText}` : ''}\n${nextTierText}`);
        } catch (err) {
            console.error('[vinylbot-stats]', err);
            await reply(respond, "Couldn't load your stats, try again in a moment.");
        }
    });

    app.command('/vinylbot-streak', async ({ command, ack, respond }) => {
        await ack();
        try {
            const streak = await database.getStreak(command.user_id, command.team_id);
            const maxStreak = await database.getMaxStreak(command.user_id, command.team_id);
            await reply(respond, `🔥 Current streak: *${streak}*\n🏅 Best streak: *${maxStreak}*`);
        } catch (err) {
            console.error('[vinylbot-streak]', err);
            await reply(respond, "Couldn't load your streak, try again in a moment.");
        }
    });

    app.command('/vinylbot-card', async ({ command, ack, respond }) => {
        await ack();
        try {
            const cardId = await database.getCardId(command.user_id, command.team_id);
            await reply(respond, cardId
                ? `Your card: ${CARD_BASE_URL}/c/${cardId}\nPaste it in a channel to show it off. Only people with the link can open it.`
                : 'No card yet: score your first point in a game!');
        } catch (err) {
            console.error('[vinylbot-card]', err);
            await reply(respond, "Couldn't load your card, try again in a moment.");
        }
    });

    app.command('/vinylbot-daily', async ({ command, ack, client, respond }) => {
        await ack();
        const { channel_id: channelId, team_id: teamId } = command;
        if (GameManager.isGameActive(channelId)) {
            await reply(respond, 'A game is already running in this channel! Use `/vinylbot-quiz_stop` first.');
            return;
        }

        const date = daily.today();
        let claimed = false;
        try {
            if (!(await daily.claimDailyPlay(date, 'slack', teamId))) {
                await reply(respond, `Today's challenge was already played in this workspace. See how everyone did: ${SITE_URL}/daily`);
                return;
            }
            claimed = true;
            const tracks = await daily.getDailyTracks(date);
            const started = await GameManager.startGame({ client, channelId, teamId, respond, daily: { date, tracks } });
            if (!started) await daily.releaseDailyPlay(date, 'slack', teamId);
        } catch (err) {
            console.error('[vinylbot-daily]', err);
            if (claimed) await daily.releaseDailyPlay(date, 'slack', teamId).catch(() => {});
            // il primo che chiede la daily del giorno la crea da Spotify
            await reply(respond, isRateLimit(err) ? loadErrorMessage(err) : errorText(err, "Couldn't start today's challenge."));
        }
    });
}

module.exports = { register, parseQuizArgs, parseDecade, vsAiText, USAGE };
