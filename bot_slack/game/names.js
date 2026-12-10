/**
 * Nomi leggibili per la classifica del sito. Slack manda solo gli id: i nomi si
 * chiedono una volta e si tengono in memoria (i display name cambiano di rado).
 * Servono gli scope users:read e team:read: senza, si ripiega su "Player".
 */

const userNames = new Map();
let workspaceName = null;
// metodi a cui manca lo scope (missing_scope): l'avviso esce una volta sola, non a ogni
// risposta giusta o a ogni documento del backfill
const missingScopes = new Set();

/** Nome come lo mostra Slack: display name, poi nome reale, poi username. */
function displayName(user) {
    return user?.profile?.display_name || user?.real_name || user?.name || null;
}

/**
 * Logga una chiamata alla Web API fallita. Lo scope mancante si dice una volta sola.
 * @returns {boolean} true se l'errore e' missing_scope
 */
function logFailure(method, err) {
    const code = err.data?.error || err.message;
    if (code !== 'missing_scope') {
        console.warn(`[names] ${method} failed:`, code);
        return false;
    }
    if (!missingScopes.has(method)) {
        missingScopes.add(method);
        console.warn(`[names] ${method} needs the ${err.data?.needed ?? 'missing'} scope (add it and reinstall the Slack app): until then these names stay missing`);
    }
    return true;
}

async function userName(client, userId) {
    if (!userNames.has(userId)) {
        try {
            const { user } = await client.users.info({ user: userId });
            userNames.set(userId, displayName(user));
        } catch (err) {
            logFailure('users.info', err);
            return 'Player';
        }
    }
    return userNames.get(userId);
}

async function teamName(client) {
    if (!workspaceName) {
        try {
            workspaceName = (await client.team.info()).team.name;
        } catch (err) {
            logFailure('team.info', err);
            return null;
        }
    }
    return workspaceName;
}

/**
 * Nomi per il backfill all'avvio (firestore.backfillProfiles): null quando Slack non li
 * da', mai "Player", che finirebbe salvato nel documento. Il workspace si chiede una
 * volta per teamId. Dopo un missing_scope quel metodo non si richiama: fallirebbe
 * uguale per ogni documento.
 * @returns {{userName: (userId: string) => Promise<string|null>,
 *   teamName: (teamId: string) => Promise<string|null>}}
 */
function backfillLookup(client) {
    const blocked = new Set();
    const teams = new Map(); // teamId -> Promise<nome|null>

    async function ask(method, call) {
        if (blocked.has(method)) return null;
        try {
            return await call();
        } catch (err) {
            if (logFailure(method, err)) blocked.add(method);
            return null;
        }
    }

    return {
        userName: async userId => displayName((await ask('users.info', () => client.users.info({ user: userId })))?.user),
        teamName: teamId => {
            if (!teams.has(teamId)) {
                teams.set(teamId, ask('team.info', () => client.team.info({ team: teamId }))
                    .then(res => res?.team?.name || null));
            }
            return teams.get(teamId);
        },
    };
}

module.exports = { userName, teamName, backfillLookup };
