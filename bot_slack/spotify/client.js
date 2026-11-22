// Ricerca artista/tracce su Spotify. Solo Client Credentials Flow (nessun login utente:
// il quiz non ha bisogno di controllare la riproduzione personale di nessuno, a differenza del bot Discord).

const SpotifyWebApi = require('spotify-web-api-node');

function makeApi() {
    return new SpotifyWebApi({
        clientId: process.env.SPOTIFY_CLIENT_ID,
        clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
    });
}

/**
 * Token applicativo (client credentials): il quiz non tocca l'account di nessuno.
 * Riusato finche' non scade invece di chiederne uno nuovo a ogni ricerca.
 */
let appToken = { value: null, expiresAt: 0 };

async function appApi() {
    const api = makeApi();
    if (Date.now() > appToken.expiresAt - 60_000) {
        const auth = await api.clientCredentialsGrant();
        appToken = { value: auth.body.access_token, expiresAt: Date.now() + auth.body.expires_in * 1000 };
    }
    api.setAccessToken(appToken.value);
    return api;
}

/**
 * Cerca un artista per nome.
 * @returns {Promise<Object|null>}
 */
async function searchArtist(artistName) {
    try {
        const api = await appApi();
        const result = await api.searchArtists(artistName, { limit: 1 });
        return result.body.artists.items[0] ?? null;
    } catch (err) {
        console.error('[Spotify] searchArtist error:', err.statusCode, err.message);
        return null;
    }
}

// Il pool deve essere molto piu' grande dei round di una partita (10). La search
// rifiuta con 400 "Invalid limit" qualsiasi limit sopra 10, e con limit 10 restituisce
// 5 risultati per pagina; artist top-tracks risponde 403 con le credenziali client.
// Quindi si pagina con l'offset: 8 pagine da 5 danno 18-42 brani unici.
// (Misurato il 30/07 su Citizen Soldier e Coldplay: non alzare il limit.)
const SEARCH_PAGE_LIMIT = 10;
const SEARCH_PAGE_SIZE = 5;
const SEARCH_PAGES = 8;

// Senza market Spotify usa il paese dell'IP: dall'Italia la search per decennio era
// piena di pop italiano. Il pubblico di Hack Club e' internazionale.
const SEARCH_MARKET = 'US';

/**
 * Esegue la stessa search su piu' pagine in parallelo. Le pagine si sovrappongono:
 * la deduplica e' a carico del chiamante (trackPool.preparePool).
 */
async function searchTrackPool(query) {
    const api = await appApi();
    const offsets = Array.from({ length: SEARCH_PAGES }, (_, i) => i * SEARCH_PAGE_SIZE);

    const pages = await Promise.all(offsets.map(offset =>
        api.searchTracks(query, { limit: SEARCH_PAGE_LIMIT, offset, market: SEARCH_MARKET })
            .then(res => res.body.tracks.items)
            // Una pagina persa (offset oltre i risultati, rate limit) non deve far
            // fallire l'intero pool: si tiene quello che e' arrivato dalle altre.
            .catch(err => {
                console.warn(`[Spotify] pagina offset=${offset} scartata: status=${err.statusCode} ${err.message || ''}`);
                return [];
            })
    ));
    return pages.flat();
}

/**
 * Tracce di un artista. La search e' testuale e restituisce anche cover e omonimi:
 * tengo solo quelle attribuite davvero all'artista, ma se il filtro svuota tutto
 * ripiego sui risultati grezzi piuttosto che far fallire la partita.
 * @param {Object} artist - restituito da searchArtist (serve l'id)
 */
async function getArtistTracks(artist) {
    const items = await searchTrackPool(`artist:"${artist.name.replace(/"/g, '')}"`);
    const own = items.filter(track => track.artists.some(a => a.id === artist.id));
    return own.length ? own : items;
}

// Con il filtro genre: la search di BRANI restituisce roba sconosciuta (provato il 22/11
// su "pop" e "hip hop"), mentre quella di ARTISTI restituisce i nomi famosi del genere.
// Quindi per un genere il pool sono i brani dei primi GENRE_ARTISTS artisti.
const GENRE_ARTISTS = 10;

async function searchTracksOnce(query) {
    const api = await appApi();
    try {
        const res = await api.searchTracks(query, { limit: SEARCH_PAGE_LIMIT, market: SEARCH_MARKET });
        return res.body.tracks.items;
    } catch (err) {
        console.warn(`[Spotify] search "${query}" scartata: status=${err.statusCode} ${err.message || ''}`);
        return [];
    }
}

/**
 * Tracce per genere e/o decennio.
 * @param {{genre?: string, decade?: number}} filter
 */
async function getTracksByFilter({ genre, decade }) {
    const years = decade ? ` year:${decade}-${decade + 9}` : '';
    if (!genre) return searchTrackPool(years.trim());

    const api = await appApi();
    const res = await api.searchArtists(`genre:"${genre.replace(/"/g, '')}"`, { limit: GENRE_ARTISTS });
    const artists = res.body.artists.items;
    const pages = await Promise.all(artists.map(artist =>
        searchTracksOnce(`artist:"${artist.name.replace(/"/g, '')}"${years}`)
            .then(items => items.filter(t => t.artists.some(a => a.id === artist.id)))
    ));
    const own = pages.flat();
    // genere con pochi artisti "da decennio" (es. rap + 1990): si aggiunge la search
    // di brani col filtro genre, meno pulita ma meglio di una partita che non parte
    if (own.length >= 15) return own;
    return own.concat(await searchTrackPool(`genre:"${genre.replace(/"/g, '')}"${years}`));
}

module.exports = { searchArtist, getArtistTracks, getTracksByFilter };
