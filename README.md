# VinylBot

**🌐 [vinylbot.alessio.hackclub.app](https://vinylbot.alessio.hackclub.app)** · **🎮 Try it without installing anything:** [our channel on the Hack Club Slack](https://hackclub.enterprise.slack.com/archives/C0BJLKXBQ9M) · [add it to your Discord server](https://discord.com/oauth2/authorize?client_id=1487848371137024222&scope=bot%20applications.commands&permissions=3214336)

A "guess the song" quiz for Discord and Slack. The bot plays a short clip, the first person to type the right title in chat gets the point.

> On Discord, join a voice channel first, then run `/quiz_start artist:<name>`. The clip plays in the voice channel, you type guesses in the text chat.

## What you can play

- **One artist, a genre or a decade**: `/quiz_start artist:Coldplay`, `/quiz_start genre:rock decade:1990s`.
- **Three things to guess**: the song title (default), the artist, or the release year (`mode:`).
- **Against an AI**: `opponent:easy|medium|hard`. It can't hear the clip, it only sees the same hints you do, so it's beatable if you know the song.
- **Daily challenge**: `/daily` plays the same five songs on every server and workspace, once a day. Results are on the site.
- **Leaderboards and player cards** on the website. `/card` gives you a link to yours; pasted in a channel it unfurls as an image.

Hints come in three steps (16, 22 and 26 seconds into a 30-second round), and two games in a row on the same artist won't repeat songs.

## Repo layout

Three projects, same product:

```
bot_ds/     # Discord: quiz in a voice channel, plus optional Spotify remote control
bot_slack/  # Slack: no voice channels there, so the clip is posted as a file
website/    # Angular site: landing page, docs, status, leaderboards, player cards
```

- **Discord**: [`bot_ds/README.md`](bot_ds/README.md)
- **Slack**: [`bot_slack/README.md`](bot_slack/README.md)
- **Website**: [vinylbot.alessio.hackclub.app](https://vinylbot.alessio.hackclub.app) · code and build commands in [`website/README.md`](website/README.md)

The site reads its data from read-only endpoints on the Discord bot (`/api/...`), which also serves the player-card share pages. Health checks: [Discord](https://vinylbot-ds.alessio.hackclub.app/health) · [Slack](https://vinylbot-slack.alessio.hackclub.app/health).

## Clone

```bash
git clone https://github.com/AlessioFerrari8/VinylBot.git
```

Then follow the setup section of the bot you want to run.
