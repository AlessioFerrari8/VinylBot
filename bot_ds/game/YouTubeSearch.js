const { execSync, spawn } = require('child_process');
const ytsr = require('@distube/ytsr');
const ffmpegPath = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { PassThrough } = require('stream');
const { cleanTitle } = require('./trackPool');
const { isSameSong } = require('./questions');

// Ogni chiamata HTTP ha un tetto: un servizio che non risponde non deve tenere fermo
// il round (il passaggio al round dopo aspetta l'audio).
const FETCH_TIMEOUT_MS = 4000;
const DOWNLOAD_TIMEOUT_MS = 5000;




async function searchSong(query) {
    try {
        const playdl = require('play-dl')
        // faccio una ricerca su yt
        console.log('Searching for:', query);
        const results = await playdl.search(query, { limit: 1 });

        if (!results.length) return null;
        console.log('Found video:', results[0].title);

        // per vedere come è fatto l'oggetto
        console.log('Song object:', JSON.stringify(results[0], null, 2));
        // solo il primo
        return results[0];
    } catch (error) {
        console.error('YouTube search error:', error);
        return null;
    }
}

// Quanti risultati guardare nelle search di iTunes e Deezer: il primo spesso e' una
// cover, un karaoke o un omonimo, il brano giusto di solito e' entro i primi 10.
const PREVIEW_SEARCH_LIMIT = 10;

async function fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

/** Brano Deezer esatto dal codice ISRC di Spotify: e' la stessa registrazione. */
async function searchDeezerByIsrc(isrc) {
    try {
        const track = await fetchJson(`https://api.deezer.com/track/isrc:${encodeURIComponent(isrc)}`);
        // readable false = non ascoltabile qui, e la preview arriva vuota
        if (track.error || !track.preview || track.readable === false) return null;
        return {
            name: track.title,
            artist: track.artist?.name,
            album: track.album?.title,
            image: track.album?.cover_medium,
            preview_url: track.preview,
            duration: track.duration * 1000,
        };
    } catch (error) {
        console.error('[Deezer] ISRC lookup error:', error.message);
        return null;
    }
}

/** @returns {Promise<Object[]>} risultati iTunes con preview */
async function searchItunesTracks(query) {
    try {
        const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=${PREVIEW_SEARCH_LIMIT}`);
        return (data.results ?? []).filter(t => t.previewUrl).map(track => ({
            name: track.trackName,
            artist: track.artistName,
            album: track.collectionName,
            image: track.artworkUrl100,
            preview_url: track.previewUrl,
            duration: track.trackTimeMillis,
        }));
    } catch (error) {
        console.error('[iTunes] Search error:', error.message);
        return [];
    }
}

/** @returns {Promise<Object[]>} risultati Deezer con preview */
async function searchDeezerTracks(query) {
    try {
        const data = await fetchJson(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${PREVIEW_SEARCH_LIMIT}`);
        return (data.data ?? []).filter(t => t.preview && t.readable !== false).map(track => ({
            name: track.title,
            artist: track.artist?.name,
            album: track.album?.title,
            image: track.album?.cover_medium,
            preview_url: track.preview,
            duration: track.duration * 1000,
            isrc: track.isrc,
        }));
    } catch (error) {
        console.error('[Deezer] Search error:', error.message);
        return [];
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
    if (track.isrc || track.external_ids?.isrc) {
        const exact = await searchDeezerByIsrc(track.isrc || track.external_ids.isrc);
        if (exact) return { ...exact, source: 'deezer' };
    }

    const query = `${cleanTitle(track.name) || track.name} ${track.artists[0].name}`;
    const itunes = (await searchItunesTracks(query)).find(c => isSameSong(c, track));
    if (itunes) return { ...itunes, source: 'itunes' };

    const deezer = await searchDeezerTracks(query);
    const isrc = track.isrc || track.external_ids?.isrc;
    const match = (isrc && deezer.find(c => c.isrc === isrc)) || deezer.find(c => isSameSong(c, track));
    if (match) return { ...match, source: 'deezer' };

    console.warn('[Preview] Nessuna preview corrisponde a:', query);
    return null;
}

async function createAudioStream(youtubeUrl) {
    const { StreamType } = require('@discordjs/voice');
    
    // Primo tentativo: play-dl (più veloce)
    try {
        const playdl = require('play-dl');
        
        console.log('\n[Audio Stream] Creating stream from:', youtubeUrl);
        console.log('[Audio Stream] Tentativo 1: play-dl...');
        
        const stream = await playdl.stream(youtubeUrl, {
            discordPlayerCompatibility: true
        });
        
        console.log('[Audio Stream] ✅ Stream creato con play-dl');
        
        return {
            stream: stream.stream,
            type: StreamType.WebmOpus
        };
    } catch (error) {
        console.warn('[Audio Stream] ⚠️  play-dl fallito:', error.message);
        console.log('[Audio Stream] Tentativo 2: yt-dlp con cookies...');
        
        // Fallback: yt-dlp (bypass migliore con cookies)
        try {
            return await createAudioStreamYtdlp(youtubeUrl);
        } catch (ytdlpError) {
            console.error('[Audio Stream Error] Entrambi i metodi falliti');
            throw new Error(`Impossibile creare stream audio: ${error.message} | Fallback fallito: ${ytdlpError.message}`);
        }
    }
}

async function createAudioStreamFromURL(audioUrl, durationSecs = 20) {
    const { StreamType } = require('@discordjs/voice');

    console.log('[Audio Stream] Creating stream from URL:', audioUrl.slice(0, 60) + '...');

    return new Promise((resolve, reject) => {
        const httpModule = audioUrl.startsWith('https') ? https : require('http');
        
        const req = httpModule.get(audioUrl, (response) => {
            if (response.statusCode !== 200) {
                response.resume(); // scarta il corpo e libera il socket
                reject(new Error(`HTTP ${response.statusCode} from audio URL`));
                return;
            }

            console.log('[Audio Stream] Downloaded audio, processing with ffmpeg...');

            // Convert to Opus using ffmpeg
            const ffmpeg = spawn(ffmpegPath, [
                '-i', 'pipe:0',
                '-t', String(durationSecs),
                '-c:a', 'libopus',
                '-f', 'ogg',
                '-ar', '48000',
                '-ac', '2',
                '-b:a', '128k',
                'pipe:1'
            ], { stdio: ['pipe', 'pipe', 'pipe'] });

            // settled: garantisce resolve/reject una volta sola. Fondamentale non risolvere
            // finché non sappiamo che ffmpeg sta davvero producendo output: prima si risolveva
            // subito in modo sincrono, quindi un fallimento successivo (reject) era un no-op e
            // uno stream "rotto" arrivava comunque all'AudioPlayer di Discord.
            let settled = false;
            const settleResolve = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(dataTimeout);
                resolve(value);
            };
            const settleReject = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(dataTimeout);
                // niente processi o download orfani se lo stream non parte
                ffmpeg.kill('SIGKILL');
                response.destroy();
                reject(err);
            };

            ffmpeg.on('error', (err) => settleReject(new Error(`[ffmpeg] ${err.message}`)));

            ffmpeg.on('exit', (code) => {
                if (code !== 0 && code !== null) {
                    console.error(`[ffmpeg] Process exited with code ${code}`);
                    settleReject(new Error(`ffmpeg exit code ${code}`));
                }
            });

            response.pipe(ffmpeg.stdin);

            // Download interrotto dopo i primi dati (CDN, rete): non e' un errore, ffmpeg
            // chiude la clip con quello che e' arrivato (vedi 'close' sotto). Prima, se
            // ffmpeg non aveva ancora scritto niente (server carico), la clip si scartava.
            // Senza dati invece non c'e' clip: si passa al brano dopo.
            let received = 0;
            response.on('data', (chunk) => { received += chunk.length; });
            response.on('error', (err) => {
                if (!received) settleReject(err);
            });

            ffmpeg.stdin.on('error', () => { });

            // Dopo il resolve lo stream e' dell'AudioPlayer e settleReject non fa piu' niente.
            // Download interrotto a meta' (CDN, timeout): pipe() non chiude stdin, ffmpeg
            // aspetterebbe altri dati per sempre e la clip non finirebbe mai. Con end()
            // chiude la clip con quello che ha.
            response.once('close', () => {
                if (!response.complete) ffmpeg.stdin.end();
            });
            // Stream chiuso (finito, round passato, audio scartato): ffmpeg e il download
            // non servono piu'. Se ffmpeg sta aspettando dati non se ne accorgerebbe da solo.
            ffmpeg.stdout.once('close', () => {
                ffmpeg.kill('SIGKILL');
                response.destroy();
            });

            // 'readable' segnala che ci sono dati pronti SENZA consumarli (a differenza di
            // 'data', che metterebbe lo stream in flowing mode e farebbe perdere il primo
            // chunk a chi lo consuma dopo, cioè l'AudioResource di Discord).
            ffmpeg.stdout.once('readable', () => {
                settleResolve({
                    stream: ffmpeg.stdout,
                    type: StreamType.OggOpus
                });
            });

            const dataTimeout = setTimeout(() => {
                console.error('[Audio Stream] Timeout: no data from ffmpeg in 3 seconds');
                settleReject(new Error('Audio stream timeout - no data received'));
            }, 3000);
        });
        req.on('error', (err) => {
            reject(new Error(`[Audio Download] ${err.message}`));
        });
        // socket fermo (CDN che non risponde): destroy() fa partire 'error' e il reject
        req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => req.destroy(new Error('download timeout')));
    });
}

let cookieCopy = null;

/**
 * cookies.txt per yt-dlp, o null se non c'e' o non si legge.
 * In Docker il file e' montato in sola lettura, ma yt-dlp riscrive i cookie a fine
 * download: gli passo una copia in tmpdir, fatta una volta sola.
 */
function usableCookiePath() {
    if (cookieCopy && fs.existsSync(cookieCopy)) return cookieCopy;

    // uso process.cwd cosi funziona sia in locale che in deploy
    const source = path.resolve(process.cwd(), 'cookies.txt');
    try {
        // se il file manca, docker crea una cartella al suo posto
        if (!fs.statSync(source).isFile()) throw new Error('not a file');
        const copy = path.join(os.tmpdir(), 'vinylbot-cookies.txt');
        fs.copyFileSync(source, copy);
        fs.chmodSync(copy, 0o600);
        console.log('[Sistema] cookies.txt trovato con successo.');
        cookieCopy = copy;
        return copy;
    } catch (err) {
        console.warn(`[Avviso] cookies.txt non usabile (${err.code || err.message}), continuiamo senza:`, source);
        return null;
    }
}

// BACKUP - Versione yt-dlp + ffmpeg (fallback quando play-dl fallisce)
async function createAudioStreamYtdlp(youtubeUrl) {
    const { StreamType } = require('@discordjs/voice');

    console.log('\n[Audio Stream] Starting yt-dlp download from:', youtubeUrl);

    const cookiePath = usableCookiePath();

    return new Promise((resolve, reject) => {
        // scarico la canzone con opzioni anti-bot più aggressive
        const ytdlpArgs = [
            // Prova multiple client in sequenza per bypass bot detection
            '--extractor-args', 'youtube:player_client=web_embedded',
            '--extractor-args', 'youtube:skip=hls',
            // Headers e user-agent spoofing
            '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            '--referer', 'https://www.youtube.com/',
            // Timeout e retry settings
            '--socket-timeout', '30',
            '--retries', '5',
            '--fragment-retries', '5',
            // Cookies per autenticazione
            ...(cookiePath ? ['--cookies', cookiePath] : []),
            // Audio format
            '-f', 'bestaudio/best',
            '--no-playlist',
            '--audio-format', 'opus',
            '--audio-quality', '192',
            // Output
            '-o', '-',
            youtubeUrl
        ];

        const ytdlp = spawn('yt-dlp', ytdlpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

        // taglio con ffmpeg
        const ffmpeg = spawn(ffmpegPath, [
            '-i', 'pipe:0',
            '-t', '30',
            '-c:a', 'libopus',
            '-f', 'ogg',
            '-ar', '48000',
            '-ac', '2',
            '-b:a', '128k',
            'pipe:1'
        ], { stdio: ['pipe', 'pipe', 'pipe'] });

        // settled: stesso pattern di createAudioStreamFromURL — non risolvere finché non
        // sappiamo che ffmpeg produce davvero output, altrimenti un reject successivo è un
        // no-op e uno stream "rotto" arriva comunque all'AudioPlayer.
        let settled = false;
        let isBotDetection = false;
        const settleResolve = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(dataTimeout);
            resolve(value);
        };
        const settleReject = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(dataTimeout);
            // niente processi orfani se lo stream non parte
            ytdlp.kill('SIGKILL');
            ffmpeg.kill('SIGKILL');
            reject(err);
        };

        // Stream chiuso (finito, round passato, audio scartato): senza kill yt-dlp resta
        // fermo a scrivere su una pipe che nessuno legge, e ffmpeg ad aspettare dati.
        ffmpeg.stdout.once('close', () => {
            ytdlp.kill('SIGKILL');
            ffmpeg.kill('SIGKILL');
        });

        // Gestisci errori di yt-dlp
        ytdlp.on('error', (err) => settleReject(new Error(`[yt-dlp] ${err.message}`)));

        ytdlp.on('exit', (code, signal) => {
            if (code !== 0 && code !== null) {
                console.error(`[yt-dlp] Process exited with code ${code}`);
                if (isBotDetection) {
                    settleReject(new Error(`YouTube bot detection - yt-dlp exit code ${code}`));
                } else {
                    settleReject(new Error(`yt-dlp exit code ${code}`));
                }
            }
        });

        ytdlp.stderr.on('data', (data) => {
            const msg = data.toString();
            if (msg.includes('bot') || msg.includes('sign in') || msg.includes('Sign in')) {
                console.error('[yt-dlp] Bot detection detected!');
                isBotDetection = true;
                // Kill sia yt-dlp che ffmpeg immediatamente
                ytdlp.kill('SIGKILL');
                ffmpeg.kill('SIGKILL');
                settleReject(new Error('YouTube bot detection - aborting stream'));
            } else if (msg.includes('ERROR')) {
                console.error('[yt-dlp] Error:', msg.slice(0, 150));
            }
        });

        // Gestisci errori di ffmpeg
        ffmpeg.on('error', (err) => settleReject(new Error(`[ffmpeg] ${err.message}`)));

        ffmpeg.on('exit', (code) => {
            if (code !== 0 && code !== null) {
                console.error(`[ffmpeg] Process exited with code ${code}`);
                settleReject(new Error(`ffmpeg exit code ${code}`));
            }
        });

        console.log('[Audio Stream] Piping yt-dlp output to ffmpeg...');
        ytdlp.stdout.pipe(ffmpeg.stdin);

        ytdlp.stdout.on('error', () => { });
        ytdlp.stdin?.on('error', () => { });
        ffmpeg.stdin.on('error', () => { });

        // 'readable' segnala dati pronti SENZA consumarli (a differenza di 'data', che
        // metterebbe lo stream in flowing mode e farebbe perdere il primo chunk
        // all'AudioResource di Discord che lo consuma dopo).
        ffmpeg.stdout.once('readable', () => {
            settleResolve({
                stream: ffmpeg.stdout,
                type: StreamType.OggOpus
            });
        });

        const dataTimeout = setTimeout(() => {
            console.error('[Audio Stream] Timeout: no data from ffmpeg in 3 seconds');
            ytdlp.kill('SIGKILL');
            ffmpeg.kill('SIGKILL');
            settleReject(new Error('Audio stream creation timeout'));
        }, 3000);
    });
}

// BACKUP - Versione yt-dlp + ffmpeg (in caso play-dl fallisca)
// async function createAudioStreamYtdlp(youtubeUrl) {
//     const { StreamType } = require('@discordjs/voice');
//
//     console.log('\n[Audio Stream] Starting download from:', youtubeUrl);
//
//     // uso process.cwd cosi funziona sia in locale che in deploy
//     const cookiePath = path.resolve(process.cwd(), 'cookies.txt');
//     if (fs.existsSync(cookiePath)) {
//         console.log('[Sistema] File cookies.txt trovato con successo.');
//     } else {
//         console.error('[Errore] cookies.txt NON trovato nel percorso:', cookiePath);
//     }
//
//     // scarico la canzone
//     const ytdlp = spawn('yt-dlp', [
//         '--extractor-args', 'youtube:player_client=android', // Forza il client Android
//         '--socket-timeout', '30',     // Timeout di connessione
//         '-f', 'bestaudio',
//         '--no-playlist',
//         '--cookies', cookiePath,
//         '-o', '-',
//         youtubeUrl
//     ], { stdio: ['ignore', 'pipe', 'pipe'] });
//
//     // taglio con ffmpeg
//     const ffmpeg = spawn(ffmpegPath, [
//         '-i', 'pipe:0',
//         '-t', '30',
//         '-c:a', 'libopus',
//         '-f', 'ogg',
//         '-ar', '48000',
//         '-ac', '2',
//         '-b:a', '128k',
//         'pipe:1'
//     ], { stdio: ['pipe', 'pipe', 'pipe'] });
//
//     // Gestisci errori di yt-dlp
//     ytdlp.on('error', (err) => {
//         console.error('[yt-dlp Error]', err.message);
//     });
//
//     ytdlp.on('exit', (code, signal) => {
//         if (code !== 0 && code !== null) {
//             console.warn(`[yt-dlp] Process exited with code ${code}, signal: ${signal}`);
//         }
//     });
//
//     ytdlp.stderr.on('data', (data) => {
//         console.warn('[yt-dlp stderr]', data.toString().slice(0, 100));
//     });
//
//     ffmpeg.on('error', (err) => {
//         console.error('[ffmpeg Error]', err.message);
//     });
//
//     ffmpeg.on('exit', (code, signal) => {
//         if (code !== 0 && code !== null) {
//             console.warn(`[ffmpeg] Process exited with code ${code}, signal: ${signal}`);
//         }
//     });
//
//     ffmpeg.stderr.on('data', (data) => {
//         // Puoi commentare questo console.warn se intasa troppo la console, 
//         // ffmpeg stampa un sacco di roba su stderr per natura.
//     });
//
//     console.log('[Audio Stream] Piping yt-dlp output to ffmpeg...');
//     ytdlp.stdout.pipe(ffmpeg.stdin);
//
//     ytdlp.stdout.on('error', () => { });
//     ytdlp.stdin?.on('error', () => { });
//     ffmpeg.stdin.on('error', () => { });
//
//     return { stream: ffmpeg.stdout, type: StreamType.OggOpus };
// }

// Versione Invidious (backup - attualmente non funzionante)
async function createAudioStreamInvidious(youtubeUrl) {
    const { StreamType } = require('@discordjs/voice');

    // Estrai l'ID del video dall'URL di YouTube
    const urlObj = new URL(youtubeUrl);
    const videoId = urlObj.searchParams.get('v');
    if (!videoId) throw new Error('URL YouTube non valido');

    console.log(`[Invidious] Richiedo audio per video ID: ${videoId}`);

    // Ottieni l'URL diretto dell'audio da Invidious
    const audioUrl = await getInvidiousAudioUrl(videoId);
    console.log(`[Invidious] URL audio ottenuto: ${audioUrl}`);

    // Crea uno stream PassThrough per veicolare i dati audio
    const audioStream = new PassThrough();

    // Scarica l'audio con una semplice richiesta HTTPS
    const request = https.get(audioUrl, (response) => {
        if (response.statusCode !== 200) {
            audioStream.destroy(new Error(`HTTP ${response.statusCode} da Invidious`));
            return;
        }
        response.pipe(audioStream);
    });

    request.on('error', (err) => {
        audioStream.destroy(err);
    });

    // Restituisci lo stream nella forma che Discord voice richiede
    return {
        stream: audioStream,
        type: StreamType.Arbitrary   // Invidious restituisce tipicamente opus o aac, ok così
    };
}


async function getInvidiousAudioUrl(videoId) {
    // Lista di istanze pubbliche di Invidious (aggiornata a marzo 2025)
    const instances = [
        'https://yewtu.be',
        'https://invidious.snopyta.org',
        'https://inv.bp.projectsegfau.lt',
        'https://inv.riverside.rocks',
        'https://invidious.flokinet.net',
        'https://inv.vern.cc'
    ];

    for (const instance of instances) {
        try {
            const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!res.ok) continue;

            const data = await res.json();
            if (data.error) continue;

            // Cerca il miglior stream audio (opus o m4a)
            const audioFormat = data.formatStreams?.find(f => 
                f.audioBitrate && (f.type.includes('audio/webm') || f.type.includes('audio/mp4'))
            );
            if (audioFormat) return audioFormat.url;

            // Fallback: primo formato che contiene audio
            const anyAudio = data.formatStreams?.find(f => f.audioBitrate);
            if (anyAudio) return anyAudio.url;
        } catch (err) {
            console.warn(`Invidious instance ${instance} failed:`, err.message);
        }
    }
    throw new Error('No invidious instances found');
}

/**
 * Crea uno stream audio per una track. Prima la preview esatta (Deezer per ISRC, poi
 * iTunes e Deezer per titolo e artista, vedi findPreview): nessuno dei due ha bot
 * detection, funzionano anche da datacenter. La preview di Spotify non si usa piu':
 * con le credenziali client preview_url e' sempre null.
 * Senza una preview giusta la catena dipende da DEPLOY_ENV:
 * - "vps": lancia NO_LOCAL_STREAM — YouTube non funziona da datacenter, quindi
 *   GameManager passa alla traccia successiva.
 * - altrimenti (locale): YouTube/play-dl, poi Invidious, poi yt-dlp con cookies.
 *
 * @param {Object} track - track Spotify (o della sfida del giorno)
 * @returns {Promise<{stream, type, source}>} Stream audio pronto per Discord
 */
async function createAudioStreamSmart(track) {
    const isVps = process.env.DEPLOY_ENV === 'vps';
    const query = `${cleanTitle(track.name) || track.name} ${track.artists[0].name}`;

    console.log('\n[Audio Stream Smart] Tentando di trovare:', query);

    try {
        const preview = await findPreview(track);
        if (preview) {
            console.log(`[Audio Stream Smart] Found on ${preview.source}:`, preview.name, '-', preview.artist);
            const stream = await createAudioStreamFromURL(preview.preview_url, 20);
            return { ...stream, source: preview.source, metadata: preview };
        }
    } catch (previewError) {
        console.warn('[Audio Stream Smart] Preview failed:', previewError.message);
    }

    // successivo tentativo in base a piattaforma
    if(isVps) {
        // non ha senso provare yt, non funziona
        throw new Error('NO_LOCAL_STREAM'); // passo ai file locali
    } else { // provo tutti gli altri
        // YouTube/play-dl
        console.log('[Audio Stream Smart] Tentativo 2: YouTube (play-dl)...');
        try {
            const youtubeVideo = await searchSong(query);
            if (youtubeVideo && youtubeVideo.url) {
                console.log('[Audio Stream Smart] Found on YouTube:', youtubeVideo.title);
                const stream = await createAudioStream(youtubeVideo.url);
                return {
                    ...stream,
                    source: 'youtube',
                    metadata: youtubeVideo
                };
            }
        } catch (ytError) {
            console.warn('[Audio Stream Smart] YouTube failed:', ytError.message);
        }
    
        // Invidious 
        console.log('[Audio Stream Smart] Tentativo 3: Invidious (no bot detection)...');
        try {
            const youtubeVideo = await searchSong(query);
            if (youtubeVideo && youtubeVideo.url) {
                const urlObj = new URL(youtubeVideo.url);
                const videoId = urlObj.searchParams.get('v');
                if (videoId) {
                    console.log('[Audio Stream Smart] Trying Invidious for:', videoId);
                    const audioUrl = await getInvidiousAudioUrl(videoId);
                    console.log('[Audio Stream Smart] Got Invidious URL, creating stream...');
                    const stream = await createAudioStreamFromURL(audioUrl, 20);
                    console.log('[Audio Stream Smart] Stream creato con Invidious!');
                    return {
                        ...stream,
                        source: 'invidious',
                        metadata: youtubeVideo
                    };
                }
            }
        } catch (invidiousError) {
            console.warn('[Audio Stream Smart] Invidious failed:', invidiousError.message);
        }
    
        // yt-dlp 
        console.log('[Audio Stream Smart] Tentativo 4: yt-dlp diretto...');
        try {
            const youtubeVideo = await searchSong(query);
            if (youtubeVideo && youtubeVideo.url) {
                const stream = await createAudioStreamYtdlp(youtubeVideo.url);
                return {
                    ...stream,
                    source: 'yt-dlp',
                    metadata: youtubeVideo
                };
            }
        } catch (ytdlpError) {
            console.warn('[Audio Stream Smart] yt-dlp failed:', ytdlpError.message);
        }
    
        console.error('[Audio Stream Smart] Tutti i metodi falliti!');
        throw new Error('Impossibile trovare la canzone su nessuna piattaforma');
    }

}


module.exports = {
    searchSong,
    searchItunesTracks,
    searchDeezerTracks,
    searchDeezerByIsrc,
    findPreview,
    createAudioStream,
    createAudioStreamFromURL,
    createAudioStreamYtdlp,
    createAudioStreamInvidious,
    createAudioStreamSmart
}