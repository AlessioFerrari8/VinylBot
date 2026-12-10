// Ricerca artista/tracce su Spotify. Solo Client Credentials Flow (nessun login utente:
// il quiz non ha bisogno di controllare la riproduzione personale di nessuno, a differenza del bot Discord).

const SpotifyWebApi = require('spotify-web-api-node');
const { GENRE_SEEDS } = require('../game/genreSeeds');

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

// Anche qui il limit massimo e' 10 (sopra: 400 "Invalid limit"); 8 pagine coprono
// la discografia di quasi tutti (Queen: 71 tra album e singoli).
const ALBUM_PAGES = 8;
const ALBUM_BATCH = 3;
// Edizioni che ripetono brani gia' usciti: si usano solo se non c'e' altro.
const REISSUE = /\b(live|mix|remix(es)?|collector'?s|deluxe|edition|anniversary|remaster(ed)?|version|sessions?|karaoke|instrumental|acoustic|commentary|soundtrack)\b/i;
// Brani non in studio, riconoscibili dal suffisso: "One Vision - Live in Budapest".
// Gli album live non sempre lo dicono nel nome (Queen: "Queen Budapest").
const NOT_STUDIO = /(\s[-–—]\s|\(|\[).*\b(live|remix|demo|instrumental|karaoke|commentary|improv)\b/i;

/**
 * Ordina gli indici 0..n-1 per coprire subito tutta la carriera: primo, ultimo, meta',
 * quarti... Con gli album in ordine di uscita le prime richieste pescano da epoche diverse.
 */
function spreadOrder(n) {
    const order = [];
    const seen = new Set();
    for (let parts = 1; order.length < n; parts *= 2) {
        for (let i = 0; i <= parts; i++) {
            const index = Math.round((i * (n - 1)) / parts);
            if (!seen.has(index)) { seen.add(index); order.push(index); }
        }
    }
    return order;
}

/**
 * Brani dagli album e singoli dell'artista, per allargare una pool troppo corta.
 * I brani di /albums/{id}/tracks non hanno ne' album ne' ISRC: l'album si aggiunge a
 * mano (serve l'anno), la clip si cerca per titolo e artista.
 * @param {Object} artist - restituito da searchArtist
 * @param {(tracks: Object[]) => boolean} isEnough - true quando i brani bastano
 */
async function getArtistAlbumTracks(artist, isEnough) {
    try {
        const api = await appApi();
        const albumPage = offset => api.getArtistAlbums(artist.id, {
            include_groups: 'album,single', market: SEARCH_MARKET, limit: SEARCH_PAGE_LIMIT, offset,
        });
        // la prima pagina dice quante ce ne sono: niente richieste a vuoto (c'e' una quota)
        const first = await albumPage(0);
        const pageCount = Math.min(ALBUM_PAGES, Math.ceil(first.body.total / SEARCH_PAGE_LIMIT));
        const rest = await Promise.all(Array.from({ length: Math.max(0, pageCount - 1) }, (_, i) =>
            albumPage((i + 1) * SEARCH_PAGE_LIMIT).then(res => res.body.items).catch(() => [])
        ));
        const albums = first.body.items.concat(...rest)
            .filter((album, i, all) => all.findIndex(a => a.id === album.id) === i)
            .sort((a, b) => (a.release_date ?? '').localeCompare(b.release_date ?? ''));
        const originals = albums.filter(album => !REISSUE.test(album.name));
        const sorted = (originals.length ? originals : albums);
        const ordered = spreadOrder(sorted.length).map(i => sorted[i]);

        const tracks = [];
        for (let i = 0; i < ordered.length && !isEnough(tracks); i += ALBUM_BATCH) {
            const batch = await Promise.all(ordered.slice(i, i + ALBUM_BATCH).map(album =>
                api.getAlbumTracks(album.id, { limit: 50, market: SEARCH_MARKET })
                    .then(res => res.body.items
                        .filter(t => t.artists.some(a => a.id === artist.id) && !NOT_STUDIO.test(t.name))
                        .map(t => ({
                            ...t,
                            album: {
                                id: album.id, name: album.name, album_type: album.album_type,
                                release_date: album.release_date, images: album.images,
                            },
                        })))
                    .catch(() => [])
            ));
            tracks.push(...batch.flat());
        }
        return tracks;
    } catch (err) {
        console.warn('[Spotify] album dell\'artista non disponibili:', err.statusCode, err.message);
        return [];
    }
}

// Con il filtro genre: la search di BRANI restituisce roba sconosciuta (provato il 22/11
// su "pop" e "hip hop"), mentre quella di ARTISTI restituisce i nomi famosi del genere.
// Quindi per un genere il pool sono i brani dei primi GENRE_ARTISTS artisti.
const GENRE_ARTISTS = 10;
// Anche la search di artisti sbaglia (rock: Genki Rockets; reggae: il cast di EPIC):
// si tengono solo quelli col genere tra i loro o molto ascoltati, altrimenti si
// usano gli artisti di riferimento di game/genreSeeds.js.
const GENRE_MIN_POPULARITY = 60;
const GENRE_MIN_ARTISTS = 5;

function fitsGenre(artist, genre) {
    const genres = (artist.genres ?? []).map(g => g.toLowerCase());
    return genres.some(g => g === genre || g.endsWith(` ${genre}`))
        || (artist.popularity ?? 0) >= GENRE_MIN_POPULARITY;
}

function shuffled(items) {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

/**
 * Artisti di un genere: { id } se vengono dalla search, solo { name } se sono seed.
 * Dal 2026 Spotify non manda piu' genres e popularity alle app in client credentials:
 * finche' e' cosi' il filtro scarta tutti e si gioca con i seed.
 */
async function genreArtists(genre) {
    const key = genre.toLowerCase();
    let found = [];
    try {
        const api = await appApi();
        const res = await api.searchArtists(`genre:"${genre.replace(/"/g, '')}"`, { limit: GENRE_ARTISTS });
        found = res.body.artists.items.filter(artist => fitsGenre(artist, key));
    } catch (err) {
        console.warn(`[Spotify] search artisti "${genre}" fallita: status=${err.statusCode}`);
    }
    if (found.length >= GENRE_MIN_ARTISTS) return found;

    const names = new Set(found.map(a => a.name.toLowerCase()));
    const seeds = shuffled(GENRE_SEEDS[key] ?? [])
        .filter(name => !names.has(name.toLowerCase()))
        .map(name => ({ name }));
    return found.concat(seeds).slice(0, GENRE_ARTISTS);
}

/**
 * Il brano e' dell'artista? Per id se c'e', altrimenti per nome (seed). Conta solo
 * l'artista principale: nei featuring (B.B. King con U2) la risposta in modalita'
 * "artist" sarebbe un artista di un altro genere.
 */
function byArtist(track, artist) {
    const main = track.artists[0];
    return Boolean(main) && (artist.id ? main.id === artist.id : main.name.toLowerCase() === artist.name.toLowerCase());
}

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

    const artists = await genreArtists(genre);
    const pages = await Promise.all(artists.map(artist =>
        searchTracksOnce(`artist:"${artist.name.replace(/"/g, '')}"${years}`)
            .then(items => items.filter(t => byArtist(t, artist)))
    ));
    const own = pages.flat();
    // genere con pochi artisti "da decennio" (es. rap + 1990): si aggiunge la search
    // di brani col filtro genre, meno pulita ma meglio di una partita che non parte
    if (own.length >= 15) return own;
    return own.concat(await searchTrackPool(`genre:"${genre.replace(/"/g, '')}"${years}`));
}

module.exports = { searchArtist, getArtistTracks, getArtistAlbumTracks, getTracksByFilter };
