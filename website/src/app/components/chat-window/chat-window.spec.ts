import { describe, expect, it } from 'vitest';
import { EXAMPLE_GAME } from '../../pages/landing-page/example-game';
import { parseLine, parseText } from './chat-window';

describe('parseLine on Discord markdown', () => {
  it('turns the escaped blanks of a hint into a mask', () => {
    expect(parseLine('💡 **Hint 1/3:** M\\_. B\\_\\_\\_h\\_\\_i\\_\\_', 'discord')).toEqual([
      { text: '💡 ', kind: 'text' },
      { text: 'Hint 1/3:', kind: 'text', bold: true },
      { text: ' ', kind: 'text' },
      { text: 'M_. B___h__i__', kind: 'mask' },
    ]);
  });

  it('reads mentions, bold and italic in the reveal', () => {
    expect(parseLine('The song was guessed by <@nova> — **Mr. Brightside** by *The Killers*', 'discord')).toEqual([
      { text: 'The song was guessed by ', kind: 'text' },
      { text: 'nova', kind: 'mention' },
      { text: ' — ', kind: 'text' },
      { text: 'Mr. Brightside', kind: 'text', bold: true },
      { text: ' by ', kind: 'text' },
      { text: 'The Killers', kind: 'text', italic: true },
    ]);
  });

  it('keeps a mention inside bold text bold', () => {
    expect(parseLine('🏆 **Winner: <@nova>** with 4 points', 'discord')).toEqual([
      { text: '🏆 ', kind: 'text' },
      { text: 'Winner: ', kind: 'text', bold: true },
      { text: 'nova', kind: 'mention', bold: true },
      { text: ' with 4 points', kind: 'text' },
    ]);
  });

  it('shows the text of a masked link and a bare URL as links', () => {
    expect(parseLine('[Maps](spotify) — All-time leaderboard: https://example.org/leaderboard', 'discord')).toEqual([
      { text: 'Maps', kind: 'link' },
      { text: ' — All-time leaderboard: ', kind: 'text' },
      { text: 'https://example.org/leaderboard', kind: 'link' },
    ]);
  });
});

describe('parseLine on Slack mrkdwn', () => {
  it('shows the hint as code and the label in bold', () => {
    expect(parseLine('💡 *Hint 1/3:* `M_. B___h__i__`', 'slack')).toEqual([
      { text: '💡 ', kind: 'text' },
      { text: 'Hint 1/3:', kind: 'text', bold: true },
      { text: ' ', kind: 'text' },
      { text: 'M_. B___h__i__', kind: 'code' },
    ]);
  });

  it('italicizes _words_ but not the underscore inside a name', () => {
    expect(parseLine('by _The Killers_', 'slack')).toEqual([
      { text: 'by ', kind: 'text' },
      { text: 'The Killers', kind: 'text', italic: true },
    ]);
    expect(parseLine('🥈 crate_digger — *3* pts', 'slack')).toEqual([
      { text: '🥈 crate_digger — ', kind: 'text' },
      { text: '3', kind: 'text', bold: true },
      { text: ' pts', kind: 'text' },
    ]);
  });
});

describe('parseText', () => {
  it('splits lines, keeps blank ones and numbers Discord list items', () => {
    const lines = parseText('🎵 **Songs played**\n\n10. [A-Punk](spotify) — Vampire Weekend', 'discord');
    expect(lines.length).toBe(3);
    expect(lines[1].segments).toEqual([]);
    expect(lines[2].n).toBe('10.');
    expect(lines[2].segments[0]).toEqual({ text: 'A-Punk', kind: 'link' });
  });

  it('leaves "1." alone on Slack, where it is not a list', () => {
    expect(parseText('1. nova', 'slack')[0]).toEqual({ segments: [{ text: '1. nova', kind: 'text' }] });
  });
});

describe('the example game', () => {
  const gameOver = EXAMPLE_GAME.discord.end.at(-1)!.text.split('\n');

  it('gives each player as many points as rounds won in the songs list', () => {
    const songs = gameOver.filter(line => /^\d+\. /.test(line));
    expect(songs.length).toBe(10);
    const won = (name: string) => songs.filter(line => line.endsWith(`· <@${name}>`)).length;
    for (const line of gameOver.filter(l => /^🥇|^🥈|^🥉/.test(l))) {
      const [, name, points] = /<@([\w-]+)> — \*\*(\d+)\*\*/.exec(line)!;
      expect(won(name)).toBe(Number(points));
    }
  });

  it('ends the same way on Discord and on Slack', () => {
    const slack = EXAMPLE_GAME.slack.end.at(-1)!.text;
    expect(slack).toContain('🏆 *Winner: nova* with 4 points');
    expect(gameOver).toContain('🏆 **Winner: <@nova>** with 4 points');
  });
});
