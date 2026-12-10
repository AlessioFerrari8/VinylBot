import { Component, ElementRef, signal, viewChild } from '@angular/core';
import { DISCORD_INVITE, DISCORD_SERVER, SLACK_CHANNEL } from '../../links';

@Component({
  selector: 'app-landing-page',
  imports: [],
  templateUrl: './landing-page.html',
})
export class LandingPage {
  // carosello screenshots
  private readonly shotsScroller = viewChild<ElementRef<HTMLDivElement>>('shotsScroller');
  readonly activeShot = signal(0);

  readonly discordInvite = DISCORD_INVITE;
  readonly discordServer = DISCORD_SERVER;
  readonly slackChannel = SLACK_CHANNEL;

  scrollShots(direction: number) {
    const el = this.shotsScroller()?.nativeElement;
    if (!el) return;
    el.scrollBy({ left: direction * el.clientWidth * 0.7, behavior: 'smooth' });
  }

  onShotsScroll() {
    const el = this.shotsScroller()?.nativeElement;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    this.activeShot.set(maxScroll > 0 && el.scrollLeft > maxScroll / 2 ? 1 : 0);
  }

  // gradienti delle icone, a rotazione sulle card
  readonly featureColors = [
    'from-vb-discord to-vb-purple shadow-vb-discord/30',
    'from-vb-purple to-vb-slack shadow-vb-purple/30',
    'from-vb-slack to-vb-discord shadow-vb-slack/30',
  ];

  readonly features = [
    {
      icon: 'music',
      title: 'Artist, genre or decade',
      desc: 'Start from one artist, or from a genre and a decade like 90s r&b. Two games in a row on the same server don\'t repeat songs.',
    },
    {
      icon: 'hint',
      title: 'Song, artist or year',
      desc: 'Choose what to guess. The hints fill in the blanks at 16, 22 and 26 seconds, so a round rarely ends with nobody close.',
    },
    {
      icon: 'bot',
      title: 'An AI to beat',
      desc: 'Add an easy, medium or hard AI opponent. It only sees the same hints you do and answers with a delay.',
    },
    {
      icon: 'calendar',
      title: 'Daily challenge',
      desc: '/daily plays the same 5 songs on every server and workspace, once a day. Results go on a shared leaderboard on this site.',
    },
    {
      icon: 'trophy',
      title: 'Leaderboards and streaks',
      desc: 'Points per server, badges, win streaks, and a global ranking for the week, the month or all time.',
    },
    {
      icon: 'card',
      title: 'Player cards',
      desc: '/card gives you a link to your stats. Paste it in a chat and it unfurls as an image.',
    },
  ];

  readonly faqs = [
    {
      q: 'Is VinylBot free?',
      a: 'Yes. The code is MIT licensed and the hosted bot has no paid tier. You can also run your own copy.',
    },
    {
      q: 'Which platforms are supported?',
      a: 'Discord and Slack. On Discord the bot plays the clip in your voice channel. Slack has no voice channels, so there it posts a 15-second clip as a file in the channel.',
    },
    {
      q: 'Do I need a Spotify account?',
      a: "No. The quiz picks songs through VinylBot's own Spotify app. On Discord, /auth links your account only if you want the optional player commands (/play, /pause, /skip...) to control your own Spotify.",
    },
    {
      q: 'Where does the audio come from?',
      a: 'Each round plays the preview of the song from Deezer or iTunes, matched to the Spotify track. If no preview matches, the bot moves on to another song instead of playing the wrong one.',
    },
    {
      q: 'Can I self-host VinylBot?',
      a: 'Yes. Each bot is a Node app with its own Dockerfile and docker-compose.yml: fill in the .env and run docker compose up -d. You need a Discord or Slack app, a Spotify developer app and a Firebase project. The docs have the steps.',
    },
    {
      q: 'How can I help?',
      a: 'Open an issue on GitHub if something breaks, or send a pull request. Song lists for new genres are a good place to start.',
    },
  ];

  readonly open = signal<number | null>(0);

  toggle(i: number) {
    this.open.set(this.open() === i ? null : i);
  }
}
