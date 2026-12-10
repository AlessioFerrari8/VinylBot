// Client Spotify del quiz con la libreria finta: rate limit (429 + Retry-After), niente
// chiamate durante il blocco, pagine perse, cache delle pool in trackPool.
const H = require('./helpers/harness');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const calls = [];
// risposta della libreria finta per ogni metodo: (args) => body, oppure lancia
const reply = {};
class FakeSpotifyApi {
    setAccessToken() {}
    async clientCredentialsGrant() { calls.push('token'); return { body: { access_token: 't', expires_in: 3600 } }; }
    async searchArtists(q) { calls.push('artists'); return { body: reply.artists(q) }; }
    async searchTracks(q, opts) { calls.push('tracks'); return { body: reply.tracks(q, opts) }; }
    async getArtistAlbums() { calls.push('albums'); return { body: { total: 0, items: [] } }; }
    async getAlbumTracks() { calls.push('albumTracks'); return { body: { items: [] } }; }
}
H.webApi.impl = FakeSpotifyApi;
H.useRealSpotify();
const spotify = H.app('spotify/client.js');
const trackPool = H.app('game/trackPool.js');

const ARTIST = { id: 'a1', name: 'Queen' };
const page = offset => Array.from({ length: 5 }, (_, i) => ({
    id: `t${offset + i}`, name: `Song ${offset + i}`, artists: [ARTIST],
    album: { name: 'Album', album_type: 'album', release_date: '1980-01-01', images: [{ url: 'x' }] },
    external_ids: { isrc: `ISRC${offset + i}` }, external_urls: { spotify: `https://open.spotify.com/track/t${offset + i}` },
}));
/** Errore come lo crea spotify-web-api-node per un 429 (message inutile, motivo nel body). */
const http429 = retryAfter => Object.assign(new Error('[object Object]'), {
    statusCode: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter }, body: { reason: 'QUOTA_EXCEEDED' },
});
/** Fa passare il blocco del rate limit (il tempo del client e' quello finto del harness). */
const passTime = ms => { H.clock.offset += ms; };

beforeEach(() => {
    calls.length = 0;
    reply.artists = () => ({ artists: { items: [ARTIST] } });
    reply.tracks = (q, { offset = 0 } = {}) => ({ tracks: { items: page(offset) } });
    trackPool.clearPoolCache();
    // qualsiasi blocco lasciato dal test prima e' finito
    passTime(24 * 3600_000);
});

test('429: blocks Spotify until Retry-After, no requests meanwhile, then it works again', async () => {
    reply.artists = () => { throw http429('65830'); };
    const err = await spotify.searchArtist('Queen').catch(e => e);
    assert.equal(err.code, 'SPOTIFY_RATE_LIMITED');
    assert.ok(Math.abs(err.retryAt - (Date.now() + 65830_000)) < 60_000, 'retryAt from Retry-After');
    assert.equal(spotify.isRateLimited(), true);

    const before = calls.length;
    await assert.rejects(spotify.searchArtist('Queen'), { code: 'SPOTIFY_RATE_LIMITED' });
    await assert.rejects(spotify.getTracksByFilter({ decade: 1990 }), { code: 'SPOTIFY_RATE_LIMITED' });
    await assert.rejects(spotify.getTracksByFilter({ genre: 'rock' }), { code: 'SPOTIFY_RATE_LIMITED' });
    const poolErr = await trackPool.loadPool({ artist: 'Queen' }).catch(e => e);
    assert.equal(calls.length, before, 'nothing sent to Spotify during the block');
    assert.match(trackPool.loadErrorMessage(poolErr), /rate limiting VinylBot right now, try again in about 18 hours/);

    passTime(65830_000);
    reply.artists = () => ({ artists: { items: [ARTIST] } });
    assert.equal(spotify.isRateLimited(), false);
    assert.deepEqual(await spotify.searchArtist('Queen'), ARTIST);
});

test('429 without Retry-After blocks for a minute; other errors do not block', async () => {
    reply.artists = () => { throw http429(); };
    await assert.rejects(spotify.searchArtist('Queen'), { code: 'SPOTIFY_RATE_LIMITED' });
    passTime(50_000);
    assert.equal(spotify.isRateLimited(), true);
    passTime(15_000);
    assert.equal(spotify.isRateLimited(), false);

    reply.artists = () => { throw Object.assign(new Error('boom'), { statusCode: 502 }); };
    await assert.rejects(spotify.searchArtist('Queen'), { statusCode: 502 });
    assert.equal(spotify.isRateLimited(), false);
    assert.match(trackPool.loadErrorMessage(new Error('boom')), /Couldn't reach Spotify/);
});

test('search pages: a lost page is skipped, all pages lost is an error, one token for all', async () => {
    reply.tracks = (q, { offset }) => {
        if (offset >= 20) throw Object.assign(new Error('boom'), { statusCode: 500 });
        return { tracks: { items: page(offset) } };
    };
    const tracks = await spotify.getArtistTracks(ARTIST);
    assert.equal(tracks.length, 20, 'pages 0-15 kept');

    // token scaduto e due ricerche insieme: un solo rinnovo
    passTime(2 * 3600_000);
    calls.length = 0;
    await Promise.all([spotify.searchArtist('a'), spotify.searchArtist('b')]);
    assert.deepEqual(calls.sort(), ['artists', 'artists', 'token']);

    reply.tracks = () => { throw Object.assign(new Error('boom'), { statusCode: 500 }); };
    await assert.rejects(spotify.getArtistTracks(ARTIST), { statusCode: 500 }, 'not an empty pool');
});

test('pool cache: one load per source and day, stale pool while rate limited, slim tracks', async () => {
    const first = await trackPool.loadPool({ artist: 'Queen' });
    const used = calls.length;
    assert.ok(used > 0);
    assert.equal(first.length, 40);
    assert.deepEqual(Object.keys(first[0]).sort(), ['album', 'artists', 'external_ids', 'external_urls', 'id', 'name']);
    assert.equal(first[0].external_ids.isrc, 'ISRC0');
    assert.equal(first[0].album.images, undefined, 'only the fields the game uses');

    assert.equal(await trackPool.loadPool({ artist: ' QUEEN' }), first);
    assert.equal(calls.length, used, 'served from the cache');

    // due partite insieme sulla stessa sorgente nuova: un solo caricamento
    const pagesBefore = calls.filter(c => c === 'tracks').length;
    const [a, b] = await Promise.all([trackPool.loadPool({ decade: 1990 }), trackPool.loadPool({ decade: 1990 })]);
    assert.equal(a.length, b.length);
    assert.equal(calls.filter(c => c === 'tracks').length - pagesBefore, 8, 'one set of 8 pages for both');

    passTime(25 * 3600_000); // scaduta
    reply.artists = () => { throw http429('3600'); };
    assert.equal(await trackPool.loadPool({ artist: 'Queen' }), first, 'stale pool instead of an error');
    await assert.rejects(trackPool.loadPool({ artist: 'Coldplay' }), { code: 'SPOTIFY_RATE_LIMITED' });
});
