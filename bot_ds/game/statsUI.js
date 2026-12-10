const { ContainerBuilder, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder, SeparatorBuilder, SeparatorSpacingSize } = require('discord.js');

// application emoji 
const EMOJI_ID = {
    user:   '1528693992345305168',
    trophy: '1528693991191609404',
    target: '1528693989807620156',
    star:   '1528693988394143825',
    flame:  '1528693986867286026',
    chart:  '1528693985298878474',
};

// per usare le emoji custom
const e = name => `<:${name}:${EMOJI_ID[name]}>`;

const TIER_COLORS = {
    1: 0x95a5a6, // Novice - grigio
    2: 0x3498db, // Scout - blu
    3: 0x9b59b6, // Guitarist - viola
    4: 0xe67e22, // Maestro - arancio
    5: 0x1abc9c, // Legend - turchese
    6: 0xf1c40f, // Immortal - oro
};

function progressBar(points, nextTier) {
    if (!Number.isFinite(nextTier)) return null; // tier massimo, niente barra
    const size = 15; // lunghezza in caratteri, si allarga su una riga di testo normale
    const filled = Math.max(0, Math.min(size, Math.round((points / nextTier) * size)));
    const bar = '🟩'.repeat(filled) + '⬛'.repeat(size - filled);
    const percent = Math.round((points / nextTier) * 100);
    return `${bar} ${percent}%`;
}

// limite di Discord per il testo di un TextDisplay
const TEXT_LIMIT = 4000;

/** Taglia all'ultima riga intera che sta nel limite. */
function fitLines(lines, limit = TEXT_LIMIT) {
    let out = '';
    for (const line of lines) {
        const next = out ? `${out}\n${line}` : line;
        if (next.length > limit) break;
        out = next;
    }
    return out;
}

const medal = i => (i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `**${i + 1}.**`);

/**
 * Card della leaderboard: medaglie per il podio, lista numerata per il resto.
 * Tutte le righe in un solo TextDisplay: un componente per riga sforava il limite di
 * 40 componenti per messaggio gia' con una ventina di giocatori.
 * @param {Array<{userId: string, points: number, badge: {emoji, name, tier}}>} entries
 */
function buildLeaderboardCard(entries) {
    const lines = entries.map(({ userId, points, badge }, i) =>
        `${medal(i)} <@${userId}> — ${e('star')} **${points}** pts ${badge.emoji} ${badge.name}`);

    return new ContainerBuilder()
        .setAccentColor(0xf1c40f)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${e('trophy')} **Leaderboard**`))
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(fitLines(lines)));
}

/** Testo dentro un link markdown: niente parentesi quadre che chiudano il link prima. */
const linkText = text => String(text).replace(/[[\]]/g, '');

/**
 * Card di fine partita: podio di QUESTA partita (punti e streak migliore) e recap dei
 * brani suonati con link a Spotify, tutto in un solo TextDisplay. La classifica di
 * sempre e' sul sito.
 * @param {Object} game
 * @param {Array<[string, number]>} game.scores - [userId, punti] gia' ordinati
 * @param {Map<string, number>} game.bestStreaks
 * @param {Array<{title, artist, url, winner}>} game.history
 */
function buildGameOverCard({ scores, bestStreaks, history, opponent, humanScore, aiScore, daily, siteUrl }) {
    const lines = [daily ? "📅 **Today's challenge — Game Over!**" : '🎮 **Game Over!**', ''];

    if (opponent) {
        const verdict = humanScore > aiScore ? 'Humans win! 🎉' : humanScore < aiScore ? 'The AI wins 🤖' : "It's a draw";
        lines.push(`🤖 **Humans ${humanScore} — AI ${aiScore}** · ${verdict}`);
    }

    if (scores.length) {
        const [winnerId, winnerPoints] = scores[0];
        const tie = scores.length > 1 && scores[1][1] === winnerPoints;
        lines.push(tie
            ? `🏆 **It's a tie** at ${winnerPoints} ${winnerPoints === 1 ? 'point' : 'points'}!`
            : `🏆 **Winner: <@${winnerId}>** with ${winnerPoints} ${winnerPoints === 1 ? 'point' : 'points'}`);
        lines.push(daily ? "**Today's points**" : '**This game**');
        scores.slice(0, 10).forEach(([userId, points], i) => {
            const best = bestStreaks.get(userId) ?? 0;
            lines.push(`${medal(i)} <@${userId}> — **${points}** pts${best > 1 ? ` · 🔥 best streak ${best}` : ''}`);
        });
    } else if (!opponent) {
        lines.push('Nobody scored this time!');
    }

    if (history.length) {
        lines.push('', '🎵 **Songs played**');
        history.forEach(({ title, artist, url, winner }, i) => {
            const song = url ? `[${linkText(title)}](${url})` : `**${title}**`;
            const by = winner === 'ai' ? ' · 🤖' : winner ? ` · <@${winner}>` : '';
            lines.push(`${i + 1}. ${song} — ${artist}${by}`);
        });
    }

    lines.push('', daily
        ? `Everyone's results for today: ${siteUrl}/daily`
        : `All-time leaderboard: ${siteUrl}/leaderboard`);

    return new ContainerBuilder()
        .setAccentColor(0x1DB954)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(fitLines(lines)));
}

const AI_LEVELS = [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']];

/**
 * Record contro l'AI su una riga: "🤖 vs AI: Easy **3W 1L** · Hard **0W 2L 1D**".
 * @param {Object|null} vsAi - { easy: {wins, losses, draws}, ... } (vedi firestore.normalizeRecord)
 * @returns {string|null} null se non ha mai giocato contro l'AI
 */
function vsAiLine(vsAi) {
    if (!vsAi) return null;
    const parts = AI_LEVELS.filter(([key]) => vsAi[key]).map(([key, label]) => {
        const { wins, losses, draws } = vsAi[key];
        return `${label} **${wins}W ${losses}L${draws ? ` ${draws}D` : ''}**`;
    });
    return parts.length ? `🤖 vs AI: ${parts.join(' · ')}` : null;
}

/**
 * Card delle stats personali: avatar, badge, rank, punti, streak, record contro l'AI,
 * progresso al prossimo tier.
 */
function buildStatsCard({ userId, avatarURL, points, badge, rank, total, streak, maxStreak, nextTier, pointsToNext, vsAi = null }) {
    const bar = progressBar(points, nextTier);

    // rank 0 = nessun punto in questo server
    let info = `${e('trophy')} ${rank > 0 ? `Rank **#${rank}** of ${total}` : 'Unranked'}   ·   ${e('star')} **${points}** pts\n`;
    info += `${e('flame')} Streak **${streak}**   ·   Best **${maxStreak}**`;
    const ai = vsAiLine(vsAi);
    if (ai) info += `\n${ai}`;
    if (bar) {
        info += `\n${e('target')} Next tier: **${points}/${nextTier}** pts`;
    }

    const container = new ContainerBuilder()
        .setAccentColor(TIER_COLORS[badge.tier] ?? 0x1DB954)
        .addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(
                        `${e('chart')} **Stats**\n## <@${userId}>\n${badge.emoji} *${badge.name}* (Tier ${badge.tier})`
                    ),
                )
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarURL))
        )
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(info));

    if (bar) {
        container
            .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(false))
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(bar));
    }

    return container;
}

/**
 * Card dello streak: numero corrente + record personale.
 */
function buildStreakCard({ userId, streak, maxStreak }) {
    return new ContainerBuilder()
        .setAccentColor(0xe67e22)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${e('flame')} **Streak** — <@${userId}>`))
        .addSeparatorComponents(new SeparatorBuilder())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(
            `Current: **${streak}**\nBest: **${maxStreak}**`
        ));
}

module.exports = { buildLeaderboardCard, buildStatsCard, buildStreakCard, buildGameOverCard, vsAiLine };
