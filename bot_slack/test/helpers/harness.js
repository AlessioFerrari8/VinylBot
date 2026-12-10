/**
 * Harness dei test: stub di firebase-admin, audio, Spotify e AI, client Slack finto e
 * tempo accelerato. Va richiesto PRIMA di qualsiasi modulo del bot: aggancia
 * Module._load e i timer globali.
 *
 * Nessun token, nessuna rete: Bolt non parte, Firestore e' in memoria.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { createFakeFirestore } = require('./fakeFirestore');

const APP = path.join(__dirname, '../..');

// firestore.js legge le credenziali all'avvio: con l'admin finto basta un JSON qualsiasi
process.env.FIREBASE_CREDENTIALS = '{}';

// ---- tempo accelerato: 1 s di gioco = 1000/SPEED ms veri
const SPEED = 100;
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.max(0, (ms || 0) / SPEED), ...args);

/** Attesa in secondi DI GIOCO. */
const wait = seconds => new Promise(resolve => realSetTimeout(resolve, (seconds * 1000) / SPEED));
/** Aspetta finche' cond() e' vera, al massimo `seconds` di gioco. */
async function until(cond, seconds = 60) {
    const end = Date.now() + (seconds * 1000) / SPEED;
    while (!cond()) {
        if (Date.now() > end) return false;
        await new Promise(resolve => realSetTimeout(resolve, 2));
    }
    return true;
}

const log = [];
if (!process.env.VERBOSE) {
    for (const k of ['log', 'warn', 'error']) console[k] = (...a) => log.push(a.map(String).join(' '));
}

const firestore = createFakeFirestore();

// ---- audio: ogni estratto e' un file temporaneo vero, come in produzione
const TMP_PREFIX = `vinylbot-test-${process.pid}-`;
const audio = { delay: 0, fail: () => false, calls: 0 };
const audioStub = {
    async createAudioClipSmart(track) {
        audio.calls += 1;
        if (audio.delay) await wait(audio.delay);
        if (audio.fail(track)) throw new Error('no audio');
        const filePath = path.join(os.tmpdir(), `${TMP_PREFIX}${audio.calls}.mp3`);
        fs.writeFileSync(filePath, 'x');
        return { filePath, source: 'stub' };
    },
};
const tempFilesLeft = () => fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(TMP_PREFIX)).length;

const tr = (name, artist = 'Artist', date = '1990-01-01') => ({
    id: 'id_' + name.replace(/\W/g, ''), name,
    artists: [{ id: 'a_' + artist, name: artist }], album: { release_date: date, album_type: 'album' },
});
const pool = Array.from({ length: 30 }, (_, i) => tr(`Song Number ${i}`, `Artist ${i % 7}`, `${1975 + i}-05-01`));
// error: errore da lanciare a ogni ricerca (es. il rate limit), calls: ricerche fatte
const spotify = { poolDelay: 0, artistMissing: false, error: null, calls: 0 };
const spotifyStub = {
    async searchArtist(name) {
        spotify.calls += 1;
        if (spotify.error) throw spotify.error;
        return spotify.artistMissing ? null : { id: 'a_x', name };
    },
    async getArtistTracks() { if (spotify.poolDelay) await wait(spotify.poolDelay); return pool; },
    async getArtistAlbumTracks() { return []; },
    async getTracksByFilter() {
        spotify.calls += 1;
        if (spotify.error) throw spotify.error;
        if (spotify.poolDelay) await wait(spotify.poolDelay);
        return pool;
    },
    isRateLimited: () => spotify.error?.code === 'SPOTIFY_RATE_LIMITED',
};

// l'AI risponde quello che decide il test: (question, hintIndex) => string|null
const ai = { answer: () => null };
const aiStub = {
    isConfigured: () => true,
    async play({ question, hintIndex }) { return ai.answer(question, hintIndex); },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'firebase-admin') return firestore.admin;
    let resolved = request;
    try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* lo gestisce origLoad */ }
    if (resolved.endsWith(path.join('game', 'YouTubeSearch.js'))) return audioStub;
    if (resolved.endsWith(path.join('game', 'LocalMusicManager.js'))) return class { loadSongs() {} getRandomSong() { return null; } };
    if (resolved.endsWith(path.join('game', 'AiOpponent.js'))) return aiStub;
    if (resolved.endsWith(path.join('spotify', 'client.js'))) return spotifyStub;
    return origLoad.apply(this, arguments);
};

const slackError = code => Object.assign(new Error(`An API error occurred: ${code}`), { data: { ok: false, error: code } });

/**
 * Client Slack finto. Ogni chiamata finisce in `calls`; fail.post / fail.upload
 * decidono quando una chiamata fallisce (ritornano il codice d'errore Slack o null),
 * slow(text) quanti secondi di gioco impiega il messaggio o l'upload con quel testo
 * (Slack lento, rate limit).
 */
function makeClient() {
    const client = {
        posts: [], uploads: [], fail: { post: () => null, upload: () => null }, slow: () => 0,
        chat: {
            async postMessage(m) {
                const delay = client.slow(m.text ?? '');
                if (delay) await wait(delay);
                const code = client.fail.post(m);
                if (code) throw slackError(code);
                client.posts.push(m.text);
                return { ok: true };
            },
            async postEphemeral(m) { client.posts.push(m.text); return { ok: true }; },
        },
        files: {
            async uploadV2(m) {
                const delay = client.slow(m.initial_comment ?? '');
                if (delay) await wait(delay);
                await new Promise((resolve, reject) => { m.file.on('data', () => {}); m.file.on('end', resolve); m.file.on('error', reject); });
                const code = client.fail.upload(m);
                if (code) throw slackError(code);
                client.uploads.push(m.initial_comment);
                return { ok: true };
            },
        },
        users: { info: async ({ user }) => ({ user: { name: user, profile: { display_name: user } } }) },
        team: { info: async () => ({ team: { name: 'Test Workspace' } }) },
    };
    return client;
}

/** App Bolt finta: raccoglie gli handler degli slash command. */
function makeApp() {
    const handlers = {};
    return {
        handlers,
        command: (name, fn) => { handlers[name] = fn; },
        /** Lancia un comando come farebbe Slack; ritorna le risposte via respond. */
        async run(name, { client, channelId = 'C1', teamId = 'T1', userId = 'U1', text = '' }) {
            const responses = [];
            await handlers[name]({
                command: { channel_id: channelId, team_id: teamId, user_id: userId, text },
                ack: async () => {},
                client,
                respond: async m => { responses.push(typeof m === 'string' ? m : m.text); },
            });
            return responses;
        },
    };
}

const app = rel => require(path.join(APP, rel));

module.exports = {
    APP, SPEED, wait, until, log, firestore, audio, spotify, ai, pool, tr, tempFilesLeft, slackError,
    makeClient, makeApp, app,
};
