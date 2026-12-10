import { Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { filter } from 'rxjs';
import { DISCORD_INVITE, DISCORD_SERVER, GITHUB_REPO, SLACK_CHANNEL } from '../../links';

@Component({
  selector: 'app-navbar',
  imports: [RouterLink],
  templateUrl: './navbar.html',
  host: { '(document:keydown.escape)': 'menuOpen.set(false)' },
})
export class Navbar {
  readonly discordInvite = DISCORD_INVITE;
  readonly discordServer = DISCORD_SERVER;
  readonly slackChannel = SLACK_CHANNEL;
  readonly github = GITHUB_REPO;

  readonly links = [
    { label: 'Features', path: '/', fragment: 'features' },
    { label: 'Platforms', path: '/', fragment: 'platforms' },
    { label: 'Leaderboard', path: '/leaderboard', fragment: undefined },
    { label: 'Daily', path: '/daily', fragment: undefined },
    { label: 'Docs', path: '/docs', fragment: undefined },
  ];

  readonly menuOpen = signal(false);

  constructor() {
    // anche il back del browser deve chiudere il menu
    inject(Router).events
      .pipe(filter((e) => e instanceof NavigationEnd), takeUntilDestroyed())
      .subscribe(() => this.menuOpen.set(false));
  }
}
