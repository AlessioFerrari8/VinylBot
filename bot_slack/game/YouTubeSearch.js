/**
 * Modulo YouTubeSearch - Trova e scarica un estratto audio (mp3) di una canzone.
 * A differenza della versione Discord non serve uno stream live: qui il file mp3
 * finito viene caricato come allegato nel canale Slack, quindi ogni funzione
 * scarica/converte e ritorna un percorso file pronto per l'upload.
 */

const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const crypto = require('crypto');

const { cleanTitle } = require('./trackPool');
const { isSameSong } = require('./questions');

const CLIP_SECONDS = 15;

// Ogni chiamata HTTP ha un tetto: un servizio che non risponde non deve tenere fermo
// il round.
const FETCH_TIMEOUT_MS = 4000;

// Quanti risultati guardare nelle search di iTunes e Deezer: il primo spesso e' una
// cover, un karaoke o un omonimo, il brano giusto di solito e' entro i primi 10.
const PREVIEW_SEARCH_LIMIT = 10;

async function fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

function tmpMp3Path() {
    return path.join(os.tmpdir(), `vinylbot-${crypto.randomBytes(6).toString('hex')}.mp3`);
}

// Un download/ffmpeg fallito può aver già scritto un file parziale su outPath: va
// ripulito sui path di errore, altrimenti resta orfano su un VPS long-running.
function cleanupPartial(outPath) {
    fs.unlink(outPath, () => { });
}

// Download della preview: socket fermo per DOWNLOAD_TIMEOUT_MS, o clip non pronta entro
// DOWNLOAD_DEADLINE_MS, e' un errore: si passa al brano dopo invece di bloccare il round.
const DOWNLOAD_TIMEOUT_MS = 5000;
const DOWNLOAD_DEADLINE_MS = 20_000;

/**
 * Scarica un URL audio e lo taglia/converte in mp3 con ffmpeg, scrivendolo su file.
 * Su ogni errore (HTTP, download fermo o interrotto, ffmpeg) chiude download e ffmpeg
 * e cancella il file parziale: prima un download interrotto lasciava ffmpeg ad
 * aspettare dati per sempre, e uno fermo non finiva mai.
 * @param {string} audioUrl
 * @param {number} durationSecs
 * @returns {Promise<string>} percorso del file mp3 generato
 */
function downloadToMp3(audioUrl, durationSecs = CLIP_SECONDS) {
    return new Promise((resolve, reject) => {
        const httpModule = audioUrl.startsWith('https') ? https : require('http');
        const outPath = tmpMp3Path();
        let req = null;
        let ffmpeg = null;
        let deadline = null;
        let settled = false;

        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            ffmpeg?.kill('SIGKILL');
            req?.destroy();
            cleanupPartial(outPath);
            reject(err);
        };
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            req.destroy(); // con -t ffmpeg finisce prima della preview: il resto non serve
            resolve(outPath);
        };

        req = httpModule.get(audioUrl, (response) => {
            if (response.statusCode !== 200) {
                response.resume(); // scarta il corpo e libera il socket
                fail(new Error(`HTTP ${response.statusCode} from audio URL`));
                return;
            }

            ffmpeg = spawn(ffmpegPath, [
                '-i', 'pipe:0',
                '-t', String(durationSecs),
                '-vn',
                '-c:a', 'libmp3lame',
                '-b:a', '128k',
                '-y', outPath,
            ], { stdio: ['pipe', 'ignore', 'pipe'] });

            // stderr va letto: una pipe piena bloccherebbe ffmpeg. Si tiene la coda per l'errore.
            let stderrTail = '';
            ffmpeg.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-300); });

            ffmpeg.on('error', (err) => fail(new Error(`[ffmpeg] ${err.message}`)));
            ffmpeg.on('exit', (code, signal) => {
                // code null = ucciso da un segnale: il file e' a meta'
                if (code === 0) done();
                else fail(new Error(`ffmpeg exit ${code ?? signal}: ${stderrTail.trim().split(/[\r\n]+/).pop()}`));
            });

            response.pipe(ffmpeg.stdin);
            ffmpeg.stdin.on('error', () => { });
            // download interrotto a meta': pipe() non chiude stdin e ffmpeg aspetterebbe per sempre
            response.on('error', (err) => fail(err));
            response.on('close', () => {
                if (!response.complete) fail(new Error('audio download interrupted'));
            });
        });
        req.on('error', (err) => fail(new Error(`[Audio Download] ${err.message}`)));
        // socket fermo (CDN che non risponde): destroy() fa partire 'error' e fail
        req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => req.destroy(new Error('download timeout')));
        // download lento ma mai fermo: il timeout del socket non scatterebbe
        deadline = setTimeout(() => fail(new Error('audio download took too long')), DOWNLOAD_DEADLINE_MS);
    });
}

/**
 * Scarica l'audio di un video YouTube via yt-dlp e lo converte in mp3.
 * @param {string} youtubeUrl
 * @returns {Promise<string>} percorso del file mp3 generato
 */
function downloadYtdlpToMp3(youtubeUrl) {
    const cookiePath = path.resolve(process.cwd(), 'cookies.txt');
    const outPath = tmpMp3Path();

    return new Promise((resolve, reject) => {
        const ytdlpArgs = [
            '--extractor-args', 'youtube:player_client=web_embedded',
            '--extractor-args', 'youtube:skip=hls',
            '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            '--referer', 'https://www.youtube.com/',
            '--socket-timeout', '30',
            '--retries', '5',
            '--fragment-retries', '5',
            ...(fs.existsSync(cookiePath) ? ['--cookies', cookiePath] : []),
            '-f', 'bestaudio/best',
            '--no-playlist',
            '-o', '-',
            youtubeUrl,
        ];

        const ytdlp = spawn('yt-dlp', ytdlpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        const ffmpeg = spawn(ffmpegPath, [
            '-i', 'pipe:0',
            '-t', String(CLIP_SECONDS),
            '-vn',
            '-c:a', 'libmp3lame',
            '-b:a', '128k',
            '-y', outPath,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });

        let errorOccurred = false;
        const fail = (err) => {
            if (errorOccurred) return;
            errorOccurred = true;
            ytdlp.kill('SIGKILL');
            ffmpeg.kill('SIGKILL');
            cleanupPartial(outPath);
            reject(err);
        };

        ytdlp.on('error', (err) => fail(new Error(`[yt-dlp] ${err.message}`)));
        ytdlp.stderr.on('data', (data) => {
            const msg = data.toString();
            if (msg.includes('bot') || msg.toLowerCase().includes('sign in')) {
                fail(new Error('YouTube bot detection'));
            }
        });

        ffmpeg.on('error', (err) => fail(new Error(`[ffmpeg] ${err.message}`)));
        ffmpeg.on('exit', (code) => {
            if (errorOccurred) return;
            if (code !== 0 && code !== null) {
                fail(new Error(`ffmpeg exit code ${code}`));
                return;
            }
            resolve(outPath);
        });

        ytdlp.stdout.pipe(ffmpeg.stdin);
        ytdlp.stdout.on('error', () => { });
        ffmpeg.stdin.on('error', () => { });
    });
}

async function searchSong(query) {
    try {
        const playdl = require('play-dl');
        const results = await playdl.search(query, { limit: 1 });
        if (!results.length) return null;
        return results[0];
    } catch (error) {
        console.error('[YouTube] search error:', error.message);
        return null;
    }
}

// metodo 2 (locale e vps) -> ricerca su iTunes
async function searchItunesTracks(query) {
    try {
        const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=${PREVIEW_SEARCH_LIMIT}`);
        return (data.results ?? []).filter(t => t.previewUrl).map(track => ({
            name: track.trackName,
            artist: track.artistName,
            album: track.collectionName,
            preview_url: track.previewUrl,
        }));
    } catch (error) {
        console.error('[iTunes] search error:', error.message);
        return [];
    }
}

// metodo 3 (locale e vps) -> ricerca su Deezer
async function searchDeezerTracks(query) {
    try {
        const data = await fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${PREVIEW_SEARCH_LIMIT}`);
        return (data.data ?? []).filter(t => t.preview && t.readable !== false).map(track => ({
            name: track.title,
            artist: track.artist?.name,
            album: track.album?.title,
            preview_url: track.preview,
            isrc: track.isrc,
        }));
    } catch (error) {
        console.error('[Deezer] search error:', error.message);
        return [];
    }
}

// metodo 1 (locale e vps) -> Deezer per ISRC, il brano esatto di Spotify
// (prima era la preview_url di Spotify, tolta: con le credenziali client e' sempre
// null, e chiedeva un token nuovo a ogni round.)
async function searchDeezerByIsrc(isrc) {
    try {
        const track = await fetchJson(`https://api.deezer.com/track/isrc:${encodeURIComponent(isrc)}`);
        // readable false = non ascoltabile qui, e la preview arriva vuota
        if (track.error || !track.preview || track.readable === false) return null;
        return {
            name: track.title,
            artist: track.artist?.name,
            album: track.album?.title,
            preview_url: track.preview,
        };
    } catch (error) {
        console.error('[Deezer] ISRC lookup error:', error.message);
        return null;
    }
}

/**
 * Trova la preview del brano esatto della domanda: prima per ISRC su Deezer, poi per
 * titolo e artista su iTunes e Deezer, tenendo solo un risultato che sia davvero quel
 * brano (questions.isSameSong). Prima si prendeva il primo risultato della search, e
 * capitava di sentire una canzone diversa da quella da indovinare.
 * @param {Object} track - track Spotify (o della sfida del giorno)
 * @returns {Promise<Object|null>} { preview_url, source, name, artist, ... }
 */
async function findPreview(track) {
    const isrc = track.isrc || track.external_ids?.isrc;
    if (isrc) {
        const exact = await searchDeezerByIsrc(isrc);
        if (exact) return { ...exact, source: 'deezer' };
    }

    const query = `${cleanTitle(track.name) || track.name} ${track.artists[0].name}`;
    const itunes = (await searchItunesTracks(query)).find(c => isSameSong(c, track));
    if (itunes) return { ...itunes, source: 'itunes' };

    const deezer = await searchDeezerTracks(query);
    const match = (isrc && deezer.find(c => c.isrc === isrc)) || deezer.find(c => isSameSong(c, track));
    if (match) return { ...match, source: 'deezer' };

    console.warn('[Preview] Nessuna preview corrisponde a:', query);
    return null;
}

/**
 * Trova un estratto audio pronto (mp3, ~15s) per una track: la preview esatta da
 * Deezer o iTunes (findPreview; nessuno dei due ha bot detection, funzionano anche da
 * datacenter). Su DEPLOY_ENV=vps si ferma qui e lancia NO_LOCAL_STREAM (YouTube è
 * bloccato dai datacenter) cosi il chiamante passa alla traccia successiva;
 * altrimenti prova anche YouTube.
 * @param {Object} track - track Spotify (o della sfida del giorno)
 * @returns {Promise<{filePath: string, source: string}>}
 */
async function createAudioClipSmart(track) {
    const isVps = process.env.DEPLOY_ENV === 'vps';
    const query = `${cleanTitle(track.name) || track.name} ${track.artists[0].name}`;

    console.log('[Audio Clip Smart] Cerco:', query);

    try {
        const preview = await findPreview(track);
        if (preview) {
            const filePath = await downloadToMp3(preview.preview_url);
            return { filePath, source: preview.source };
        }
    } catch (err) {
        console.warn('[Audio Clip Smart] Preview failed:', err.message);
    }

    if (isVps) throw new Error('NO_LOCAL_STREAM');

    try {
        const video = await searchSong(query);
        if (video && video.url) {
            const filePath = await downloadYtdlpToMp3(video.url);
            return { filePath, source: 'youtube' };
        }
    } catch (err) {
        console.warn('[Audio Clip Smart] YouTube failed:', err.message);
    }

    throw new Error('Impossibile trovare la canzone su nessuna piattaforma');
}

module.exports = { createAudioClipSmart, findPreview, downloadToMp3 };
