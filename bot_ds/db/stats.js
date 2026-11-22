/**
 * Letture read-only per il sito: classifiche, pagina server, card giocatore.
 * Espone solo nome, punti e badge: mai userId, mai orari di gioco.
 *
 * Le query usano solo indici che Firestore crea da solo (un campo) o che esistevano
 * gia' per /leaderboard (guildId/teamId + points): i filtri per piattaforma e server
 * sugli eventi si fanno in memoria. Con i volumi del bot costa meno di un indice
 * composto da ricordarsi di creare a mano in console.
 */

require('./firestore'); // inizializza firebase-admin
const admin = require('firebase-admin');
const { getBadge } = require('./firestore');

const db = admin.firestore();

const PLATFORMS = {
    discord: { collection: 'scores', scopeField: 'guildId' },
    slack: { collection: 'slack_scores', scopeField: 'teamId' },
};
const PERIOD_DAYS = { week: 7, month: 30 };
const LIMIT = 50;
const CACHE_MS = 60_000;
const CACHE_MAX = 500;

const cache = new Map();

async function cached(key, load) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    const data = await load();
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), data });
    return data;
}

function toRows(totals) {
    return [...totals.values()]
        .filter(row => row.points > 0)
        .sort((a, b) => b.points - a.points)
        .slice(0, LIMIT)
        .map((row, i) => ({ rank: i + 1, name: row.name || 'Player', points: row.points, badge: getBadge(row.points) }));
}

/** Somma per utente: su "tutti i server" lo stesso utente ha un documento per server. */
function addTo(totals, userId, name, points) {
    const row = totals.get(userId) ?? { name, points: 0 };
    row.points += points;
    if (name) row.name = name;
    totals.set(userId, row);
}

/**
 * @param {'discord'|'slack'} platform
 * @param {'all'|'month'|'week'} period
 * @param {string} [scopeId] - guildId/teamId per la classifica di un server
 */
async function leaderboard(platform, period, scopeId) {
    const { collection, scopeField } = PLATFORMS[platform];
    return cached(`lb:${platform}:${period}:${scopeId ?? '*'}`, async () => {
        const totals = new Map();

        if (period === 'all') {
            let query = db.collection(collection);
            if (scopeId) query = query.where(scopeField, '==', scopeId).orderBy('points', 'desc').limit(LIMIT);
            const snap = await query.get();
            snap.forEach(doc => {
                const d = doc.data();
                addTo(totals, d.userId, d.name, d.points || 0);
            });
        } else {
            const since = new Date(Date.now() - PERIOD_DAYS[period] * 86_400_000);
            const snap = await db.collection('guesses').where('at', '>=', since).get();
            snap.forEach(doc => {
                const d = doc.data();
                if (d.platform !== platform || (scopeId && d.scopeId !== scopeId)) return;
                addTo(totals, d.userId, d.name, 1);
            });
        }
        return toRows(totals);
    });
}

async function serverName(platform, scopeId) {
    const { collection, scopeField } = PLATFORMS[platform];
    return cached(`srv:${platform}:${scopeId}`, async () => {
        const snap = await db.collection(collection).where(scopeField, '==', scopeId).get();
        const named = snap.docs.map(doc => doc.data().serverName).find(Boolean);
        return named ?? null;
    });
}

/** Card di un giocatore dal suo id casuale. null se non esiste. */
async function card(cardId) {
    return cached(`card:${cardId}`, async () => {
        for (const [platform, { collection, scopeField }] of Object.entries(PLATFORMS)) {
            const snap = await db.collection(collection).where('cardId', '==', cardId).limit(1).get();
            if (snap.empty) continue;

            const d = snap.docs[0].data();
            const points = d.points || 0;
            const scopeId = d[scopeField];
            const scope = scopeId
                ? await db.collection(collection).where(scopeField, '==', scopeId).get()
                : await db.collection(collection).get();
            const above = scope.docs.filter(doc => (doc.data().points || 0) > points).length;

            return {
                platform,
                name: d.name || 'Player',
                serverName: d.serverName ?? null,
                points,
                badge: getBadge(points),
                streak: d.streak || 0,
                maxStreak: d.maxStreak || 0,
                rank: above + 1,
                serverPath: scopeId ? `/s/${platform}/${scopeId}` : null,
            };
        }
        return null;
    });
}

module.exports = { PLATFORMS, leaderboard, serverName, card };
