import { httpResource } from '@angular/common/http';
import { Component, computed, inject } from '@angular/core';
import { DailyRow, StatsApi } from '../../services/stats-api';

/** Classifica della sfida del giorno: Discord e Slack insieme, giorno UTC. */
@Component({
  selector: 'app-daily',
  imports: [],
  templateUrl: './daily.html',
})
export class Daily {
  private readonly api = inject(StatsApi);

  // UTC come sul bot: la sfida cambia a mezzanotte UTC per tutti
  readonly date = new Date().toISOString().slice(0, 10);

  readonly board = httpResource<{ rows: DailyRow[] }>(() => this.api.dailyUrl(this.date));
  readonly rows = computed(() => (this.board.hasValue() ? this.board.value().rows : []));
}
