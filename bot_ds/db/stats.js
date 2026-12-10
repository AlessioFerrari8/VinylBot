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
const { getBadge, normalizeRecord } = require('./firestore');

const db = admin.firestore();

// prototipo nullo + freeze: PLATFORMS['constructor'] o ['__proto__'] non esistono,
// e nessun modulo puo' aggiungere piattaforme a runtime
const PLATFORMS = Object.freeze(Object.assign(Object.create(null), {
    discord: Object.freeze({ collection: 'scores', vsAiCollection: 'scores_vs_ai', scopeField: 'guildId' }),
    slack: Object.freeze({ collection: 'slack_scores', vsAiCollection: 'slack_scores_vs_ai', scopeField: 'teamId' }),
}));
const PERIOD_DAYS = { week: 7, month: 30 };
const LIMIT = 50;
// su "tutti i server" lo stesso utente ha un documento per server: leggo piu' righe
// del limite cosi' le somme per utente restano giuste anche per chi gioca in piu' server
const GLOBAL_DOCS = LIMIT * 4;
const CACHE_MS = 60_000;
const NEGATIVE_MS = 15_000;
const LRU_MAX = 500;
const NEGATIVE_MAX = 1000;

// classifiche globali: al massimo 2 piattaforme x 3 periodi, chiavi fisse, mai sfrattate
const globalCache = new Map();
// server e card: chiavi scelte da chi chiama l'API, quindi LRU a dimensione fissa
const lru = new Map();
// risultati vuoti (card inesistenti, server mai visti) a parte e per poco: chi prova id
// a caso non riempie la LRU e non butta fuori le card vere
const negatives = new Map();
// richieste gia' partite: chi arriva nel frattempo aspetta la stessa Promise
const inflight = new Map();

const isEmpty = data => data == null || (Array.isArray(data) && data.length === 0);

function remember(map, key, entry, max) {
    map.delete(key); // reinserire sposta in fondo: l'ordine della Map fa da LRU
    if (map.size >= max) map.delete(map.keys().next().value);
    map.set(key, entry);
}

/**
 * @param {string} key
 * @param {() => Promise<any>} load
 * @param {boolean} [global] - true solo per le classifiche globali
 */
function cached(key, load, global = false) {
    const now = Date.now();
    const store = global ? globalCache : lru;

    const hit = store.get(key);
    if (hit && now - hit.at < CACHE_MS) {
        if (!global) remember(lru, key, hit, LRU_MAX);
        return Promise.resolve(hit.data);
    }
    const miss = negatives.get(key);
    if (miss && now - miss.at < NEGATIVE_MS) return Promise.resolve(miss.data);

    const pending = inflight.get(key);
    if (pending) return pending;

    const promise = load()
        .then(data => {
            const entry = { at: Date.now(), data };
            if (isEmpty(data) && !global) {
                store.delete(key);
                remember(negatives, key, entry, NEGATIVE_MAX);
            } else {
                negatives.delete(key);
                if (global) globalCache.set(key, entry);
                else remember(lru, key, entry, LRU_MAX);
            }
            return data;
        })
        // gli errori non finiscono in cache: la prossima richiesta riprova
        .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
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
            // mai l'intera collection: solo i documenti con piu' punti
            const query = scopeId
                ? db.collection(collection).where(scopeField, '==', scopeId).orderBy('points', 'desc').limit(LIMIT)
                : db.collection(collection).orderBy('points', 'desc').limit(GLOBAL_DOCS);
            const snap = await query.get();
            snap.forEach(doc => {
                const d = doc.data();
                // documenti di prima delle classifiche per server (id = userId, solo punti):
                // senza userId finivano tutti sotto `undefined`, un "Player" fantasma in cima
                if (!d.userId || !d[scopeField]) return;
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
    }, !scopeId);
}

async function serverName(platform, scopeId) {
    const { collection, scopeField } = PLATFORMS[platform];
    return cached(`srv:${platform}:${scopeId}`, async () => {
        const snap = await db.collection(collection).where(scopeField, '==', scopeId).get();
        const named = snap.docs.map(doc => doc.data().serverName).find(Boolean);
        return named ?? null;
    });
}

/** Record contro l'AI di un documento punti: stesso id nella collection vs AI. */
async function playerVsAi(vsAiCollection, docId) {
    const doc = await db.collection(vsAiCollection).doc(docId).get();
    return doc.exists ? normalizeRecord(doc.data().record) : null;
}

/** Record del server/workspace contro l'AI per difficolta'. null se non ci ha mai giocato. */
async function serverVsAi(platform, scopeId) {
    return cached(`ai:${platform}:${scopeId}`, async () => {
        const doc = await db.collection('vs_ai_records').doc(`${platform}_${scopeId}`).get();
        return doc.exists ? normalizeRecord(doc.data().record) : null;
    });
}

/** Card di un giocatore dal suo id casuale. null se non esiste. */
async function card(cardId) {
    return cached(`card:${cardId}`, async () => {
        for (const [platform, { collection, vsAiCollection, scopeField }] of Object.entries(PLATFORMS)) {
            const snap = await db.collection(collection).where('cardId', '==', cardId).limit(1).get();
            if (snap.empty) continue;

            const d = snap.docs[0].data();
            const points = d.points || 0;
            const scopeId = d[scopeField];
            const scope = scopeId
                ? await db.collection(collection).where(scopeField, '==', scopeId).get()
                : await db.collection(collection).get();
            const above = scope.docs.filter(doc => (doc.data().points || 0) > points).length;
            const vsAi = await playerVsAi(vsAiCollection, snap.docs[0].id);

            return {
                platform,
                name: d.name || 'Player',
                serverName: d.serverName ?? null,
                points,
                badge: getBadge(points),
                streak: d.streak || 0,
                maxStreak: d.maxStreak || 0,
                rank: above + 1,
                vsAi,
                serverPath: scopeId ? `/s/${platform}/${scopeId}` : null,
            };
        }
        return null;
    });
}

module.exports = { PLATFORMS, leaderboard, serverName, serverVsAi, card };
