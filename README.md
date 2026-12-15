# RecompDeck Launcher

<p align="center"><b>RecompDeck Launcher</b> · by <b>REX MACHINE</b> · recompiled and decompiled PC games, in one place.</p>

RecompDeck Launcher finds, installs, updates and plays PC recomps: native PC versions of console
games, made by their developers from the original game. You bring your own copy of the game,
and the launcher sets it up. It ships no game file and no download source of its own.

Maintained by [sidihakim744-bot](https://github.com/sidihakim744-bot), with AI assistance
(OpenCode).

## What it does

- **Catalog and one-click install:** recomps from the project's own catalog
  ([RecompDeck-Catalog](https://github.com/sidihakim744-bot/RecompDeck-Catalog), refreshed
  automatically), installed and updated straight from the developer's own GitHub release, each
  download checked against GitHub's checksum.
- **First-run wizard:** seven short screens set up language, welcome, game folders, library,
  appearance and preferences, and the download sources already on your PC (Hydra, Ascendara).
- **Easy Setup from the recomp's own manifest:** a recomp declares what it needs in its own
  `recomplauncher.json`. The launcher checks your copy once, fills in its setup, and after that
  you just press Play.
- **Your own download sources:** add your own game lists — by link, or from a JSON file on your
  PC — and their games join the Catalog, download, unpack and land in your Library like any
  other game. Every list is yours: the project provides none, and yours stay in the launcher's
  data folder, never in this repository.
- **Matching your copy to a recomp:** a downloaded original game is checked against each
  recomp's manifest (a known dump's CRC32 and size, or the file or id it checks) and offered in
  three levels — verified, metadata (you confirm), or manual. Nothing is matched silently.
  Matching recognises every console in the catalog, so copies from another console are rejected.
- **Available on the covers:** a discrete **Available** badge on a recomp's cover when a
  compatible original game is in your sources, or a muted **Unavailable** chip when it isn't, so
  you know before you open the page.
- **Library:** every game in one place, with its setup, saves, mods, screenshots and play time.
- **Proton on Linux:** a Windows-only recomp can run on Linux through Proton.
- **Big Picture and Android:** a controller-first TV layout, and a companion Android app
  ([RecompDeck Mobile](https://github.com/sidihakim744-bot/RecompDeck-Mobile)); see
  [docs/BUILDING.md](docs/BUILDING.md) for the Android build and its current status.

## Your own download sources

RecompDeck never fetches a source you didn't add, and never ships, hosts or commits one. A
source is a JSON list of games and their download links, in the format described in
[docs/DOWNLOAD-SOURCES.md](docs/DOWNLOAD-SOURCES.md); you supply the list and the links in it.

Press **Download** once: the launcher shows the copies of the game found in your sources,
grouped by console, with a **Recommended** copy and a console badge on each. Pick a copy, then
pick a host from that copy's own list — hosts are listed in the core's order with their state
(**Recommended**, **Needs Debrid**, link count); hosts you cannot use right now stay visible
but disabled. If you pick a copy yourself, that copy is tried first. If a link fails, the
launcher says why and tries the next copy of the same game from your sources.

A magnet link goes through a debrid service when you have configured one: the launcher adds it
to that service, waits for it there, and downloads the resulting files. Without debrid, the
launcher downloads torrents natively through its built-in engine (download only — no upload),
pausing, resuming and cleaning up after itself, with a global speed limit and size guards. It
picks the archive files of the torrent (skipping samples and junk) and keeps a chosen host
first when a link fails.

Link checks are honest about uncertainty: only a confirmed missing link — a 404 or 410, or a
service's explicit "gone" — is shown as gone. A temporary problem (network trouble, rate
limiting with a 429, or a server error with a 5xx) is shown as unknown, not dead, so a copy
is not written off because of a momentary failure.

## Build it

You need Rust 1.90 or newer, Node.js 20 or newer and CMake; the full per-system list, and how
to build for Windows, macOS, Linux and Android (including release installers and test builds),
are in [docs/BUILDING.md](docs/BUILDING.md). In short:

```sh
npm ci
npm run dev        # run the launcher
npm test           # the Rust tests
npm run build      # installer for this system
```

The UI is plain HTML/CSS/JS in `ui/`, with no build step of its own.

## Docs

- [docs/BUILDING.md](docs/BUILDING.md): prerequisites and how to build and run it.
- [docs/DOWNLOAD-SOURCES.md](docs/DOWNLOAD-SOURCES.md): the source format, matching, what the launcher never does.
- [docs/DEVELOPERS.md](docs/DEVELOPERS.md): what a recomp's `recomplauncher.json` can say.
- [docs/SETUP-INPUTS.md](docs/SETUP-INPUTS.md): the named setup inputs.
- [CONTRIBUTING.md](CONTRIBUTING.md): the review rules.

## License

Maintained by [sidihakim744-bot](https://github.com/sidihakim744-bot), with AI assistance
(OpenCode).

GPL-3.0-or-later. RecompDeck is a fork of
[RecompLauncher](https://github.com/elripalda/RecompLauncher) by Ruben L. and its contributors:
their work is the base of this one, and the GPL keeps it credited. No game content is included.
See [LICENSE](LICENSE).
