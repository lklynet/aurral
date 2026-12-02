<div align="center" width="100%">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/src/assets/readme.svg" />
    <img src="docs/src/assets/readme-dark.svg" width="600" alt="Aurral" />
  </picture>
</div>

<p align="center">
  <a href="https://github.com/lklynet/aurral/releases"><img src="https://img.shields.io/github/v/release/lklynet/aurral" alt="Release" /></a>
  <a href="https://github.com/lklynet/aurral/pkgs/container/aurral"><img src="https://img.shields.io/badge/dynamic/json?url=https://ghcr-badge.elias.eu.org/api/lklynet/aurral/aurral&query=downloadCount&label=downloads&logo=docker&color=2496ed" alt="Downloads" /></a>
  <a href="https://discord.gg/cpPYfgVURJ"><img src="https://img.shields.io/discord/1457052417580339285?style=flat" alt="Discord" /></a>
  <a href="https://github.com/sponsors/lklynet/"><img src="https://img.shields.io/github/sponsors/lklynet?label=Sponsor&logo=GitHub-Sponsors&logoColor=fe8a76" alt="Sponsor" /></a>
</p>

<p align="center">Self-hosted music that doesn't feel like a chore. Desktop app or one Docker container, zero API keys, and you own every file.</p>

<p align="center">
  <a href="https://aurral.org">Website</a> ·
  <a href="https://aurral.org/desktop">Desktop</a> ·
  <a href="https://aurral.org/connect">Connect</a> ·
  <a href="https://docs.aurral.org/">Docs</a> ·
  <a href="https://docs.aurral.org/faq/">FAQ</a> ·
  <a href="https://discord.gg/cpPYfgVURJ">Discord</a> ·
  <a href="https://github.com/sponsors/lklynet/">Sponsor</a> ·
  <a href="https://buymeacoffee.com/lkly">Buy me a coffee</a>
</p>

<p align="center">
  <img src="web/screenshots/discover.webp" width="900" alt="Aurral Discover page" />
</p>

- **Discover** artists you'll like, with a real reason for every pick. Bootstrap straight from your Spotify history.
- **Flows** turn your taste into scheduled playlists that grab their own tracks and rotate on autopilot. Daily mixes build from what you play.
- **Import** playlists from Spotify, YouTube Music, Last.fm, ListenBrainz, and M3U files.
- **Library** managed for you, with real audio verification, automatic tagging, and read-only folder support for music you don't want touched.
- **Listen** with synced lyrics and radio in the built-in player, in [Aurral Desktop](https://aurral.org/desktop), from any browser at [music.aurral.org](https://music.aurral.org), or in any Subsonic app. Already on Navidrome, Plex, or Jellyfin? Aurral writes M3U playlists and plays nice with all of them.
- **Aurral Connect** gives your server its own address, like `home.aurral.dev`, so it works away from home with no router setup. Optional and paid ($5/month or $50/year after a 14-day free trial). Your own domain or [Tailscale](https://docs.aurral.org/using/music-aurral-org/#your-server-needs-an-https-address) does the same for free. [See what Connect includes](https://aurral.org/connect).
- **Friends** see what people on your server and your aurral.org friends are playing, mix taste with Blends, and share read-only Libraries to browse, stream, and copy from each other.
- **Share** tracks, albums, and playlists as links, or publish public playlists.
- **Plugins** add download sources, imports, and actions when you want them.

Connect slskd, Usenet, qBittorrent, Tidarr, deemix, or download plugins for lossless music, with built-in yt-dlp ready as a fallback out of the box. Every integration is optional. [Read the docs](https://docs.aurral.org/) for the full tour, or check the [FAQ](https://docs.aurral.org/faq/).

## The Aurral suite

| Product                                                                                                                                                                                                                                                     | What it is                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a href="https://aurral.org/desktop"><picture><source media="(prefers-color-scheme: dark)" srcset="web/suite/aurral-desktop-on-dark.svg" /><img src="web/suite/aurral-desktop-on-light.svg" height="24" alt="Aurral Desktop" /></picture></a>               | Native app for macOS, Windows, and Linux. Run the whole server from your menu bar or tray, or connect to one you already have. Currently in [nightly](https://github.com/lklynet/aurral/releases/tag/nightly). |
| <a href="https://aurral.org/connect"><picture><source media="(prefers-color-scheme: dark)" srcset="web/suite/aurral-connect-on-dark.svg" /><img src="web/suite/aurral-connect-on-light.svg" height="24" alt="Aurral Connect" /></picture></a>               | Reach your server away from home at `home.aurral.dev` with no port forwarding. Optional, $5/month or $50/year.                                                                                                 |
| <a href="https://github.com/dylfrancis/aurral-pocket"><picture><source media="(prefers-color-scheme: dark)" srcset="web/suite/aurral-pocket-on-dark.svg" /><img src="web/suite/aurral-pocket-on-light.svg" height="24" alt="Aurral Pocket" /></picture></a> | Mobile app for iOS and Android. Discover music, manage your Library, and listen online or offline.                                                                                                             |
| <a href="https://github.com/lklynet/aurralbrainz"><picture><source media="(prefers-color-scheme: dark)" srcset="web/suite/aurralbrainz-on-dark.svg" /><img src="web/suite/aurralbrainz-on-light.svg" height="24" alt="AurralBrainz" /></picture></a>        | Open metadata server behind every Aurral install, at `data.aurral.org`. Self-hostable.                                                                                                                         |

## Quick start

**Desktop app (nightly):** Grab [Aurral Desktop](https://aurral.org/desktop) for macOS (Apple silicon), Windows, or Linux from the [nightly release](https://github.com/lklynet/aurral/releases/tag/nightly) to run Aurral right on your computer with no Docker setup.

**Docker:**

```yaml
services:
  aurral:
    image: ghcr.io/lklynet/aurral:latest
    restart: unless-stopped
    ports:
      - "3001:3001"
    environment:
      - PUID=1000
      - PGID=1000
    volumes:
      - ./config:/config
      - ./data:/data
```

Run `docker compose up -d`, open `http://localhost:3001`, and sign in with an optional aurral.org account or create a local admin account. No companion containers required to start. Want the latest changes early? Use the [`nightly`](https://docs.aurral.org/getting-started/docker/#choose-an-image-tag) tag.

## Thanks

Built on open music data from [MetaBrainz](https://metabrainz.org) ([MusicBrainz](https://musicbrainz.org), [ListenBrainz](https://listenbrainz.org), and the [Cover Art Archive](https://coverartarchive.org)) via [AurralBrainz](https://docs.aurral.org/integrations/metadata/). Chat on [Discord](https://discord.gg/cpPYfgVURJ), report bugs in [Issues](https://github.com/lklynet/aurral/issues).

## Sponsors

<p align="center">Aurral is free and MIT licensed. Aurral Connect is an optional paid add-on. <a href="https://github.com/sponsors/lklynet/">Sponsors</a> and <a href="https://buymeacoffee.com/lkly">coffees</a> pay for AurralBrainz, the hosted metadata server, and keep it that way.</p>

<p align="center">
  <a href="https://github.com/bmikaili"><img src="https://github.com/bmikaili.png?size=120" width="60" alt="@bmikaili" /></a>
  <a href="https://github.com/booxter"><img src="https://github.com/booxter.png?size=120" width="60" alt="@booxter" /></a>
  <a href="https://github.com/Barosky"><img src="https://github.com/Barosky.png?size=120" width="60" alt="@Barosky" /></a>
  <a href="https://github.com/robertdistefano"><img src="https://github.com/robertdistefano.png?size=120" width="60" alt="@robertdistefano" /></a>
  <a href="https://github.com/pcsokonay"><img src="https://github.com/pcsokonay.png?size=120" width="60" alt="@pcsokonay" /></a>
  <a href="https://github.com/okcodemaybe"><img src="https://github.com/okcodemaybe.png?size=120" width="60" alt="@okcodemaybe" /></a>
  <a href="https://github.com/jakobbjelver"><img src="https://github.com/jakobbjelver.png?size=120" width="60" alt="@jakobbjelver" /></a>
  <a href="https://github.com/zachgonser"><img src="https://github.com/zachgonser.png?size=120" width="60" alt="@zachgonser" /></a>
  <a href="https://github.com/erleijen"><img src="https://github.com/erleijen.png?size=120" width="60" alt="@erleijen" /></a>
  <a href="https://github.com/bahraoui"><img src="https://github.com/bahraoui.png?size=120" width="60" alt="@bahraoui" /></a>
  <a href="https://github.com/nosooqua"><img src="https://github.com/nosooqua.png?size=120" width="60" alt="@nosooqua" /></a>
  <a href="https://github.com/nichols89ben"><img src="https://github.com/nichols89ben.png?size=120" width="60" alt="@nichols89ben" /></a>
</p>

<p align="center">
  <a href="https://macroscope.com/open-source">
    <img src="docs/src/assets/macroscope-open-source-sponsor.webp" width="500" alt="Sponsored by Macroscope" />
  </a>
</p>
