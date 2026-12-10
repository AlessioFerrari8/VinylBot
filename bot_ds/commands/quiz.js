/**
 * Modulo Comandi Quiz - Gestisce tutti i comandi slash relativi al quiz
 * Comandi: quiz_start, quiz_stop, quiz_skip, leaderboard, stats, streak, replay, card, daily
 */

const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const database = require('../db/firestore');
const GameManager = require('../game/GameManager');
const { buildLeaderboardCard, buildStatsCard, buildStreakCard } = require('../game/statsUI');
const daily = require('../db/daily');
const { GENRES, DECADES, isRateLimit, loadErrorMessage } = require('../game/trackPool');

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://vinylbot-ds.alessio.hackclub.app';


// lista comandi
const commands = [
    {
        /**
         * Comando Quiz Start
         * Avvia una partita su un artista, un genere e/o un decennio
         */
        data: new SlashCommandBuilder()
            .setName('quiz_start')
            .setDescription('Starts a music quiz in your voice channel')
            .addStringOption(o => o.setName('artist').setDescription('Quiz on one artist'))
            .addStringOption(o => o.setName('genre').setDescription('Quiz on a genre')
                .addChoices(...GENRES.map(g => ({ name: g, value: g }))))
            .addIntegerOption(o => o.setName('decade').setDescription('Quiz on a decade')
                .addChoices(...DECADES.map(d => ({ name: `${d}s`, value: d }))))
            .addStringOption(o => o.setName('mode').setDescription('What to guess (default: song title)')
                .addChoices(
                    { name: 'Song title', value: 'song' },
                    { name: 'Artist', value: 'artist' },
                    { name: 'Release year', value: 'year' },
                ))
            .addStringOption(o => o.setName('opponent').setDescription('Play against the AI')
                .addChoices(
                    { name: 'Easy', value: 'easy' },
                    { name: 'Medium', value: 'medium' },
                    { name: 'Hard', value: 'hard' },
                )),

        async execute(interaction) {
            // canale vocale e permessi prima del deferReply: il problema arriva solo a chi
            // ha lanciato il comando, e il bot non prova nemmeno a entrare
            const { problem } = GameManager.checkVoice(interaction);
            if (problem) return interaction.reply({ content: problem, flags: MessageFlags.Ephemeral });

            await interaction.deferReply();
            const opt = interaction.options;
            try {
                await GameManager.startGame(interaction, {
                    source: {
                        artist: opt.getString('artist')?.trim() || undefined,
                        genre: opt.getString('genre') ?? undefined,
                        decade: opt.getInteger('decade') ?? undefined,
                    },
                    mode: opt.getString('mode') ?? 'song',
                    opponent: opt.getString('opponent'),
                });
            } catch (error) {
                console.error('[quiz_start]', error);
                await interaction.editReply('Error starting game.');
            }
        }
    },

    {
        /**
         * Comando Quiz Stop
         * Termina la sessione di gioco corrente
         */
        data: new SlashCommandBuilder()
            .setName('quiz_stop')
            .setDescription('Stops the game'),
        
        async execute(interaction) {
            await interaction.deferReply();

            try {
                GameManager.stopGame(interaction.guildId);
                await interaction.editReply('Game stopped!');
            } catch (error) {
                console.error('[quiz_stop]', error);
                interaction.editReply('Error stopping game.');
            }
        }
    },

    {
        /**
         * Comando Quiz Skip
         * Salta al round successivo, riproducendo un'anteprima di una canzone diversa
         */
        data: new SlashCommandBuilder()
            .setName('quiz_skip')
            .setDescription('Goes to the next round'),
        
        async execute(interaction) {
            const guildId = interaction.guildId;
            const refuse = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
            const gameState = GameManager.getGameState(guildId);
            if (!gameState) {
                return refuse(GameManager.isGameActive(guildId)
                    ? 'The game is still starting, try again in a moment.'
                    : 'No game running here.');
            }
            // i round restano nel canale di /quiz_start: uno skip da un altro canale
            // spostava li' la partita e le risposte nel canale giusto non contavano
            const gameChannel = gameState.textChannel;
            if (gameChannel && interaction.channelId !== gameChannel.id) {
                return refuse(`The game is in <#${gameChannel.id}>: use \`/quiz_skip\` there.`);
            }
            // lo skip prende il round con lo stesso lock di risposte, AI e tempo scaduto,
            // prima di qualsiasi await: se il round l'ha gia' chiuso qualcun altro la
            // partita sta gia' andando avanti, e un secondo avanzamento salterebbe il
            // round dopo
            if (!GameManager.claimSkip(guildId)) return refuse('Round already over.');

            // il round ormai e' preso: si passa al prossimo anche se la risposta non arriva
            await interaction.reply('⏭️ Skipped.')
                .catch(err => console.error('[quiz_skip] reply failed:', err.message));
            try {
                await GameManager.nextRound(guildId);
            } catch (error) {
                console.error('[quiz_skip]', error);
                await interaction.editReply('Error skipping round.').catch(() => {});
            }
        }

    },

    {
        /**
         * Comando Leaderboard
         * Visualizza la classifica attuale con i punteggi di tutti i giocatori
         */
        data: new SlashCommandBuilder()
            .setName('leaderboard')
            .setDescription('Shows the leaderboard')
            .addBooleanOption(option =>
                option
                .setName('global')
                .setDescription('Global leaderboard')
                .setRequired(false)
            )
            .addBooleanOption(option =>
                option
                .setName('web')
                .setDescription("Link to this server's leaderboard on the website")
                .setRequired(false)
            ),
        
        async execute(interaction) {
            await interaction.deferReply();

            if (interaction.options.getBoolean('web')) {
                return interaction.editReply(`${SITE_URL}/s/discord/${interaction.guildId}`);
            }

            const global = interaction.options.getBoolean('global') ?? false;
            const leaderboard = global
                ? await database.getGlobalLeaderboard()
                : await database.getLeaderboard(interaction.guildId);
            if (!leaderboard.length) return interaction.editReply('No scores yet!');

            // top 10: la classifica completa e' sul sito
            const entries = leaderboard.slice(0, 10).map(([userId, points]) => ({
                userId,
                points,
                badge: database.getBadge(points),
            }));

            interaction.editReply({
                components: [buildLeaderboardCard(entries)],
                flags: MessageFlags.IsComponentsV2,
            });
        }

    },
    {
        /**
         * Comando Stats
         * Visualizza i punti del giocatore + il badge 
         */
        data: new SlashCommandBuilder()
            .setName('stats')
            .setDescription('Shows your stats'),
        
        async execute(interaction) {
            await interaction.deferReply();

            // prendo id
            const userId = interaction.user.id;
            const guildId = interaction.guildId;
            // punti
            const points = await database.getScore(userId, guildId);
            // calcolo il badge in base ai punti
            const badge = database.getBadge(points);

            // calcolo il rank nella classifica (di questo server)
            const leaderboard = await database.getLeaderboard(guildId);
            const rank = leaderboard.findIndex(([id]) => id === userId) + 1;

            // streak
            const streak = await database.getStreak(userId, guildId);
            const maxStreak = await database.getMaxStreak(userId, guildId);
            // il record contro l'AI non deve far saltare le stats se Firestore fa i capricci
            const vsAi = await database.getVsAiRecord(userId, guildId).catch(err => {
                console.error('[stats] vs AI record:', err.message);
                return null;
            });

            // prossima soglia di tier: la prima nella lista che è ancora sopra i punti attuali
            const tierThresholds = [5, 10, 20, 50, 100];
            const nextTier = tierThresholds.find(t => points < t) ?? Infinity;
            const pointsToNext = Number.isFinite(nextTier) ? nextTier - points : 0;

            interaction.editReply({
                components: [buildStatsCard({
                    userId,
                    avatarURL: interaction.user.displayAvatarURL(),
                    points,
                    badge,
                    rank,
                    total: leaderboard.length,
                    streak,
                    maxStreak,
                    nextTier,
                    pointsToNext,
                    vsAi,
                })],
                flags: MessageFlags.IsComponentsV2,
            });
        }

    },
    {
        /**
         * Comando Streak
         * Mostra la streak di un utente + record personale 
         */
        data: new SlashCommandBuilder()
            .setName('streak')
            .setDescription('Shows your actual streak and your record'),
        
        async execute(interaction) {
            await interaction.deferReply();

            // prendo id
            const userId = interaction.user.id;
            const guildId = interaction.guildId;
            // streak
            const streak = await database.getStreak(userId, guildId);
            const maxStreak = await database.getMaxStreak(userId, guildId);

            interaction.editReply({
                components: [buildStreakCard({ userId, streak, maxStreak })],
                flags: MessageFlags.IsComponentsV2,
            });
        }

    },

    {
        /**
         * Comando Replay
         * Riascolta la clip del round, una volta per round. Ephemeral apposta: in chat
         * restano solo le risposte, non i "replaying".
         */
        data: new SlashCommandBuilder()
            .setName('replay')
            .setDescription('Plays the current clip again (once per round)'),

        async execute(interaction) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            try {
                const error = await GameManager.replay(interaction.guildId);
                await interaction.editReply(error ?? '🔁 Replaying the clip.');
            } catch (err) {
                console.error('[replay]', err);
                await interaction.editReply('Replay failed.');
            }
        }
    },

    {
        /**
         * Comando Card
         * Link alla card del giocatore sul sito (id casuale, raggiungibile solo dal link)
         */
        data: new SlashCommandBuilder()
            .setName('card')
            .setDescription('Get the link to your player card'),

        async execute(interaction) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const cardId = await database.getCardId(interaction.user.id, interaction.guildId);
            if (!cardId) return interaction.editReply('No card yet: score your first point in a game!');
            await interaction.editReply(
                `Your card: ${PUBLIC_URL}/c/${cardId}\n` +
                'Paste it in a channel to show it off. Only people with the link can open it.'
            );
        }
    },

    {
        /**
         * Comando Daily
         * Sfida del giorno: 5 brani uguali per tutti i server, una partita al giorno
         */
        data: new SlashCommandBuilder()
            .setName('daily')
            .setDescription("Plays today's challenge: 5 songs, same for every server"),

        async execute(interaction) {
            // il canale vocale si controlla PRIMA di prenotare: altrimenti chi lancia il
            // comando fuori dal vocale (o dove il bot non puo' parlare) brucerebbe la
            // daily di oggi per tutto il server
            const { problem } = GameManager.checkVoice(interaction);
            if (problem) return interaction.reply({ content: problem, flags: MessageFlags.Ephemeral });

            await interaction.deferReply();
            if (GameManager.isGameActive(interaction.guildId)) {
                return interaction.editReply('A game is already running here! Use `/quiz_stop` first.');
            }

            const date = daily.today();
            let claimed = false;
            try {
                if (!(await daily.claimDailyPlay(date, 'discord', interaction.guildId))) {
                    return interaction.editReply(
                        `Today's challenge was already played here. See how everyone did: ${SITE_URL}/daily`
                    );
                }
                claimed = true;
                const tracks = await daily.getDailyTracks(date);
                const started = await GameManager.startGame(interaction, { daily: { date, tracks } });
                if (!started) await daily.releaseDailyPlay(date, 'discord', interaction.guildId);
            } catch (error) {
                console.error('[daily]', error);
                if (claimed) await daily.releaseDailyPlay(date, 'discord', interaction.guildId).catch(() => {});
                // il primo che chiede la daily del giorno la crea da Spotify
                await interaction.editReply(isRateLimit(error) ? loadErrorMessage(error) : "Couldn't start today's challenge.");
            }
        }
    },
];

// tutti i comandi del quiz lavorano su un server (canale vocale, classifiche per
// server): nei DM non devono neanche comparire
for (const command of commands) command.data.setContexts(InteractionContextType.Guild);

module.exports = commands;
