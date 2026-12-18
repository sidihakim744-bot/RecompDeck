# RecompDeck Launcher

<p align="center"><b>RecompDeck Launcher</b> · by <b>REX MACHINE</b> · recompiled and decompiled PC games, in one place.</p>

RecompDeck Launcher finds, installs, updates and plays PC recomps: native PC versions of console
games, made by their developers from the original game. You bring your own copy of the game,
and the launcher sets it up. It ships no game file and no download source of its own.

Maintained by [sidihakim744-bot](https://github.com/sidihakim744-bot), with AI assistance
(OpenCode).

## Screenshots

| The Catalog — every recomp, filterable by platform, console, genre, tag and source | Coming soon — follow recomps in preparation and get told when they land |
| --- | --- |
| ![Catalog](docs/screenshots/catalog.png) | ![Coming soon](docs/screenshots/coming-soon.png) |

| Downloads — verified installs, history and one-press update checks | Settings — language, catalog refresh on demand, Proton and more |
| --- | --- |
| ![Downloads](docs/screenshots/downloads.png) | ![Settings](docs/screenshots/settings.png) |

## What it does

- **Catalog and one-click install:** recomps from the project's own catalog
  ([RecompDeck-Catalog](https://github.com/sidihakim744-bot/RecompDeck-Catalog), refreshed
  automatically — and on demand any time from **Settings → General → Catalog → Refresh
  now**), installed and updated straight from the developer's own GitHub release, each
  download checked against GitHub's checksum. When the catalog grows, one line announces
  the new games; a recomp whose checked release offers nothing new is still offered the
  newest release on GitHub, so a stale catalog tag never freezes your update offers.
- **First-run wizard:** seven short screens set up language, welcome, game folders, library,
  appearance and preferences, and the download sources already on your PC. Ascendara's saved
  lists are offered for import; Hydra is detected too, but its lists live in its own database
  and cannot be read here — add those by link afterwards (see below).
- **Easy Setup from the recomp's own manifest:** a recomp declares what it needs in its own
  `recomplauncher.json`. The launcher checks your copy once, fills in its setup, and after that
  you just press Play.
- **Your own download sources:** add your own game lists — by link, or from a JSON file on your
  PC — and their games join the Catalog, download, unpack and land in your Library like any
  other game. Every list is yours: the project provides none, and yours stay in the launcher's
  data folder, never in this repository.
- **Matching your copy to a recomp:** a downloaded original game is checked against each
  recomp's manifest (a known dump's CRC32 and size, or the file or id it checks) and offered in
  three levels — verified, metadata (you confirm), or manual. A matching name alone is never
  proof, and nothing is matched silently. A copy whose title names a different known console
  than the recomp's is not suggested; a title that names no console is not filtered out.
- **Available on the covers:** a discrete **Available** badge on a recomp's cover when a
  compatible original game is in your sources, or a muted **Unavailable** chip when it isn't, so
  you know before you open the page.
- **Library:** every game in one place, with its setup, saves, mods, screenshots and play time.
- **Coming soon:** recomps still in preparation, in one list — save one and the launcher
  tells you the day it lands, and you can ask for a recomp that is missing.
- **Source kinds:** every download source carries a kind — Repack, Pre-installed, Scene
  Release, DRM-Free, ROM / Emulation, Mods & Updates, Catalog Only or Mixed. When a list
  plainly declares its kind, the launcher picks it up when the source is added or refreshed;
  set or clear it any time from the source's ⋯ menu (**Classify as…**). The kind shows as a
  chip on the source card and a badge on its games' covers. A repack or pre-installed copy
  that arrives with its own configuration is ready to play right after installation — no
  setup question asked.
- **Proton on Linux:** a Windows-only recomp can run on Linux through Proton.
- **Big Picture and Android:** a controller-first TV layout, and a companion Android app
  ([RecompDeck Mobile](https://github.com/sidihakim744-bot/RecompDeck-Mobile)); see
  [docs/BUILDING.md](docs/BUILDING.md) for the Android build and its current status.

## Quick start

1. Install RecompDeck (from the releases page, or build it below) and launch it — the
   first-run wizard sets up language, your game folders and appearance in a few screens,
   and everything can be changed later in Settings.
2. Open the **Catalog** and press **Download** on a recomp. Each download is checked
   against the developer's GitHub checksum.
3. If the recomp needs your own copy of the original game, add download sources (below)
   so its copies join the Catalog — the **Available** badge tells you before you open
   the page whether a compatible copy is in your sources.
4. Pick a copy and a host, and the launcher downloads, unpacks, sets up and files the
   game in your Library. Updates are checked automatically at launch and every
   30 minutes — or press **Check for updates** in Downloads any time.

## Adding your own sources

A source is a JSON list of games and their download links. You supply the list and every link
in it; RecompDeck only reads it. There are four ways to add one — plus a fifth press when a
host only answers browsers:

1. **By link.** In **Settings → Download sources**, paste the link under **Add a source** and
   press **Add**. The list is fetched straight away — a confirmation tells you how many games
   it added — and its games join the Catalog with a badge in the source's colour.
2. **From a file on your PC.** Press **Import a file…** and pick a JSON list you saved
   yourself. The launcher keeps the file's path and reads it again on every refresh, so
   editing the file and pressing **Refresh** updates the source.
3. **Detected at first launch.** The first-run wizard's **Download sources** screen looks for
   lists already on this PC. Tick the ones to import and press **Import Selected**. Ascendara's
   own saved lists are offered this way. Hydra is detected as well, but Hydra keeps its sources
   in its own database, which this launcher cannot read — it says so on that screen; add a
   Hydra list by its link (way 1) or file (way 2) instead.
4. **From a browser link.** A `recompdeck://source?url=…` link opens a confirmation showing
   the host and the full address. Nothing is fetched until you confirm.
5. **Fetch in browser — when the host only answers browsers.** Some sources sit behind a
   browser challenge (for example Cloudflare) that the launcher cannot pass on its own.
   When adding one is refused, its card offers one press: **Fetch in browser**. RecompDeck
   opens the source in its own built-in browser window; solve the challenge there like on
   any website, and the window sends the list back on its own — the source is added as soon
   as the challenge clears, and the window closes by itself. Nothing is copied by hand and
   nothing is bypassed: the browser that solves the challenge is the one that retrieves
   the list. (On Android, the same button opens your system browser instead, and the list
   is pasted back in — see the mobile app's own guide.)

Every source also carries a kind (see **Source kinds** above): detected from what the list
declares when it is added or refreshed, correctable any time from the source's ⋯ menu.

The list format is the same shape Hydra's own source files use, so a Hydra-style list you
already have works by link or by file, and Ascendara lists saved on this PC import at first
launch. This page links to no list: finding lists is yours to do, wherever you get them.
The full step-by-step — checking a source is active, turning it off, removing or refreshing
it, downloading from it, and fixing the common failures — is in
[docs/SOURCES.md](docs/SOURCES.md), and the format and ranking details are in
[docs/DOWNLOAD-SOURCES.md](docs/DOWNLOAD-SOURCES.md).

**RecompDeck never provides:**

- no game file, ROM or disc image — you bring your own copy of the original game;
- no download source of its own — no list ships with, is hosted by, or is committed to this
  project, and none is linked here;
- no keys, BIOS or firmware;
- no silent matching — a similar name only suggests a copy, you confirm it, and the files
  are what verify it;
- nothing fetched from a source you didn't add yourself. Your sources stay in the launcher's
  data folder on this PC, never in this repository.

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
- [docs/SOURCES.md](docs/SOURCES.md): the player guide — adding, checking, using and fixing your own download sources.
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
