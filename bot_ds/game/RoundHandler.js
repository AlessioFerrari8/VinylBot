const database = require('../db/firestore');
const daily = require('../db/daily');
const { HINT_SCHEDULE_MS, buildHints, revealLabel, isCorrectAnswer } = require('./questions');
const AiOpponent = require('./AiOpponent');

const ROUND_MS = 30000;

/** @type {Map<string, Object>} guildId -> round attivo */
const activeRounds = new Map();

/**
 * Chiude il round a favore di chi ha risposto. Tutto sincrono dal controllo al
 * settaggio di roundEnded: se due risposte giuste arrivano quasi insieme, la seconda
 * trova gia' true. Vale anche per l'AI, che passa da qui.
 * @returns {boolean} false se il round era gia' chiuso
 */
function claimRound(round) {
    if (round.roundEnded) return false;
    round.roundEnded = true;
    round.hintTimeouts.forEach(clearTimeout);
    round.collector.stop('correct');
    return true;
}

function reveal(question) {
    return question.mode === 'song'
        ? `**${question.title}** by *${question.artist}*`
        : `**${question.answer}** (${question.title} by *${question.artist}*)`;
}

/**
 * Avvia un nuovo round: 30 secondi per rispondere in chat, con hint progressivi.
 * @param {Object} interaction - Oggetto interaction di Discord
 * @param {Object} gameManager - per controllare le risposte e passare al round dopo
 */
async function startRound(interaction, gameManager, gameState) {
    const guildId = interaction.guildId;
    stopRound(guildId);

    const collector = interaction.channel.createMessageCollector({ time: ROUND_MS });
    const round = { collector, roundEnded: false, hintTimeouts: [] };
    activeRounds.set(guildId, round);

    // calcolati una volta sola: ricalcolarli rimescolerebbe le lettere gia' viste
    const question = gameState.currentSong;
    const hints = buildHints(question);

    hints.forEach((hint, index) => {
        round.hintTimeouts.push(setTimeout(() => {
            if (round.roundEnded) return;
            interaction.channel.send(`💡 **Hint ${index + 1}/${hints.length}:** ${hint}`)
                .catch(err => console.error('[RoundHandler] hint send failed:', err.message));

            if (gameState.opponent) {
                AiOpponent.play({ gameState, question, hint, hintIndex: index })
                    .then(guess => onAiGuess(interaction, gameManager, gameState, round, question, guess))
                    .catch(err => console.warn('[AI] guess failed:', err.message));
            }
        }, HINT_SCHEDULE_MS[index]));
    });

    collector.on('collect', async message => {
        if (message.author.bot) return;
        if (round.roundEnded) return;

        // controllo sincrono, nessun await prima del lock
        if (!gameManager.isCorrectGuess(message.author.id, message.content, guildId)) return;
        if (!claimRound(round)) return;

        try {
            const userId = message.author.id;
            const name = message.member?.displayName ?? message.author.globalName ?? message.author.username;
            await database.addPoint(userId, guildId, {
                name, serverName: gameState.serverName, vsAi: Boolean(gameState.opponent),
            });
            if (gameState.daily) await daily.addDailyPoint(gameState.daily, 'discord', userId, name);
            gameState.humanScore += 1;

            await interaction.channel.send({
                content: `The ${revealLabel(question)} was guessed by <@${userId}> — ${reveal(question)}`,
                allowedMentions: { users: [userId] },
            });
            await gameManager.nextRound(interaction);
        } catch (err) {
            console.error('[RoundHandler] correct-answer flow failed:', err);
        }
    });

    collector.on('end', async (collected, reason) => {
        round.hintTimeouts.forEach(clearTimeout);
        if (activeRounds.get(guildId) === round) activeRounds.delete(guildId);
        if (reason !== 'time') return; // 'correct', 'stopped'

        // async dentro un listener: senza try/catch un errore qui salta il nextRound e
        // la partita resta appesa col bot nel canale vocale
        try {
            round.roundEnded = true;
            const losers = [...new Set(collected.filter(m => !m.author.bot).map(m => m.author.id))];
            for (const id of losers) {
                await database.resetStreak(id, guildId, { vsAi: Boolean(gameState.opponent) });
            }
            await interaction.channel.send(`Time's up! The ${revealLabel(question)} was ${reveal(question)}`);
            await gameManager.nextRound(interaction);
        } catch (err) {
            console.error('[RoundHandler] end-of-round flow failed:', err);
        }
    });
}

/** L'AI ha una risposta pronta: la scrive in chat e, se e' giusta e arriva prima, vince. */
async function onAiGuess(interaction, gameManager, gameState, round, question, guess) {
    if (!guess || round.roundEnded) return;
    await interaction.channel.send({
        content: `🤖 ${guess}`,
        allowedMentions: { parse: [] }, // testo generato: niente @everyone o ping
    });
    if (!isCorrectAnswer(guess, question)) return;
    if (!claimRound(round)) return;

    gameState.aiScore += 1;
    await interaction.channel.send(`🤖 The AI got it — ${reveal(question)}`);
    await gameManager.nextRound(interaction);
}

/**
 * Ferma il round corrente e libera il message collector
 */
function stopRound(guildId) {
    const round = activeRounds.get(guildId);
    if (!round) return;
    round.roundEnded = true;
    round.hintTimeouts.forEach(clearTimeout);
    activeRounds.delete(guildId);
    round.collector.stop('stopped');
}

module.exports = { startRound, stopRound };
