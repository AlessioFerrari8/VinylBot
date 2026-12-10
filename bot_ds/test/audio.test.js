// Clip da URL con ffmpeg vero e un server HTTP locale: download interrotto a meta',
// round finito con il download fermo. Senza un ffmpeg funzionante i test si saltano.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync, execSync } = require('node:child_process');

const APP = path.join(__dirname, '..');

// ffmpeg vero: quello di ffmpeg-static, altrimenti quello di sistema (FFMPEG_BIN e'
// letto da ffmpeg-static al require, quindi va deciso prima di caricare il modulo)
function findFfmpeg() {
    for (const bin of [process.env.FFMPEG_BIN, require('ffmpeg-static'), 'ffmpeg']) {
        if (bin && spawnSync(bin, ['-version']).status === 0) return bin;
    }
    return null;
}
const FFMPEG = findFfmpeg();
process.env.FFMPEG_BIN = FFMPEG ?? '';
delete require.cache[require.resolve('ffmpeg-static')];

// YouTubeSearch -> trackPool -> spotify/client -> Firestore: qui non servono
const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request.endsWith('spotify/client')) return {};
    return origLoad.call(this, request, ...rest);
};
const yt = require(path.join(APP, 'game/YouTubeSearch.js'));
const { createAudioResource } = require('@discordjs/voice');

// 30 s di sinusoide in mp3, come una preview di Deezer o iTunes
const mp3 = FFMPEG && spawnSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-b:a', '128k', '-f', 'mp3', 'pipe:1',
], { maxBuffer: 16 * 1024 * 1024 }).stdout;
const part = () => mp3.subarray(0, Math.floor(mp3.length * 0.3));

const closedSockets = [];
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length });
    req.socket.once('close', () => closedSockets.push(req.url));
    if (req.url === '/drop') {         // un terzo del file, poi il socket muore
        res.write(part(), () => setTimeout(() => req.socket.destroy(), 200));
    } else if (req.url === '/stall') { // un terzo del file, poi niente, socket aperto
        res.write(part());
    } else if (req.url === '/empty') { // solo gli header, poi il socket muore
        res.flushHeaders();
        setTimeout(() => req.socket.destroy(), 100);
    }
});
const listening = FFMPEG && new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = p => `http://127.0.0.1:${server.address().port}${p}`;
after(() => server.close());

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** ffmpeg vivi lanciati da questo processo, null se ps non c'e'. */
function liveFfmpeg() {
    try {
        // anche la sh di execSync e' un figlio: si contano solo gli ffmpeg non zombie
        return execSync(`ps -o stat=,comm= --ppid ${process.pid}`).toString().split('\n')
            .map(line => line.trim().split(/\s+/))
            .filter(([stat, comm]) => comm === 'ffmpeg' && !stat.startsWith('Z')).length;
    } catch {
        return null;
    }
}

const skip = FFMPEG ? false : 'no working ffmpeg (ffmpeg-static binary missing and none on PATH)';

test('download cut mid-clip: the clip ends with what arrived, ffmpeg exits', { skip }, async () => {
    await listening;
    const { stream } = await yt.createAudioStreamFromURL(url('/drop'), 20);
    let bytes = 0;
    stream.on('data', chunk => { bytes += chunk.length; });
    const ended = await Promise.race([
        new Promise(resolve => stream.once('end', () => resolve(true))),
        sleep(6000).then(() => false),
    ]);
    assert.equal(ended, true, 'the clip ended instead of waiting for data forever');
    assert.ok(bytes > 0);
    await sleep(300);
    const children = liveFfmpeg();
    if (children !== null) assert.equal(children, 0, 'no ffmpeg left');
});

test('download dropped before any audio: no clip, ffmpeg closed', { skip }, async () => {
    await listening;
    await assert.rejects(yt.createAudioStreamFromURL(url('/empty'), 20), /aborted/);
    await sleep(300);
    const children = liveFfmpeg();
    if (children !== null) assert.equal(children, 0, 'no ffmpeg left');
});

test('round over while the download is stuck: ffmpeg and the download are closed', { skip }, async () => {
    await listening;
    const { stream, type } = await yt.createAudioStreamFromURL(url('/stall'), 20);
    const resource = createAudioResource(stream, { inputType: type });
    await sleep(200);
    resource.playStream.destroy(); // quello che fa l'AudioPlayer quando cambia clip o si ferma
    await sleep(1000);
    // senza la chiusura il socket restava aperto fino al timeout del download (5 s)
    assert.ok(closedSockets.includes('/stall'), 'download aborted');
    const children = liveFfmpeg();
    if (children !== null) assert.equal(children, 0, 'no ffmpeg left');
});
