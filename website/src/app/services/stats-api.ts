import { Service } from '@angular/core';

// stesso dominio che la pagina /status usa per l'health check del bot Discord:
// le API read-only del sito vivono su bot_ds (vedi bot_ds/web/api.js)
const API_BASE = 'https://vinylbot-ds.alessio.hackclub.app';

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

export interface Board {
  name: string | null;
  rows: LeaderboardRow[];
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
