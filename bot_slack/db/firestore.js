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
        const { userId, points, name } = doc.data();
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

module.exports = {
    addPoint,
    getCardId,
    getScore,
    getLeaderboard,
    getGlobalLeaderboard,
    getBadge,
    getStreak,
    getMaxStreak,
    resetStreak,
};
