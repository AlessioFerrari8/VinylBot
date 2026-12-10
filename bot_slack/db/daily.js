/**
 * Sfida del giorno: stessi brani per tutti, una partita al giorno per server.
 * File identico in bot_ds e bot_slack: il primo bot che la chiede la crea.
 */

require('./firestore'); // inizializza firebase-admin prima di usare admin.firestore()
const admin = require('firebase-admin');
const { dedupeTracks, dropSeasonal, trackKey, loadPool } = require('../game/trackPool');

const db = admin.firestore();
const DAILY_ROUNDS = 5;

// Le playlist non sono leggibili con le credenziali client (403): i brani del giorno
// vengono dalla search per decennio, che restituisce prima i piu' ascoltati.
const DAILY_DECADES = [1960, 1970, 1980, 1990, 2000, 2010, 2020];

function today() {
    return new Date().toISOString().slice(0, 10); // UTC
}

/** PRNG deterministico dalla data: stesso giorno, stesso ordine. */
function seededRandom(seed) {
    let h = 1779033703 ^ seed.length;
    for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 3432918353);
    return () => {
        h = Math.imul(h ^ (h >>> 16), 2246822507);
        h = Math.imul(h ^ (h >>> 13), 3266489909);
        return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
}

/** Solo i campi che servono a giocare: il documento resta piccolo. */
function slim(track) {
    return {
        id: track.id ?? null, // per il link Spotify nel recap di fine partita
        name: track.name,
        // per la clip esatta: Deezer cerca il brano per ISRC (YouTubeSearch.findPreview)
        isrc: track.external_ids?.isrc ?? track.isrc ?? null,
        artists: track.artists.map(a => ({ id: a.id, name: a.name })),
        album: { release_date: track.album?.release_date ?? null },
    };
}

async function pickDailyTracks(date) {
    const random = seededRandom(date);
    const pools = new Map();
    const picked = [];
    const used = new Set();

    for (let i = 0; i < DAILY_ROUNDS; i++) {
        const decade = DAILY_DECADES[Math.floor(random() * DAILY_DECADES.length)];
        // loadPool: la stessa cache delle partite per decennio
        if (!pools.has(decade)) pools.set(decade, dropSeasonal(dedupeTracks(await loadPool({ decade })), new Date(`${date}T12:00:00Z`)));
        const pool = pools.get(decade).filter(t => !used.has(trackKey(t)));
        if (!pool.length) continue;
        const track = pool[Math.floor(random() * pool.length)];
        used.add(trackKey(track));
        picked.push(slim(track));
    }
    return picked;
}

/**
 * Brani del giorno. Salvati su Firestore alla prima richiesta, cosi' restano gli
 * stessi per tutti anche se la search di Spotify cambia durante la giornata.
 */
async function getDailyTracks(date = today()) {
    const ref = db.collection('daily').doc(date);
    const snap = await ref.get();
    if (snap.exists) return snap.data().tracks;

    const tracks = await pickDailyTracks(date);
    if (tracks.length < 3) throw new Error('Spotify returned too few tracks for the daily challenge');

    try {
        await ref.create({ tracks, createdAt: admin.firestore.FieldValue.serverTimestamp() });
        return tracks;
    } catch (err) {
        // 6 = ALREADY_EXISTS: l'altro bot l'ha creata nello stesso istante
        if (err.code === 6) return (await ref.get()).data().tracks;
        throw err;
    }
}

/**
 * Prenota la partita di oggi per questo server.
 * @returns {Promise<boolean>} false se oggi qui si e' gia' giocato
 */
async function claimDailyPlay(date, platform, scopeId) {
    try {
        await db.collection('daily').doc(date).collection('plays').doc(`${platform}_${scopeId}`)
            .create({ at: admin.firestore.FieldValue.serverTimestamp() });
        return true;
    } catch (err) {
        if (err.code === 6) return false;
        throw err;
    }
}

/** Libera la prenotazione se la partita non e' riuscita a partire. */
async function releaseDailyPlay(date, platform, scopeId) {
    await db.collection('daily').doc(date).collection('plays').doc(`${platform}_${scopeId}`).delete();
}

async function addDailyPoint(date, platform, userId, name) {
    await db.collection('daily').doc(date).collection('scores').doc(`${platform}_${userId}`).set({
        platform, name: name || 'Player', points: admin.firestore.FieldValue.increment(1),
    }, { merge: true });
}

async function dailyLeaderboard(date) {
    const snap = await db.collection('daily').doc(date).collection('scores')
        .orderBy('points', 'desc').limit(50).get();
    return snap.docs.map((doc, i) => {
        const d = doc.data();
        return { rank: i + 1, name: d.name, platform: d.platform, points: d.points };
    });
}

module.exports = {
    today, pickDailyTracks, getDailyTracks, claimDailyPlay, releaseDailyPlay, addDailyPoint, dailyLeaderboard,
};
