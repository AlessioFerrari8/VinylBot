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
 * Prende il round: chi ci riesce lo chiude e porta la partita al round dopo, chi arriva
 * dopo trova roundEnded gia' true. Tutto sincrono dal controllo al settaggio, quindi
 * due risposte giuste quasi insieme non vincono entrambe. Lo stesso lock vale per
 * risposte, AI, tempo scaduto e /vinylbot-quiz_skip.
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

/**
 * /vinylbot-quiz_skip prende il round in corso come una risposta giusta. Prima guardava
 * solo gameState.advancing, che resta false mentre si annuncia chi ha indovinato: uno
 * skip in quel momento faceva avanzare la partita due volte e il round dopo spariva.
 * @returns {boolean} false se non c'e' un round aperto (indovinato, scaduto, saltato)
 */
function claimSkip(channelId) {
    const round = activeRounds.get(channelId);
    return Boolean(round) && claimRound(channelId, round);
}

/**
 * Esito del round nella partita in corso: punti e streak di QUESTA partita, per il
 * riepilogo del Game Over. Solo memoria, niente Firestore.
 * @param {string|null} winnerId - utente che ha indovinato, null se nessun umano
 */
function settleRound(gameState, winnerId, name) {
    for (const id of gameState.streaks.keys()) {
        if (id !== winnerId) gameState.streaks.set(id, 0);
    }
    if (!winnerId) return;
    if (name) gameState.names.set(winnerId, name);
    gameState.scores.set(winnerId, (gameState.scores.get(winnerId) ?? 0) + 1);
    const streak = (gameState.streaks.get(winnerId) ?? 0) + 1;
    gameState.streaks.set(winnerId, streak);
    gameState.bestStreaks.set(winnerId, Math.max(streak, gameState.bestStreaks.get(winnerId) ?? 0));
}

/**
 * Hint in monospace: tutte le lettere hanno la stessa larghezza e si contano. Il
 * mrkdwn di Slack non conosce il backslash-escape che questions.js mette per Discord
 * ("\_"), quindi qui va tolto; dentro un `code` gli _ non diventano corsivo.
 */
function formatHint(hint) {
    return '`' + String(hint).replace(/\\_/g, '_').replace(/`/g, "'") + '`';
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
                text: `💡 *Hint ${index + 1}/${hints.length}:* ${formatHint(hint)}`,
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
            // tempo scaduto: stesso lock di risposte, AI e skip
            if (!claimRound(channelId, round)) return;

            settleRound(gameState, null);

            // Firestore giu' non deve impedire il passaggio al round dopo
            try {
                for (const userId of round.guessers) {
                    await database.resetStreak(userId, gameState.teamId, { vsAi: Boolean(gameState.opponent) });
                }
            } catch (err) {
                console.error('[RoundHandler] resetStreak failed:', err.message);
            }

            await client.chat.postMessage({
                channel: channelId,
                text: `Time's up! The ${revealLabel(question)} was ${reveal(question)}`,
            }).catch(err => console.error('[RoundHandler] postMessage failed:', err.data?.error || err.message));
        } catch (err) {
            console.error('[RoundHandler] endTimeout failed:', err);
        }
        await gameManager.nextRound({ client, channelId })
            .catch(err => console.error('[RoundHandler] nextRound failed:', err));
    }, ROUND_MS);

    activeRounds.set(channelId, round);
}

/** L'AI ha una risposta pronta: la scrive in chat e, se e' giusta e arriva prima, vince. */
async function onAiGuess({ client, channelId, gameManager, gameState, round, question, guess }) {
    if (!guess || round.roundEnded) return;
    // testo generato: "<!channel>" pingerebbe tutto il canale
    // se la risposta non arriva in chat l'AI non gioca questo hint (l'errore va al .catch)
    await client.chat.postMessage({ channel: channelId, text: `🤖 ${gameManager.escapeSlackText(guess)}` });
    if (!isCorrectAnswer(guess, question) || !claimRound(channelId, round)) return;

    // Round chiuso e timer fermati: da qui si deve arrivare a nextRound anche se Slack
    // non risponde. Prima un postMessage fallito lasciava la partita ferma per sempre.
    try {
        gameState.aiScore += 1;
        settleRound(gameState, null);
        await client.chat.postMessage({
            channel: channelId,
            text: `🤖 The AI got it — ${reveal(question)}`,
        }).catch(err => console.error('[RoundHandler] postMessage failed:', err.data?.error || err.message));
    } finally {
        await gameManager.nextRound({ client, channelId })
            .catch(err => console.error('[RoundHandler] nextRound failed:', err));
    }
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
    // chi scrive anche solo una volta ha giocato: conta nel record contro l'AI
    gameManager.getGameState(channelId)?.participants?.add(userId);

    // controllo sincrono, nessun await prima del lock
    if (!gameManager.isCorrectGuess(text, channelId)) return;
    if (!claimRound(channelId, round)) return;

    const gameState = gameManager.getGameState(channelId);
    if (!gameState) return;
    const question = gameState.currentSong;

    try {
        const name = await names.userName(client, userId);
        settleRound(gameState, userId, name);
        gameState.humanScore += 1;
        // Firestore giu' non deve bloccare la partita: il punto di questa partita c'e' gia'
        try {
            await database.addPoint(userId, gameState.teamId, {
                name, serverName: await names.teamName(client), vsAi: Boolean(gameState.opponent),
            });
            if (gameState.daily) await daily.addDailyPoint(gameState.daily, 'slack', userId, name);
        } catch (err) {
            console.error('[RoundHandler] addPoint failed:', err.message);
        }

        await client.chat.postMessage({
            channel: channelId,
            text: `The ${revealLabel(question)} was guessed by <@${userId}> — ${reveal(question)}`,
        });
    } catch (err) {
        console.error('[RoundHandler] correct-answer flow failed:', err);
    }
    await gameManager.nextRound({ client, channelId })
        .catch(err => console.error('[RoundHandler] nextRound failed:', err));
}

module.exports = { startRound, stopRound, claimSkip, handleMessage, formatHint };
