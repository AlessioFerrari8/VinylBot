import { DOCUMENT } from '@angular/common';
import { Component, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { Footer } from './components/footer/footer';
import { Navbar } from './components/navbar/navbar';

const SITE_URL = 'https://vinylbot.alessio.hackclub.app';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, Navbar, Footer],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  constructor() {
    // il canonical in index.html punta alla home: va aggiornato a ogni pagina,
    // altrimenti /docs e /leaderboard risulterebbero duplicati della home
    const doc = inject(DOCUMENT);
    const router = inject(Router);
    router.events
      .pipe(filter((e) => e instanceof NavigationEnd), takeUntilDestroyed())
      .subscribe(() => {
        const path = router.parseUrl(router.url).root.children['primary']?.segments.map((s) => encodeURIComponent(s.path)).join('/') ?? '';
        doc.querySelector('link[rel="canonical"]')?.setAttribute('href', `${SITE_URL}/${path}`);
      });
  }
}
