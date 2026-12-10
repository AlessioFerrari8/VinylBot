/**
 * Domande, risposte e hint delle tre modalita' (titolo, artista, anno).
 * File identico in bot_ds e bot_slack.
 */

const { cleanTitle } = require('./trackPool');

// Il primo hint cade dopo la fine della clip (15 s su Slack, 20 su Discord): chi
// ascolta tutta la clip deve avere il tempo di rispondere prima di ricevere aiuti.
// L'ultimo lascia 4 s per scrivere prima della fine del round (30 s).
const HINT_SCHEDULE_MS = [16000, 22000, 26000];

// Quota cumulativa delle lettere nascoste svelata a ogni hint. Il primo svela gia'
// qualcosa: con 0 mostrava solo le iniziali, arrivava presto e non aiutava.
const HINT_REVEAL_RATIO = [0.2, 0.45, 0.7];

/**
 * Costruisce la domanda di un round a partire dalla track Spotify.
 * @param {'song'|'artist'|'year'} mode
 */
function buildQuestion(track, mode, source) {
    const title = cleanTitle(track.name) || track.name;
    const artist = track.artists[0].name;
    const year = parseInt(track.album?.release_date, 10) || null;
    const answer = mode === 'artist' ? artist : mode === 'year' ? String(year) : title;
    return { mode, title, artist, year, answer, source };
}

/** Normalizzazione per il confronto: minuscole, niente parentesi/suffissi/punteggiatura. */
function normalize(str) {
    return str
        .toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/\(.*\)|\[.*\]/g, '')
        // stessa regola di cleanTitle: via solo il suffisso " - Remastered"
        .replace(/\s[-–—]\s.*/, '')
        // i trattini interni separano parole: "Anti-Hero" -> "anti hero"
        .replace(/[-–—]/g, ' ')
        .replace(/[‘’´`]/g, "'")
        .replace(/&/g, 'and')
        .replace(/[.,!?;:'"]/g, '')
        .replace(/^the\s+/, '')
        .trim()
        .replace(/\s+/g, ' ');
}

/** Forma senza spazi: "anti hero" e "antihero" sono la stessa risposta. */
function compact(str) {
    return str.replace(/\s+/g, '');
}

/**
 * Volutamente sincrona: i RoundHandler la usano come lock atomico.
 * Anno: vale "1994" o "94".
 */
function isCorrectAnswer(guess, question) {
    if (!question || typeof guess !== 'string') return false;
    if (question.mode === 'year') {
        const digits = guess.trim().match(/^'?(\d{2}|\d{4})$/)?.[1];
        if (!digits || !question.year) return false;
        return digits.length === 4
            ? Number(digits) === question.year
            : digits === String(question.year).slice(2);
    }
    const expected = normalize(question.answer);
    if (!expected) return false;
    const given = normalize(guess);
    return given === expected || compact(given) === compact(expected);
}

// Versioni che non sono il brano originale: se la clip e' una di queste, non e' la
// canzone della domanda.
const NOT_ORIGINAL = /karaoke|instrumental|originally performed|tribute/i;
// Varianti accettate solo se lo e' anche il brano di Spotify (un titolo "Live" vuole
// la clip live, uno in studio no).
const VARIANT_WORDS = ['live', 'remix', 'acoustic', 'demo', 'cover'];

function variantsOf(name) {
    const words = new Set(name.toLowerCase().split(/[^\p{L}\p{N}]+/u));
    return VARIANT_WORDS.filter(w => words.has(w));
}

// "<parola> Version/Edit/Mix": se la parola non e' nel titolo di Spotify e' un'altra
// incisione ("Bailando - Spanish Version" contro "Bailando (English Version)").
// Queste invece non cambiano la canzone.
const VERSION_TAG = /(\p{L}+)\s+(version|edit|mix)\b/giu;
const NEUTRAL_TAGS = new Set([
    'album', 'single', 'original', 'full', 'length', 'radio', 'lp', 'extended', 'remastered',
    'remaster', 'mono', 'stereo', 'edited', 'short', 'long', 'explicit', 'clean', 'main', 'studio',
]);

function hasForeignVersion(candidateName, trackName) {
    const wanted = trackName.toLowerCase();
    return [...candidateName.matchAll(VERSION_TAG)]
        .map(m => m[1].toLowerCase())
        .some(word => !NEUTRAL_TAGS.has(word) && !wanted.includes(word));
}

/**
 * La preview trovata su iTunes/Deezer e' davvero il brano di Spotify? L'artista deve
 * contenere quello principale di Spotify e il titolo deve iniziare con il titolo pulito
 * (a parola intera: "Love" non vale per "Lovely").
 * @param {{name: string, artist: string, album?: string}} candidate
 * @param {Object} track - track Spotify
 */
function isSameSong(candidate, track) {
    if (!candidate?.name || !candidate.artist) return false;
    const text = `${candidate.name} ${candidate.artist} ${candidate.album ?? ''}`;
    if (NOT_ORIGINAL.test(text) && !NOT_ORIGINAL.test(track.name)) return false;

    const wanted = variantsOf(track.name);
    if (variantsOf(candidate.name).some(w => !wanted.includes(w))) return false;
    if (hasForeignVersion(candidate.name, track.name)) return false;

    const artist = compact(normalize(track.artists[0].name));
    if (!artist || !compact(normalize(candidate.artist)).includes(artist)) return false;

    const title = normalize(cleanTitle(track.name) || track.name);
    const found = normalize(candidate.name);
    if (!title) return true;
    return found === title || found.startsWith(`${title} `) || compact(found) === compact(title);
}

function maskText(chars, revealed) {
    return chars.map((ch, i) => (ch === ' ' ? ' ' : revealed.has(i) ? ch : '\\_')).join('');
}

/**
 * Hint su un testo (titolo o artista). Sempre visibili: spazi, punteggiatura e
 * l'iniziale di ogni parola; le altre lettere si svelano in ordine casuale.
 */
function textHints(text) {
    const chars = [...text];
    const revealed = new Set();
    const maskable = [];

    let wordStart = true;
    chars.forEach((ch, i) => {
        if (ch === ' ') { wordStart = true; return; }
        if (!/[\p{L}\p{N}]/u.test(ch)) { revealed.add(i); return; }
        if (wordStart) { revealed.add(i); wordStart = false; return; }
        maskable.push(i);
    });

    for (let i = maskable.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [maskable[i], maskable[j]] = [maskable[j], maskable[i]];
    }

    // revealed si accumula: una lettera gia' svelata non torna coperta
    const hints = HINT_REVEAL_RATIO.map(ratio => {
        maskable.slice(0, Math.floor(maskable.length * ratio)).forEach(i => revealed.add(i));
        return maskText(chars, revealed);
    });
    return hints.filter((hint, i) => i === 0 || hint !== hints[i - 1]);
}

/** Hint sull'anno: decennio, poi finestre che si stringono con l'anno in posizione casuale. */
function yearHints(year) {
    const window = size => {
        const from = year - Math.floor(Math.random() * size);
        return `between ${from} and ${from + size - 1}`;
    };
    return [`the ${Math.floor(year / 10) * 10}s`, window(5), window(3)];
}

/** @returns {string[]} un hint per ogni soglia di HINT_SCHEDULE_MS */
function buildHints(question) {
    if (!question) return [];
    if (question.mode === 'year') return question.year ? yearHints(question.year) : [];
    return textHints(question.answer);
}

/** Cosa rivelare a fine round: "the song was X". */
function revealLabel(question) {
    return { song: 'song', artist: 'artist', year: 'year' }[question.mode] ?? 'song';
}

module.exports = {
    HINT_SCHEDULE_MS, buildQuestion, isCorrectAnswer, buildHints, revealLabel, normalize, isSameSong,
};
