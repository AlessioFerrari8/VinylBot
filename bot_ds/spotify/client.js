// Gestisce tutta la comunicazione con le API Spotify. Ogni funzione riceve un `userId` e usa i suoi token personali.

const crypto = require('crypto');
const SpotifyWebApi = require('spotify-web-api-node');
const { GENRE_SEEDS } = require('../game/genreSeeds');
const store = require('../db/firestore');

// permessi
const SCOPES = [
    'user-read-playback-state',
    'user-modify-playback-state',
    'user-read-currently-playing',
    'playlist-read-private',
    'playlist-read-collaborative',
    'user-top-read'
]

// state OAuth in attesa: nonce -> { userId, exp }
const AUTH_STATE_TTL_MS = 10 * 60_000;
const AUTH_STATE_MAX = 1000;
const authStates = new Map();

// pulizia periodica dei link mai usati; unref per non tenere vivo il processo
setInterval(() => {
    const now = Date.now();
    for (const [nonce, entry] of authStates) {
        if (entry.exp <= now) authStates.delete(nonce);
    }
}, 60_000).unref();

/**
 * Crea un'istanza SpotifyWebApi con le credenziali dell'app.
 * 
 * @returns {SpotifyWebApi} Un'istanza SpotifyWebApi non autenticata, con le credenziali dell'app caricate da .env
 */
function makeApi() {
    return new SpotifyWebApi({
        clientId:     process.env.SPOTIFY_CLIENT_ID,
        clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
        redirectUri:  process.env.SPOTIFY_REDIRECT_URI
    });
}   

/**
 * Restituisce un'istanza SpotifyWebApi già autenticata per l'utente specificato.
 * 
 * Se il token di accesso è scaduto, lo rinstruisce automaticamente.
 * Se l'utente non ha mai completato l'autenticazione, lancia un errore.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<SpotifyWebApi>} Un'istanza SpotifyWebApi autenticata e pronta all'uso
 * @throws {Error} Lancia l'errore 'NOT_AUTHENTICATED' se l'utente non ha mai fatto /auth
 */
async function apiForUser(userId) {
    // prendo i token dell'utente
    const saved = await store.getTokens(userId);
    if (!saved) throw new Error('NOT_AUTHENTICATED')

    // api con token + refresh
    const api = makeApi();
    api.setAccessToken(saved.accessToken);
    api.setRefreshToken(saved.refreshToken);

    console.log('Token expiry check - expiresAt:', new Date(saved.expiresAt), 'now:', new Date(Date.now()));
    if (Date.now() > saved.expiresAt - 60_000) {
        console.log('Token expired or expiring soon, refreshing...');
        try {
            const data = await api.refreshAccessToken();
            console.log('Token refreshed successfully');
            api.setAccessToken(data.body.access_token);
            store.updateAccessToken(userId, data.body.access_token, data.body.expires_in);
        } catch (err) {
            console.error('Token refresh failed:', err.message);
            throw err;
        }
    } else {
        console.log('Token still valid');
    }

    return api;
}

/**
 * Genera il link OAuth2 da mandare all'utente per l'autenticazione.
 * 
 * L'utente cliccherà questo link e farà login con le sue credenziali Spotify.
 * Dopo il login, Spotify reindirizzerà a `SPOTIFY_REDIRECT_URI` con un codice.
 * 
 * Lo state non e' piu' lo userId (chiunque poteva costruire un callback con l'id di un
 * altro utente e collegargli il proprio account): e' un nonce casuale, valido una volta
 * sola per 10 minuti, che il callback converte nello userId con consumeAuthState().
 *
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {string} L'URL OAuth2 completo da inviare all'utente
 */
function getAuthUrl(userId) {
    // se qualcuno spamma /auth tengo solo le richieste piu' recenti
    if (authStates.size >= AUTH_STATE_MAX) authStates.delete(authStates.keys().next().value);

    const nonce = crypto.randomBytes(16).toString('base64url');
    authStates.set(nonce, { userId, exp: Date.now() + AUTH_STATE_TTL_MS });
    return makeApi().createAuthorizeURL(SCOPES, nonce);
}

/**
 * Converte lo state ricevuto dal callback nello userId che ha chiesto il link.
 * Il nonce viene cancellato subito: un secondo uso dello stesso link fallisce.
 *
 * @param {unknown} state - Il parametro state della query (puo' essere qualsiasi cosa)
 * @returns {string|null} Lo userId, o null se lo state e' sconosciuto, gia' usato o scaduto
 */
function consumeAuthState(state) {
    if (typeof state !== 'string') return null;
    const entry = authStates.get(state);
    if (!entry) return null;
    authStates.delete(state);
    return entry.exp > Date.now() ? entry.userId : null;
}

/**
 * Scambia il codice OAuth2 con i token di accesso e rinfresco.
 * 
 * Viene chiamato quando Spotify redirige l'utente indietro con il codice.
 * I token ottenuti vengono salvati su Firestore (collection spotify_tokens).
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @param {string} code - Il codice di autorizzazione fornito da Spotify
 * @returns {Promise<void>}
 */
async function handleCallback(userId, code) {
    // api
    const api = makeApi()
    const data = await api.authorizationCodeGrant(code);

    const tokenData = {
        accessToken: data.body.access_token,
        refreshToken: data.body.refresh_token,
        expiresAt: Date.now() + (data.body.expires_in * 1000)
    }

    await store.saveTokens(userId, tokenData);
}

/**
 * Verifica se l'utente ha già completato l'autenticazione Spotify.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {boolean} `true` se l'utente ha i token salvati, `false` altrimenti
 */
async function isAuthenticated(userId) {
    const token = await store.getTokens(userId)
    // i just discovered this nice thing
    // the first it's just a normal not, while the 
    // other "refactors" the logic truth
    // so in our case the first !
    // if token is true --> (there's something, in our case a { aaaaa }) -> false
    // if token is false --> (it's empty, so {} "") -> true
    // the second ! inverst the precedent value
    // so if token is true --> return true
    // else return false
    return !!token
}

/**
 * Cancella i token di accesso dell'utente, scollando l'account Spotify.
 * 
 * Dopo il logout, l'utente dovrà fare di nuovo /auth per riconnettere Spotify.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {undefined}
 */
async function logout(userId) {    
    return await store.deleteTokens(userId);
}

/**
 * Cerca una canzone su Spotify e la avvia sul dispositivo attivo.
 * 
 * Ricerca il primo risultato per la query e lo riproduce.
 * L'utente deve avere Spotify Premium e un dispositivo attivo.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @param {string} query - Il nome della canzone da cercare (es: 'Blinding Lights The Weeknd')
 * @returns {Promise<Object>} Un oggetto con `success` e informazioni sulla canzone (name, artist, album, image, url, duration)
 */
async function play(userId, query) {
    // prendo api e cerco 
    const api = await apiForUser(userId)
    const search = await api.searchTracks(query, { limit: 1 });
    
    const tracks = search.body.tracks.items;
    if (!tracks.length) return { success: false, message: `No results for: **${query}**` };

    const track = tracks[0]
    await api.play({ uris: [track.uri] });

    return { success: true, track: {
        name:   track.name,
        artist: track.artists.map(a => a.name).join(', '),
        album:  track.album.name,
        image:  track.album.images[0]?.url,
        url:    track.external_urls.spotify,
        duration: track.duration_ms,
    }};

}

/**
 * Mette in pausa la riproduzione Spotify dell'utente.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<Object>} Un oggetto con `success: true` e messaggio di conferma
 */
async function pause(userId) {
    // api
    const api = await apiForUser(userId);
    await api.pause();
    return { success: true, message: 'In pause!' };
}

/**
 * Riprende la riproduzione Spotify dell'utente.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<Object>} Un oggetto con `success: true` e messaggio di conferma
 */
async function resume(userId) {
    const api = await apiForUser(userId);
    await api.play()
    return { success: true, message: 'Playing'}
}

/**
 * Salta alla canzone successiva nella coda di riproduzione.
 * 
 * Attende 500ms per permettere a Spotify di aggiornare lo stato
 * prima di ritornare le informazioni della nuova canzone.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<Object>} Informazioni sulla nuova canzone in riproduzione
 */
async function skip(userId) {
    const api = await apiForUser(userId);
    await api.skipToNext();
    // tempo di aggiornamento (non sovraccarichiamo)
    await new Promise(r => setTimeout(r, 500));
    return nowPlaying(userId);
}

/**
 * Torna alla canzone precedente nella coda di riproduzione.
 * 
 * Attende 500ms per permettere a Spotify di aggiornare lo stato
 * prima di ritornare le informazioni della canzone precedente.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<Object>} Informazioni sulla canzone precedente in riproduzione
 */
async function previous(userId) {
    const api = await apiForUser(userId);
    await api.skipToPrevious();
    // tempo di aggiornamento (non sovraccarichiamo)
    await new Promise(r => setTimeout(r, 500));
    // stavolta ritorno cosa sto ascoltando ora
    return nowPlaying(userId);
}

/**
 * Imposta il volume di Spotify.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @param {number} volume - Il livello di volume (0-100)
 * @returns {Promise<Object>} Un oggetto con `success: true` e messaggio di conferma
 */
async function setVolume(userId, volume) {
    const api = await apiForUser(userId);
    await api.setVolume(volume);
    return { success: true, message: `Volume is now ${volume}%` };
}

/**
 * Legge il volume attuale
 * @param {string} userId 
 * @returns {Promise<Object>} un oggetto con `success` e `volume`
 */
async function getVolume(userId) {
    const api = await apiForUser(userId)
    const data = await api.getMyCurrentPlaybackState()
    if (!data.body || !data.body.device) return { success: false, message: 'No active device.'}
    // metto 50 nel caso fosse null
    return { success: true, volume: data.body.device.volume_percent ?? 50}
}


/**
 * Restituisce informazioni sulla canzone attualmente in riproduzione.
 * 
 * @param {string} userId - L'ID dell'utente Discord
 * @returns {Promise<Object>} Un oggetto con `success`, `isPlaying`, e informazioni sulla canzone (name, artist, album, image, url, duration, progress)
 */
async function nowPlaying(userId) {
    const api = await apiForUser(userId);
    const data = await api.getMyCurrentPlayingTrack();

    if (!data.body || !data.body.item) return { success: false, message: 'No song playing rn.' };
    const track = data.body.item;

    return { success: true, isPlaying: data.body.is_playing, track: {
        name:   track.name,
        artist: track.artists.map(a => a.name).join(', '),
        progress: data.body.progress_ms,
        album:  track.album.name,
        image:  track.album.images[0]?.url,
        url:    track.external_urls.spotify,
        duration: track.duration_ms,
    }}; 
}

// Da qui in poi: le chiamate del quiz, con il token dell'app. Stessa parte in
// bot_slack/spotify/client.js.

// Quanto aspettare Spotify: la libreria non mette un tetto, e una connessione appesa
// terrebbe fermo /quiz_start finche' l'interazione non scade.
const CALL_TIMEOUT_MS = 10_000;

// Codice degli errori di rate limit (trackPool lo usa per il messaggio all'utente).
const RATE_LIMITED = 'SPOTIFY_RATE_LIMITED';
// Retry-After assente o illeggibile: si aspetta un minuto.
const DEFAULT_RETRY_MS = 60_000;

// Fino a quando Spotify ha chiesto di non chiamarlo (429 + Retry-After). Con la quota
// dell'app esaurita il Retry-After arriva a 18 ore, e ogni /quiz_start fa 10-35
// chiamate: ripeterle durante il blocco non serve, e si allungherebbe l'attesa.
let rateLimitedUntil = 0;

/** Errore delle chiamate fermate dal rate limit: retryAt dice da quando riprovare. */
class SpotifyRateLimitError extends Error {
    constructor(retryAt) {
        super(`Spotify rate limit: no requests until ${new Date(retryAt).toISOString()}`);
        this.name = 'SpotifyRateLimitError';
        this.code = RATE_LIMITED;
        this.retryAt = retryAt;
    }
}

function isRateLimited() {
    return Date.now() < rateLimitedUntil;
}

/** Retry-After in millisecondi: Spotify manda i secondi, l'RFC ammette anche una data. */
function retryAfterMs(headers) {
    const value = headers?.['retry-after'];
    if (value === undefined || value === '') return DEFAULT_RETRY_MS;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : DEFAULT_RETRY_MS;
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(
            new Error(`Spotify did not answer within ${ms / 1000} s`), { code: 'SPOTIFY_TIMEOUT' },
        )), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Ogni chiamata del quiz passa da qui. Durante il blocco non parte nessuna richiesta;
 * un 429 fa partire il blocco per tutte le partite, su tutti i server.
 * @param {() => Promise<Object>} request
 */
async function spotifyCall(request) {
    if (isRateLimited()) throw new SpotifyRateLimitError(rateLimitedUntil);
    try {
        return await withTimeout(request(), CALL_TIMEOUT_MS);
    } catch (err) {
        if (err?.statusCode !== 429) throw err;
        const until = Date.now() + retryAfterMs(err.headers);
        if (until > rateLimitedUntil) {
            rateLimitedUntil = until;
            // err.message qui e' spesso "[object Object]": il motivo e' nel body
            const reason = err.body?.reason ?? err.body?.error?.message ?? '';
            console.warn(`[Spotify] 429 ${reason}: no requests until ${new Date(until).toISOString()}`);
        }
        throw new SpotifyRateLimitError(rateLimitedUntil);
    }
}

/**
 * Token applicativo (client credentials): il quiz non tocca l'account di nessuno.
 * Riusato finche' non scade invece di chiederne uno nuovo a ogni ricerca.
 */
let appToken = { value: null, expiresAt: 0 };
// rinnovo gia' partito: le pagine di una search in parallelo aspettano lo stesso
let tokenRequest = null;

async function appApi() {
    const api = makeApi();
    if (Date.now() > appToken.expiresAt - 60_000) {
        tokenRequest ??= spotifyCall(() => api.clientCredentialsGrant())
            .then(auth => {
                appToken = { value: auth.body.access_token, expiresAt: Date.now() + auth.body.expires_in * 1000 };
            })
            .finally(() => { tokenRequest = null; });
        await tokenRequest;
    }
    api.setAccessToken(appToken.value);
    return api;
}

/**
 * Cerca un artista per nome. Gli errori (rate limit, rete) arrivano al chiamante:
 * prima diventavano null, e l'utente leggeva "Artist not found" con Spotify bloccato.
 * @returns {Promise<Object|null>} null solo se Spotify non trova nessuno con quel nome
 */
async function searchArtist(artistName) {
    const api = await appApi();
    const result = await spotifyCall(() => api.searchArtists(artistName, { limit: 1 }));
    return result.body.artists.items[0] ?? null;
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
 * @throws se non arriva nessuna pagina: "nessun brano" sarebbe il messaggio sbagliato
 */
async function searchTrackPool(query) {
    const api = await appApi();
    const offsets = Array.from({ length: SEARCH_PAGES }, (_, i) => i * SEARCH_PAGE_SIZE);

    const failures = [];
    const pages = await Promise.all(offsets.map(offset =>
        spotifyCall(() => api.searchTracks(query, { limit: SEARCH_PAGE_LIMIT, offset, market: SEARCH_MARKET }))
            .then(res => res.body.tracks.items)
            // Una pagina persa (offset oltre i risultati, rete) non deve far fallire
            // l'intero pool: si tiene quello che e' arrivato dalle altre.
            .catch(err => {
                failures.push(err);
                if (err.code !== RATE_LIMITED) {
                    console.warn(`[Spotify] pagina offset=${offset} scartata: status=${err.statusCode} ${err.message || ''}`);
                }
                return [];
            })
    ));
    if (failures.length === offsets.length) {
        throw failures.find(err => err.code === RATE_LIMITED) ?? failures[0];
    }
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
    // fuori dal try: con un errore a meta' si tengono i brani gia' arrivati
    const tracks = [];
    try {
        const api = await appApi();
        const albumPage = offset => spotifyCall(() => api.getArtistAlbums(artist.id, {
            include_groups: 'album,single', market: SEARCH_MARKET, limit: SEARCH_PAGE_LIMIT, offset,
        }));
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

        for (let i = 0; i < ordered.length && !isEnough(tracks) && !isRateLimited(); i += ALBUM_BATCH) {
            const batch = await Promise.all(ordered.slice(i, i + ALBUM_BATCH).map(album =>
                spotifyCall(() => api.getAlbumTracks(album.id, { limit: 50, market: SEARCH_MARKET }))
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
    } catch (err) {
        console.warn('[Spotify] album dell\'artista non disponibili:', err.statusCode ?? err.code, err.message);
    }
    return tracks;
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
        const res = await spotifyCall(() => api.searchArtists(`genre:"${genre.replace(/"/g, '')}"`, { limit: GENRE_ARTISTS }));
        found = res.body.artists.items.filter(artist => fitsGenre(artist, key));
    } catch (err) {
        // con il rate limit le search dei brani falliscono subito e l'errore arriva a
        // chi ha chiesto la partita (vedi getTracksByFilter)
        console.warn(`[Spotify] search artisti "${genre}" fallita: ${err.statusCode ?? err.code}`);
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
        const res = await spotifyCall(() => api.searchTracks(query, { limit: SEARCH_PAGE_LIMIT, market: SEARCH_MARKET }));
        return res.body.tracks.items;
    } catch (err) {
        if (err.code !== RATE_LIMITED) {
            console.warn(`[Spotify] search "${query}" scartata: status=${err.statusCode} ${err.message || ''}`);
        }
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
    try {
        return own.concat(await searchTrackPool(`genre:"${genre.replace(/"/g, '')}"${years}`));
    } catch (err) {
        // Spotify ha smesso di rispondere a meta' (rate limit, rete): si gioca con
        // quello che e' arrivato; senza niente l'errore va all'utente
        if (own.length) return own;
        throw err;
    }
}

module.exports = {
    getAuthUrl, consumeAuthState, handleCallback, isAuthenticated, logout, play, pause, resume, skip, previous,
    setVolume, getVolume, nowPlaying, apiForUser, searchArtist, getArtistTracks, getArtistAlbumTracks,
    getTracksByFilter, isRateLimited,
};
