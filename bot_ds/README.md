# VinylBot — Discord

**🌐 [vinylbot.alessio.hackclub.app](https://vinylbot.alessio.hackclub.app)** · [add the bot to your server](https://discord.com/oauth2/authorize?client_id=1487848371137024222&scope=bot%20applications.commands&permissions=3214336)

A Discord "guess the song" music quiz bot with Spotify-powered search: the bot joins your voice channel and plays a ~20s song preview, first to type the right title in chat wins the point. Per-server leaderboard, streaks, and badges — plus optional personal Spotify remote control from Discord.

Live health check: [vinylbot-ds.alessio.hackclub.app/health](https://vinylbot-ds.alessio.hackclub.app/health) — this is the URL the website's `/status` page polls (`website/src/app/pages/status/status.ts`).

## How it works

- `/quiz_start` builds a pool of songs (one artist, or a genre and/or decade), joins your voice channel and plays a ~20s preview of that exact song. Two games in a row on the same server don't repeat songs.
- Type the answer in the text channel where the game started: rounds, hints and the recap all stay there. First correct guess wins the point (and streak), then the next round starts. Hints arrive at 16, 22 and 26 seconds of a 30-second round. 10 rounds per game, then the game recap: this game's podium (points and best streak) and the songs played, with Spotify links.
- No Spotify login needed to play: the quiz only uses Spotify's app-level search.
- Before joining, the bot checks that it can connect and speak in your voice channel and that the channel isn't full; if not, it tells you why (only you see it). A game stops by itself if the bot loses the voice connection for more than 5 seconds, or if nobody is left in the voice channel for a minute.
- Separately, `/auth` links your own Spotify account so you can control your personal playback from Discord (`/play`, `/pause`, `/resume`, `/skip`, `/previous`, `/volume`, `/nowplaying`) — unrelated to the quiz game, no auth needed just to play. The tokens are stored in Firestore (`spotify_tokens`, one document per Discord user) and refreshed by the bot; `/logout` deletes them.

## Commands

### Game

| Command | Description |
|---|---|
| `/quiz_start [artist] [genre] [decade] [mode] [opponent]` | Start a game. Source: one artist, or a genre and/or decade. `mode`: song title (default), artist or release year. `opponent`: play against an AI that only sees the hints |
| `/daily` | Today's challenge: the same 5 songs on every server, once a day |
| `/replay` | Play the current clip again (once per round) |
| `/quiz_skip` | Skip to the next round (from the game's text channel) |
| `/quiz_stop` | Stop the current game |
| `/leaderboard [global] [web]` | Server leaderboard (`global` aggregates across servers, `web` links the page on the site) |
| `/card` | Link to your player card (it unfurls as an image when pasted) |
| `/stats` | Your points, badge, rank, streak and record against the AI |
| `/streak` | Your current and best streak |

### Spotify (personal playback control)

| Command | Description |
|---|---|
| `/auth` | Link your Spotify account |
| `/logout` | Unlink your Spotify account |
| `/play <song>` | Search and play a song on your active device |
| `/pause` / `/resume` | Pause / resume playback |
| `/skip` / `/previous` | Next / previous track |
| `/volume <level>` | Set volume (0-100) |
| `/nowplaying` | Show the currently playing track |

## Setup

### Prerequisites

- Node.js 22+ (the Docker image uses `node:22-alpine`)
- A Discord application (Discord Developer Portal) with a bot user — Token + Client ID:
  - **Bot → Privileged Gateway Intents → Message Content Intent: on.** The bot reads the guesses typed in chat, and without this intent Discord refuses the login ("Used disallowed intents"). Server Members and Presence aren't needed.
  - Invited to your server with `View Channels`, `Send Messages`, `Read Message History`, `Connect` and `Speak`: [invite link](https://discord.com/oauth2/authorize?client_id=1487848371137024222&scope=bot%20applications.commands&permissions=3214336) (VinylBot's own app — swap the `client_id` for yours if self-hosting a separate bot)
- A Spotify Developer app — Client ID/Secret. A Redirect URI is only needed for the personal `/auth` flow (the quiz itself only uses Client Credentials) and must match `SPOTIFY_REDIRECT_URI` exactly: `http://127.0.0.1:8888/callback` on your machine, `https://<your domain>/callback` on a server. Spotify doesn't accept `localhost`, and allows plain HTTP only on a loopback IP like `127.0.0.1`.
- A Firebase project with Firestore (can be the same one used by `bot_slack` — different collection, no collisions) and a service-account key: Project settings → Service accounts → Generate new private key.

### Local

```bash
cd bot_ds
npm install
cp .env.example .env   # fill in the values, see below
```

Put the key file downloaded from Firebase in this folder and keep the name Firebase gives it (`<project>-firebase-adminsdk-<id>.json`): the bot looks for that pattern, and `.gitignore` and `.dockerignore` keep it out of git and of the image. A key kept somewhere else works too: set `GOOGLE_APPLICATION_CREDENTIALS` to its path.

```bash
npm run dev
```

Server (Spotify OAuth callback + `/health`) starts on `http://127.0.0.1:8888`.

```bash
npm test
```

Runs the tests (`node:test`, in `test/`): Discord, voice, Firestore, audio, Spotify and the AI are all stubbed and time runs 100× faster, so no tokens and no network are needed (only the card image test tries Google Fonts, and passes without it).

### `.env`

```env
DISCORD_TOKEN=your_discord_token
DISCORD_CLIENT_ID=your_client_id
# GUILD_ID=your_test_server_id  # testing only: commands go to that one server, instantly, instead of
                                # globally (up to ~1h). Leave it unset in production, or the other
                                # servers never get new or changed commands
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
SPOTIFY_REDIRECT_URI=http://127.0.0.1:8888/callback   # /auth only; Spotify refuses localhost
PORT=8888                       # keep 8888 in Docker: the compose file and the healthcheck use it
DEPLOY_ENV=local                # "vps" on a server: skips YouTube (blocked from datacenters) - iTunes/Deezer previews + local files only
# FIREBASE_CREDENTIALS=...      # required in Docker (one-line JSON, see below)
# GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json   # a key file outside this folder
SITE_URL=https://vinylbot.alessio.hackclub.app        # CORS origin for /api and links in bot messages
PUBLIC_URL=https://vinylbot-ds.alessio.hackclub.app   # this bot's public URL, used in /card links and OG images
AI_BASE_URL=https://ai.hackclub.com/proxy/v1          # optional: AI opponent (any OpenAI-compatible API)
AI_API_KEY=...
AI_MODEL=openai/gpt-4o-mini
# DEBUG_VOICE=1                 # optional: log voice gateway events (type and server only)
```

### Docker

```bash
echo "FIREBASE_CREDENTIALS=$(jq -c . ./*-firebase-adminsdk-*.json)" >> .env   # the key on one line
docker compose up -d --build
```

The image runs as the unprivileged `node` user and never contains secrets: `.env`, `cookies.txt` and the Firebase JSON are excluded by `.dockerignore`. Firebase credentials come from `FIREBASE_CREDENTIALS` in `.env` and `cookies.txt` is mounted read-only (the bot works on a private copy, since yt-dlp rewrites it). Nothing else is kept on disk: the Spotify tokens of `/auth` are in Firestore, like the scores. The port is published on every IPv4 interface (`0.0.0.0:8888`): on the Nest the HTTPS ingress reaches the VM from another address, not through localhost, so a `127.0.0.1` binding would leave the domain answering 502. Who can connect is up to the firewall (see below). A healthcheck hits `/health` every 30s.

### Deploying on the Nest

On the VPS, from the repo folder:

```bash
git pull
cd bot_ds
docker compose up -d --build
docker compose ps   # the container turns "healthy" within a minute
```

Then, from your own machine, `curl -s https://vinylbot-ds.alessio.hackclub.app/health` should answer `{"status":"online",...}`.

The domain's target port (Nest panel → Domains) also needs a rule for the ingress IP in `/usr/local/sbin/docker-firewall.sh`, and the script has to be run again after every edit: without it the container is up and healthy but the domain doesn't answer.

If the VPS runs out of memory while building, build on your machine and move the image: `docker compose build && docker save bot_ds-vinylbot | gzip | ssh alessio@hackclub.app 'gunzip | docker load'`, then `docker compose up -d` without `--build` on the VPS. Compose names the image after the folder and the service, so the folder has to be called `bot_ds` on both sides.

## Notes

### Where the quiz audio comes from — `DEPLOY_ENV=local` vs `vps`

For each round the bot needs a short preview of the chosen song, tried in this order:

1. **Deezer by ISRC** — the exact recording Spotify picked, looked up by its ISRC code. Free, no auth, no bot detection, works from any IP.
2. **iTunes** and **Deezer** search previews — searched by title and artist; a result is used only if it really is that song (same main artist, title starting with the clean title, no karaoke/instrumental/tribute/cover, no live or other-language version unless the Spotify track is one). If nothing matches, the bot moves on to the next song of the pool instead of playing a different one.
3. **YouTube** (`play-dl` → Invidious → `yt-dlp` with cookies) — only attempted when `DEPLOY_ENV=local`. YouTube actively blocks/rate-limits datacenter IPs, so this whole chain is skipped on `DEPLOY_ENV=vps` — trying it there would just fail slowly.
4. **Local files** in `music/` — last resort after 5 songs without audio, title mode only, works everywhere, but only if you've actually put mp3s in there (the folder is empty by default).

Spotify's own `preview_url` isn't used: with client credentials it's always empty.

So use `DEPLOY_ENV=local` on your own machine (full fallback chain) and `DEPLOY_ENV=vps` on a server (iTunes/Deezer previews + local files only).

### Scores and leaderboard

Points/streaks are stored per-server in Firestore (`${guildId}_${userId}`). A streak counts consecutive rounds won: it resets for everyone who typed in the game when someone else takes the round, or when time runs out. `/leaderboard` shows the top 10 of the current server by default; pass the `global` option to aggregate across every server the bot is in. Games against the AI go to a separate collection (`scores_vs_ai`) so they don't mix with the human rankings. When a game against the AI ends, everyone who typed in it gets a win, loss or draw for that difficulty (`record` in `scores_vs_ai`), and the server gets one in `vs_ai_records`: `/stats`, the player card and the server page show them. A stopped game doesn't count.

### Endpoints for the website

The Express server that handles the Spotify callback also serves the site's data, read-only and rate limited:

| Route | What |
|---|---|
| `GET /api/leaderboard?platform=discord\|slack&period=all\|month\|week` | Global leaderboard |
| `GET /api/servers/:platform/:id` | One server's leaderboard and its record against the AI |
| `GET /api/cards/:id` | A player card (by its random id), with the record against the AI |
| `GET /api/daily/:date` | Daily challenge results |
| `GET /c/:id` | Share page with Open Graph tags, redirects people to the card on the site |
| `GET /og/:id.png` | The 1200×630 card image |

Only names, points and badges go out: no user ids, no play times. Cards have no search, you need the link.

The card image uses Space Grotesk (latin and latin-ext, bundled). Names in other scripts (Japanese, Cyrillic, Arabic…) get a Noto Sans font from Google Fonts, cut down to just those characters, so the server needs outbound HTTPS to `fonts.googleapis.com` and `fonts.gstatic.com`; without it those characters show as boxes. Emoji are removed from the name.

### Genres

Spotify's track search with a `genre:` filter returns mostly unknown songs, so a genre game takes the tracks of the top artists for that genre instead. The artist search mixes in unrelated names too, and Spotify no longer sends `genres`/`popularity` to client-credential apps, so the bot falls back to a curated list of artists per genre (`game/genreSeeds.js`). The option is limited to: pop, rock, indie rock, metal, punk, r&b, jazz, blues, reggae, latin.

### Song pools

- An artist game starts from Spotify's search (at most ~40 results); when that gives fewer than 20 different songs, the artist's albums and singles fill the pool up to about 40 (live and reissue editions skipped).
- If the pool is still short, the game gets fewer rounds (half the pool, at most 10) and says so: "Only N songs available for X: short game."
- Christmas songs are left out of every pool outside December.
- Titles keep their inner hyphens ("Anti-Hero", "L-O-V-E"); only Spotify's " - Remastered 2011"-style suffixes are cut. "anti hero" and "antihero" both count as right.
- Pools stay in memory for 24 hours per artist or genre/decade, so playing the same thing again makes no Spotify calls. The daily challenge uses the same cache.
- When Spotify answers 429, the bot makes no Spotify calls until the time in `Retry-After` has passed (on every server) and says "Spotify is rate limiting VinylBot right now, try again in about N hours." instead of "Artist not found". Pools already in the cache keep working, even past the 24 hours. Restarting the bot doesn't help: the limit is on the Spotify app, not on the process.

### Known limitations

- No linter. The tests cover the game flow with stubs, not a real Discord server.
- A single user can technically "cheat" by playing solo with nobody competing — a game-design question, not a bug, left as-is for now.

## License

MIT License — feel free to fork and modify!
