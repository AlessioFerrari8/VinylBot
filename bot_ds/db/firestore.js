// db/firestore.js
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


if (!admin.apps.length) { // Controllo per evitare doppie inizializzazioni
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}

const db = admin.firestore();
const scoresCollection = db.collection('scores');


/**
 * Metodo che ritorna l'id del documento combinando server e utente
 */
function scoreDocId(guildId, userId) {
    return `${guildId}_${userId}`
}

const scoresVsAiCollection = db.collection('scores_vs_ai');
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
 * Aggiunge un punto. Contro l'AI i punti vanno in una collection a parte, per non
 * mescolare le classifiche tra umani.
 * @param {Object} profile - { name, serverName, vsAi } (nome e server servono al sito)
 */
async function addPoint(userId, guildId, { name, serverName, vsAi = false } = {}) {
    const collection = vsAi ? scoresVsAiCollection : scoresCollection;
    const userRef = collection.doc(scoreDocId(guildId, userId));
    const profile = { ...(name && { name }), ...(serverName && { serverName }) };

    await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(userRef);

        if (!doc.exists) {
            transaction.set(userRef, {
                userId, guildId, points: 1, streak: 1, maxStreak: 1, cardId: newCardId(), ...profile,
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
                platform: 'discord', scopeId: guildId, userId, name: name ?? null,
                at: admin.firestore.FieldValue.serverTimestamp(),
            });
        }
    });
}

/**
 * Completa i documenti scritti prima che salvassimo nome, server e cardId: senza,
 * sul sito comparirebbero come "Player". Gira all'avvio, tocca solo chi non ha nome.
 * @param {(guildId: string, userId: string) => Promise<{name?: string, serverName?: string}>} resolve
 */
async function backfillProfiles(resolve) {
    const snap = await scoresCollection.get();
    let updated = 0;
    for (const doc of snap.docs) {
        const d = doc.data();
        // i documenti di prima delle classifiche per server non hanno guildId
        if (!d.guildId || (d.name && d.cardId)) continue;
        try {
            const profile = await resolve(d.guildId, d.userId);
            const fields = {
                ...(profile.name && !d.name && { name: profile.name }),
                ...(profile.serverName && !d.serverName && { serverName: profile.serverName }),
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
}

/** Id della card di un giocatore, per il comando /card. */
async function getCardId(userId, guildId) {
    const doc = await scoresCollection.doc(scoreDocId(guildId, userId)).get();
    return doc.exists ? doc.data().cardId ?? null : null;
}


/**
 * Recupera il punteggio di un utente in un server
 */
async function getScore(userId, guildId) {
    const doc = await scoresCollection.doc(scoreDocId(guildId, userId)).get();
    return doc.exists ? (doc.data().points || 0) : 0;
}

/**
 * Recupera la leaderboard di un singolo server, ordinata per punti
 */
async function getLeaderboard(guildId) {
    const snapshot = await scoresCollection
        .where('guildId', '==', guildId)
        .orderBy('points', 'desc')
        .get();
    const leaderboard = [];
    snapshot.forEach(doc => {
        leaderboard.push([doc.data().userId, doc.data().points || 0]);
    });
    return leaderboard;
}

/**
 * Recupera la leaderboard globale: somma i punti per utente su tutti i server
 */
async function getGlobalLeaderboard() {
    const snapshot = await scoresCollection.get();
    const totals = new Map();
    snapshot.forEach(doc => {
        const { userId, guildId, points } = doc.data();
        // documenti di prima delle classifiche per server (id = userId, solo punti):
        // sommati sotto `undefined` erano una riga fantasma in cima
        if (!userId || !guildId) return;
        totals.set(userId, (totals.get(userId) || 0) + (points || 0));
    });
    return [...totals.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Azzera tutti i punteggi
 */
async function resetScores() {
    const snapshot = await scoresCollection.get();
    const batch = db.batch();
    snapshot.forEach(doc => {
        batch.delete(doc.ref);
    });
    await batch.commit();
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
 * Recupera lo streak di un utente in un server
 */
async function getStreak(userId, guildId) {
    const doc = await scoresCollection.doc(scoreDocId(guildId, userId)).get();
    return doc.exists ? (doc.data().streak || 0) : 0;
}

/**
 * Recupera il max streak di un utente in un server
 */
async function getMaxStreak(userId, guildId) {
    const doc = await scoresCollection.doc(scoreDocId(guildId, userId)).get();
    return doc.exists ? (doc.data().maxStreak || 0) : 0;
}

/**
 * Azzera lo streak di un utente. Chi non ha mai fatto un punto non ha un documento:
 * update() lancerebbe NOT_FOUND e interromperebbe il giro di fine round.
 */
async function resetStreak(userId, guildId, { vsAi = false } = {}) {
    const collection = vsAi ? scoresVsAiCollection : scoresCollection;
    try {
        await collection.doc(scoreDocId(guildId, userId)).update({ streak: 0 });
    } catch (err) {
        if (err.code !== 5) throw err; // 5 = NOT_FOUND
    }
}

/**
 * Azzera lo streak di piu' giocatori con una sola scrittura (fine round: tutti tranne
 * chi ha indovinato). Chi non ha un documento si salta: in un batch un update su un
 * documento mancante farebbe fallire l'intero commit con NOT_FOUND.
 * @param {string[]} userIds
 */
async function resetStreaks(userIds, guildId, { vsAi = false } = {}) {
    if (!userIds.length) return;
    const collection = vsAi ? scoresVsAiCollection : scoresCollection;
    const refs = userIds.map(id => collection.doc(scoreDocId(guildId, id)));
    const docs = await db.getAll(...refs);

    const batch = db.batch();
    let pending = 0;
    for (const doc of docs) {
        if (!doc.exists || !doc.data().streak) continue; // gia' a zero: niente scrittura
        batch.update(doc.ref, { streak: 0 });
        pending += 1;
    }
    if (!pending) return;
    try {
        await batch.commit();
    } catch (err) {
        if (err.code !== 5) throw err; // 5 = NOT_FOUND: documento cancellato nel frattempo
    }
}

/**
 *
 * @param {*} userId
 * @param {*} data
 * @returns
 */
async function saveTokens(userId, data) {
    console.log(`[Firestore] Saving tokens for user ${userId}`);
    await db.collection('spotify_tokens').doc(userId).set(data);
}

/**
 * @param {*} userId 
 * @returns
 */
async function getTokens(userId) {
    const doc = await db.collection('spotify_tokens').doc(userId).get();
    if (doc.exists) {
        return doc.data(); // ritorno i token
    }
    return null;
}

/**
 * 
 * @param {*} userId 
 */
async function deleteTokens(userId) {
    await db.collection('spotify_tokens').doc(userId).delete();
}

/**
 * 
 * @param {*} userId 
 * @param {*} newAccessToken 
 * @param {*} expiresIn 
 */
async function updateAccessToken(userId, newAccessToken, expiresIn) {
    const expiresAt = Date.now() + (expiresIn * 1000);
    await db.collection('spotify_tokens').doc(userId).update({
        accessToken: newAccessToken,
        expiresAt: expiresAt
    });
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
 * difficolta' per ogni giocatore e una volta sola per il server. Una sola scrittura.
 * @param {string[]} userIds - chi ha giocato la partita
 * @param {'easy'|'medium'|'hard'} difficulty
 * @param {'wins'|'losses'|'draws'} outcome - dal punto di vista degli umani
 */
async function recordVsAi(userIds, guildId, difficulty, outcome) {
    if (!userIds.length || !AI_DIFFICULTIES.includes(difficulty) || !AI_OUTCOMES.includes(outcome)) return;
    const inc = admin.firestore.FieldValue.increment(1);
    const record = { [difficulty]: { [outcome]: inc } };

    const batch = db.batch();
    for (const userId of userIds) {
        batch.set(scoresVsAiCollection.doc(scoreDocId(guildId, userId)), { userId, guildId, record }, { merge: true });
    }
    batch.set(vsAiRecordsCollection.doc(`discord_${guildId}`),
        { platform: 'discord', scopeId: guildId, record }, { merge: true });
    await batch.commit();
}

/** Record contro l'AI di un giocatore, per le stats. null se non ha mai giocato contro l'AI. */
async function getVsAiRecord(userId, guildId) {
    const doc = await scoresVsAiCollection.doc(scoreDocId(guildId, userId)).get();
    return doc.exists ? normalizeRecord(doc.data().record) : null;
}

module.exports = {
    addPoint,
    recordVsAi,
    getVsAiRecord,
    normalizeRecord,
    getCardId,
    backfillProfiles,
    getScore,
    getLeaderboard,
    getGlobalLeaderboard,
    resetScores,
    getBadge,
    getStreak,
    getMaxStreak,
    resetStreak,
    resetStreaks,
    saveTokens,
    getTokens,
    deleteTokens,
    updateAccessToken,
};