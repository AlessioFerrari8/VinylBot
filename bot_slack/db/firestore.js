// db/firestore.js
// Stesso progetto Firebase del bot Discord: i doc id sono namespaced per workspace/utente
// (teamId Slack vs guildId Discord non collidono mai), quindi condividere la collection è sicuro.
const crypto = require('crypto');
const admin = require('firebase-admin');

// FIREBASE_CREDENTIALS (JSON compatto su una riga) in deploy: il file non entra
// nell'immagine Docker. In locale basta il file JSON nella cartella del bot.
const CREDENTIALS_FILE = '../vinylbot-55b21-firebase-adminsdk-fbsvc-3742d0f090.json';
let serviceAccount;
if (process.env.FIREBASE_CREDENTIALS) {
    try {
        serviceAccount = JSON.parse(process.env.FIREBASE_CREDENTIALS);
    } catch {
        // niente e.message: il messaggio di JSON.parse riporta un pezzo della chiave privata
        throw new Error('FIREBASE_CREDENTIALS is not valid JSON: put the compact JSON on one line');
    }
} else {
    try {
        serviceAccount = require(CREDENTIALS_FILE);
    } catch {
        throw new Error('Firebase credentials missing: set FIREBASE_CREDENTIALS or add the service account JSON next to package.json');
    }
}


if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}

const db = admin.firestore();
const scoresCollection = db.collection('slack_scores');

/**
 * Id documento combinando workspace (teamId) e utente
 */
function scoreDocId(teamId, userId) {
    return `${teamId}_${userId}`;
}

const scoresVsAiCollection = db.collection('slack_scores_vs_ai');
const guessesCollection = db.collection('guesses');
// record di un server/workspace contro l'AI: una partita conta una volta sola, mentre
// nei documenti dei giocatori conta una volta per ognuno
const vsAiRecordsCollection = db.collection('vs_ai_records');

const AI_DIFFICULTIES = ['easy', 'medium', 'hard'];
const AI_OUTCOMES = ['wins', 'losses', 'draws'];

/** Id casuale per il link della card: 12 byte -> 16 caratteri, non indovinabile. */
function newCardId() {
    return crypto.randomBytes(12).toString('base64url');
}

/**
 * Aggiunge un punto (transazione atomica). Contro l'AI i punti vanno in una
 * collection a parte, per non mescolare le classifiche tra umani.
 * @param {Object} profile - { name, serverName, vsAi } (nome e workspace servono al sito)
 */
async function addPoint(userId, teamId, { name, serverName, vsAi = false } = {}) {
    const collection = vsAi ? scoresVsAiCollection : scoresCollection;
    const userRef = collection.doc(scoreDocId(teamId, userId));
    const profile = { ...(name && { name }), ...(serverName && { serverName }) };

    await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(userRef);

        if (!doc.exists) {
            transaction.set(userRef, {
                userId, teamId, points: 1, streak: 1, maxStreak: 1, cardId: newCardId(), ...profile,
            });
        } else {
            const data = doc.data();
            const newStreak = (data.streak || 0) + 1;
            transaction.update(userRef, {
                points: (data.points || 0) + 1,
                streak: newStreak,
                maxStreak: Math.max(newStreak, data.maxStreak || 0),
                ...profile,
                ...(!data.cardId && { cardId: newCardId() }),
            });
        }

        // un evento per punto: le classifiche settimanali/mensili si calcolano da qui
        if (!vsAi) {
            transaction.set(guessesCollection.doc(), {
                platform: 'slack', scopeId: teamId, userId, name: name ?? null,
                at: admin.firestore.FieldValue.serverTimestamp(),
            });
        }
    });
}

/**
 * Completa i documenti a cui mancano nome, workspace o cardId (scritti prima che li
 * salvassimo, o mentre users.info/team.info fallivano): senza, sul sito comparirebbero
 * come "Player" e /vinylbot-card non avrebbe un link. Gira all'avvio, come in bot_ds.
 * @param {Object} lookup - { userName(userId), teamName(teamId) } (names.backfillLookup):
 *   il nome o null se Slack non lo da'; chiamati solo per i campi che mancano
 * @returns {Promise<number>} documenti aggiornati
 */
async function backfillProfiles({ userName, teamName }) {
    const snap = await scoresCollection.get();
    let updated = 0;
    for (const doc of snap.docs) {
        const d = doc.data();
        // senza punti e' il documento di resetStreak di chi ha solo sbagliato: non compare
        // nelle classifiche, inutile chiedere a Slack il suo nome
        if (!d.points || !d.userId || !d.teamId || (d.name && d.serverName && d.cardId)) continue;
        try {
            const name = d.name ? null : await userName(d.userId);
            const serverName = d.serverName ? null : await teamName(d.teamId);
            const fields = {
                ...(name && { name }),
                ...(serverName && { serverName }),
                ...(!d.cardId && { cardId: newCardId() }),
            };
            if (!Object.keys(fields).length) continue;
            await doc.ref.update(fields);
            updated += 1;
        } catch (err) {
            console.warn(`[Firestore] backfill ${doc.id} skipped:`, err.message);
        }
    }
    if (updated) console.log(`[Firestore] backfill: ${updated} profiles completed`);
    return updated;
}

/** Id della card di un giocatore, per /vinylbot-card. */
async function getCardId(userId, teamId) {
    const doc = await scoresCollection.doc(scoreDocId(teamId, userId)).get();
    return doc.exists ? doc.data().cardId ?? null : null;
}

/**
 * Recupera il punteggio di un utente in un workspace
 */
async function getScore(userId, teamId) {
    const doc = await scoresCollection.doc(scoreDocId(teamId, userId)).get();
    return doc.exists ? (doc.data().points || 0) : 0;
}

/**
 * Recupera la leaderboard di un singolo workspace, ordinata per punti
 * @returns {Promise<Array<[string, number, string|null]>>} [userId, punti, nome salvato]
 */
async function getLeaderboard(teamId) {
    const snapshot = await scoresCollection
        .where('teamId', '==', teamId)
        .orderBy('points', 'desc')
        .get();
    const leaderboard = [];
    snapshot.forEach(doc => {
        const data = doc.data();
        leaderboard.push([data.userId, data.points || 0, data.name ?? null]);
    });
    return leaderboard;
}

/**
 * Recupera la leaderboard globale: somma i punti per utente su tutti i workspace
 * @returns {Promise<Array<[string, number, string|null]>>} come getLeaderboard
 */
async function getGlobalLeaderboard() {
    const snapshot = await scoresCollection.get();
    const totals = new Map();
    snapshot.forEach(doc => {
        const { userId, teamId, points, name } = doc.data();
        // chi ha solo sbagliato ha un documento senza punti (resetStreak): senza questo
        // filtro finiva in classifica come "Player — 0 pts"
        if (!userId || !teamId || !points) return;
        const entry = totals.get(userId) ?? [userId, 0, null];
        entry[1] += points || 0;
        entry[2] = entry[2] ?? name ?? null;
        totals.set(userId, entry);
    });
    return [...totals.values()].sort((a, b) => b[1] - a[1]);
}

/**
 * Get badge based on points
 */
function getBadge(points) {
    if (points < 5) return { emoji: '🌑', name: 'Novice', tier: 1 };
    if (points < 10) return { emoji: '💿', name: 'Scout', tier: 2 };
    if (points < 20) return { emoji: '📀', name: 'Guitarist', tier: 3 };
    if (points < 50) return { emoji: '🔥', name: 'Maestro', tier: 4 };
    if (points < 100) return { emoji: '💎', name: 'Legend', tier: 5 };
    return { emoji: '🏆', name: 'Immortal', tier: 6 };
}

/**
 * Recupera lo streak di un utente in un workspace
 */
async function getStreak(userId, teamId) {
    const doc = await scoresCollection.doc(scoreDocId(teamId, userId)).get();
    return doc.exists ? (doc.data().streak || 0) : 0;
}

/**
 * Recupera il max streak di un utente in un workspace
 */
async function getMaxStreak(userId, teamId) {
    const doc = await scoresCollection.doc(scoreDocId(teamId, userId)).get();
    return doc.exists ? (doc.data().maxStreak || 0) : 0;
}

/**
 * Azzera lo streak di un utente in un workspace
 */
async function resetStreak(userId, teamId, { vsAi = false } = {}) {
    // set+merge invece di update: un utente che sbaglia la primissima risposta
    // non ha ancora un documento, update() fallirebbe con NOT_FOUND
    const collection = vsAi ? scoresVsAiCollection : scoresCollection;
    await collection.doc(scoreDocId(teamId, userId)).set({ userId, teamId, streak: 0 }, { merge: true });
}

/**
 * Record contro l'AI letto da Firestore, sempre con tutti i campi a numero.
 * @returns {Object|null} { easy: {wins, losses, draws}, ... } solo per le difficolta'
 *   giocate, null se nessuna
 */
function normalizeRecord(record) {
    if (!record || typeof record !== 'object') return null;
    const out = {};
    for (const level of AI_DIFFICULTIES) {
        const r = record[level];
        if (!r) continue;
        const row = Object.fromEntries(AI_OUTCOMES.map(k => [k, Number(r[k]) || 0]));
        if (row.wins || row.losses || row.draws) out[level] = row;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * Esito di una partita contro l'AI: +1 a vittorie, sconfitte o pareggi della
 * difficolta' per ogni giocatore e una volta sola per il workspace. Una sola scrittura.
 * @param {string[]} userIds - chi ha giocato la partita
 * @param {'easy'|'medium'|'hard'} difficulty
 * @param {'wins'|'losses'|'draws'} outcome - dal punto di vista degli umani
 */
async function recordVsAi(userIds, teamId, difficulty, outcome) {
    if (!userIds.length || !AI_DIFFICULTIES.includes(difficulty) || !AI_OUTCOMES.includes(outcome)) return;
    const inc = admin.firestore.FieldValue.increment(1);
    const record = { [difficulty]: { [outcome]: inc } };

    const batch = db.batch();
    for (const userId of userIds) {
        batch.set(scoresVsAiCollection.doc(scoreDocId(teamId, userId)), { userId, teamId, record }, { merge: true });
    }
    batch.set(vsAiRecordsCollection.doc(`slack_${teamId}`),
        { platform: 'slack', scopeId: teamId, record }, { merge: true });
    await batch.commit();
}

/** Record contro l'AI di un giocatore, per le stats. null se non ha mai giocato contro l'AI. */
async function getVsAiRecord(userId, teamId) {
    const doc = await scoresVsAiCollection.doc(scoreDocId(teamId, userId)).get();
    return doc.exists ? normalizeRecord(doc.data().record) : null;
}

module.exports = {
    addPoint,
    recordVsAi,
    getVsAiRecord,
    normalizeRecord,
    backfillProfiles,
    getCardId,
    getScore,
    getLeaderboard,
    getGlobalLeaderboard,
    getBadge,
    getStreak,
    getMaxStreak,
    resetStreak,
};
