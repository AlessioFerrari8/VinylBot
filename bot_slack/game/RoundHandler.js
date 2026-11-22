/**
 * Modulo RoundHandler - Gestisce un round di indovinelli su Slack: niente message
 * collector nativo come in discord.js, quindi teniamo lo stato del round attivo per
 * canale e lo confrontiamo coi messaggi che arrivano dal listener globale in index.js.
 */

const database = require('../db/firestore');
const daily = require('../db/daily');
const { HINT_SCHEDULE_MS, buildHints, revealLabel, isCorrectAnswer } = require('./questions');
const AiOpponent = require('./AiOpponent');
const names = require('./names');

/** @type {Map<string, Object>} Round attivi per canale Slack */
const activeRounds = new Map();

const ROUND_MS = 30000;

/**
 * Chiude il round a favore di chi ha risposto. Tutto sincrono dal controllo al
 * settaggio di roundEnded: se due risposte giuste arrivano quasi insieme, la seconda
 * trova gia' true. Vale anche per l'AI, che passa da qui.
 * @returns {boolean} false se il round era gia' chiuso
 */
function claimRound(channelId, round) {
    if (round.roundEnded) return false;
    round.roundEnded = true;
    round.hintTimeouts.forEach(clearTimeout);
    clearTimeout(round.endTimeout);
    if (activeRounds.get(channelId) === round) activeRounds.delete(channelId);
    return true;
}

function reveal(question) {
    return question.mode === 'song'
        ? `*${question.title}* by _${question.artist}_`
        : `*${question.answer}* (${question.title} by _${question.artist}_)`;
}

/**
 * Avvia un nuovo round: 30 secondi per rispondere, con hint progressivi lungo il round.
 * @param {Object} params - { client, channelId, gameManager, gameState }
 */
function startRound({ client, channelId, gameManager, gameState }) {
    stopRound(channelId); // nel caso fosse rimasto un round precedente

    const round = {
        roundEnded: false,
        guessers: new Set(),
        hintTimeouts: [],
    };

    // Gli hint sono calcolati una volta sola a inizio round: ricalcolarli a ogni scadenza
    // rimescolerebbe le posizioni casuali e un hint potrebbe "ricoprire" lettere già viste.
    const question = gameState.currentSong;
    const hints = buildHints(question);

    hints.forEach((hint, index) => {
        round.hintTimeouts.push(setTimeout(() => {
            if (round.roundEnded) return;
            client.chat.postMessage({
                channel: channelId,
                text: `💡 *Hint ${index + 1}/${hints.length}:* ${hint}`,
            }).catch(err => console.error('[RoundHandler] hint postMessage failed:', err.message));

            if (gameState.opponent) {
                AiOpponent.play({ gameState, question, hint, hintIndex: index })
                    .then(guess => onAiGuess({ client, channelId, gameManager, gameState, round, question, guess }))
                    .catch(err => console.warn('[AI] guess failed:', err.message));
            }
        }, HINT_SCHEDULE_MS[index]));
    });

    // async dentro setTimeout: senza try/catch una singola await rigettata (Slack API
    // rate-limit, Firestore giù...) sarebbe una unhandled rejection che salta il
    // nextRound e lascia la partita appesa.
    round.endTimeout = setTimeout(async () => {
        try {
            if (round.roundEnded) return;
            round.roundEnded = true;
            round.hintTimeouts.forEach(clearTimeout);
            activeRounds.delete(channelId);

            for (const userId of round.guessers) {
                await database.resetStreak(userId, gameState.teamId, { vsAi: Boolean(gameState.opponent) });
            }

            await client.chat.postMessage({
                channel: channelId,
                text: `Time's up! The ${revealLabel(question)} was ${reveal(question)}`,
            });
            await gameManager.nextRound({ client, channelId });
        } catch (err) {
            console.error('[RoundHandler] endTimeout failed:', err);
        }
    }, ROUND_MS);

    activeRounds.set(channelId, round);
}

/** L'AI ha una risposta pronta: la scrive in chat e, se e' giusta e arriva prima, vince. */
async function onAiGuess({ client, channelId, gameManager, gameState, round, question, guess }) {
    if (!guess || round.roundEnded) return;
    // testo generato: "<!channel>" pingerebbe tutto il canale
    await client.chat.postMessage({ channel: channelId, text: `🤖 ${gameManager.escapeSlackText(guess)}` });
    if (!isCorrectAnswer(guess, question) || !claimRound(channelId, round)) return;

    gameState.aiScore += 1;
    await client.chat.postMessage({
        channel: channelId,
        text: `🤖 The AI got it — ${reveal(question)}`,
    });
    await gameManager.nextRound({ client, channelId });
}

/**
 * Ferma il round corrente sul canale, se presente.
 */
function stopRound(channelId) {
    const round = activeRounds.get(channelId);
    if (!round) return;
    round.roundEnded = true;
    round.hintTimeouts.forEach(clearTimeout);
    clearTimeout(round.endTimeout);
    activeRounds.delete(channelId);
}

/**
 * Processa un messaggio di chat come possibile risposta al round attivo sul canale.
 * Chiamato dal listener globale `app.message()` in index.js.
 * @param {Object} params - { client, gameManager, channelId, userId, text }
 */
async function handleMessage({ client, gameManager, channelId, userId, text }) {
    // Con l'evento message.channels arriva un messaggio da ogni canale pubblico del
    // workspace, non solo da quelli con un round attivo: questo controllo scarta la
    // stragrande maggioranza in un singolo lookup, senza loggare.
    const round = activeRounds.get(channelId);
    if (!round || round.roundEnded) return;

    round.guessers.add(userId);

    // controllo sincrono, nessun await prima del lock
    if (!gameManager.isCorrectGuess(text, channelId)) return;
    if (!claimRound(channelId, round)) return;

    try {
        const gameState = gameManager.getGameState(channelId);
        if (!gameState) return;
        const question = gameState.currentSong;
        const name = await names.userName(client, userId);
        await database.addPoint(userId, gameState.teamId, {
            name, serverName: await names.teamName(client), vsAi: Boolean(gameState.opponent),
        });
        if (gameState.daily) await daily.addDailyPoint(gameState.daily, 'slack', userId, name);
        gameState.humanScore += 1;

        await client.chat.postMessage({
            channel: channelId,
            text: `The ${revealLabel(question)} was guessed by <@${userId}> — ${reveal(question)}`,
        });
        await gameManager.nextRound({ client, channelId });
    } catch (err) {
        console.error('[RoundHandler] correct-answer flow failed:', err);
    }
}

module.exports = { startRound, stopRound, handleMessage };
