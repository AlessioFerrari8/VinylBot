/**
 * Pool di tracce e scelta della prossima canzone. File identico in bot_ds e
 * bot_slack: i due bot si deployano separati, quindi niente pacchetto condiviso.
 */

const spotify = require('../spotify/client');

const MAX_ROUNDS = 10;

// Quante canzoni ricordare per server/canale tra una partita e l'altra: due partite
// piene, cosi' rigiocare subito lo stesso artista da' un set diverso.
const RECENT_MEMORY = MAX_ROUNDS * 2;

const DECADES = [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020];

// Solo i generi per cui la search di Spotify restituisce artisti famosi (provati il
// 22/11): "hip hop", "rap", "country", "edm" danno nomi a caso o niente.
const GENRES = ['pop', 'rock', 'indie rock', 'metal', 'punk', 'r&b', 'jazz', 'blues', 'reggae', 'latin'];

// Sotto questa soglia la pool di un artista non basta per due partite diverse: si
// aggiungono i brani dei suoi album fino a ARTIST_POOL_TARGET.
const MIN_POOL = MAX_ROUNDS * 2;
const ARTIST_POOL_TARGET = 40;

// Canzoni di Natale: fuori da dicembre non le vuole nessuno, e le pool per decennio
// (anni '50 e '60 soprattutto) ne erano piene.
const SEASONAL = /\b(christmas|xmas|navidad|jingle|santa)\b/i;

/** @type {Map<string, string[]>} scopeId (guildId o channelId) -> chiavi recenti */
const recentTitles = new Map();

// Pool gia' caricate, per artista o genere/decennio: rigiocare la stessa sorgente non
// rifa' le 10-35 chiamate a Spotify, e con Spotify in rate limit le pool gia' viste
// restano giocabili anche dopo la scadenza (l'audio arriva da Deezer e iTunes).
const POOL_TTL_MS = 24 * 60 * 60_000;
const POOL_CACHE_MAX = 200;
/** @type {Map<string, {at: number, tracks: Object[]}>} chiave della sorgente -> pool */
const poolCache = new Map();
// caricamenti in corso: due partite sulla stessa sorgente insieme ne fanno uno solo
const loading = new Map();

// Codice degli errori di rate limit di spotify/client.js
const RATE_LIMITED = 'SPOTIFY_RATE_LIMITED';

/**
 * Ripulisce un titolo da suffissi tipo "- Remastered 2009" o "(Live)": gli hint e i
 * messaggi mostrano il titolo pulito, non il nome grezzo di Spotify.
 * Spotify separa il suffisso con un trattino tra spazi: solo quello va tagliato, i
 * trattini interni fanno parte del titolo ("Anti-Hero", "L-O-V-E").
 */
function cleanTitle(title) {
    return title
        .replace(/\(.*?\)|\[.*?\]/g, '')
        .replace(/\s[-–—]\s.*/, '')
        .trim()
        .replace(/\s+/g, ' ');
}

/** Chiave di confronto tra tracce: la stessa canzone compare piu' volte con nomi diversi. */
function trackKey(track) {
    return cleanTitle(track.name).toLowerCase();
}

function releaseYear(track) {
    const year = parseInt(track.album?.release_date, 10);
    return Number.isFinite(year) ? year : Infinity;
}

/**
 * Toglie i doppioni (remaster, live, stesso brano su album diversi). Fra i doppioni
 * tiene l'uscita piu' vecchia: e' l'originale, e l'anno giusto per la modalita' "year".
 */
function dedupeTracks(tracks) {
    const byKey = new Map();
    for (const track of tracks) {
        if (!track?.name || !track.artists?.length) continue;
        const key = trackKey(track);
        if (!key) continue;
        const kept = byKey.get(key);
        if (!kept || releaseYear(track) < releaseYear(kept)) byKey.set(key, track);
    }
    return [...byKey.values()];
}

/**
 * Toglie le canzoni di Natale, tranne a dicembre. Se il filtro svuotasse la pool la
 * lascia com'e': meglio una canzone di Natale che una partita che non parte.
 */
function dropSeasonal(tracks, date = new Date()) {
    if (date.getMonth() === 11) return tracks;
    const kept = tracks.filter(t => !SEASONAL.test(t.name) && !SEASONAL.test(t.album?.name ?? ''));
    return kept.length ? kept : tracks;
}

/**
 * Filtra il pool in base alla modalita'. In "year" le compilation darebbero l'anno
 * della raccolta, non quello del brano: fuori.
 */
function preparePool(tracks, mode) {
    const pool = dropSeasonal(dedupeTracks(tracks));
    if (mode !== 'year') return pool;
    return pool.filter(t => t.album?.album_type !== 'compilation' && Number.isFinite(releaseYear(t)));
}

/**
 * Solo i campi che usa il gioco (domanda, preview, recap, daily): una track completa
 * di Spotify pesa molto di piu', e la cache ne tiene migliaia.
 */
function slimTrack(track) {
    return {
        id: track.id ?? null,
        name: track.name,
        artists: (track.artists ?? []).map(a => ({ id: a.id ?? null, name: a.name })),
        album: {
            name: track.album?.name ?? null,
            album_type: track.album?.album_type ?? null,
            release_date: track.album?.release_date ?? null,
        },
        external_ids: { isrc: track.external_ids?.isrc ?? track.isrc ?? null },
        external_urls: { spotify: track.external_urls?.spotify ?? null },
    };
}

function poolKey({ artist, genre, decade }) {
    return artist ? `artist:${artist.trim().toLowerCase()}` : `filter:${(genre ?? '').toLowerCase()}|${decade ?? ''}`;
}

function rememberPool(key, entry) {
    poolCache.delete(key); // reinserire sposta in fondo: l'ordine della Map fa da LRU
    if (poolCache.size >= POOL_CACHE_MAX) poolCache.delete(poolCache.keys().next().value);
    poolCache.set(key, entry);
}

/**
 * Carica le tracce per la sorgente scelta: un artista, oppure genere e/o decennio.
 * Passa dalla cache: Spotify si chiama solo se la pool manca o ha piu' di un giorno.
 * @param {{artist?: string, genre?: string, decade?: number}} source
 * @returns {Promise<Array|null>} null se l'artista non esiste
 * @throws gli errori di Spotify (rate limit, rete) quando non c'e' una pool in cache
 */
async function loadPool(source) {
    const key = poolKey(source);
    const cached = poolCache.get(key);
    if (cached && Date.now() - cached.at < POOL_TTL_MS) {
        rememberPool(key, cached);
        return cached.tracks;
    }

    let pending = loading.get(key);
    if (!pending) {
        pending = fetchPool(source).finally(() => loading.delete(key));
        loading.set(key, pending);
    }
    let raw;
    try {
        raw = await pending;
    } catch (err) {
        // Spotify bloccato o giu': meglio la pool di ieri che nessuna partita
        if (cached) {
            console.warn(`[trackPool] ${key}: Spotify unavailable (${err.code ?? err.message}), using the cached pool`);
            return cached.tracks;
        }
        throw err;
    }
    if (raw === null) return null;

    const tracks = raw.map(slimTrack);
    // con un 429 durante il caricamento la pool puo' essere monca: si gioca, ma non si tiene
    if (tracks.length && !spotify.isRateLimited()) rememberPool(key, { at: Date.now(), tracks });
    return tracks;
}

/** Svuota la cache delle pool (test). */
function clearPoolCache() {
    poolCache.clear();
}

/**
 * Le chiamate a Spotify per una sorgente. Niente playlist: con le credenziali client
 * Spotify risponde 403 (verificato il 22/11).
 */
async function fetchPool(source) {
    if (source.artist) {
        const artist = await spotify.searchArtist(source.artist);
        if (!artist) return null;
        const tracks = await spotify.getArtistTracks(artist);
        if (dedupeTracks(tracks).length >= MIN_POOL) return tracks;
        // la search da' al massimo 8 pagine da 5: per molti artisti (Queen: 10 brani
        // unici) non bastano per due partite senza ripetizioni
        const extra = await spotify.getArtistAlbumTracks(
            artist, more => dedupeTracks(tracks.concat(more)).length >= ARTIST_POOL_TARGET,
        );
        return tracks.concat(extra);
    }
    return spotify.getTracksByFilter(source);
}

/**
 * Round della partita: con una pool corta si gioca meno, cosi' i brani non si
 * ripetono e restano canzoni per la partita dopo.
 * @returns {{rounds: number, notice: string|null}} notice: avviso per l'utente
 */
function roundsFor(poolSize, source) {
    if (poolSize >= MIN_POOL) return { rounds: MAX_ROUNDS, notice: null };
    const rounds = Math.max(1, Math.min(MAX_ROUNDS, Math.floor(poolSize / 2)));
    return { rounds, notice: `Only ${poolSize} songs available for ${describeSource(source)}: short game.` };
}

/**
 * Controlla che la combinazione di opzioni abbia senso.
 * @returns {string|null} messaggio d'errore per l'utente, null se va bene
 */
function validateSource(source, mode) {
    const { artist, genre, decade } = source;
    if (!artist && !genre && !decade) {
        return 'Pick an artist, a genre or a decade.';
    }
    if (artist && (genre || decade)) {
        return 'Use either an artist or genre/decade, not both.';
    }
    if (genre && !GENRES.includes(genre.toLowerCase())) {
        return `Genre must be one of: ${GENRES.join(', ')}.`;
    }
    if (decade && !DECADES.includes(decade)) {
        return `Decade must be one of ${DECADES.join(', ')}.`;
    }
    if (mode === 'artist' && artist) {
        return 'Guess-the-artist needs a genre or a decade: with one artist the answer never changes.';
    }
    return null;
}

function isRateLimit(err) {
    return err?.code === RATE_LIMITED;
}

function retryIn(retryAt) {
    const minutes = Math.ceil(Math.max(0, retryAt - Date.now()) / 60_000);
    if (minutes <= 1) return 'in a minute';
    if (minutes < 90) return `in about ${minutes} minutes`;
    return `in about ${Math.round(minutes / 60)} hours`;
}

/**
 * Messaggio per l'utente quando la pool non si carica. Il rate limit va detto: prima
 * diventava "Artist not found", e chi giocava riprovava con altri nomi.
 */
function loadErrorMessage(err) {
    if (isRateLimit(err)) return `Spotify is rate limiting VinylBot right now, try again ${retryIn(err.retryAt)}.`;
    return "Couldn't reach Spotify to pick the songs, try again in a moment.";
}

/** Etichetta leggibile della sorgente, per i messaggi e per il prompt dell'AI. */
function describeSource({ artist, genre, decade }) {
    if (artist) return artist;
    return [genre, decade && `${decade}s`].filter(Boolean).join(' ');
}

function rememberTrack(scopeId, track) {
    const key = trackKey(track);
    const previous = (recentTitles.get(scopeId) || []).filter(k => k !== key);
    recentTitles.set(scopeId, [key, ...previous].slice(0, RECENT_MEMORY));
}

/** Fotografia della memoria a inizio partita (vedi il commento in pickTrack). */
function avoidSetFor(scopeId) {
    return new Set(recentTitles.get(scopeId) || []);
}

/**
 * Sceglie la prossima canzone: mai una gia' uscita in questa partita e, se possibile,
 * nessuna uscita nelle partite recenti sullo stesso server/canale. Se il pool si
 * esaurisce si riparte, escludendo comunque l'ultima uscita.
 * Nella sfida del giorno (gameState.fixedOrder) l'ordine e' deciso a monte.
 * @returns {Object|null} null solo in fixedOrder, a brani finiti
 */
function pickTrack(scopeId, gameState) {
    if (gameState.fixedOrder) {
        const track = gameState.tracks[gameState.playedTracks.length] ?? null;
        if (track) gameState.playedTracks.push(track);
        return track;
    }

    const played = new Set(gameState.playedTracks.map(trackKey));
    let pool = gameState.tracks.filter(track => !played.has(trackKey(track)));
    if (!pool.length) {
        const last = gameState.playedTracks[gameState.playedTracks.length - 1];
        gameState.playedTracks = last ? [last] : [];
        pool = last ? gameState.tracks.filter(track => trackKey(track) !== trackKey(last)) : gameState.tracks;
        if (!pool.length) pool = gameState.tracks;
    }

    // avoidTitles e' la fotografia di inizio partita, non la mappa viva: leggendo
    // recentTitles a ogni round la partita in corso eroderebbe la propria memoria e a
    // meta' partita i brani di due partite fa tornerebbero pescabili.
    const fresh = pool.filter(track => !gameState.avoidTitles.has(trackKey(track)));
    if (fresh.length) pool = fresh;

    const track = pool[Math.floor(Math.random() * pool.length)];
    gameState.playedTracks.push(track);
    rememberTrack(scopeId, track);
    return track;
}

module.exports = {
    MAX_ROUNDS, DECADES, GENRES, cleanTitle, trackKey, dedupeTracks, dropSeasonal, preparePool, loadPool,
    clearPoolCache, isRateLimit, loadErrorMessage, roundsFor, validateSource, describeSource, avoidSetFor, pickTrack,
};
