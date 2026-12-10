import { Service } from '@angular/core';
import { environment } from '../../environments/environment';

// le API read-only del sito vivono su bot_ds (vedi bot_ds/web/api.js): in produzione
// il dominio di bot_ds, con ng serve un percorso relativo che passa dal proxy
const API_BASE = environment.apiBase;

export type Platform = 'discord' | 'slack';
export type Period = 'all' | 'month' | 'week';

export interface Badge {
  name: string;
  emoji: string;
  tier: number;
}

export interface LeaderboardRow {
  rank: number;
  name: string;
  points: number;
  badge: Badge;
}

export type AiLevel = 'easy' | 'medium' | 'hard';

export interface AiResult {
  wins: number;
  losses: number;
  draws: number;
}

/** Record contro l'AI per difficolta': solo le difficolta' giocate. */
export type VsAiRecord = Partial<Record<AiLevel, AiResult>>;

export interface AiRow extends AiResult {
  label: string;
}

const AI_LEVELS: { key: AiLevel; label: string }[] = [
  { key: 'easy', label: 'Easy' },
  { key: 'medium', label: 'Medium' },
  { key: 'hard', label: 'Hard' },
];

/** Righe da mostrare, in ordine di difficolta'. Vuoto se non ha mai giocato contro l'AI. */
export function aiRows(record: VsAiRecord | null | undefined): AiRow[] {
  if (!record) return [];
  return AI_LEVELS.flatMap(({ key, label }) => {
    const r = record[key];
    return r ? [{ label, wins: r.wins, losses: r.losses, draws: r.draws }] : [];
  });
}

export interface Board {
  name: string | null;
  rows: LeaderboardRow[];
  /** solo per la pagina di un server */
  vsAi?: VsAiRecord | null;
}

export interface DailyRow {
  rank: number;
  name: string;
  platform: Platform;
  points: number;
}

export interface Card {
  platform: Platform;
  name: string;
  serverName: string | null;
  points: number;
  badge: Badge;
  streak: number;
  maxStreak: number;
  rank: number;
  vsAi?: VsAiRecord | null;
  serverPath: string | null;
}

/** URL delle API: le pagine li passano a httpResource. */
@Service()
export class StatsApi {
  leaderboardUrl(platform: Platform, period: Period) {
    return `${API_BASE}/api/leaderboard?platform=${platform}&period=${period}`;
  }

  serverUrl(platform: Platform, id: string, period: Period) {
    return `${API_BASE}/api/servers/${platform}/${encodeURIComponent(id)}?period=${period}`;
  }

  cardUrl(id: string) {
    return `${API_BASE}/api/cards/${encodeURIComponent(id)}`;
  }

  dailyUrl(date: string) {
    return `${API_BASE}/api/daily/${date}`;
  }
}
