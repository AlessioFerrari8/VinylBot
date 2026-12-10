/**
 * Harness dei test: stub di firebase-admin, @discordjs/voice, audio, Spotify e AI,
 * finti canale/server/interaction di Discord e tempo accelerato. Va richiesto PRIMA di
 * qualsiasi modulo del bot: aggancia Module._load e i timer globali.
 *
 * Nessun token, nessuna rete: il bot non si collega a Discord, Firestore e' in memoria.
 */

const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { Collection, PermissionsBitField, PermissionFlagsBits, ChannelType } = require('discord.js');
const { createFakeFirestore } = require('./fakeFirestore');

const APP = path.join(__dirname, '../..');

// firestore.js legge le credenziali all'avvio: con l'admin finto basta un JSON qualsiasi
process.env.FIREBASE_CREDENTIALS = '{}';

// ---- tempo accelerato: 1 s di gioco = 1000/SPEED ms veri
const SPEED = 100;
const realSetTimeout = global.setTimeout;
const realSetInterval = global.setInterval;
const realNow = Date.now;
const t0 = realNow();
const clock = { offset: 0 }; // salti in avanti (ms di gioco), per le scadenze
global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.max(0, (ms || 0) / SPEED), ...args);
global.setInterval = (fn, ms, ...args) => realSetInterval(fn, Math.max(1, (ms || 0) / SPEED), ...args);
Date.now = () => t0 + (realNow() - t0) * SPEED + clock.offset;

/** Attesa in secondi DI GIOCO. */
const wait = seconds => new Promise(resolve => realSetTimeout(resolve, (seconds * 1000) / SPEED));
/** Aspetta finche' cond() e' vera, al massimo `seconds` di gioco. */
async function until(cond, seconds = 60) {
    const end = realNow() + (seconds * 1000) / SPEED;
    while (!cond()) {
        if (realNow() > end) return false;
        await new Promise(resolve => realSetTimeout(resolve, 2));
    }
    return true;
}

const log = [];
const quiet = !process.env.VERBOSE;
if (quiet) {
    // i log del bot coprirebbero l'output dei test
    for (const k of ['log', 'warn', 'error']) console[k] = (...a) => log.push(a.map(String).join(' '));
}

// ---- Firestore finto
const firestore = createFakeFirestore();

// ---- @discordjs/voice finto
const Status = { Signalling: 'signalling', Connecting: 'connecting', Ready: 'ready', Disconnected: 'disconnected', Destroyed: 'destroyed' };
const connections = [];
const players = [];
const resources = []; // ogni clip creata, per controllare che nessuna resti aperta

class FakeConnection extends EventEmitter {
    constructor(config) {
        super();
        this.joinConfig = { ...config };
        this.state = { status: Status.Ready };
    }
    setStatus(status) {
        const old = this.state;
        this.state = { status };
        this.emit('stateChange', old, this.state);
        this.emit(status, old, this.state);
    }
    subscribe(player) { this.player = player; }
    destroy() {
        if (this.state.status === Status.Destroyed) throw new Error('Cannot destroy VoiceConnection - it has already been destroyed');
        this.setStatus(Status.Destroyed);
    }
}

const voice = {
    readyFails: false,
    StreamType: { OggOpus: 'ogg/opus', Arbitrary: 'arbitrary' },
    AudioPlayerStatus: { Idle: 'idle', Playing: 'playing' },
    VoiceConnectionStatus: Status,
    joinVoiceChannel(config) {
        const c = new FakeConnection(config);
        connections.push(c);
        return c;
    },
    entersState(target, status, timeout) {
        if (voice.readyFails && status === Status.Ready) return Promise.reject(new Error('timeout'));
        if (target.state.status === status) return Promise.resolve(target);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { target.off(status, ok); reject(new Error('The operation was aborted')); }, timeout);
            const ok = () => { clearTimeout(timer); resolve(target); };
            target.once(status, ok);
        });
    },
    createAudioPlayer() {
        const p = new EventEmitter();
        p.status = 'idle';
        p.play = resource => { p.status = 'playing'; p.resource = resource; resource.played = true; };
        p.stop = () => { p.status = 'idle'; };
        players.push(p);
        return p;
    },
    // playStream.destroy() e' come la chiusura dello stream di ffmpeg
    createAudioResource(stream, opts) {
        const resource = { stream, opts, played: false, playStream: { destroyed: false, destroy() { this.destroyed = true; } } };
        resources.push(resource);
        return resource;
    },
};

// ---- audio, Spotify e AI finti
const audio = { delay: 0, fail: () => false, calls: 0 };
const audioStub = {
    async createAudioStreamSmart(track) {
        audio.calls += 1;
        if (audio.delay) await wait(audio.delay);
        if (audio.fail(track)) throw new Error('no stream');
        return { stream: { track: track.name }, type: 'ogg/opus', source: 'stub' };
    },
};

const tr = (name, artist = 'Artist', date = '1990-01-01') => {
    const id = 'id_' + name.replace(/\W/g, '');
    return {
        id, name, external_urls: { spotify: `https://open.spotify.com/track/${id}` },
        artists: [{ id: 'a_' + artist, name: artist }], album: { release_date: date, album_type: 'album' },
    };
};
const pool = Array.from({ length: 30 }, (_, i) => tr(`Song Number ${i}`, `Artist ${i % 7}`, `${1975 + i}-05-01`));
// error: errore da lanciare a ogni ricerca (es. il rate limit), calls: ricerche fatte
const spotify = { poolDelay: 0, error: null, calls: 0 };
const spotifyStub = {
    async searchArtist(name) {
        spotify.calls += 1;
        if (spotify.error) throw spotify.error;
        return { id: 'a_x', name };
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
let useRealSpotify = false;
// libreria spotify-web-api-node finta per i test del client vero (impl: la classe)
const webApi = { impl: null };

// l'AI risponde quello che decide il test: (question, hintIndex) => string|null
const ai = { answer: () => null };
const aiStub = {
    isConfigured: () => true,
    async play({ question, hintIndex }) { return ai.answer(question, hintIndex); },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === '@discordjs/voice') return voice;
    if (request === 'firebase-admin') return firestore.admin;
    if (request === 'spotify-web-api-node' && webApi.impl) return webApi.impl;
    let resolved = request;
    try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* moduli inesistenti: li gestisce origLoad */ }
    if (resolved.endsWith(path.join('game', 'YouTubeSearch.js'))) return audioStub;
    if (resolved.endsWith(path.join('game', 'LocalMusicManager.js'))) return class { constructor() { this.songs = []; } loadSongs() {} };
    if (resolved.endsWith(path.join('game', 'AiOpponent.js'))) return aiStub;
    if (!useRealSpotify && resolved.endsWith(path.join('spotify', 'client.js'))) return spotifyStub;
    return origLoad.apply(this, arguments);
};

// ---- Discord finto
const ALL = PermissionsBitField.All;
const VOICE_OK = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak];

function makeTextChannel(id = 'text1') {
    // slow(text): secondi di gioco che impiega quell'invio (Discord lento, rate limit)
    const ch = { id, sent: [], collectors: [], failSend: false, slow: () => 0 };
    const textOf = m => {
        if (typeof m === 'string') return m;
        if (m.content) return m.content;
        return (m.components || []).map(c => {
            const json = c.toJSON ? c.toJSON() : c;
            return (json.components || []).map(x => x.content).filter(Boolean).join('\n');
        }).join('\n');
    };
    ch.send = async m => {
        const text = textOf(m);
        const delay = ch.slow(text);
        if (delay) await wait(delay);
        if (ch.failSend) throw new Error('Missing Permissions');
        ch.sent.push(text);
        return {};
    };
    ch.createMessageCollector = ({ time }) => {
        const col = new EventEmitter();
        col.collected = new Collection();
        col.ended = false;
        col.stop = (reason = 'user') => {
            if (col.ended) return;
            col.ended = true;
            clearTimeout(col.timer);
            col.emit('end', col.collected, reason);
        };
        col.timer = setTimeout(() => col.stop('time'), time);
        col.push = msg => { if (!col.ended) { col.collected.set(String(col.collected.size), msg); col.emit('collect', msg); } };
        ch.collectors.push(col);
        return col;
    };
    /** Un utente scrive in chat. */
    ch.say = (userId, content) => {
        const msg = { author: { id: userId, bot: false, username: userId }, member: { displayName: userId }, content };
        ch.collectors.filter(c => !c.ended).forEach(c => c.push(msg));
    };
    ch.openCollectors = () => ch.collectors.filter(c => !c.ended).length;
    return ch;
}

/**
 * Server finto con un canale vocale. perms: permessi del bot nel canale vocale.
 * @param {Object} [opts] - { perms, userLimit, stage }
 */
function makeGuild(id, { perms = VOICE_OK, userLimit = 0, stage = false } = {}) {
    const me = { id: 'bot', user: { id: 'bot', bot: true } };
    const guild = { id, name: `Server ${id}`, voiceAdapterCreator: () => ({}), voiceStates: { cache: new Map() } };
    const members = new Collection();
    const vc = {
        id: `vc_${id}`, guild, type: stage ? ChannelType.GuildStageVoice : ChannelType.GuildVoice, userLimit, members,
        permissionsFor: () => new PermissionsBitField(perms),
        get full() { return this.userLimit > 0 && this.members.size >= this.userLimit; },
        get joinable() {
            const p = this.permissionsFor();
            return p.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) && !(this.full && !p.has(PermissionFlagsBits.MoveMembers));
        },
        get speakable() { return this.permissionsFor().has(PermissionFlagsBits.Speak); },
    };
    guild.members = { me };
    guild.channels = { cache: new Collection([[vc.id, vc]]) };
    guild.vc = vc;
    /** Un utente entra nel canale vocale. */
    guild.join = (userId, bot = false) => {
        members.set(userId, { id: userId, user: { id: userId, bot } });
        guild.voiceStates.cache.set(userId, { channel: vc });
    };
    guild.leave = userId => {
        members.delete(userId);
        guild.voiceStates.cache.delete(userId);
    };
    return guild;
}

function makeInteraction({ guild, channel, userId = 'alice', options = {} }) {
    const it = {
        guildId: guild?.id ?? null, guild, channel, channelId: channel?.id ?? null,
        user: { id: userId, displayAvatarURL: () => 'https://cdn.example/avatar.png' },
        client: { guilds: { cache: new Map(guild ? [[guild.id, guild]] : []) }, user: { id: 'bot' } },
        replies: [], deferred: false, replied: false, ephemeral: [],
        options: {
            getString: k => options[k] ?? null,
            getInteger: k => options[k] ?? null,
            getBoolean: k => options[k] ?? null,
        },
        async deferReply(opts) { it.deferred = true; it.deferOpts = opts; },
        async editReply(m) { it.replies.push(typeof m === 'string' ? m : m.content ?? m); },
        async reply(m) {
            it.replied = true;
            const ephemeral = typeof m === 'object' && (m.flags & 64) === 64;
            (ephemeral ? it.ephemeral : it.replies).push(typeof m === 'string' ? m : m.content ?? m);
        },
    };
    return it;
}

/** Modulo del bot, risolto dalla cartella bot_ds. */
const app = rel => require(path.join(APP, rel));

module.exports = {
    APP, SPEED, clock, wait, until, log, firestore, voice, Status, connections, players, resources, audio, spotify, ai,
    pool, tr,
    webApi, useRealSpotify: () => { useRealSpotify = true; },
    makeTextChannel, makeGuild, makeInteraction, app, VOICE_OK, ALL,
};
