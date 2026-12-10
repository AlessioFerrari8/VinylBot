// Backfill dei profili all'avvio: nomi e workspace mancanti in slack_scores chiesti a
// Slack con un client finto, anche senza gli scope users:read e team:read.
const H = require('./helpers/harness');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const database = H.app('db/firestore.js');
const names = H.app('game/names.js');

const put = (id, data) => H.firestore.docs.set(`slack_scores/${id}`, data);
const doc = id => H.firestore.docs.get(`slack_scores/${id}`);

const missingScope = needed => {
    const err = H.slackError('missing_scope');
    err.data.needed = needed;
    return err;
};

/** Client per il backfill: conta le chiamate; fail.users / fail.team ritornano l'errore o null. */
function lookupClient(fail = {}) {
    const calls = { users: [], team: [] };
    return {
        calls,
        users: {
            async info({ user }) {
                calls.users.push(user);
                const error = fail.users?.(user);
                if (error) throw error;
                return { user: { name: `${user}-handle`, real_name: `Real ${user}`, profile: { display_name: user === 'U1' ? 'Ada' : '' } } };
            },
        },
        team: {
            async info({ team }) {
                calls.team.push(team);
                const error = fail.team?.(team);
                if (error) throw error;
                return { team: { name: `Workspace ${team}` } };
            },
        },
    };
}

/** Avvisi scritti durante fn, anche con VERBOSE (allora l'harness non li raccoglie). */
async function warningsDuring(fn) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); original(...args); };
    try {
        return { result: await fn(), warnings };
    } finally {
        console.warn = original;
    }
}

beforeEach(() => {
    for (const key of [...H.firestore.docs.keys()]) {
        if (key.startsWith('slack_scores/')) H.firestore.docs.delete(key);
    }
});

test('backfill: missing names and workspaces come from Slack, complete documents are untouched', async () => {
    put('T1_U1', { userId: 'U1', teamId: 'T1', points: 3, streak: 1, maxStreak: 2, cardId: 'CARD1' });
    put('T1_U2', { userId: 'U2', teamId: 'T1', points: 2, name: 'Bob', serverName: 'Old name', cardId: 'CARD2' });
    put('T1_U3', { userId: 'U3', teamId: 'T1', streak: 0 }); // ha solo sbagliato: niente punti
    put('T1_U4', { userId: 'U4', teamId: 'T1', points: 1, name: 'Dee' });
    put('T2_U5', { userId: 'U5', teamId: 'T2', points: 5, serverName: 'Other', cardId: 'CARD5' });
    const client = lookupClient();

    assert.equal(await database.backfillProfiles(names.backfillLookup(client)), 3);
    assert.deepEqual(doc('T1_U1'), {
        userId: 'U1', teamId: 'T1', points: 3, streak: 1, maxStreak: 2, cardId: 'CARD1', name: 'Ada', serverName: 'Workspace T1',
    });
    assert.deepEqual(doc('T1_U2'), { userId: 'U2', teamId: 'T1', points: 2, name: 'Bob', serverName: 'Old name', cardId: 'CARD2' });
    assert.deepEqual(doc('T1_U3'), { userId: 'U3', teamId: 'T1', streak: 0 });
    assert.equal(doc('T1_U4').name, 'Dee');
    assert.equal(doc('T1_U4').serverName, 'Workspace T1');
    assert.match(doc('T1_U4').cardId, /^[\w-]{16}$/, 'card link for the old player');
    assert.equal(doc('T2_U5').name, 'Real U5', 'no display name: real name');
    assert.deepEqual(client.calls.users, ['U1', 'U5'], 'users.info only for missing names');
    assert.deepEqual(client.calls.team, ['T1'], 'team.info once per workspace');

    // al secondo avvio non c'e' piu' niente da chiedere
    assert.equal(await database.backfillProfiles(names.backfillLookup(client)), 0);
    assert.equal(client.calls.users.length + client.calls.team.length, 3);
});

test('backfill: missing_scope is a single warning per scope, no crash, cards still filled', async () => {
    put('T1_U1', { userId: 'U1', teamId: 'T1', points: 3 });
    put('T1_U2', { userId: 'U2', teamId: 'T1', points: 2 });
    put('T2_U3', { userId: 'U3', teamId: 'T2', points: 1, cardId: 'CARD3' });
    const client = lookupClient({ users: () => missingScope('users:read'), team: () => missingScope('team:read') });

    const { result, warnings } = await warningsDuring(() => database.backfillProfiles(names.backfillLookup(client)));
    assert.equal(result, 2, 'cards filled anyway');
    assert.match(doc('T1_U1').cardId, /^[\w-]{16}$/);
    assert.match(doc('T1_U2').cardId, /^[\w-]{16}$/);
    assert.deepEqual(doc('T2_U3'), { userId: 'U3', teamId: 'T2', points: 1, cardId: 'CARD3' }, 'nothing written');
    assert.equal(doc('T1_U1').name, undefined, 'never "Player" in the document');
    assert.deepEqual(client.calls.users, ['U1'], 'users.info not asked again');
    assert.deepEqual(client.calls.team, ['T1'], 'team.info not asked again');
    assert.equal(warnings.length, 2, warnings.join('\n'));
    assert.match(warnings.find(w => w.includes('users.info')) ?? '', /users:read/);
    assert.match(warnings.find(w => w.includes('team.info')) ?? '', /team:read/);

    // in partita si ripiega su "Player" senza ripetere l'avviso
    const again = await warningsDuring(() => names.userName(client, 'U9'));
    assert.equal(again.result, 'Player');
    assert.deepEqual(again.warnings, []);
});

test('global leaderboard: players who never scored are not listed', async () => {
    put('T1_U1', { userId: 'U1', teamId: 'T1', points: 4, name: 'Ada' });
    put('T2_U1', { userId: 'U1', teamId: 'T2', points: 1 });
    put('T1_U2', { userId: 'U2', teamId: 'T1', streak: 0 }); // resetStreak: ha solo sbagliato
    assert.deepEqual(await database.getGlobalLeaderboard(), [['U1', 5, 'Ada']]);
});

test('backfill: other Slack errors skip that name only', async () => {
    put('T1_U1', { userId: 'U1', teamId: 'T1', points: 3, cardId: 'CARD1', serverName: 'W' });
    put('T1_U2', { userId: 'U2', teamId: 'T1', points: 2, cardId: 'CARD2', serverName: 'W' });
    const client = lookupClient({ users: user => (user === 'U1' ? H.slackError('user_not_found') : null) });
    const { result } = await warningsDuring(() => database.backfillProfiles(names.backfillLookup(client)));
    assert.equal(result, 1);
    assert.equal(doc('T1_U1').name, undefined);
    assert.equal(doc('T1_U2').name, 'Real U2');
});
