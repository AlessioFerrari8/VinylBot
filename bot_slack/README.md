# VinylBot — Slack

**🌐 [vinylbot.alessio.hackclub.app](https://vinylbot.alessio.hackclub.app)** · [try it on the Hack Club Slack](https://hackclub.enterprise.slack.com/archives/C0BJLKXBQ9M)

A Slack "guess the song" quiz bot with Spotify-powered search. The bot posts a ~15s audio clip in the channel; whoever's first to type the correct title in chat wins the point. Per-workspace leaderboard, streaks, and badges.

Live health check: [vinylbot-slack.alessio.hackclub.app/health](https://vinylbot-slack.alessio.hackclub.app/health) — this is the URL the website's `/status` page polls (`website/src/app/pages/status/status.ts`).

## How it works

- `/vinylbot-quiz_start <artist>` builds a pool of songs, uploads a 15s mp3 clip to the channel and starts a 30s guessing round. Hints arrive at 16, 22 and 26 seconds. Two games in a row in the same channel don't repeat songs.
- Anyone types the answer in chat. First correct guess wins the point (and streak), then the next round starts. 10 rounds per game, then the Game Over recap: this game's points and best streaks, plus a link to the workspace leaderboard on the website. Hints are shown in monospace so the blanks line up.
- Options go after the artist as `key:value`: `genre:"indie rock"`, `decade:1990` (or `90s`), `mode:song|artist|year`, `opponent:easy|medium|hard`. Example: `/vinylbot-quiz_start genre:r&b decade:90s mode:artist`. An option with an unknown value shows the usage instead of being silently ignored.
- The bot must be a member of the channel to upload the clip: if it isn't, the game stops right away and you get `Invite me first: /invite @VinylBot` (only you see it).
- No personal Spotify login needed: artist/track search only uses Spotify's app-level API (Client Credentials), no per-user OAuth.

## Commands

| Command | Description |
|---|---|
| `/vinylbot-quiz_start [artist] [options]` | Start a game (options above) |
| `/vinylbot-daily` | Today's challenge: the same 5 songs everywhere, once a day per workspace |
| `/vinylbot-card` | Link to your player card on the website |
| `/vinylbot-quiz_skip` | Skip to the next round (reveals the song) |
| `/vinylbot-quiz_stop` | Stop the current game |
| `/vinylbot-leaderboard [global\|web]` | Workspace top 10 (`global` aggregates across workspaces, `web` gives the link to the full leaderboard on the website). Uses names, no @-mentions |
| `/vinylbot-stats` | Your points, badge, rank, streak and record against the AI |
| `/vinylbot-streak` | Your current and best streak |
| `/vinylbot-ping` | Check if the bot is alive |

## Setup

### Prerequisites
- Node.js 22+ (the Docker image uses `node:22-alpine`)
- A Slack app with **Socket Mode** enabled:
  - Bot Token Scopes: `chat:write`, `commands`, `files:write`, `channels:history` (read guesses in public channels), `users:read` and `team:read` (names for the leaderboards: at startup the bot also fills in the names missing from older scores; without these scopes it logs one warning and players show up as "Player"), `groups:history` (only if you'll play in private channels, see note below)
  - Event Subscriptions → bot events `message.channels` (public channels) and `message.groups` (private channels) — add both unless you're sure you'll only ever play in public ones
  - Slash Commands: the 9 listed above, created under "Slash Commands"
  - App-Level Token with scope `connections:write`
  - Reinstall the app to the workspace after any scope/event change — nothing takes effect until you do
- A Spotify Developer app (Client Credentials only — no redirect URI needed)
- A Firebase project with Firestore (can be the same one used by `bot_ds` — different ID namespace, no collisions) and a service-account key: Project settings → Service accounts → Generate new private key.

### Local

```bash
cd bot_slack
npm install
cp .env.example .env   # fill in the values, see below
```

Put the key file downloaded from Firebase in this folder and keep the name Firebase gives it (`<project>-firebase-adminsdk-<id>.json`): the bot looks for that pattern, and `.gitignore` and `.dockerignore` keep it out of git and of the image. The same file `bot_ds` uses works as-is. A key kept somewhere else works too: set `GOOGLE_APPLICATION_CREDENTIALS` to its path.

```bash
npm run dev
```

```bash
npm test
```

Runs the tests (`node:test`, in `test/`): Slack, Firestore, audio, Spotify and the AI are all stubbed and time runs 100× faster, so no tokens and no network are needed.

### `.env`

```env
SLACK_BOT_TOKEN=xoxb-...      # OAuth & Permissions -> OAuth Tokens (reinstall the app after adding scopes)
SLACK_APP_TOKEN=xapp-...      # Basic Information -> App-Level Tokens
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
PORT=8889                     # keep 8889 in Docker: the compose file and the healthcheck use it
DEPLOY_ENV=local              # "vps" on a server: skips YouTube (blocked from datacenters) - iTunes/Deezer previews + local files only
SITE_URL=https://vinylbot.alessio.hackclub.app
CARD_BASE_URL=https://vinylbot-ds.alessio.hackclub.app   # card share pages are served by the Discord bot
AI_BASE_URL=https://ai.hackclub.com/proxy/v1              # optional: AI opponent
AI_API_KEY=...
AI_MODEL=openai/gpt-4o-mini
# FIREBASE_CREDENTIALS=...    # required in Docker (one-line JSON, see below)
# GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json   # a key file outside this folder
```

### Docker

```bash
echo "FIREBASE_CREDENTIALS=$(jq -c . ./*-firebase-adminsdk-*.json)" >> .env   # the key on one line
docker compose up -d --build
```

The image runs as the unprivileged `node` user and never contains secrets (`.env` and the Firebase JSON are excluded by `.dockerignore`): Firebase credentials come from `FIREBASE_CREDENTIALS` in `.env`. The port is published on every IPv4 interface (`0.0.0.0:8889`): on the Nest the HTTPS ingress reaches the VM from another address, not through localhost, so a `127.0.0.1` binding would leave the domain answering 502. Who can connect is up to the firewall (see below). A healthcheck hits `/health` every 30s.

### Deploying on the Nest

On the VPS, from the repo folder:

```bash
git pull
cd bot_slack
docker compose up -d --build
docker compose ps                 # the container turns "healthy" within a minute
docker compose logs --tail 30     # look for "Now connected to Slack"
```

Then, from your own machine, `curl -s https://vinylbot-slack.alessio.hackclub.app/health` should answer `{"status":"online",...}`.

The domain's target port (Nest panel → Domains) also needs a rule for the ingress IP in `/usr/local/sbin/docker-firewall.sh`, and the script has to be run again after every edit: without it the container is up and healthy but the domain doesn't answer.

If the VPS runs out of memory while building, build on your machine and move the image: `docker compose build && docker save bot_slack-vinylbot | gzip | ssh alessio@hackclub.app 'gunzip | docker load'`, then `docker compose up -d` without `--build` on the VPS. Compose names the image after the folder and the service, so the folder has to be called `bot_slack` on both sides.

## Notes

- `message.channels` only covers **public** channels; a **private** channel needs `message.groups` instead (Slack's two event types don't overlap — a game started in a private channel gets zero guess events without it, and the round will just keep timing out with no visible error). Add both if you're not sure where people will play.
- `message.channels` delivers messages from **every public channel in the workspace**, not just the ones the bot was invited to — that's how that event works on Slack, not something you can scope down from the app config. The bot still needs `/invite @VinylBot` in a channel to *post* there (start a game), but once a round is running it'll see the guess regardless of membership. The code filters by channel on every message (a cheap Map lookup) and only acts if that channel has an active round — nothing is logged or stored for channels without a game running.
- When a game against the AI ends, everyone who typed in it gets a win, loss or draw for that difficulty (`record` in `slack_scores_vs_ai`), and the workspace gets one in `vs_ai_records`. `/vinylbot-stats`, the player card and the workspace page on the site show them; a stopped game doesn't count.
- Personal Spotify playback control (`/play`, `/pause`, `/auth`, …) isn't implemented here — this is the guessing-game bot only.

### Where the audio clip comes from — `DEPLOY_ENV=local` vs `vps`

For each round the bot needs a ~15s mp3 of the chosen song. In short: iTunes/Deezer previews → YouTube (local only) → `music/`. In detail, it tries these sources in order:

1. **Deezer by ISRC** — the exact recording Spotify picked, looked up by its ISRC code. Works from anywhere, including a datacenter.
2. **iTunes** and **Deezer** search previews — searched by title and artist; a result is used only if it really is that song (same main artist, title starting with the clean title, no karaoke/instrumental/tribute/cover, no live or other-language version unless the Spotify track is one). If nothing matches, the bot moves on to the next song of the pool instead of playing a different one.
3. **YouTube** (`play-dl`/`yt-dlp`) — only attempted when `DEPLOY_ENV=local`. YouTube actively blocks/rate-limits requests coming from datacenter/hosting-provider IPs (the kind almost every VPS uses), so this step is **skipped entirely** when `DEPLOY_ENV=vps` — trying it there would just fail slowly and waste time before falling through anyway.
4. **Local files** in `music/` — last resort after 5 songs without audio, title mode only, works everywhere, but only if you've actually put mp3s in there (the folder is empty by default).

Spotify's own `preview_url` isn't used: with client credentials it's always empty.

So set `DEPLOY_ENV=local` when running on your own machine (full fallback chain) and `DEPLOY_ENV=vps` when deployed on a server (iTunes/Deezer previews + local files only — YouTube would just be dead weight there).

Song pools work like the Discord bot's: an artist with fewer than 20 songs in Spotify's search gets their albums and singles added (up to about 40 songs), a pool that stays short plays fewer rounds with a "short game" notice, genres use a curated artist list (`game/genreSeeds.js`), and Christmas songs are left out outside December.

Pools stay in memory for 24 hours per artist or genre/decade, so a rematch makes no Spotify calls. When Spotify answers 429, the bot stops calling it until the time in `Retry-After` has passed and says "Spotify is rate limiting VinylBot right now, try again in about N hours." instead of "Artist not found"; pools already in the cache keep working. Restarting doesn't help: the limit is on the Spotify app, not on the process.
