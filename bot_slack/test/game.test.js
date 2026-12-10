// Partita su Slack con tutto finto (client Slack, Firestore, audio, Spotify, AI):
// escaping, bot fuori dal canale, race, errori di rete/db, streak, hint, record vs AI.
const H = require('./helpers/harness');
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const GM = H.app('game/GameManager.js');
const RH = H.app('game/RoundHandler.js');
const quiz = H.app('commands/quiz.js');
const { unescapeSlack, INVITE_TEXT } = H.app('util/slack.js');
const trackPool = H.app('game/trackPool.js');
const { cleanTitle } = trackPool;
const { buildQuestion, buildHints, isCorrectAnswer } = H.app('game/questions.js');

const bolt = H.makeApp();
quiz.register(bolt);

let n = 0;
const newChannel = () => `C${++n}`;
/** Un utente scrive in chat, come arriva dal listener globale di index.js. */
const say = (client, channelId, userId, text) =>
    RH.handleMessage({ client, gameManager: GM, channelId, userId, text: unescapeSlack(text) });
const startGame = (client, channelId, extra = {}) =>
    GM.startGame({ client, channelId, teamId: 'T1', source: { artist: 'Queen' }, mode: 'song', ...extra });

afterEach(() => {
    H.audio.delay = 0;
    H.audio.fail = () => false;
    H.spotify.poolDelay = 0;
    H.spotify.artistMissing = false;
    H.spotify.error = null;
    H.firestore.state.failWrites = false;
    H.ai.answer = () => null;
    trackPool.clearPoolCache(); // ogni test parte senza pool in cache
});

test('rate limit: Spotify blocking the bot is said, not "Artist not found"; cached pools still play', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    // Queen gia' giocato: la pool resta in cache
    await startGame(client, ch);
    GM.stopGame(ch);
    const calls = H.spotify.calls;
    assert.equal(await startGame(client, ch, { source: { artist: ' queen' } }), true);
    assert.equal(H.spotify.calls, calls, 'second game served from the cache');
    GM.stopGame(ch);

    H.spotify.error = Object.assign(new Error('rate limited'), {
        code: 'SPOTIFY_RATE_LIMITED', retryAt: Date.now() + 18 * 3600_000,
    });
    assert.equal(await startGame(client, ch), true, 'cached pool plays while Spotify is blocked');
    GM.stopGame(ch);

    const responses = await bolt.run('/vinylbot-quiz_start', { client, channelId: ch, text: 'Coldplay' });
    const said = [...responses, ...client.posts].join('\n');
    assert.match(said, /Spotify is rate limiting VinylBot right now, try again in about 18 hours/);
    assert.doesNotMatch(said, /Artist not found/);
    assert.equal(GM.isGameActive(ch), false);

    const daily = await bolt.run('/vinylbot-daily', { client, channelId: ch });
    assert.match([...daily, ...client.posts].join('\n'), /rate limiting VinylBot/);
});

test('escaping: user text never becomes a Slack mention', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    H.spotify.artistMissing = true;
    await bolt.run('/vinylbot-quiz_start', { client, channelId: ch, text: '&lt;!channel&gt;' });
    assert.equal(client.posts.at(-1), 'Artist not found: *&lt;!channel&gt;*');
    H.spotify.artistMissing = false;

    // risposta dell'AI generata dal modello
    H.ai.answer = () => '<!here> hello';
    await startGame(client, ch, { opponent: 'hard' });
    await H.wait(17);
    assert.ok(client.posts.includes('🤖 &lt;!here&gt; hello'), 'AI guess escaped');
    GM.stopGame(ch);

    // nomi salvati nella classifica
    H.firestore.docs.set('slack_scores/TX_U9', { userId: 'U9', teamId: 'TX', points: 4, name: '<!everyone> & co' });
    await bolt.run('/vinylbot-leaderboard', { client, channelId: ch, teamId: 'TX' });
    assert.match(client.posts.at(-1), /&lt;!everyone&gt; &amp; co — 4 pts/);
});

test('escaping: "&" typed in Slack still matches the answer', () => {
    const q = buildQuestion({ name: 'Rock & Roll', artists: [{ name: 'Led Zeppelin' }], album: {} }, 'song');
    assert.equal(isCorrectAnswer(unescapeSlack('Rock &amp; Roll'), q), true);
    const parsed = quiz.parseQuizArgs(unescapeSlack('genre:r&amp;b decade:90s opponent:HARD'));
    assert.deepEqual(parsed.source, { artist: undefined, genre: 'r&b', decade: 1990 });
    assert.equal(parsed.opponent, 'hard');
});

test('not_in_channel: the clip upload fails, the game stops and the user gets the invite', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    client.fail.upload = () => 'not_in_channel';
    client.fail.post = () => 'not_in_channel';
    const responses = await bolt.run('/vinylbot-quiz_start', { client, channelId: ch, text: 'Queen' });
    assert.equal(GM.isGameActive(ch), false, 'channel not blocked');
    assert.ok(responses.includes(INVITE_TEXT), JSON.stringify(responses));

    const lb = await bolt.run('/vinylbot-leaderboard', { client, channelId: ch, teamId: 'TY' });
    // classifica vuota: anche "No scores yet!" passa da postMessage, che fallisce
    assert.ok(lb.includes(INVITE_TEXT), JSON.stringify(lb));

    client.fail.upload = () => null;
    client.fail.post = () => null;
    assert.equal(await startGame(client, ch), true, 'a new game starts');
    GM.stopGame(ch);
    await H.wait(1);
    assert.equal(H.tempFilesLeft(), 0, 'no temp clips left behind');
});

test('stop during start: the orphan start does not post a clip or kill the new game', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    H.audio.delay = 4;
    const first = startGame(client, ch);
    await H.wait(0.5);
    await bolt.run('/vinylbot-quiz_stop', { client, channelId: ch });
    H.audio.delay = 0;
    assert.equal(await startGame(client, ch), true);
    const answer = GM.getToGuess(ch);
    assert.equal(await first, false);
    assert.equal(client.uploads.length, 1, 'only the new game posted a clip');
    await say(client, ch, 'U1', answer);
    assert.ok(client.posts.some(p => p.includes('guessed by <@U1>')), 'new game still accepts answers');
    GM.stopGame(ch);
});

test('doublestart: two starts at once give one game', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    H.audio.delay = 1;
    const results = await Promise.all([startGame(client, ch), startGame(client, ch)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(client.uploads.length, 1);
    assert.ok(client.posts.some(p => /already running/.test(p)));
    GM.stopGame(ch);
});

test('skiprace: two skips at once advance one round', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    H.audio.delay = 1;
    const [a, b] = await Promise.all([
        bolt.run('/vinylbot-quiz_skip', { client, channelId: ch }),
        bolt.run('/vinylbot-quiz_skip', { client, channelId: ch }),
    ]);
    assert.deepEqual([...a, ...b], ['Round already over.']);
    assert.equal(GM.getGameState(ch).roundNumber, 2);
    assert.equal(client.uploads.filter(u => u.startsWith('Round 2/')).length, 1);
    assert.equal(client.uploads.filter(u => u.startsWith('Round 3/')).length, 0);
    GM.stopGame(ch);
});

// Round gia' chiuso (risposta giusta, AI, tempo scaduto) mentre l'annuncio e' lento:
// advancing e' ancora false, e uno skip in quel momento faceva avanzare la partita due
// volte. [chi chiude il round, annuncio lento, come lo chiude]
const closedRound = [
    ['a right answer', 'guessed by', (client, ch) => {
        say(client, ch, 'U1', GM.getToGuess(ch));
        return H.wait(0.2);
    }],
    ['the AI', 'The AI got it', async client => {
        assert.ok(await H.until(() => client.posts.some(p => p.startsWith('🤖 ')), 20), 'AI answered');
    }],
    ['the timer', "Time's up", () => H.wait(30.5)],
];
for (const [closer, announce, closeRound] of closedRound) {
    test(`skiprace: a skip after ${closer} closed the round does not skip the next one`, async () => {
        const client = H.makeClient();
        const ch = newChannel();
        const vsAi = closer === 'the AI';
        if (vsAi) H.ai.answer = q => q.answer; // giusta al primo hint
        await startGame(client, ch, vsAi ? { opponent: 'hard' } : {});
        client.slow = text => (text.includes(announce) ? 3 : 0);
        await closeRound(client, ch);
        const responses = await bolt.run('/vinylbot-quiz_skip', { client, channelId: ch });
        assert.deepEqual(responses, ['Round already over.']);
        // finito l'annuncio la partita avanza, una volta sola
        assert.ok(await H.until(() => client.posts.some(p => p.includes(announce)), 10), 'announced');
        await H.wait(1);
        assert.equal(GM.getGameState(ch).roundNumber, 2);
        assert.deepEqual(client.uploads.map(u => u.match(/Round \d+/)[0]), ['Round 1', 'Round 2']);
        assert.ok(!client.posts.some(p => p.startsWith('⏭️')), 'nothing skipped');
        GM.stopGame(ch);
    });
}

test('skip takes the round: a right answer right after it scores nothing', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    H.audio.delay = 1;
    const answer = GM.getToGuess(ch);
    const skip = bolt.run('/vinylbot-quiz_skip', { client, channelId: ch });
    await H.wait(0.1); // lo skip ha preso il round e sta caricando la clip dopo
    await say(client, ch, 'U1', answer);
    assert.deepEqual(await skip, []);
    assert.equal(GM.getGameState(ch).roundNumber, 2);
    assert.equal(GM.getGameState(ch).scores.get('U1'), undefined);
    assert.ok(client.posts.some(p => p.startsWith('⏭️ Skipped — it was')));
    assert.ok(!client.posts.some(p => p.includes('guessed by')));
    GM.stopGame(ch);
});

test('skip while the first clip uploads: the game is still starting', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    client.slow = text => (text.includes('Round 1/') ? 2 : 0); // upload lento
    const started = startGame(client, ch);
    await H.wait(1);
    assert.deepEqual(await bolt.run('/vinylbot-quiz_skip', { client, channelId: ch }),
        ['The game is still starting, try again in a moment.']);
    assert.equal(await started, true);
    assert.deepEqual(await bolt.run('/vinylbot-quiz_skip', { client, channelId: ch }), []);
    assert.equal(GM.getGameState(ch).roundNumber, 2);
    assert.deepEqual(client.uploads.map(u => u.match(/Round \d+/)[0]), ['Round 1', 'Round 2']);
    GM.stopGame(ch);
});

test('dbfail: Firestore errors do not block the game', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    H.firestore.state.failWrites = true;
    await say(client, ch, 'U1', GM.getToGuess(ch));
    assert.equal(GM.getGameState(ch).roundNumber, 2);
    assert.equal(GM.getGameState(ch).scores.get('U1'), 1);
    GM.stopGame(ch);
});

test('sendfail: failed chat messages do not block the game', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    client.fail.post = () => 'ratelimited';
    await H.wait(31); // il round 1 scade mentre postMessage fallisce
    client.fail.post = () => null;
    assert.ok(await H.until(() => GM.getGameState(ch)?.roundNumber === 2, 5), 'round 2 started');
    GM.stopGame(ch);
});

test('AI wins while Slack refuses the message: the game still moves on', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch, { opponent: 'hard' });
    H.ai.answer = q => q.answer;
    client.fail.post = m => (m.text.includes('The AI got it') ? 'ratelimited' : null);
    assert.ok(await H.until(() => GM.getGameState(ch)?.roundNumber === 2, 25), 'round 2 started');
    assert.equal(GM.getGameState(ch).aiScore, 1);
    GM.stopGame(ch);
});

test('streak: timeouts reset streaks, Game Over shows names without mentions', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    const state = GM.getGameState(ch);
    state.maxRounds = 3;
    await say(client, ch, 'U7', GM.getToGuess(ch));
    await say(client, ch, 'U7', GM.getToGuess(ch));
    await H.wait(31); // il round 3 scade senza risposte
    await say(client, ch, 'U7', 'nope'); // gia' finita: nessun effetto
    assert.ok(await H.until(() => !GM.isGameActive(ch), 5));

    // U7 ha scritto nel round 1 e 2 (giuste) ma non nel 3: la streak su Firestore resta
    assert.equal(H.firestore.docs.get('slack_scores/T1_U7').maxStreak, 2);
    const over = client.posts.find(p => p.includes('Game Over'));
    assert.match(over, /Winner: U7\* with 2 points/);
    assert.match(over, /best streak 2/);
    assert.ok(!over.includes('<@'), 'no mentions in the recap');
});

test('streak: whoever guessed wrong loses the streak when time runs out', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    await say(client, ch, 'U2', GM.getToGuess(ch));
    await say(client, ch, 'U2', 'wrong');
    await H.wait(31);
    assert.equal(H.firestore.docs.get('slack_scores/T1_U2').streak, 0);
    assert.equal(H.firestore.docs.get('slack_scores/T1_U2').points, 1);
    GM.stopGame(ch);
});

test('hint: monospace, no Discord backslashes, three hints in a round', async () => {
    assert.equal(RH.formatHint('B\\_\\_e'), '`B__e`');
    assert.equal(RH.formatHint('a`b'), "`a'b`");
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch);
    await H.wait(27);
    const hints = client.posts.filter(p => p.includes('Hint'));
    assert.equal(hints.length, 3);
    for (const h of hints) {
        assert.match(h, /`[^`]+`$/);
        assert.ok(!h.includes('\\'), h);
    }
    GM.stopGame(ch);
    const q = buildQuestion({ name: 'Anti-Hero', artists: [{ name: 'x' }], album: {} }, 'song');
    assert.equal(buildHints(q).length, 3);
});

test('cleanTitle: hyphens inside titles stay, Spotify suffixes go', () => {
    assert.equal(cleanTitle('Anti-Hero'), 'Anti-Hero');
    assert.equal(cleanTitle('Bohemian Rhapsody - Remastered 2011'), 'Bohemian Rhapsody');
    const q = buildQuestion({ name: 'Anti-Hero', artists: [{ name: 'x' }], album: {} }, 'song');
    assert.equal(isCorrectAnswer('anti', q), false);
    assert.equal(isCorrectAnswer('antihero', q), true);
});

test('record vs AI: result saved for players and workspace, /vinylbot-stats shows it', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    H.ai.answer = q => q.answer;
    await startGame(client, ch, { teamId: 'TA', opponent: 'medium' });
    GM.getGameState(ch).maxRounds = 2;
    await say(client, ch, 'U5', 'no idea');
    assert.ok(await H.until(() => !GM.isGameActive(ch), 60), 'game over');
    await H.wait(1);
    assert.match(client.posts.find(p => p.includes('Game Over')), /Humans 0 — AI 2/);
    assert.deepEqual(H.firestore.docs.get('slack_scores_vs_ai/TA_U5').record, { medium: { losses: 1 } });
    assert.deepEqual(H.firestore.docs.get('vs_ai_records/slack_TA').record, { medium: { losses: 1 } });

    const r = await bolt.run('/vinylbot-stats', { client, channelId: ch, teamId: 'TA', userId: 'U5' });
    assert.match(r[0], /🤖 vs AI: Medium \*0W 1L\*/);
    assert.equal(quiz.vsAiText(null), null);
});

test('daily: saved tracks keep the Spotify id, for the links in the Discord recap', async () => {
    // la daily e' una sola per i due bot: se la crea Slack, il recap di Discord deve
    // comunque poter linkare i brani
    const daily = H.app('db/daily.js');
    const tracks = await daily.getDailyTracks('2026-01-15');
    assert.ok(tracks.length >= 3);
    for (const t of tracks) assert.match(t.id ?? '', /^id_SongNumber\d+$/);
    assert.deepEqual(H.firestore.docs.get('daily/2026-01-15').tracks.map(t => t.id), tracks.map(t => t.id));
});

test('record vs AI: a stopped game does not count', async () => {
    const client = H.makeClient();
    const ch = newChannel();
    await startGame(client, ch, { teamId: 'TB', opponent: 'easy' });
    await say(client, ch, 'U6', 'hi');
    GM.stopGame(ch);
    await H.wait(1);
    assert.equal(H.firestore.docs.has('vs_ai_records/slack_TB'), false);
});
