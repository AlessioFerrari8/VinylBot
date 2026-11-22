/**
 * Avversario AI. Non puo' ascoltare la clip: vede solo gli hint testuali, come chi
 * arriva tardi. File identico in bot_ds e bot_slack.
 * Backend: Hack Club AI (OpenAI-compatible), AI_BASE_URL=https://ai.hackclub.com/proxy/v1
 */

// tryChance[i] = probabilita' di provarci all'hint i. delayMs = [min, max] di
// "tempo per scrivere" dopo l'hint.
const DIFFICULTY = {
    easy: { tryChance: [0, 0.3, 0.6], delayMs: [4000, 7000] },
    medium: { tryChance: [0.25, 0.55, 0.85], delayMs: [2500, 5000] },
    hard: { tryChance: [0.5, 0.85, 1], delayMs: [1500, 3000] },
};

const TIMEOUT_MS = 5000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isConfigured() {
    return Boolean(process.env.AI_BASE_URL && process.env.AI_API_KEY && process.env.AI_MODEL);
}

function buildPrompt({ gameState, question, hint }) {
    const known = gameState.sourceLabel ? `The quiz is about: ${gameState.sourceLabel}.\n` : '';
    if (question.mode === 'year') {
        return `${known}Guess the release year of a song. Hint: ${hint}. Reply with a four-digit year only.`;
    }
    const what = question.mode === 'artist' ? 'artist name' : 'song title';
    return `${known}Guess the ${what}. Hidden letters are shown as _: ${hint.replace(/\\_/g, '_')}\nReply with the ${what} only.`;
}

async function askModel(prompt) {
    const res = await fetch(`${process.env.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.AI_API_KEY}`,
        },
        body: JSON.stringify({
            model: process.env.AI_MODEL,
            max_tokens: 20,
            temperature: 0.7,
            messages: [
                { role: 'system', content: 'You are a player in a music quiz. Answer with the guess only, no explanation.' },
                { role: 'user', content: prompt },
            ],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`AI HTTP ${res.status}`);
    const data = await res.json();
    // una riga sola, niente virgolette, lunghezza limitata: finisce in chat
    return data.choices?.[0]?.message?.content?.split('\n')[0].replace(/^["'“]|["'”.]$/g, '').trim().slice(0, 80) || null;
}

/**
 * Turno dell'AI su un hint. Il modello non vede mai la risposta, solo l'hint mascherato.
 * @returns {Promise<string|null>} la risposta da scrivere in chat, null se resta zitta
 */
async function play({ gameState, question, hint, hintIndex }) {
    const level = DIFFICULTY[gameState.opponent] ?? DIFFICULTY.medium;
    if (Math.random() >= (level.tryChance[hintIndex] ?? 0)) return null;

    const [min, max] = level.delayMs;
    const [guess] = await Promise.all([
        askModel(buildPrompt({ gameState, question, hint })),
        sleep(min + Math.random() * (max - min)),
    ]);
    return guess;
}

module.exports = { play, isConfigured };
