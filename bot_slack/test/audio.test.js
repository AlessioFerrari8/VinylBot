// Download della clip con un server HTTP locale (e ffmpeg vero, se c'e'): un server
// che non risponde e un download interrotto a meta' devono finire in un errore, senza
// lasciare ffmpeg acceso o file parziali.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
const { downloadToMp3 } = require(path.join(APP, 'game/YouTubeSearch.js'));

// 30 s di sinusoide in mp3, come una preview di Deezer o iTunes
const mp3 = FFMPEG ? spawnSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-b:a', '128k', '-f', 'mp3', 'pipe:1',
], { maxBuffer: 16 * 1024 * 1024 }).stdout : Buffer.alloc(0);

const server = http.createServer((req, res) => {
    if (req.url === '/hang') return; // connessione accettata, nessuna risposta
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length });
    // un terzo del file, poi il socket muore
    res.write(mp3.subarray(0, Math.floor(mp3.length * 0.3)), () => setTimeout(() => req.socket.destroy(), 200));
});
const listening = new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = p => `http://127.0.0.1:${server.address().port}${p}`;
after(() => server.close());

const clipsInTmp = () => fs.readdirSync(os.tmpdir()).filter(f => /^vinylbot-.*\.mp3$/.test(f)).length;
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

test('server that never answers: the download fails after 5 s instead of hanging the round', async () => {
    await listening;
    const started = Date.now();
    await assert.rejects(downloadToMp3(url('/hang')), /download timeout/);
    assert.ok(Date.now() - started < 8000);
});

test('download cut mid-clip: error, ffmpeg closed, no partial file',
    { skip: FFMPEG ? false : 'no working ffmpeg (ffmpeg-static binary missing and none on PATH)' }, async () => {
        await listening;
        const before = clipsInTmp();
        await assert.rejects(downloadToMp3(url('/drop')), /aborted|interrupted/);
        await new Promise(resolve => setTimeout(resolve, 300));
        const children = liveFfmpeg();
        if (children !== null) assert.equal(children, 0, 'no ffmpeg left waiting for data');
        assert.equal(clipsInTmp(), before, 'partial clip removed');
    });
