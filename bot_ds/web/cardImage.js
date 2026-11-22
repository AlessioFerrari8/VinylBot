/**
 * Immagine OG della card (1200x630) per l'unfurl su Discord e Slack.
 * Niente emoji nell'immagine: servirebbe un font emoji da 10 MB.
 */

const fs = require('fs');
const { Resvg } = require('@resvg/resvg-js');

const fontBold = fs.readFileSync(require.resolve('@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff'));
const fontRegular = fs.readFileSync(require.resolve('@fontsource/space-grotesk/files/space-grotesk-latin-400-normal.woff'));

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
    const key = `${cardId}:${card.points}:${card.rank}`;
    if (cache.has(key)) return cache.get(key);

    const name = card.name.length > 18 ? `${card.name.slice(0, 17)}…` : card.name;

    const svg = await (await loadSatori())(
        el({ width: 1200, height: 630, boxSizing: 'border-box', background: '#09090b', color: '#ffffff',
             fontFamily: 'Space Grotesk', fontWeight: 700, padding: 64, justifyContent: 'space-between', alignItems: 'stretch' }, [
            el({ flexDirection: 'column', justifyContent: 'space-between', flexGrow: 1, maxWidth: 700 }, [
                el({ fontSize: 32, color: '#8b7dff', lineHeight: 1 }, 'VinylBot'),
                el({ flexDirection: 'column' }, [
                    el({ fontSize: 76, lineHeight: 1.05 }, name),
                    el({ fontSize: 34, color: '#a1a1aa', fontWeight: 400, marginTop: 12 }, card.badge.name),
                ]),
                el({}, [
                    stat('Points', String(card.points)),
                    stat('Rank', `#${card.rank}`),
                    stat('Best streak', String(card.maxStreak)),
                ]),
            ]),
            el({ alignItems: 'center' }, [vinyl()]),
        ]),
        {
            width: 1200, height: 630,
            fonts: [
                { name: 'Space Grotesk', data: fontBold, weight: 700, style: 'normal' },
                { name: 'Space Grotesk', data: fontRegular, weight: 400, style: 'normal' },
            ],
        },
    );

    const png = new Resvg(svg).render().asPng();
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, png);
    return png;
}

module.exports = { renderCardPng };
