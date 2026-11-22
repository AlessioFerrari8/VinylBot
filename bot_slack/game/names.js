/**
 * Nomi leggibili per la classifica del sito. Slack manda solo gli id: i nomi si
 * chiedono una volta e si tengono in memoria (i display name cambiano di rado).
 * Servono gli scope users:read e team:read: senza, si ripiega su "Player".
 */

const userNames = new Map();
let workspaceName = null;

async function userName(client, userId) {
    if (!userNames.has(userId)) {
        try {
            const { user } = await client.users.info({ user: userId });
            userNames.set(userId, user.profile?.display_name || user.real_name || user.name);
        } catch (err) {
            console.warn('[names] users.info failed:', err.data?.error || err.message);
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
            console.warn('[names] team.info failed:', err.data?.error || err.message);
            return null;
        }
    }
    return workspaceName;
}

module.exports = { userName, teamName };
