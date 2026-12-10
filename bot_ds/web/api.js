/**
 * Endpoint read-only per il sito e pagina di condivisione della card (OG tags).
 */

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const stats = require('../db/stats');
const daily = require('../db/daily');
const { renderCardPng, cardVersion } = require('./cardImage');

const SITE_URL = process.env.SITE_URL || 'https://vinylbot.alessio.hackclub.app';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://vinylbot-ds.alessio.hackclub.app';

const CARD_ID = /^[A-Za-z0-9_-]{16}$/;
const SCOPE_ID = /^[A-Za-z0-9]{1,32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PERIODS = ['all', 'month', 'week'];

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/** Errori interni: log completo lato server, al client solo un 500 generico. */
const wrap = handler => (req, res) => handler(req, res).catch(err => {
    console.error(`[api] ${req.method} ${req.path}`, err);
    if (!res.headersSent) res.status(500).json({ error: 'internal' });
});

function createRouter() {
    const router = express.Router();

    // solo sulle rotte pubbliche nuove: /health e /callback restano come prima
    const limiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });
    router.use(['/api', '/c', '/og'], limiter);

    router.use('/api', (req, res, next) => {
        res.set('Access-Control-Allow-Origin', SITE_URL);
        res.set('Vary', 'Origin');
        res.set('Cache-Control', 'public, max-age=60');
        next();
    });

    router.get('/api/leaderboard', wrap(async (req, res) => {
        const { platform = 'discord', period = 'all' } = req.query;
        if (!Object.hasOwn(stats.PLATFORMS, platform) || !PERIODS.includes(period)) return res.status(400).json({ error: 'bad query' });
        res.json({ rows: await stats.leaderboard(platform, period) });
    }));

    router.get('/api/servers/:platform/:id', wrap(async (req, res) => {
        const { platform, id } = req.params;
        const period = PERIODS.includes(req.query.period) ? req.query.period : 'all';
        if (!Object.hasOwn(stats.PLATFORMS, platform) || !SCOPE_ID.test(id)) return res.status(404).json({ error: 'not found' });
        const [name, rows, allTime, vsAi] = await Promise.all([
            stats.serverName(platform, id),
            stats.leaderboard(platform, period, id),
            stats.leaderboard(platform, 'all', id),
            stats.serverVsAi(platform, id),
        ]);
        // 404 solo se il server non ha mai giocato: un periodo vuoto e' una lista vuota
        if (!allTime.length && !vsAi) return res.status(404).json({ error: 'not found' });
        res.json({ name, rows, vsAi });
    }));

    router.get('/api/cards/:id', wrap(async (req, res) => {
        if (!CARD_ID.test(req.params.id)) return res.status(404).json({ error: 'not found' });
        const card = await stats.card(req.params.id);
        if (!card) return res.status(404).json({ error: 'not found' });
        res.set('X-Robots-Tag', 'noindex');
        res.json(card);
    }));

    router.get('/api/daily/:date', wrap(async (req, res) => {
        if (!DATE.test(req.params.date)) return res.status(404).json({ error: 'not found' });
        res.json({ rows: await daily.dailyLeaderboard(req.params.date) });
    }));

    // Pagina da condividere in chat: i crawler di Discord e Slack leggono i meta tag
    // senza eseguire JS (la SPA del sito ha un solo index.html), le persone vengono
    // rimandate alla card sul sito.
    router.get('/c/:id', wrap(async (req, res) => {
        const { id } = req.params;
        const card = CARD_ID.test(id) ? await stats.card(id) : null;
        if (!card) return res.status(404).send('Not found');

        const title = escapeHtml(`${card.name} on VinylBot`);
        const desc = escapeHtml(`${card.badge.name} · ${card.points} points · #${card.rank}${card.serverName ? ` in ${card.serverName}` : ''}`);
        const target = `${SITE_URL}/card/${id}`;

        res.set('X-Robots-Tag', 'noindex').type('html').send(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="robots" content="noindex">
<meta property="og:type" content="profile">
<meta property="og:site_name" content="VinylBot">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${PUBLIC_URL}/og/${id}.png?v=${cardVersion(card)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#8b7dff">
<meta http-equiv="refresh" content="0;url=${target}">
</head><body><a href="${target}">${title}</a></body></html>`);
    }));

    router.get('/og/:file', wrap(async (req, res) => {
        const id = req.params.file.replace(/\.png$/, '');
        const card = CARD_ID.test(id) ? await stats.card(id) : null;
        if (!card) return res.status(404).end();
        res.set('Cache-Control', 'public, max-age=300').type('png').send(await renderCardPng(id, card));
    }));

    return router;
}

module.exports = { createRouter, escapeHtml };
