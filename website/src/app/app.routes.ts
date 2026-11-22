import { Routes } from '@angular/router';
import { LandingPage } from './pages/landing-page/landing-page';
import { Docs } from './pages/docs/docs';
import { Status } from './pages/status/status';
import { Leaderboard } from './pages/leaderboard/leaderboard';
import { PlayerCard } from './pages/player-card/player-card';
import { Daily } from './pages/daily/daily';

export const routes: Routes = [
  { path: '', component: LandingPage },
  { path: 'docs', component: Docs },
  { path: 'status', component: Status },
  { path: 'leaderboard', component: Leaderboard, title: 'Leaderboard · VinylBot' },
  { path: 's/:platform/:id', component: Leaderboard, title: 'Server leaderboard · VinylBot' },
  { path: 'card/:id', component: PlayerCard, title: 'Player card · VinylBot' },
  { path: 'daily', component: Daily, title: "Today's challenge · VinylBot" },
  { path: '**', redirectTo: '' }
];
