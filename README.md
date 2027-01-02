<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/suite/aurral-on-dark.svg" />
    <img src="web/suite/aurral-on-light.svg" width="145" alt="Aurral" />
  </picture>
</p>

<h1 align="center">Stop renting music.</h1>

<p align="center">The free, open-source Spotify replacement that runs on your own computer.</p>

<p align="center">
  <img src="docs/src/assets/readme.webp" width="100%" alt="Aurral Discover on desktop alongside Aurral Pocket playing Spanish Air by Slowdive" />
</p>

<p align="center">
  <a href="https://aurral.org/download"><strong>Download</strong></a> ·
  <a href="https://music.aurral.org/">Try it</a> ·
  <a href="https://docs.aurral.org/getting-started/docker/">Docker</a> ·
  <a href="https://github.com/dylfrancis/aurral-pocket">Mobile</a> ·
  <a href="https://docs.aurral.org/">Docs</a> ·
  <a href="https://discord.gg/cpPYfgVURJ">Discord</a>
</p>

<p align="center">macOS, Windows, Linux and Docker</p>

- **Find it.** Get mixes and new artists picked from what you play. Bring your Spotify or YouTube Music history and playlists with you.
- **Keep it.** Add a song and Aurral downloads it, tags it and files it away on your disk.
- **Play it.** Listen on your computer, your phone, any browser or any Subsonic app.

**Where do downloads come from?** Sources you choose. A built-in one works right away, and you can connect your own Soulseek, Usenet or qBittorrent. Or turn downloads off and play the music you already have.

**Does my computer have to stay on?** Yes, while you listen on other devices. If you already run a server, install Aurral there.

## Try it

Open [music.aurral.org](https://music.aurral.org/) to explore and play previews in your browser. No install or account needed.

## Install

### On your computer

[Download Aurral](https://aurral.org/download) for macOS, Windows or Linux. Open it and pick a folder for your music.

### On a server

On Linux, or a Mac with Apple silicon, this installs the `aurral` command. You don't need Docker.

```bash
curl -fsSL https://aurral.org/install.sh | sh
```

Then start Aurral, and open the link it prints to create your account:

```bash
aurral up
```

It keeps running in the background. The [server guide](https://docs.aurral.org/getting-started/server/) covers updates, options and moving from Docker.

To try it once, run `npx aurral`. If you prefer containers, [use Docker](https://docs.aurral.org/getting-started/docker/).

### On your phone

[Get Aurral Pocket](https://github.com/dylfrancis/aurral-pocket#install), in beta for iPhone and Android, and connect it to your Aurral. If Aurral runs on your computer, [share it on your network](https://docs.aurral.org/using/desktop/#running-aurral-on-this-computer) first. To listen away from home, use [Aurral Connect](https://docs.aurral.org/using/connect/), Tailscale or your own domain.

## Help and contributing

- Start with the [docs](https://docs.aurral.org/) and [troubleshooting](https://docs.aurral.org/admin/troubleshooting/), or ask on [Discord](https://discord.gg/cpPYfgVURJ).
- [Report a bug or suggest a feature](https://github.com/lklynet/aurral/issues/new/choose).
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Features need approval first.

Aurral is open source under the [MIT License](LICENSE).

---

<p align="center">
  Music data from <a href="https://metabrainz.org/">MetaBrainz</a>. Thanks to everyone who’s <a href="https://github.com/sponsors/lklynet/">sponsored Aurral</a> and kept our metadata servers running.
</p>

<p align="center">
  <a href="https://macroscope.com/open-source">
    <img src="docs/src/assets/macroscope-open-source-sponsor.webp" width="156" alt="Sponsored by Macroscope" />
  </a>
</p>
