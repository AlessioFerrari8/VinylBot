import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input } from '@angular/core';

export type Platform = 'discord' | 'slack';

/** Chi scrive: il bot (con il suo avatar) o un giocatore (iniziale su un colore). */
export interface Author {
  name: string;
  bot?: boolean;
  /** classi dell'avatar di un giocatore */
  tone?: string;
}

/**
 * Un messaggio cosi' come lo manda il bot: `text` e' il markdown di Discord o il
 * mrkdwn di Slack che esce dal codice, e qui viene solo disegnato. Le menzioni si
 * scrivono <@nome>: nel messaggio vero c'e' l'ID, che l'app mostra come @nome.
 */
export interface ChatMessage {
  from: Author;
  /** tempo dall'inizio del round, "0:16" */
  at: string;
  text: string;
  /** Discord: la riga "nova used /quiz_start" sopra la risposta a uno slash command */
  command?: { by: Author; name: string };
  /** Slack: l'mp3 caricato insieme al messaggio */
  file?: { name: string; length: string };
  /** Discord: container Components V2, con il colore della barra d'accento */
  accent?: string;
  /** separatore prima del messaggio, per saltare una parte della partita */
  divider?: string;
}

export interface Segment {
  text: string;
  kind: 'text' | 'mention' | 'link' | 'code' | 'mask';
  bold?: boolean;
  italic?: boolean;
}

export interface Line {
  /** Discord: numero di una riga "1. ..." che l'app mostra come lista numerata */
  n?: string;
  segments: Segment[];
}

type Style = Pick<Segment, 'bold' | 'italic'>;

// **grassetto**, *corsivo*, <@utente>, [testo](url), url
const DISCORD_TOKENS = /\*\*(.+?)\*\*|\*(.+?)\*|<@([\w-]+)>|\[([^\]]+)\]\([^)\s]+\)|(https?:\/\/\S+)/g;
// `codice`, *grassetto*, _corsivo_ (non dentro una parola: crate_digger resta com'e'),
// <@utente>, url
const SLACK_TOKENS = /`([^`]+)`|\*([^*]+)\*|(?<!\w)_([^_]+)_(?!\w)|<@([\w-]+)>|(https?:\/\/\S+)/g;

/** Testo semplice. Su Discord "\_" e' una lettera nascosta dell'hint, escapata per il markdown. */
function plain(raw: string, style: Style, platform: Platform): Segment[] {
  if (platform !== 'discord' || !raw.includes('\\_')) return [{ text: raw, kind: 'text', ...style }];
  const lead = raw.length - raw.trimStart().length;
  const mask: Segment = { text: raw.slice(lead).replaceAll('\\_', '_'), kind: 'mask', ...style };
  return lead ? [{ text: raw.slice(0, lead), kind: 'text', ...style }, mask] : [mask];
}

/** Una riga di messaggio in pezzi da disegnare, senza innerHTML. */
export function parseLine(line: string, platform: Platform, style: Style = {}): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of line.matchAll(platform === 'discord' ? DISCORD_TOKENS : SLACK_TOKENS)) {
    if (m.index > last) out.push(...plain(line.slice(last, m.index), style, platform));
    last = m.index + m[0].length;

    const [code, bold, italic, mention, linkText, url] = platform === 'discord'
      ? [undefined, m[1], m[2], m[3], m[4], m[5]]
      : [m[1], m[2], m[3], m[4], undefined, m[5]];
    if (code !== undefined) out.push({ text: code, kind: 'code', ...style });
    else if (bold !== undefined) out.push(...parseLine(bold, platform, { ...style, bold: true }));
    else if (italic !== undefined) out.push(...parseLine(italic, platform, { ...style, italic: true }));
    else if (mention !== undefined) out.push({ text: mention, kind: 'mention', ...style });
    else if (linkText !== undefined) out.push({ text: linkText, kind: 'link', ...style });
    else out.push({ text: url ?? m[0], kind: 'link', ...style });
  }
  if (last < line.length) out.push(...plain(line.slice(last), style, platform));
  return out;
}

/** Il testo di un messaggio, riga per riga. */
export function parseText(text: string, platform: Platform): Line[] {
  return text.split('\n').map(raw => {
    const item = platform === 'discord' ? /^(\d+\.) (.*)$/.exec(raw) : null;
    return item
      ? { n: item[1], segments: parseLine(item[2], platform) }
      : { segments: parseLine(raw, platform) };
  });
}

const toSeconds = (at: string) => {
  const [min, sec] = at.split(':').map(Number);
  return min * 60 + sec;
};

/**
 * Un canale di Discord o di Slack con i messaggi di una partita. Non e' uno screenshot:
 * i testi sono quelli che i bot mandano davvero, disegnati con lo stile del sito.
 */
@Component({
  selector: 'app-chat-window',
  imports: [NgTemplateOutlet],
  templateUrl: './chat-window.html',
  styles: `
    :host { display: block; }

    /* i messaggi arrivano con il ritmo vero del round, dieci volte piu' veloce */
    @keyframes chat-in {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: none; }
    }
    .chat-in { animation: chat-in 520ms cubic-bezier(0.16, 1, 0.3, 1) both; }
    @media (prefers-reduced-motion: reduce) {
      .chat-in { animation: none; }
    }
  `,
})
export class ChatWindow {
  readonly platform = input.required<Platform>();
  readonly messages = input.required<ChatMessage[]>();
  /** nome accessibile della finestra */
  readonly label = input.required<string>();
  readonly channel = input('music-quiz');
  /** fa arrivare i messaggi uno dopo l'altro, una volta sola */
  readonly replay = input(false);

  readonly discord = computed(() => this.platform() === 'discord');

  readonly rows = computed(() => {
    const platform = this.platform();
    let delay = 0;
    return this.messages().map((msg, i, all) => {
      const prev = all[i - 1];
      const seconds = toSeconds(msg.at);
      // tempo del round a 10x, ma mai due messaggi nello stesso istante
      delay = i === 0 ? 150 : Math.max(150 + seconds * 100, delay + 110);
      return {
        msg,
        lines: parseText(msg.text, platform),
        seconds,
        delay,
        // stesso autore del messaggio prima: l'app non ripete avatar e nome
        grouped: Boolean(prev && prev.from === msg.from && !msg.command && !msg.divider),
      };
    });
  });
}
