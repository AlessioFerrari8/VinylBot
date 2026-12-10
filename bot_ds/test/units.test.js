// Funzioni pure e letture per il sito: titoli, risposte, card della classifica, record
// contro l'AI nelle API e nell'immagine OG.
const H = require('./helpers/harness');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { cleanTitle } = H.app('game/trackPool.js');
const { buildQuestion, isCorrectAnswer, buildHints } = H.app('game/questions.js');
const { buildLeaderboardCard, buildStatsCard, vsAiLine } = H.app('game/statsUI.js');

test('cleanTitle: hyphens inside titles stay, Spotify suffixes go', () => {
    assert.equal(cleanTitle('Anti-Hero'), 'Anti-Hero');
    assert.equal(cleanTitle('L-O-V-E'), 'L-O-V-E');
    assert.equal(cleanTitle('Bohemian Rhapsody - Remastered 2011'), 'Bohemian Rhapsody');
    assert.equal(cleanTitle('Hey Jude – 2015 Mix'), 'Hey Jude');
    assert.equal(cleanTitle('Song 2 (Live) [Deluxe]'), 'Song 2');
});

test('answers: "anti" is not Anti-Hero, "antihero" and "anti hero" are', () => {
    const q = buildQuestion({ name: 'Anti-Hero', artists: [{ name: 'Taylor Swift' }], album: { release_date: '2022' } }, 'song');
    assert.equal(isCorrectAnswer('anti', q), false);
    assert.equal(isCorrectAnswer('antihero', q), true);
    assert.equal(isCorrectAnswer('Anti Hero', q), true);
    const year = buildQuestion({ name: 'x', artists: [{ name: 'y' }], album: { release_date: '1994-03-01' } }, 'year');
    assert.equal(isCorrectAnswer('94', year), true);
    assert.equal(isCorrectAnswer('1995', year), false);
});

test('hints: three hints, each reveals more, the last still hides something', () => {
    const q = buildQuestion({ name: 'Bohemian Rhapsody', artists: [{ name: 'Queen' }], album: {} }, 'song');
    const hints = buildHints(q);
    assert.equal(hints.length, 3);
    const hidden = h => (h.match(/_/g) || []).length;
    assert.ok(hidden(hints[0]) > hidden(hints[1]) && hidden(hints[1]) > hidden(hints[2]));
    assert.ok(hidden(hints[2]) > 0);
});

test('leaderboard card: never more than 40 components or 4000 characters', () => {
    for (const count of [10, 19, 20, 50, 200]) {
        const entries = Array.from({ length: count }, (_, i) => ({
            userId: String(100000000000000000n + BigInt(i)), points: 1000 - i, badge: { emoji: '💎', name: 'Legend' },
        }));
        const json = buildLeaderboardCard(entries).toJSON();
        assert.ok(1 + json.components.length <= 40, `${count} entries: too many components`);
        for (const c of json.components) if (c.content) assert.ok(c.content.length <= 4000, `${count} entries: text too long`);
    }
});

test('stats card: vs AI line only for the levels played', () => {
    assert.equal(vsAiLine(null), null);
    assert.equal(vsAiLine({ easy: { wins: 3, losses: 1, draws: 0 }, hard: { wins: 0, losses: 2, draws: 1 } }),
        '🤖 vs AI: Easy **3W 1L** · Hard **0W 2L 1D**');
    const card = buildStatsCard({
        userId: '1', avatarURL: 'https://cdn.example/a.png', points: 0, badge: { emoji: '🌑', name: 'Novice', tier: 1 },
        rank: 0, total: 3, streak: 0, maxStreak: 0, nextTier: 5, pointsToNext: 5, vsAi: { medium: { wins: 1, losses: 0, draws: 0 } },
    });
    const text = JSON.stringify(card.toJSON());
    assert.match(text, /Unranked/);
    assert.match(text, /Medium \*\*1W 0L\*\*/);
});

test('firestore.recordVsAi: one write, players and server counted once each', async () => {
    const db = H.app('db/firestore.js');
    await db.recordVsAi(['u1', 'u2'], 'srv', 'medium', 'wins');
    await db.recordVsAi(['u1'], 'srv', 'medium', 'losses');
    await db.recordVsAi(['u1'], 'srv', 'nightmare', 'wins'); // difficolta' sconosciuta: ignorata
    assert.deepEqual(await db.getVsAiRecord('u1', 'srv'), { medium: { wins: 1, losses: 1, draws: 0 } });
    assert.deepEqual(await db.getVsAiRecord('u2', 'srv'), { medium: { wins: 1, losses: 0, draws: 0 } });
    assert.equal(await db.getVsAiRecord('u3', 'srv'), null);
    assert.deepEqual(H.firestore.docs.get('vs_ai_records/discord_srv').record, { medium: { wins: 1, losses: 1 } });
});

test('API: /api/cards and /api/servers include the vs AI record', async () => {
    const express = require('express');
    const { createRouter } = H.app('web/api.js');
    const put = (path, data) => H.firestore.docs.set(path, data);
    put('scores/guildA_u9', { userId: 'u9', guildId: 'guildA', name: 'Nine', serverName: 'A', points: 7, streak: 1, maxStreak: 3, cardId: 'CARDCARDCARDCARD' });
    put('scores_vs_ai/guildA_u9', { userId: 'u9', guildId: 'guildA', record: { easy: { wins: 2 }, hard: { losses: 1 } } });
    put('vs_ai_records/discord_guildA', { record: { easy: { wins: 2 }, hard: { losses: 1 } } });

    const server = express().use(createRouter()).listen(0);
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const card = await (await fetch(`${base}/api/cards/CARDCARDCARDCARD`)).json();
        assert.deepEqual(card.vsAi, { easy: { wins: 2, losses: 0, draws: 0 }, hard: { wins: 0, losses: 1, draws: 0 } });
        const srv = await (await fetch(`${base}/api/servers/discord/guildA`)).json();
        assert.equal(srv.rows[0].name, 'Nine');
        assert.deepEqual(srv.vsAi, card.vsAi);
        const page = await (await fetch(`${base}/c/CARDCARDCARDCARD`)).text();
        assert.match(page, /og\/CARDCARDCARDCARD\.png\?v=7-1-2\.0\.0__0\.1\.0/);
    } finally {
        server.close();
    }
});

test('global leaderboards: legacy scores without user or server are skipped, no phantom "Player"', async () => {
    const stats = H.app('db/stats.js');
    const db = H.app('db/firestore.js');
    const put = (path, data) => H.firestore.docs.set(path, data);
    // documenti di prima delle classifiche per server: id = userId, solo i punti
    put('scores/111111111111111111', { points: 20, streak: 0, maxStreak: 4 });
    put('scores/222222222222222222', { points: 15, streak: 1, maxStreak: 2 });
    put('scores/gOld1_u1', { userId: 'u1', guildId: 'gOld1', name: 'One', points: 6 });
    put('scores/gOld2_u1', { userId: 'u1', guildId: 'gOld2', name: 'One', points: 4 });
    put('scores/gOld1_u2', { userId: 'u2', guildId: 'gOld1', name: 'Two', points: 3 });

    // sito: classifica globale di sempre
    const rows = await stats.leaderboard('discord', 'all');
    assert.ok(!rows.some(r => r.name === 'Player' || r.points === 35), JSON.stringify(rows));
    assert.deepEqual([rows[0].name, rows[0].points], ['One', 10]);
    assert.equal(rows.find(r => r.name === 'Two').points, 3);

    // /leaderboard global su Discord
    const global = await db.getGlobalLeaderboard();
    assert.ok(global.every(([userId]) => typeof userId === 'string'), JSON.stringify(global));
    assert.deepEqual(global[0], ['u1', 10]);
});

test('OG card: latin-ext names render offline, kanji go to the fallback loader', async () => {
    const { renderCardPng, displayName, loadAdditionalAsset } = H.app('web/cardImage.js');
    assert.equal(displayName('Ålesşio 🎸'), 'Ålesşio');
    assert.equal(displayName('🎸🎸'), 'Player');
    assert.equal(displayName('東京の猫東京の猫東京の猫東京の猫東京の猫'), '東京の猫東京の猫東京の猫東京の猫東…');

    // Google Fonts irraggiungibile: il loader non lancia e l'immagine esce lo stesso
    const realFetch = global.fetch;
    const asked = [];
    global.fetch = async (url, opts) => {
        if (String(url).startsWith('https://fonts.')) { asked.push(decodeURIComponent(String(url))); throw new Error('offline'); }
        return realFetch(url, opts);
    };
    try {
        assert.deepEqual(await loadAdditionalAsset('ja-JP', '東京'), []);
        const card = { name: 'Ålesşio 東京', points: 3, rank: 2, maxStreak: 1, badge: { name: 'Novice' }, vsAi: { easy: { wins: 1, losses: 0, draws: 0 } } };
        const png = await renderCardPng('XXXXXXXXXXXXXXXX', card);
        assert.equal(png.subarray(1, 4).toString(), 'PNG');
        // ş e' nel sottoinsieme latin-ext di Space Grotesk: nessuna richiesta per lui
        assert.ok(asked.every(u => !u.includes('ş')), 'ş must not need a fallback font');
        assert.ok(asked.some(u => u.includes('Noto Sans JP') && u.includes('東京')), 'kanji asked to the Noto fallback');
    } finally {
        global.fetch = realFetch;
    }
});
