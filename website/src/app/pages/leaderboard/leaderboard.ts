import { HttpErrorResponse, httpResource } from '@angular/common/http';
import { Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { Board, Period, Platform, StatsApi, aiRows } from '../../services/stats-api';

/** Classifica globale (/leaderboard) o di un server (/s/:platform/:id). */
@Component({
  selector: 'app-leaderboard',
  imports: [],
  templateUrl: './leaderboard.html',
})
export class Leaderboard {
  private readonly api = inject(StatsApi);

  // arrivano dalla rotta /s/:platform/:id; su /leaderboard sono undefined
  readonly platform = input<Platform>();
  readonly id = input<string>();

  readonly selectedPlatform = linkedSignal<Platform>(() => this.platform() ?? 'discord');
  readonly period = signal<Period>('all');

  readonly platforms: Platform[] = ['discord', 'slack'];
  readonly periods: { value: Period; label: string }[] = [
    { value: 'all', label: 'All time' },
    { value: 'month', label: 'Last 30 days' },
    { value: 'week', label: 'Last 7 days' },
  ];

  readonly board = httpResource<Board>(() => {
    const id = this.id();
    return id
      ? this.api.serverUrl(this.selectedPlatform(), id, this.period())
      : this.api.leaderboardUrl(this.selectedPlatform(), this.period());
  });

  readonly rows = computed(() => (this.board.hasValue() ? this.board.value().rows : []));

  // record del server contro l'AI: di sempre, non dipende dal periodo scelto
  readonly aiRows = computed(() => (this.board.hasValue() ? aiRows(this.board.value().vsAi) : []));

  readonly title = computed(() => {
    if (!this.id()) return 'Leaderboard';
    return (this.board.hasValue() && this.board.value().name) || 'Server leaderboard';
  });

  readonly notFound = computed(() => (this.board.error() as HttpErrorResponse | undefined)?.status === 404);
}
