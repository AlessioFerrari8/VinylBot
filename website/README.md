# Website

This project was generated using [Angular CLI](https://github.com/angular/angular-cli) version 22.0.7.

## Development server

To start a local development server, run:

```bash
ng serve
```

Once the server is running, open your browser and navigate to `http://localhost:4200/`. The application will automatically reload whenever you modify any of the source files.

The leaderboard, daily and card pages read from the API on `bot_ds`. With `ng serve` the API calls are relative and `proxy.conf.json` forwards `/api` to `http://localhost:8888`, so run `bot_ds` locally next to it. The production build calls `https://vinylbot-ds.alessio.hackclub.app` directly (`src/environments/environment.ts`).

Invite and community links live in `src/app/links.ts`. `DISCORD_SERVER` is empty until there's a public server: while it's empty, the "Play on our Discord" links don't show.

## Code scaffolding

Angular CLI includes powerful code scaffolding tools. To generate a new component, run:

```bash
ng generate component component-name
```

For a complete list of available schematics (such as `components`, `directives`, or `pipes`), run:

```bash
ng generate --help
```

## Building

To build the project run:

```bash
ng build
```

This will compile your project and store the build artifacts in the `dist/` directory. By default, the production build optimizes your application for performance and speed.

## Deploy

`docker compose up -d --build` builds the site and serves it with nginx on port 8080 of every IPv4 interface: on the Nest the HTTPS ingress reaches the VM from another address, not through localhost, and the firewall decides who can connect. `nginx.conf` caches the hashed bundles (`main-XXXXXXXX.js`) for a year, revalidates `index.html` on every load and caches images for 7 days. The security headers (CSP, `nosniff`, `X-Frame-Options`, `Referrer-Policy`) are in `security-headers.conf`, included in every `location` because an `add_header` inside a location drops the ones set on the server. If the site starts calling a new domain, add it to `connect-src` there.

## Running unit tests

To execute unit tests with the [Vitest](https://vitest.dev/) test runner, use the following command:

```bash
ng test
```

## Running end-to-end tests

For end-to-end (e2e) testing, run:

```bash
ng e2e
```

Angular CLI does not come with an end-to-end testing framework by default. You can choose one that suits your needs.

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.
