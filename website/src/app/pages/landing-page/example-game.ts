import { Author, ChatMessage, Platform } from '../../components/chat-window/chat-window';

/*
 * Una partita d'esempio con i messaggi veri dei bot. I testi sono quelli dei template
 * in RoundHandler.js, GameManager.js e statsUI.js (bot_ds) e in RoundHandler.js e
 * GameManager.js (bot_slack); gli hint sono usciti da buildHints() di questions.js.
 * Giocatori e canzoni sono inventati, ma la partita torna: genere indie rock, anni
 * 2000, 10 round, punti e streak del Game Over contati round per round.
 */

const BOT: Author = { name: 'VinylBot', bot: true };
const nova: Author = { name: 'nova', tone: 'bg-vb-purple/25 text-[#d9d3ff]' };
const crate: Author = { name: 'crate_digger', tone: 'bg-amber-400/20 text-amber-100' };
const bside: Author = { name: 'b-side', tone: 'bg-sky-400/20 text-sky-100' };

// su Slack la clip e' un mp3 di 15 s caricato con files.uploadV2 (mai il titolo nel nome)
const CLIP = { name: 'clip-round.mp3', length: '0:15' };

// Round 4 della stessa partita, nella hero
export const HERO_DISCORD: ChatMessage[] = [
  { from: BOT, at: '0:00', text: 'Round 4/10 - Guess the song! 🎵' },
  { from: nova, at: '0:07', text: 'last nite' },
  { from: BOT, at: '0:16', text: '💡 **Hint 1/3:** R\\_p\\_\\_\\_\\_\\_' },
  { from: crate, at: '0:18', text: 'reptile' },
  { from: BOT, at: '0:22', text: '💡 **Hint 2/3:** R\\_p\\_\\_l\\_a' },
  { from: bside, at: '0:24', text: 'reptilia' },
  { from: BOT, at: '0:24', text: 'The song was guessed by <@b-side> — **Reptilia** by *The Strokes*' },
];

export const HERO_SLACK: ChatMessage[] = [
  { from: BOT, at: '0:00', text: 'Round 4/10 - Guess the song! 🎵', file: CLIP },
  { from: nova, at: '0:07', text: 'last nite' },
  { from: BOT, at: '0:16', text: '💡 *Hint 1/3:* `R_p_____`' },
];

// Nel Game Over vero ogni titolo e' un link [titolo](url) alla canzone su Spotify: il
// sito non ha gli URL, quindi qui il link mostra solo il titolo.
const DISCORD_GAME_OVER = [
  '🎮 **Game Over!**',
  '',
  '🏆 **Winner: <@nova>** with 4 points',
  '**This game**',
  '🥇 <@nova> — **4** pts · 🔥 best streak 2',
  '🥈 <@crate_digger> — **3** pts · 🔥 best streak 2',
  '🥉 <@b-side> — **2** pts',
  '',
  '🎵 **Songs played**',
  '1. [Mr. Brightside](spotify) — The Killers · <@nova>',
  '2. [Take Me Out](spotify) — Franz Ferdinand · <@nova>',
  '3. [Seven Nation Army](spotify) — The White Stripes · <@crate_digger>',
  '4. [Reptilia](spotify) — The Strokes · <@b-side>',
  '5. [Float On](spotify) — Modest Mouse',
  '6. [Maps](spotify) — Yeah Yeah Yeahs · <@crate_digger>',
  '7. [Fluorescent Adolescent](spotify) — Arctic Monkeys · <@crate_digger>',
  '8. [Use Somebody](spotify) — Kings of Leon · <@nova>',
  '9. [Naive](spotify) — The Kooks · <@b-side>',
  '10. [A-Punk](spotify) — Vampire Weekend · <@nova>',
  '',
  'All-time leaderboard: https://vinylbot.alessio.hackclub.app/leaderboard',
].join('\n');

// su Slack niente menzioni nel Game Over: i nomi salvati, per non notificare tutti
const SLACK_GAME_OVER = [
  '🎮 *Game Over!*',
  '',
  '🏆 *Winner: nova* with 4 points',
  '*This game*',
  '🥇 nova — *4* pts · 🔥 best streak 2',
  '🥈 crate_digger — *3* pts · 🔥 best streak 2',
  '🥉 b-side — *2* pts',
  '',
  'Workspace leaderboard: https://vinylbot.alessio.hackclub.app/s/slack/T04VB7QZ2',
].join('\n');

export interface GameTranscript {
  start: ChatMessage[];
  end: ChatMessage[];
}

export const EXAMPLE_GAME: Record<Platform, GameTranscript> = {
  discord: {
    start: [
      { from: BOT, at: '0:00', command: { by: nova, name: 'quiz_start' }, text: 'Round 1/10 - Guess the song! 🎵' },
      { from: crate, at: '0:09', text: 'somebody told me' },
      { from: BOT, at: '0:16', text: '💡 **Hint 1/3:** M\\_. B\\_\\_\\_h\\_\\_i\\_\\_' },
      { from: bside, at: '0:19', text: 'mr blue sky' },
      { from: BOT, at: '0:22', text: '💡 **Hint 2/3:** M\\_. B\\_igh\\_\\_i\\_\\_' },
      { from: nova, at: '0:23', text: 'mr brightside' },
      { from: BOT, at: '0:23', text: 'The song was guessed by <@nova> — **Mr. Brightside** by *The Killers*' },
    ],
    end: [
      { from: BOT, at: '0:00', divider: 'Rounds 2 to 9', text: 'Round 10/10 - Guess the song! 🎵' },
      { from: nova, at: '0:12', text: 'a punk' },
      { from: BOT, at: '0:12', text: 'The song was guessed by <@nova> — **A-Punk** by *Vampire Weekend*' },
      { from: BOT, at: '0:12', accent: '#1db954', text: DISCORD_GAME_OVER },
    ],
  },
  slack: {
    start: [
      { from: BOT, at: '0:00', text: 'Round 1/10 - Guess the song! 🎵', file: CLIP },
      { from: crate, at: '0:09', text: 'somebody told me' },
      { from: BOT, at: '0:16', text: '💡 *Hint 1/3:* `M_. B___h__i__`' },
      { from: bside, at: '0:19', text: 'mr blue sky' },
      { from: BOT, at: '0:22', text: '💡 *Hint 2/3:* `M_. B_igh__i__`' },
      { from: nova, at: '0:23', text: 'mr brightside' },
      { from: BOT, at: '0:23', text: 'The song was guessed by <@nova> — *Mr. Brightside* by _The Killers_' },
    ],
    end: [
      { from: BOT, at: '0:00', divider: 'Rounds 2 to 9', text: 'Round 10/10 - Guess the song! 🎵', file: CLIP },
      { from: nova, at: '0:12', text: 'a punk' },
      { from: BOT, at: '0:12', text: 'The song was guessed by <@nova> — *A-Punk* by _Vampire Weekend_' },
      { from: BOT, at: '0:12', text: SLACK_GAME_OVER },
    ],
  },
};
