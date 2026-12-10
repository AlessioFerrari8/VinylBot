import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DISCORD_INVITE, DISCORD_SERVER, GITHUB_REPO, SLACK_CHANNEL } from '../../links';

@Component({
  selector: 'app-docs',
  imports: [RouterLink],
  templateUrl: './docs.html',
})
export class Docs {
  readonly discordInvite = DISCORD_INVITE;
  readonly discordServer = DISCORD_SERVER;
  readonly slackChannel = SLACK_CHANNEL;
  readonly github = GITHUB_REPO;

  readonly sections = [
    { id: 'getting-started', label: 'Getting started' },
    { id: 'discord-bot', label: 'Discord bot' },
    { id: 'commands', label: 'Commands' },
    { id: 'slack-bot', label: 'Slack bot' },
    { id: 'self-hosting', label: 'Self-hosting' },
    { id: 'troubleshooting', label: 'Troubleshooting' },
  ];

  readonly gameCommands = [
    { cmd: '/quiz_start [artist] [genre] [decade] [mode] [opponent]', desc: 'Start a game on one artist, or a genre and/or decade. Guess the title, the artist or the year, optionally against an AI' },
    { cmd: '/daily', desc: "Today's challenge: the same 5 songs on every server, once a day" },
    { cmd: '/replay', desc: 'Play the current clip again (once per round)' },
    { cmd: '/card', desc: 'Get the link to your player card. Pasted in a channel, it unfurls as an image' },
    { cmd: '/quiz_skip', desc: "Skip the current round, from the game's text channel. \"Round already over.\" means someone guessed it first" },
    { cmd: '/quiz_stop', desc: 'Stop the current game' },
    { cmd: '/leaderboard [global] [web]', desc: "This server's top 10 with badges. global: all servers together. web: the link to this server's page on this site" },
    { cmd: '/stats', desc: 'Show your stats, streaks and record against the AI' },
    { cmd: '/streak', desc: 'Show your current and best win streak' },
  ];

  readonly spotifyCommands = [
    { cmd: '/auth', desc: 'Link your Spotify account. Optional: only these player commands need it, the quiz does not' },
    { cmd: '/logout', desc: 'Unlink your Spotify account' },
    { cmd: '/play <song>', desc: 'Search and play a song on your device' },
    { cmd: '/pause', desc: 'Pause Spotify playback' },
    { cmd: '/resume', desc: 'Resume Spotify playback' },
    { cmd: '/skip', desc: 'Skip to the next track' },
    { cmd: '/previous', desc: 'Go back to the previous track' },
    { cmd: '/volume <level>', desc: 'Set Spotify volume (0-100)' },
    { cmd: '/nowplaying', desc: 'Show currently playing song info' },
  ];

  readonly slackCommands = [
    { cmd: '/vinylbot-quiz_start [artist] [options]', desc: 'Start a game. Options: genre:"indie rock" decade:1990 mode:song|artist|year opponent:easy|medium|hard' },
    { cmd: '/vinylbot-daily', desc: "Today's challenge: the same 5 songs everywhere, once a day per workspace" },
    { cmd: '/vinylbot-card', desc: 'Get the link to your player card' },
    { cmd: '/vinylbot-quiz_skip', desc: 'Skip the current round and reveal the song. "Round already over." means someone guessed it first' },
    { cmd: '/vinylbot-quiz_stop', desc: 'Stop the current game' },
    { cmd: '/vinylbot-leaderboard [global|web]', desc: "This workspace's top 10 with badges. global: all workspaces together. web: the link to this workspace's page on this site" },
    { cmd: '/vinylbot-stats', desc: 'Show your stats, streak and record against the AI' },
    { cmd: '/vinylbot-streak', desc: 'Show your current and best streak' },
    { cmd: '/vinylbot-ping', desc: 'Check if the bot is alive' },
  ];

  readonly authFlow = [
    'Run /auth in your server (only if you want the player commands)',
    'The bot replies with a Spotify login link',
    'Authorize the app on Spotify',
    'Spotify redirects back to the bot with an auth code',
    'The bot exchanges it for access & refresh tokens',
    "The bot saves the tokens in its Firestore and refreshes them; /logout deletes them",
  ];

  readonly permissions = ['View Channels', 'Send Messages', 'Read Message History', 'Connect (voice channels)', 'Speak'];

  readonly cloneSnippet = `git clone https://github.com/AlessioFerrari8/VinylBot.git
cd VinylBot/bot_ds && npm install
cp .env.example .env`;

  readonly envSnippet = `# Discord
DISCORD_TOKEN=your_discord_token
DISCORD_CLIENT_ID=your_client_id
# GUILD_ID=your_test_server_id   # testing only: commands show up in that server at once

# Spotify
SPOTIFY_CLIENT_ID=your_spotify_id
SPOTIFY_CLIENT_SECRET=your_spotify_secret
SPOTIFY_REDIRECT_URI=http://127.0.0.1:8888/callback   # only for /auth

# Firebase: with npm start, the key file in bot_ds/ is enough.
# In Docker it's required, as one line of JSON:
# FIREBASE_CREDENTIALS={"type":"service_account",...}
# A key file kept somewhere else:
# GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json

# Server
PORT=8888
DEPLOY_ENV=local        # "vps" on a server: skips YouTube, see the note on audio
# SITE_URL and PUBLIC_URL set the links in bot messages, see bot_ds/README.md

# AI opponent (optional, any OpenAI-compatible API)
AI_BASE_URL=https://ai.hackclub.com/proxy/v1
AI_API_KEY=your_key
AI_MODEL=openai/gpt-4o-mini`;

  readonly runSnippet = `npm start`;

  readonly dockerSnippet = `# from VinylBot/bot_ds, once: the Firebase key as one line of JSON
echo "FIREBASE_CREDENTIALS=$(jq -c . ./*-firebase-adminsdk-*.json)" >> .env

# build and start, again after every git pull
docker compose up -d --build

# logs
docker compose logs -f vinylbot

# stop
docker compose down`;

  readonly slackSnippet = `cd VinylBot/bot_slack && npm install
cp .env.example .env

# .env
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SPOTIFY_CLIENT_ID=your_spotify_id
SPOTIFY_CLIENT_SECRET=your_spotify_secret
PORT=8889
DEPLOY_ENV=local
# Firebase: the same key as the Discord bot, as a file in bot_slack/
# or, in Docker, FIREBASE_CREDENTIALS={"type":"service_account",...}

# run it
npm start
# or with Docker
docker compose up -d --build`;

  readonly ngrokSnippet = `# a public HTTPS address for port 8888
ngrok http 8888
# Forwarding: https://abc123.ngrok-free.app -> http://localhost:8888

# update .env
SPOTIFY_REDIRECT_URI=https://abc123.ngrok-free.app/callback

# add the same URL in the Spotify Developer Dashboard, then restart the bot`;

  readonly troubleshooting = [
    {
      title: "Bot won't start",
      items: [
        'Check DISCORD_TOKEN in your .env',
        '"Used disallowed intents": turn on Message Content Intent in the Developer Portal, under Bot',
        'Verify your Node.js version (22+) and run npm install again',
      ],
    },
    {
      title: '/auth not working',
      items: [
        'SPOTIFY_REDIRECT_URI must match one of the Redirect URIs in the Spotify Developer Dashboard exactly',
        'Spotify refuses localhost: use http://127.0.0.1:8888/callback on your machine',
        'Anywhere else the redirect URI has to be HTTPS',
      ],
    },
    {
      title: 'No audio in the voice channel',
      items: [
        'Verify the bot has "Connect" and "Speak" permissions',
        'Check that FFmpeg is installed (the Docker image includes it)',
        'No preview matched 5 songs in a row: try another artist, or set DEPLOY_ENV=local to allow YouTube',
      ],
    },
    {
      title: '"Spotify is rate limiting VinylBot"',
      items: [
        'Spotify answered 429: the bot makes no Spotify calls until the wait in Retry-After is over, on every server',
        "Artists, genres and decades played in the last 24 hours still start, from the bot's cache",
        "Restarting the bot doesn't help: the limit is on the Spotify app, not on the process",
      ],
    },
    {
      title: 'Firestore connection issues',
      items: [
        'The bot stops at startup when it finds no key: FIREBASE_CREDENTIALS, GOOGLE_APPLICATION_CREDENTIALS or the *-firebase-adminsdk-*.json file in its folder',
        'FIREBASE_CREDENTIALS must be the compact JSON on a single line',
        'Two key files in the folder: delete the old one, or point GOOGLE_APPLICATION_CREDENTIALS to the right one',
        'Check that Firestore is enabled in your Firebase project',
      ],
    },
  ];
}
