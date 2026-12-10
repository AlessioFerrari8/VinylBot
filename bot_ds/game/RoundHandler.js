const database = require('../db/firestore');
const daily = require('../db/daily');
const { HINT_SCHEDULE_MS, buildHints, revealLabel, isCorrectAnswer } = require('./questions');
const AiOpponent = require('./AiOpponent');

const ROUND_MS = 30000;

/** @type {Map<string, Object>} guildId -> round attivo */
const activeRounds = new Map();

/**
 * Prende il round: chi ci riesce lo chiude e porta la partita al round dopo, chi arriva
 * dopo trova roundEnded gia' true. Tutto sincrono dal controllo al settaggio, quindi
 * due risposte giuste quasi insieme non vincono entrambe. Lo stesso lock vale per
 * risposte, AI, tempo scaduto e /quiz_skip.
 * @param {string} reason - motivo di stop del collector: 'correct', 'ai', 'skipped',
 *   'time' (allora il collector e' gia' fermo e stop() non fa niente)
 * @returns {boolean} false se il round era gia' chiuso
 */
function claimRound(round, reason) {
    if (round.roundEnded) return false;
    round.roundEnded = true;
    round.hintTimeouts.forEach(clearTimeout);
    round.collector.stop(reason);
    return true;
}

/**
 * /quiz_skip prende il round in corso come una risposta giusta. Prima guardava solo
 * gameState.advancing, che resta false mentre si annuncia chi ha indovinato: uno skip
 * in quel momento faceva avanzare la partita due volte e il round dopo spariva.
 * @returns {boolean} false se non c'e' un round aperto (indovinato, scaduto, saltato)
 */
function claimSkip(guildId) {
    const round = activeRounds.get(guildId);
    return Boolean(round) && claimRound(round, 'skipped');
}

function reveal(question) {
    return question.mode === 'song'
        ? `**${question.title}** by *${question.artist}*`
        : `**${question.answer}** (${question.title} by *${question.artist}*)`;
}

/** Un messaggio in chat che non arriva (permessi tolti, rete) non deve fermare la partita. */
async function safeSend(channel, message) {
    try {
        await channel.send(message);
    } catch (err) {
        console.error('[RoundHandler] send failed:', err.message);
    }
}

/**
 * Esito del round nella partita in corso: punti, streak della partita, storico. Le
 * streak di chi ha partecipato e non ha vinto si azzerano anche su Firestore.
 * Le scritture sono fire-and-forget: un Firestore lento o giu' non deve bloccare il
 * passaggio al round successivo.
 * @param {string|null} winnerId - utente che ha indovinato, 'ai' o null (tempo scaduto)
 */
function settleRound(guildId, gameState, winnerId) {
    const last = gameState.history[gameState.history.length - 1];
    if (last) last.winner = winnerId;

    for (const [id] of gameState.streaks) {
        if (id !== winnerId) gameState.streaks.set(id, 0);
    }
    if (winnerId && winnerId !== 'ai') {
        gameState.scores.set(winnerId, (gameState.scores.get(winnerId) ?? 0) + 1);
        const streak = (gameState.streaks.get(winnerId) ?? 0) + 1;
        gameState.streaks.set(winnerId, streak);
        gameState.bestStreaks.set(winnerId, Math.max(streak, gameState.bestStreaks.get(winnerId) ?? 0));
    }

    const losers = [...gameState.participants].filter(id => id !== winnerId);
    if (losers.length) {
        database.resetStreaks(losers, guildId, { vsAi: Boolean(gameState.opponent) })
            .catch(err => console.error('[RoundHandler] resetStreaks failed:', err.message));
    }
}

/** Passa al round dopo; chiamata nei finally, quindi non deve mai lanciare. */
function advance(guildId, gameManager) {
    return gameManager.nextRound(guildId)
        .catch(err => console.error('[RoundHandler] nextRound failed:', err));
}

/**
 * Avvia un nuovo round: 30 secondi per rispondere in chat, con hint progressivi.
 * @param {Object} gameManager - per controllare le risposte e passare al round dopo
 * @param {Object} gameState - con textChannel, il canale in cui e' partita la partita
 */
function startRound(gameManager, gameState) {
    const guildId = gameState.guild.id;
    // il canale della partita, non quello dell'ultimo comando: uno /quiz_skip da un
    // altro canale spostava li' i round dopo, e le risposte nel canale giusto non contavano
    const channel = gameState.textChannel;
    stopRound(guildId);

    const collector = channel.createMessageCollector({ time: ROUND_MS });
    const round = { collector, roundEnded: false, hintTimeouts: [] };
    activeRounds.set(guildId, round);

    // calcolati una volta sola: ricalcolarli rimescolerebbe le lettere gia' viste
    const question = gameState.currentSong;
    const hints = buildHints(question);

    hints.forEach((hint, index) => {
        round.hintTimeouts.push(setTimeout(() => {
            if (round.roundEnded) return;
            channel.send(`💡 **Hint ${index + 1}/${hints.length}:** ${hint}`)
                .catch(err => console.error('[RoundHandler] hint send failed:', err.message));

            if (gameState.opponent) {
                AiOpponent.play({ gameState, question, hint, hintIndex: index })
                    .then(guess => onAiGuess(gameManager, gameState, round, question, guess))
                    .catch(err => console.warn('[AI] guess failed:', err.message));
            }
        }, HINT_SCHEDULE_MS[index]));
    });

    collector.on('collect', async message => {
        if (message.author.bot) return;
        const userId = message.author.id;
        // chi scrive anche solo una volta partecipa: la sua streak si azzera se vince un altro
        gameState.participants.add(userId);
        if (round.roundEnded) return;

        // controllo sincrono, nessun await prima del lock
        if (!gameManager.isCorrectGuess(userId, message.content, guildId)) return;
        if (!claimRound(round, 'correct')) return;

        try {
            const name = message.member?.displayName ?? message.author.globalName ?? message.author.username;
            gameState.humanScore += 1;
            settleRound(guildId, gameState, userId);

            database.addPoint(userId, guildId, {
                name, serverName: gameState.serverName, vsAi: Boolean(gameState.opponent),
            }).catch(err => console.error('[RoundHandler] addPoint failed:', err.message));
            if (gameState.daily) {
                daily.addDailyPoint(gameState.daily, 'discord', userId, name)
                    .catch(err => console.error('[RoundHandler] addDailyPoint failed:', err.message));
            }

            await safeSend(channel, {
                content: `The ${revealLabel(question)} was guessed by <@${userId}> — ${reveal(question)}`,
                allowedMentions: { users: [userId] },
            });
        } catch (err) {
            console.error('[RoundHandler] correct-answer flow failed:', err);
        } finally {
            await advance(guildId, gameManager);
        }
    });

    collector.on('end', async (collected, reason) => {
        round.hintTimeouts.forEach(clearTimeout);
        if (activeRounds.get(guildId) === round) activeRounds.delete(guildId);
        // 'correct', 'ai', 'skipped': il round l'ha gia' preso chi va avanti; 'stopped':
        // partita finita. Il tempo scaduto passa dallo stesso lock degli altri.
        if (reason !== 'time' || !claimRound(round, reason)) return;

        // async dentro un listener: senza finally un errore qui salta il nextRound e
        // la partita resta appesa col bot nel canale vocale
        try {
            settleRound(guildId, gameState, null);
            await safeSend(channel, `Time's up! The ${revealLabel(question)} was ${reveal(question)}`);
        } catch (err) {
            console.error('[RoundHandler] end-of-round flow failed:', err);
        } finally {
            await advance(guildId, gameManager);
        }
    });
}

/** L'AI ha una risposta pronta: la scrive in chat e, se e' giusta e arriva prima, vince. */
async function onAiGuess(gameManager, gameState, round, question, guess) {
    if (!guess || round.roundEnded) return;
    await safeSend(gameState.textChannel, {
        content: `🤖 ${guess}`,
        allowedMentions: { parse: [] }, // testo generato: niente @everyone o ping
    });
    if (!isCorrectAnswer(guess, question)) return;
    if (!claimRound(round, 'ai')) return;

    try {
        gameState.aiScore += 1;
        settleRound(gameState.guild.id, gameState, 'ai');
        await safeSend(gameState.textChannel, `🤖 The AI got it — ${reveal(question)}`);
    } finally {
        await advance(gameState.guild.id, gameManager);
    }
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

module.exports = { startRound, stopRound, claimSkip, safeSend };
