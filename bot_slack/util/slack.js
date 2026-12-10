/**
 * Helper per il testo che arriva da Slack.
 */

/**
 * Slack manda message.text e command.text con &, < e > gia' escapati (&amp;, &lt;,
 * &gt;): senza toglierli "r&b" diventa "r&amp;b" e "Rock & Roll" non e' mai la
 * risposta giusta. &amp; va per ultimo, altrimenti "&amp;lt;" diventerebbe "<".
 * @param {string} s
 * @returns {string}
 */
function unescapeSlack(s) {
    return String(s ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

// errori Slack per cui l'unico rimedio e' aggiungere il bot al canale (channel_not_found
// arriva dai canali privati in cui il bot non e' stato invitato)
const NOT_A_MEMBER = new Set(['not_in_channel', 'channel_not_found']);

const INVITE_TEXT = 'Invite me first: `/invite @VinylBot`';

/** true se l'errore della Web API dice che il bot non e' nel canale. */
function isNotInChannel(err) {
    return NOT_A_MEMBER.has(err?.data?.error);
}

/** Testo per l'utente quando un comando fallisce. */
function errorText(err, fallback = 'Something went wrong, try again in a moment.') {
    return isNotInChannel(err) ? INVITE_TEXT : fallback;
}

/**
 * Risposta via response_url (respond di Bolt): a differenza di chat.postMessage
 * funziona anche se il bot non e' nel canale. Non lancia mai: e' gia' il ripiego.
 * @param {Function|null} respond
 * @param {string} text
 * @param {boolean} [inChannel=false] - true per un messaggio visibile a tutti
 */
async function reply(respond, text, inChannel = false) {
    if (!respond) return;
    try {
        await respond({ response_type: inChannel ? 'in_channel' : 'ephemeral', text });
    } catch (err) {
        console.error('[slack] respond failed:', err.data?.error || err.message);
    }
}

module.exports = { unescapeSlack, isNotInChannel, errorText, reply, INVITE_TEXT };
