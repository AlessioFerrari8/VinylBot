import { Routes } from '@angular/router';
import { LandingPage } from './pages/landing-page/landing-page';
import { Docs } from './pages/docs/docs';
import { Status } from './pages/status/status';
import { Leaderboard } from './pages/leaderboard/leaderboard';
import { PlayerCard } from './pages/player-card/player-card';
import { Daily } from './pages/daily/daily';
import { NotFound } from './pages/not-found/not-found';

export const routes: Routes = [
  { path: '', component: LandingPage, title: 'VinylBot · Guess-the-song quiz for Discord and Slack' },
  { path: 'docs', component: Docs, title: 'Docs · VinylBot' },
  { path: 'status', component: Status, title: 'Status · VinylBot' },
  { path: 'leaderboard', component: Leaderboard, title: 'Leaderboard · VinylBot' },
  { path: 's/:platform/:id', component: Leaderboard, title: 'Server leaderboard · VinylBot' },
  { path: 'card/:id', component: PlayerCard, title: 'Player card · VinylBot' },
  { path: 'daily', component: Daily, title: "Today's challenge · VinylBot" },
  { path: '**', component: NotFound, title: 'Page not found · VinylBot' }
];
