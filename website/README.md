# Website

The site at [vinylbot.alessio.hackclub.app](https://vinylbot.alessio.hackclub.app): landing page, docs, status, leaderboards, daily challenge and player cards. Angular 22 with Tailwind CSS 4, built as a static single-page app and served by nginx.

## Run it locally

Node.js 22.22.3+ or 24.15+ (what Angular 22 requires).

```bash
cd website
npm ci
npm start          # ng serve on http://localhost:4200, reloads on every change
```

The leaderboard, daily and card pages read from the API on `bot_ds`. With `npm start` the API calls are relative and `proxy.conf.json` forwards `/api` to `http://localhost:8888`, so run `bot_ds` locally next to it; without it those pages show their error state, the rest of the site works. The production build calls `https://vinylbot-ds.alessio.hackclub.app` directly (`src/environments/environment.ts`).

Invite and community links live in `src/app/links.ts`. `DISCORD_SERVER` is empty until there's a public server: while it's empty, the "Play on our Discord" links don't show.

## Tests

```bash
npx ng test --watch=false   # Vitest, once
```

The specs sit next to the code (`*.spec.ts`). Right now they cover the chat transcript on the landing page: the parser that draws the bots' Discord and Slack messages, and the example game, whose Game Over has to add up.

## Build

```bash
npm run build      # ng build, production configuration
```

The output goes to `dist/website/browser/`: plain static files, with the hashed bundle names (`main-XXXXXXXX.js`) that nginx caches for a year. Any URL that isn't a file has to fall back to `index.html`, since the Angular router handles `/docs`, `/leaderboard`, `/card/:id` and the rest in the browser.

## Deploy

```bash
docker compose up -d --build
```

The `Dockerfile` builds the site with Node and copies `dist/website/browser/` into an nginx image. Compose publishes it on port 8080 of every IPv4 interface: on the Nest the HTTPS ingress reaches the VM from another address, not through localhost, and the firewall decides who can connect. `nginx.conf` caches the hashed bundles for a year, revalidates `index.html` on every load and caches images for 7 days. The security headers (CSP, `nosniff`, `X-Frame-Options`, `Referrer-Policy`) are in `security-headers.conf`, included in every `location` because an `add_header` inside a location drops the ones set on the server. If the site starts calling a new domain, add it to `connect-src` there.
