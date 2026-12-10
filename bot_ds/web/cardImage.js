/**
 * Immagine OG della card (1200x630) per l'unfurl su Discord e Slack.
 * Niente emoji nell'immagine: servirebbe un font emoji da 10 MB, quindi si tolgono dal nome.
 * Font: Space Grotesk (latin + latin-ext) dal pacchetto; per gli altri alfabeti (kanji,
 * cirillico, arabo...) satori chiede un font a loadAdditionalAsset, che scarica da
 * Google Fonts un Noto Sans ridotto ai soli caratteri del nome.
 */

const fs = require('fs');
const { Resvg } = require('@resvg/resvg-js');

const fontFile = name => fs.readFileSync(require.resolve(`@fontsource/space-grotesk/files/${name}`));
const FONTS = [
    { file: 'space-grotesk-latin-700-normal.woff', weight: 700 },
    { file: 'space-grotesk-latin-400-normal.woff', weight: 400 },
    { file: 'space-grotesk-latin-ext-700-normal.woff', weight: 700 },
    { file: 'space-grotesk-latin-ext-400-normal.woff', weight: 400 },
    // satori usa un solo font per nome e peso: il sottoinsieme latin-ext ha un nome suo e
    // sta in coda a fontFamily, cosi' i caratteri come ş non finiscono nel fallback
].map(({ file, weight }) => ({
    name: file.includes('latin-ext') ? 'Space Grotesk Ext' : 'Space Grotesk', data: fontFile(file), weight, style: 'normal',
}));

// lingua rilevata da satori -> famiglia Noto su Google Fonts
const NOTO_FAMILY = {
    'ja-JP': 'Noto Sans JP',
    'ko-KR': 'Noto Sans KR',
    'zh-CN': 'Noto Sans SC',
    'zh-TW': 'Noto Sans TC',
    'zh-HK': 'Noto Sans HK',
    'th-TH': 'Noto Sans Thai',
    'bn-IN': 'Noto Sans Bengali',
    'ar-AR': 'Noto Sans Arabic',
    'ta-IN': 'Noto Sans Tamil',
    'ml-IN': 'Noto Sans Malayalam',
    'he-IL': 'Noto Sans Hebrew',
    'te-IN': 'Noto Sans Telugu',
    devanagari: 'Noto Sans Devanagari',
    kannada: 'Noto Sans Kannada',
};
const FALLBACK_FAMILY = 'Noto Sans';
const FONT_TIMEOUT_MS = 3000;
const FONT_CACHE_MAX = 300;
// font gia' scaricati (o la Promise in corso): famiglia + peso + testo -> Buffer|null
const fontCache = new Map();

/** Un font di Google Fonts ridotto ai caratteri di `text`. null se non disponibile. */
async function fetchFont(family, weight, text) {
    const query = `family=${encodeURIComponent(family)}:wght@${weight}&text=${encodeURIComponent(text)}`;
    const css = await (await fetch(`https://fonts.googleapis.com/css2?${query}`, {
        signal: AbortSignal.timeout(FONT_TIMEOUT_MS),
    })).text();
    const url = css.match(/src: url\((.+?)\) format\('(?:opentype|truetype)'\)/)?.[1];
    if (!url) return null;
    const res = await fetch(url, { signal: AbortSignal.timeout(FONT_TIMEOUT_MS) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
}

function cachedFont(family, weight, text) {
    const key = `${family}:${weight}:${text}`;
    if (!fontCache.has(key)) {
        if (fontCache.size >= FONT_CACHE_MAX) fontCache.delete(fontCache.keys().next().value);
        // un errore di rete non resta in cache: la prossima immagine riprova
        const pending = fetchFont(family, weight, text).catch(err => {
            console.warn(`[card] font ${family} unavailable:`, err.message);
            fontCache.delete(key);
            return null;
        });
        fontCache.set(key, pending);
    }
    return fontCache.get(key);
}

/**
 * Chiamata da satori per i caratteri che Space Grotesk non ha. Senza rete il risultato
 * e' vuoto: l'immagine esce comunque, con i quadratini al posto di quei caratteri.
 */
async function loadAdditionalAsset(code, segment) {
    if (code === 'emoji') return [];
    const family = NOTO_FAMILY[code.split('|')[0]] ?? FALLBACK_FAMILY;
    const fonts = await Promise.all([700, 400].map(async weight => {
        const data = await cachedFont(family, weight, segment);
        // nome diverso per ogni pezzo di testo: ogni font scaricato ha solo quei
        // caratteri, e due font con lo stesso nome e peso satori li tratta come uno solo
        return data && {
            name: `${family} fallback ${segment}`, data, weight, style: 'normal',
            lang: code === 'unknown' ? undefined : code.split('|')[0],
        };
    }));
    return fonts.filter(Boolean);
}

// emoji e simboli pittografici: nessun font li ha, meglio toglierli che mostrare quadratini
const PICTOGRAPHIC = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;

/** Nome per l'immagine: senza emoji, spazi compattati, al massimo 18 caratteri. */
function displayName(name) {
    const clean = String(name ?? '').replace(PICTOGRAPHIC, '').replace(/\s+/g, ' ').trim() || 'Player';
    const chars = [...clean]; // per caratteri, non per unita' UTF-16: niente surrogati spezzati
    return chars.length > 18 ? `${chars.slice(0, 17).join('')}…` : clean;
}

const LEVELS = [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']];

/** "Easy 3W 1L · Hard 0W 2L 1D" (pareggi solo se ci sono). null se nessuna partita. */
function vsAiSummary(vsAi) {
    if (!vsAi) return null;
    const parts = LEVELS.filter(([key]) => vsAi[key]).map(([key, label]) => {
        const { wins, losses, draws } = vsAi[key];
        return `${label} ${wins}W ${losses}L${draws ? ` ${draws}D` : ''}`;
    });
    return parts.length ? parts.join(' · ') : null;
}

/** Versione dell'immagine: cambia quando cambiano punti, rank o record contro l'AI. */
function cardVersion(card) {
    const ai = card.vsAi ? LEVELS.map(([key]) => {
        const r = card.vsAi[key];
        return r ? `${r.wins}.${r.losses}.${r.draws}` : '';
    }).join('_') : '';
    return `${card.points}-${card.rank}${ai ? `-${ai}` : ''}`;
}

// satori e' solo ESM: da CommonJS si carica con import dinamico
let satori;
async function loadSatori() {
    satori ??= (await import('satori')).default;
    return satori;
}

/** Le immagini cambiano solo quando cambiano i punti: cache per id + punti. */
const cache = new Map();
const CACHE_MAX = 200;

const el = (style, children = []) => ({ type: 'div', props: { style: { display: 'flex', ...style }, children } });

/** Disco in vinile disegnato con cerchi concentrici: niente asset da caricare. */
function vinyl() {
    const ring = size => el({
        position: 'absolute', width: size, height: size, borderRadius: size,
        border: '2px solid #27272a', left: (360 - size) / 2, top: (360 - size) / 2,
    });
    return el({ position: 'relative', width: 360, height: 360, borderRadius: 360, background: '#111113', flexShrink: 0 }, [
        ring(320), ring(270), ring(220), ring(170),
        el({ position: 'absolute', width: 120, height: 120, borderRadius: 120, left: 120, top: 120, background: '#8b7dff' }),
        el({ position: 'absolute', width: 16, height: 16, borderRadius: 16, left: 172, top: 172, background: '#09090b' }),
    ]);
}

function stat(label, value) {
    return el({ flexDirection: 'column', marginRight: 56 }, [
        el({ fontSize: 24, color: '#a1a1aa', fontWeight: 400 }, label),
        el({ fontSize: 52, color: '#ffffff', lineHeight: 1.1 }, value),
    ]);
}

async function renderCardPng(cardId, card) {
    const key = `${cardId}:${cardVersion(card)}`;
    if (cache.has(key)) return cache.get(key);

    const name = displayName(card.name);
    const aiLine = vsAiSummary(card.vsAi);

    const svg = await (await loadSatori())(
        el({ width: 1200, height: 630, boxSizing: 'border-box', background: '#09090b', color: '#ffffff',
             fontFamily: 'Space Grotesk, Space Grotesk Ext', fontWeight: 700, padding: 64, justifyContent: 'space-between', alignItems: 'stretch' }, [
            el({ flexDirection: 'column', justifyContent: 'space-between', flexGrow: 1, maxWidth: 700 }, [
                el({ fontSize: 32, color: '#8b7dff', lineHeight: 1 }, 'VinylBot'),
                el({ flexDirection: 'column' }, [
                    el({ fontSize: 76, lineHeight: 1.05 }, name),
                    el({ fontSize: 34, color: '#a1a1aa', fontWeight: 400, marginTop: 12 }, card.badge.name),
                ]),
                el({ flexDirection: 'column' }, [
                    el({}, [
                        stat('Points', String(card.points)),
                        stat('Rank', `#${card.rank}`),
                        stat('Best streak', String(card.maxStreak)),
                    ]),
                    ...(aiLine ? [el({ fontSize: 26, color: '#a1a1aa', fontWeight: 400, marginTop: 20 }, `vs AI: ${aiLine}`)] : []),
                ]),
            ]),
            el({ alignItems: 'center' }, [vinyl()]),
        ]),
        {
            width: 1200, height: 630,
            fonts: FONTS,
            loadAdditionalAsset,
        },
    );

    const png = new Resvg(svg).render().asPng();
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, png);
    return png;
}

module.exports = { renderCardPng, cardVersion, vsAiSummary, displayName, loadAdditionalAsset };
