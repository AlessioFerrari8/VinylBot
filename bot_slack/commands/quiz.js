/**
 * Modulo Comandi Quiz - Registra tutti gli slash command del quiz su Bolt.
 * I nomi dei comandi vanno configurati anche lato Slack (api.slack.com/apps ->
 * Slash Commands), qui li registriamo solo lato codice.
 */

const database = require('../db/firestore');
const daily = require('../db/daily');
const GameManager = require('../game/GameManager');
const { GENRES, DECADES, validateSource } = require('../game/trackPool');

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';
const CARD_BASE_URL = process.env.CARD_BASE_URL || 'https://vinylbot-ds.alessio.hackclub.app';

const MODES = ['song', 'artist', 'year'];
const OPPONENTS = ['easy', 'medium', 'hard'];

/**
 * Slack non ha opzioni tipizzate come Discord: si leggono dal testo come chiave:valore
 * (valori con spazi tra virgolette); quello che resta e' il nome dell'artista.
 *   /vinylbot-quiz_start coldplay mode:year
 *   /vinylbot-quiz_start genre:"indie rock" decade:2000 mode:artist opponent:hard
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

    return {
        source: {
            artist: rest || undefined,
            genre: opts.genre?.toLowerCase() || undefined,
            decade: opts.decade ? parseInt(opts.decade, 10) : undefined,
        },
        mode: MODES.includes(opts.mode) ? opts.mode : 'song',
        opponent: OPPONENTS.includes(opts.opponent) ? opts.opponent : null,
    };
}

const USAGE = [
    'Usage: `/vinylbot-quiz_start <artist>` or with options:',
    `• \`genre:<name>\` — one of: ${GENRES.join(', ')} (quote names with spaces: \`genre:"indie rock"\`)`,
    `• \`decade:<year>\` — ${DECADES.join(', ')}`,
    '• `mode:song|artist|year` (what to guess)',
    '• `opponent:easy|medium|hard` (play against the AI)',
].join('\n');

function register(app) {
    app.command('/vinylbot-quiz_start', async ({ command, ack, client }) => {
        await ack();
        const args = parseQuizArgs(command.text.trim());

        const invalid = validateSource(args.source, args.mode);
        if (invalid) {
            await client.chat.postEphemeral({
                channel: command.channel_id, user: command.user_id,
                text: `${invalid}\n\n${USAGE}`,
            });
            return;
        }
        if (GameManager.isGameActive(command.channel_id)) {
            await client.chat.postEphemeral({
                channel: command.channel_id, user: command.user_id,
                text: 'A game is already running in this channel! Use `/vinylbot-quiz_stop` first.',
            });
            return;
        }

        try {
            await GameManager.startGame({
                client, channelId: command.channel_id, teamId: command.team_id, ...args,
            });
        } catch (err) {
            console.error('[vinylbot-quiz_start]', err);
            await client.chat.postMessage({ channel: command.channel_id, text: 'Error starting game.' });
        }
    });

    app.command('/vinylbot-quiz_stop', async ({ command, ack, client }) => {
        await ack();
        GameManager.stopGame(command.channel_id);
        await client.chat.postMessage({ channel: command.channel_id, text: 'Game stopped!' });
    });

    app.command('/vinylbot-quiz_skip', async ({ command, ack, client }) => {
        await ack();
        if (!GameManager.isGameActive(command.channel_id)) {
            await client.chat.postEphemeral({
                channel: command.channel_id, user: command.user_id, text: 'No game running in this channel.',
            });
            return;
        }
        await GameManager.nextRound({ client, channelId: command.channel_id });
    });

    app.command('/vinylbot-leaderboard', async ({ command, ack, client }) => {
        await ack();
        const global = command.text.trim().toLowerCase() === 'global';
        const leaderboard = global
            ? await database.getGlobalLeaderboard()
            : await database.getLeaderboard(command.team_id);

        if (!leaderboard.length) {
            await client.chat.postMessage({ channel: command.channel_id, text: 'No scores yet!' });
            return;
        }

        const text = leaderboard
            .map(([userId, points], i) => `${i + 1}. <@${userId}> — ${points} pts ${database.getBadge(points).emoji}`)
            .join('\n');

        await client.chat.postMessage({
            channel: command.channel_id,
            text: `🏆 *${global ? 'Global' : 'Workspace'} Leaderboard*\n${text}`,
        });
    });

    app.command('/vinylbot-stats', async ({ command, ack, client }) => {
        await ack();
        const userId = command.user_id;
        const teamId = command.team_id;

        const points = await database.getScore(userId, teamId);
        const badge = database.getBadge(points);
        const leaderboard = await database.getLeaderboard(teamId);
        const rank = leaderboard.findIndex(([id]) => id === userId) + 1;
        const streak = await database.getStreak(userId, teamId);
        const maxStreak = await database.getMaxStreak(userId, teamId);

        const tierThresholds = [5, 10, 20, 50, 100];
        const nextTier = tierThresholds.find(t => points < t) ?? Infinity;
        const nextTierText = Number.isFinite(nextTier)
            ? `${nextTier - points} points to next tier`
            : 'max tier!';
        const rankText = rank > 0 ? `#${rank} of ${leaderboard.length}` : 'unranked';

        await client.chat.postEphemeral({
            channel: command.channel_id,
            user: userId,
            text: `${badge.emoji} *${badge.name}* — ${points} points (${rankText})\n🔥 Streak: ${streak} (best: ${maxStreak})\n${nextTierText}`,
        });
    });

    app.command('/vinylbot-streak', async ({ command, ack, client }) => {
        await ack();
        const userId = command.user_id;
        const teamId = command.team_id;

        const streak = await database.getStreak(userId, teamId);
        const maxStreak = await database.getMaxStreak(userId, teamId);

        await client.chat.postEphemeral({
            channel: command.channel_id,
            user: userId,
            text: `🔥 Current streak: *${streak}*\n🏅 Best streak: *${maxStreak}*`,
        });
    });

    app.command('/vinylbot-card', async ({ command, ack, client }) => {
        await ack();
        const cardId = await database.getCardId(command.user_id, command.team_id);
        await client.chat.postEphemeral({
            channel: command.channel_id, user: command.user_id,
            text: cardId
                ? `Your card: ${CARD_BASE_URL}/c/${cardId}\nPaste it in a channel to show it off. Only people with the link can open it.`
                : 'No card yet: score your first point in a game!',
        });
    });

    app.command('/vinylbot-daily', async ({ command, ack, client }) => {
        await ack();
        const { channel_id: channelId, team_id: teamId, user_id: userId } = command;
        if (GameManager.isGameActive(channelId)) {
            await client.chat.postEphemeral({
                channel: channelId, user: userId,
                text: 'A game is already running in this channel! Use `/vinylbot-quiz_stop` first.',
            });
            return;
        }

        const date = daily.today();
        let claimed = false;
        try {
            if (!(await daily.claimDailyPlay(date, 'slack', teamId))) {
                await client.chat.postEphemeral({
                    channel: channelId, user: userId,
                    text: `Today's challenge was already played in this workspace. See how everyone did: ${SITE_URL}/daily`,
                });
                return;
            }
            claimed = true;
            const tracks = await daily.getDailyTracks(date);
            const started = await GameManager.startGame({ client, channelId, teamId, daily: { date, tracks } });
            if (!started) await daily.releaseDailyPlay(date, 'slack', teamId);
        } catch (err) {
            console.error('[vinylbot-daily]', err);
            if (claimed) await daily.releaseDailyPlay(date, 'slack', teamId).catch(() => {});
            await client.chat.postMessage({ channel: channelId, text: "Couldn't start today's challenge." });
        }
    });
}

module.exports = { register, parseQuizArgs };
