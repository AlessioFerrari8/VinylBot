// Partita su Discord con tutto finto (voce, Firestore, audio, Spotify, AI): race,
// errori di rete/db, streak, hint, controlli sul canale vocale, record contro l'AI.
const H = require('./helpers/harness');
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const quiz = H.app('commands/quiz.js');
const GM = H.app('game/GameManager.js');
const trackPool = H.app('game/trackPool.js');
const cmd = name => quiz.find(c => c.data.name === name);
const rateLimit = hours => Object.assign(new Error('rate limited'), {
    code: 'SPOTIFY_RATE_LIMITED', retryAt: Date.now() + hours * 3600_000,
});

let n = 0;
/** Server nuovo per ogni test, con alice nel canale vocale. */
function setup(guildOpts) {
    const guild = H.makeGuild(`g${++n}`, guildOpts);
    const ch = H.makeTextChannel();
    guild.join('alice');
    return { guild, ch };
}
const start = (guild, ch, options = { artist: 'Queen' }, userId = 'alice') => {
    const it = H.makeInteraction({ guild, channel: ch, userId, options });
    return cmd('quiz_start').execute(it).then(() => it);
};
const roundMsgs = ch => ch.sent.filter(m => /^Round \d+\//.test(m));

afterEach(() => {
    H.audio.delay = 0;
    H.audio.fail = () => false;
    H.spotify.poolDelay = 0;
    H.spotify.error = null;
    H.firestore.state.failWrites = false;
    H.ai.answer = () => null;
    trackPool.clearPoolCache(); // ogni test parte senza pool in cache
});

test('rate limit: Spotify blocking the bot is said, not "Artist not found"', async () => {
    const { guild, ch } = setup();
    H.spotify.error = rateLimit(18);
    const before = H.connections.length;
    const it = await start(guild, ch);
    assert.match(it.replies.at(-1), /Spotify is rate limiting VinylBot right now, try again in about 18 hours/);
    assert.equal(H.connections.length, before, 'never joined voice');
    assert.equal(GM.isGameActive(guild.id), false);

    // anche la daily, se e' la prima del giorno e deve chiedere i brani a Spotify
    const d = H.makeInteraction({ guild, channel: ch });
    await cmd('daily').execute(d);
    assert.match(d.replies.at(-1), /rate limiting VinylBot/);
    assert.equal(H.firestore.docs.has(`daily/${require(H.APP + '/db/daily.js').today()}/plays/discord_${guild.id}`), false,
        'daily released');
});

test('pool cache: the same artist again skips Spotify, and still plays while Spotify is blocked', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    GM.stopGame(guild.id);
    const calls = H.spotify.calls;
    assert.match((await start(guild, ch, { artist: 'queen ' })).replies.at(-1), /Round 1\//);
    assert.equal(H.spotify.calls, calls, 'second game served from the cache');
    GM.stopGame(guild.id);

    // un giorno dopo la pool e' scaduta, ma con Spotify bloccato si gioca con quella
    H.clock.offset += 25 * 3600_000;
    try {
        H.spotify.error = rateLimit(1);
        assert.match((await start(guild, ch)).replies.at(-1), /Round 1\//);
        GM.stopGame(guild.id);
        // un artista mai giocato invece non ha niente in cache
        assert.match((await start(guild, ch, { artist: 'Coldplay' })).replies.at(-1), /rate limiting VinylBot.*in about 60 minutes/);
    } finally {
        H.clock.offset -= 25 * 3600_000;
    }
});

test('doublestart: two /quiz_start at once join voice only once', async () => {
    const { guild, ch } = setup();
    const before = H.connections.length;
    const [a, b] = await Promise.all([start(guild, ch), start(guild, ch)]);
    assert.equal(H.connections.length - before, 1, 'one voice connection');
    const all = [...a.replies, ...b.replies].join('\n');
    assert.match(all, /already running/);
    assert.match(all, /Round 1\//);
    GM.stopGame(guild.id);
});

test('skiprace: a right answer and /quiz_skip together advance one round', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    H.audio.delay = 2; // l'audio del round 2 arriva dopo 2 s di gioco
    ch.say('alice', GM.getGameState(guild.id).currentSong.answer);
    await H.wait(0.2);
    const skip = H.makeInteraction({ guild, channel: ch, userId: 'bob' });
    await cmd('quiz_skip').execute(skip);
    await H.wait(4);
    assert.equal(GM.getGameState(guild.id).roundNumber, 2);
    assert.equal(roundMsgs(ch).length, 1, 'only "Round 2" announced');
    assert.equal(ch.openCollectors(), 1);
    GM.stopGame(guild.id);
});

// Round gia' chiuso (risposta giusta, AI, tempo scaduto) mentre l'annuncio e' lento:
// advancing e' ancora false, e uno /quiz_skip in quel momento faceva avanzare la
// partita due volte. [chi chiude il round, annuncio lento, come lo chiude]
const closedRound = [
    ['a right answer', 'guessed by', async (guild, ch) => {
        ch.say('alice', GM.getGameState(guild.id).currentSong.answer);
        await H.wait(0.2);
    }],
    ['the AI', 'The AI got it', async (guild, ch) => {
        assert.ok(await H.until(() => ch.sent.some(m => m.startsWith('🤖 ')), 20), 'AI answered');
    }],
    ['the timer', "Time's up", () => H.wait(30.5)],
];
for (const [closer, announce, closeRound] of closedRound) {
    test(`skiprace: /quiz_skip after ${closer} closed the round does not skip the next one`, async () => {
        const { guild, ch } = setup();
        const vsAi = closer === 'the AI';
        if (vsAi) H.ai.answer = q => q.answer; // giusta al primo hint
        await start(guild, ch, { artist: 'Queen', opponent: vsAi ? 'hard' : null });
        ch.slow = text => (text.includes(announce) ? 3 : 0);
        await closeRound(guild, ch);
        const skip = H.makeInteraction({ guild, channel: ch, userId: 'bob' });
        await cmd('quiz_skip').execute(skip);
        assert.deepEqual(skip.ephemeral, ['Round already over.']);
        assert.deepEqual(skip.replies, []);
        // finito l'annuncio la partita avanza, una volta sola
        assert.ok(await H.until(() => ch.sent.some(m => m.includes(announce)), 10), 'announced');
        await H.wait(1);
        assert.equal(GM.getGameState(guild.id).roundNumber, 2);
        assert.equal(roundMsgs(ch).length, 1, 'only "Round 2" announced');
        assert.equal(ch.openCollectors(), 1);
        GM.stopGame(guild.id);
    });
}

test('skip takes the round: a right answer right after it scores nothing', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    H.audio.delay = 2;
    const answer = GM.getGameState(guild.id).currentSong.answer;
    const skip = H.makeInteraction({ guild, channel: ch, userId: 'bob' });
    const pending = cmd('quiz_skip').execute(skip);
    ch.say('alice', answer); // arriva mentre lo skip risponde
    await pending;
    assert.deepEqual(skip.replies, ['⏭️ Skipped.']);
    assert.ok(await H.until(() => GM.getGameState(guild.id)?.roundNumber === 2, 10), 'round 2');
    await H.wait(1);
    assert.equal(GM.getGameState(guild.id).scores.get('alice'), undefined);
    assert.equal(roundMsgs(ch).length, 1);
    assert.equal(H.firestore.docs.has(`scores/${guild.id}_alice`), false, 'no point saved');
    GM.stopGame(guild.id);
});

test('channel: the game stays where it started, /quiz_skip from another channel is refused', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    GM.getGameState(guild.id).maxRounds = 2;
    const other = H.makeTextChannel('text2');
    const elsewhere = H.makeInteraction({ guild, channel: other, userId: 'bob' });
    await cmd('quiz_skip').execute(elsewhere);
    assert.match(elsewhere.ephemeral[0] ?? '', /The game is in <#text1>/);
    assert.deepEqual(elsewhere.replies, []);
    assert.equal(GM.getGameState(guild.id).roundNumber, 1, 'not skipped');

    // skip dal canale della partita, poi una risposta giusta: round 2 e recap restano li'
    await cmd('quiz_skip').execute(H.makeInteraction({ guild, channel: ch, userId: 'bob' }));
    assert.ok(await H.until(() => GM.getGameState(guild.id)?.roundNumber === 2, 10), 'round 2');
    ch.say('alice', GM.getGameState(guild.id).currentSong.answer);
    assert.ok(await H.until(() => !GM.isGameActive(guild.id), 10), 'game over');
    assert.equal(roundMsgs(ch).length, 1);
    assert.ok(ch.sent.some(m => m.includes('Game Over')), 'recap in the game channel');
    assert.deepEqual(other.sent, []);
    assert.equal(other.collectors.length, 0);
});

test('dbfail: Firestore errors do not block the game', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    H.firestore.state.failWrites = true;
    ch.say('alice', GM.getGameState(guild.id).currentSong.answer);
    assert.ok(await H.until(() => GM.getGameState(guild.id)?.roundNumber === 2, 10), 'round 2 started');
    assert.equal(GM.getGameState(guild.id).scores.get('alice'), 1);
    assert.ok(ch.sent.some(m => m.includes('guessed by <@alice>')));
    GM.stopGame(guild.id);
});

test('sendfail: a message that cannot be sent does not block the game', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    ch.failSend = true; // es. permesso Send Messages tolto a meta' partita
    await H.wait(31);   // il round 1 scade mentre l'invio fallisce
    ch.failSend = false;
    assert.ok(await H.until(() => GM.getGameState(guild.id)?.roundNumber >= 2, 10), 'game moved on');
    assert.equal(ch.openCollectors(), 1);
    GM.stopGame(guild.id);
});

test('streak: losers are reset on Firestore, missing documents are skipped', async () => {
    const { guild, ch } = setup();
    guild.join('bob');
    await start(guild, ch);
    const state = GM.getGameState(guild.id);
    state.maxRounds = 3;

    ch.say('carol', 'no idea'); // partecipa senza mai fare punti: nessun documento
    ch.say('alice', state.currentSong.answer);
    await H.until(() => state.roundNumber === 2, 10);
    ch.say('alice', state.currentSong.answer);
    await H.until(() => state.roundNumber === 3, 10);
    ch.say('bob', state.currentSong.answer);
    await H.until(() => !GM.isGameActive(guild.id), 10);
    await H.wait(1);

    const doc = id => H.firestore.docs.get(`scores/${guild.id}_${id}`);
    assert.equal(doc('alice').points, 2);
    assert.equal(doc('alice').maxStreak, 2);
    assert.equal(doc('alice').streak, 0, 'alice reset when bob won');
    assert.equal(doc('bob').streak, 1);
    assert.equal(doc('carol'), undefined, 'no document created for carol');
    const over = ch.sent.find(m => m.includes('Game Over'));
    assert.match(over, /Winner: <@alice>\*\* with 2 points/);
    assert.match(over, /best streak 2/);
});

test('stop during start: /quiz_stop while the pool loads cancels the game', async () => {
    const { guild, ch } = setup();
    H.spotify.poolDelay = 5;
    const before = H.connections.length;
    const pending = start(guild, ch);
    await H.wait(1);
    await cmd('quiz_stop').execute(H.makeInteraction({ guild, channel: ch }));
    const it = await pending;
    assert.equal(H.connections.length, before, 'never joined voice');
    assert.equal(GM.isGameActive(guild.id), false);
    assert.match(it.replies.at(-1), /Game stopped/);

    H.spotify.poolDelay = 0;
    const again = await start(guild, ch);
    assert.match(again.replies.at(-1), /Round 1\//);
    GM.stopGame(guild.id);
});

test('stop during the start reply: the stopped game opens no round', async () => {
    const { guild, ch } = setup();
    const it = H.makeInteraction({ guild, channel: ch, options: { artist: 'Queen' } });
    const edit = it.editReply;
    it.editReply = async m => { await H.wait(2); return edit(m); }; // "Round 1" lento
    const pending = cmd('quiz_start').execute(it);
    assert.ok(await H.until(() => GM.getGameState(guild.id), 5), 'game registered');
    await cmd('quiz_stop').execute(H.makeInteraction({ guild, channel: ch }));
    await pending;
    await H.wait(31);
    assert.equal(ch.collectors.length, 0, 'no round started');
    assert.deepEqual(ch.sent, [], 'no hints, no "Time\'s up"');
    assert.equal(GM.isGameActive(guild.id), false);
});

test('discarded clips: audio that will never play is closed, not left to ffmpeg', async () => {
    const { guild, ch } = setup();
    const created = () => H.resources.length;
    const stop = () => cmd('quiz_stop').execute(H.makeInteraction({ guild, channel: ch }));
    const closedUnplayed = from => {
        const fresh = H.resources.slice(from);
        assert.equal(fresh.length, 1, 'one clip loaded');
        assert.equal(fresh[0].played, false);
        assert.equal(fresh[0].playStream.destroyed, true, 'clip closed');
    };

    // /quiz_stop mentre si carica la clip del round 1
    H.audio.delay = 3;
    let from = created();
    const pending = start(guild, ch);
    await H.wait(1);
    await stop();
    assert.match((await pending).replies.at(-1), /Game stopped/);
    closedUnplayed(from);

    // /quiz_stop mentre si carica la clip del round 2
    H.audio.delay = 0;
    await start(guild, ch);
    H.audio.delay = 3;
    from = created();
    const skip = cmd('quiz_skip').execute(H.makeInteraction({ guild, channel: ch }));
    await H.wait(1);
    await stop();
    await skip;
    await H.wait(3);
    closedUnplayed(from);

    // replay che arriva quando la partita e' gia' finita
    H.audio.delay = 0;
    await start(guild, ch);
    H.audio.delay = 3;
    from = created();
    const replay = GM.replay(guild.id);
    await H.wait(1);
    await stop();
    assert.equal(await replay, 'Round already over.');
    closedUnplayed(from);
});

test('hints: three hints at 16, 22 and 26 s, none gives the whole answer', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    const answer = GM.getGameState(guild.id).currentSong.answer;
    await H.wait(15);
    assert.equal(ch.sent.filter(m => m.includes('Hint')).length, 0, 'no hint before 16 s');
    await H.wait(12);
    const hints = ch.sent.filter(m => m.includes('Hint'));
    assert.equal(hints.length, 3);
    assert.match(hints[0], /Hint 1\/3/);
    for (const h of hints) assert.ok(!h.includes(answer), `hint gives the answer away: ${h}`);
    GM.stopGame(guild.id);
});

test('voice check: no Speak permission gives an ephemeral message and no join', async () => {
    const { PermissionFlagsBits } = require('discord.js');
    const { guild, ch } = setup({ perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] });
    const before = H.connections.length;
    const it = await start(guild, ch);
    assert.equal(H.connections.length, before, 'did not join');
    assert.equal(it.deferred, false);
    assert.equal(it.ephemeral.length, 1);
    assert.match(it.ephemeral[0], /Speak/);
    assert.equal(GM.isGameActive(guild.id), false);
});

test('voice check: missing Connect, full channel, stage channel, no voice', async () => {
    const { PermissionFlagsBits } = require('discord.js');
    const cases = [
        [{ perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Speak] }, /Connect/],
        [{ userLimit: 1 }, /full/],
        [{ stage: true }, /stage channel/],
    ];
    const before = H.connections.length;
    for (const [opts, expected] of cases) {
        const { guild, ch } = setup(opts);
        const it = await start(guild, ch);
        assert.match(it.ephemeral[0] ?? '', expected);
    }
    const guild = H.makeGuild('nobody');
    const it = await start(guild, H.makeTextChannel());
    assert.match(it.ephemeral[0], /Join a voice channel first/);
    // anche la daily controlla prima di prenotare
    const { guild: g2, ch: c2 } = setup({ userLimit: 1 });
    const d = H.makeInteraction({ guild: g2, channel: c2 });
    await cmd('daily').execute(d);
    assert.match(d.ephemeral[0], /full/);
    assert.equal(H.firestore.docs.has(`daily/${require(H.APP + "/db/daily.js").today()}/plays/discord_${g2.id}`), false);
    assert.equal(H.connections.length, before);
});

test('voice lost: Disconnected without reconnect stops the game within 5 s', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    const conn = H.connections.at(-1);
    conn.setStatus(H.Status.Disconnected);
    await H.wait(3);
    assert.equal(GM.isGameActive(guild.id), true, 'still waiting for a reconnect');
    await H.wait(2.5);
    assert.equal(GM.isGameActive(guild.id), false);
    assert.equal(conn.state.status, H.Status.Destroyed);
    assert.match(ch.sent.at(-1), /lost the connection to the voice channel/);
    assert.equal(ch.openCollectors(), 0);
});

test('voice lost: a reconnect within 5 s keeps the game going', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    const conn = H.connections.at(-1);
    conn.setStatus(H.Status.Disconnected);
    await H.wait(1);
    conn.setStatus(H.Status.Connecting); // es. bot spostato in un altro canale
    conn.setStatus(H.Status.Ready);
    await H.wait(6);
    assert.equal(GM.isGameActive(guild.id), true);
    GM.stopGame(guild.id);
});

test('empty voice channel: the game stops after 60 s with nobody listening', async () => {
    const { guild, ch } = setup();
    guild.join('bot', true);
    await start(guild, ch);
    await H.wait(30);
    assert.equal(GM.isGameActive(guild.id), true);
    guild.leave('alice'); // resta solo il bot
    await H.wait(50);
    assert.equal(GM.isGameActive(guild.id), true, 'not before 60 s: ' + ch.sent.slice(-2).join(' / '));
    assert.ok(await H.until(() => !GM.isGameActive(guild.id), 30), 'stopped');
    assert.match(ch.sent.at(-1), /Nobody is in the voice channel/);
    assert.equal(H.connections.at(-1).state.status, H.Status.Destroyed);
});

test('record vs AI: the result goes to the players and to the server, /stats shows it', async () => {
    const { guild, ch } = setup();
    H.ai.answer = question => question.answer; // l'AI risponde giusto al primo hint
    await start(guild, ch, { artist: 'Queen', opponent: 'hard' });
    const state = GM.getGameState(guild.id);
    state.maxRounds = 2;
    ch.say('alice', 'wrong guess');
    assert.ok(await H.until(() => !GM.isGameActive(guild.id), 80), 'game over');
    await H.wait(1);

    assert.match(ch.sent.find(m => m.includes('Game Over')), /Humans 0 — AI 2/);
    assert.deepEqual(H.firestore.docs.get(`scores_vs_ai/${guild.id}_alice`).record, { hard: { losses: 1 } });
    assert.deepEqual(H.firestore.docs.get(`vs_ai_records/discord_${guild.id}`).record, { hard: { losses: 1 } });
    assert.equal(H.firestore.docs.has(`scores/${guild.id}_alice`), false, 'normal leaderboard untouched');

    const it = H.makeInteraction({ guild, channel: ch });
    await cmd('stats').execute(it);
    const text = JSON.stringify(it.replies.at(-1).components[0].toJSON());
    assert.match(text, /vs AI: Hard \*\*0W 1L\*\*/);
});

test('record vs AI: a stopped game does not count', async () => {
    const { guild, ch } = setup();
    await start(guild, ch, { artist: 'Queen', opponent: 'easy' });
    ch.say('alice', 'hello');
    await cmd('quiz_stop').execute(H.makeInteraction({ guild, channel: ch }));
    await H.wait(1);
    assert.equal(H.firestore.docs.has(`vs_ai_records/discord_${guild.id}`), false);
});

test('watchdog: a round stuck on the audio closes the game, a new one can start', async () => {
    const { guild, ch } = setup();
    await start(guild, ch);
    H.audio.delay = 200; // audio "appeso" ben oltre i 90 s del watchdog
    ch.say('alice', GM.getGameState(guild.id).currentSong.answer);
    await H.wait(60);
    assert.equal(GM.isGameActive(guild.id), true);
    assert.ok(await H.until(() => !GM.isGameActive(guild.id), 60), 'stopped by the watchdog');
    assert.match(ch.sent.at(-1), /got stuck/);
    H.audio.delay = 0;
    const again = await start(guild, ch);
    assert.match(again.replies.at(-1), /Round 1\//);
    GM.stopGame(guild.id);
});
