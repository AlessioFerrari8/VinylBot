// Link /auth: lo state OAuth e' un nonce monouso con scadenza, mai lo userId.
const H = require('./helpers/harness');
const { test } = require('node:test');
const assert = require('node:assert/strict');

H.useRealSpotify();
process.env.SPOTIFY_CLIENT_ID ??= 'test-client';
process.env.SPOTIFY_REDIRECT_URI ??= 'https://example.test/callback';
const spotify = H.app('spotify/client.js');

const stateOf = url => new URL(url).searchParams.get('state');

test('nonce OAuth: the state is not the user id and works once', () => {
    const url = spotify.getAuthUrl('123456789012345678');
    const state = stateOf(url);
    assert.ok(state && !state.includes('123456789012345678'));
    assert.equal(spotify.consumeAuthState('123456789012345678'), null, 'a user id is not a valid state');
    assert.equal(spotify.consumeAuthState(state), '123456789012345678');
    assert.equal(spotify.consumeAuthState(state), null, 'second use rejected');
});

test('nonce OAuth: unknown, malformed and expired states are rejected', () => {
    assert.equal(spotify.consumeAuthState(undefined), null);
    assert.equal(spotify.consumeAuthState(['a', 'b']), null);
    assert.equal(spotify.consumeAuthState('nope'), null);
    const state = stateOf(spotify.getAuthUrl('u1'));
    H.clock.offset += 11 * 60_000; // oltre i 10 minuti di validita'
    try {
        assert.equal(spotify.consumeAuthState(state), null);
    } finally {
        H.clock.offset -= 11 * 60_000;
    }
});
