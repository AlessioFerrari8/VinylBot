import { HttpErrorResponse, httpResource } from '@angular/common/http';
import { Component, DestroyRef, computed, inject, input } from '@angular/core';
import { Meta } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';
import { Card, StatsApi, aiRows } from '../../services/stats-api';

/** Card di un giocatore: si raggiunge solo dal link con l'id casuale (/card/:id). */
@Component({
  selector: 'app-player-card',
  imports: [RouterLink],
  templateUrl: './player-card.html',
})
export class PlayerCard {
  private readonly api = inject(StatsApi);

  readonly id = input.required<string>();
  readonly card = httpResource<Card>(() => this.api.cardUrl(this.id()));

  readonly aiRows = computed(() => (this.card.hasValue() ? aiRows(this.card.value().vsAi) : []));

  readonly notFound = computed(() => (this.card.error() as HttpErrorResponse | undefined)?.status === 404);

  constructor() {
    // niente indicizzazione: la card non deve comparire nei motori di ricerca
    const meta = inject(Meta);
    meta.updateTag({ name: 'robots', content: 'noindex' });
    inject(DestroyRef).onDestroy(() => meta.removeTag('name="robots"'));
  }
}
