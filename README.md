# RecompDeck

<p align="center"><b>RecompDeck</b> by <b>REX MACHINE</b> · recompiled and decompiled PC games, in one place.</p>

RecompDeck finds, installs, updates and plays PC recomps: native PC versions of console games,
made by their developers from the original game. You bring your own copy of the game, and the
launcher sets it up.

## Screenshots

<p align="center">
  <img src="docs/images/recompdeck-catalog.png" alt="The Catalog" width="49%">
  <img src="docs/images/recompdeck-library.png" alt="The Library" width="49%">
</p>
<p align="center">
  <img src="docs/images/recompdeck-download-sources.png" alt="Download sources" width="49%">
  <img src="docs/images/recompdeck-appearance.png" alt="Appearance" width="49%">
</p>

## What it does

- **Catalog:** every recomp on recomplauncher.com, with screenshots, what it needs and how it
  runs for other players.
- **Install and update in one click,** straight from the developer's own GitHub release. Every
  download is checked against GitHub's checksum.
- **Download sources (yours):** add your own game lists (Hydra's JSON format, by link or from a
  file), and their games join the Catalog. RecompDeck downloads them, unpacks them and puts them
  in your Library like any other game.
- **Recomp matching:** a downloaded game is checked against each recomp's manifest (a known
  dump's CRC32 and size, the file or id it checks) and offered in three levels: verified,
  metadata (you confirm) or manual. Nothing is matched silently.
- **Library:** every game in one place, with its setup, saves, mods, screenshots and play time.
- **TV and phone layouts:** Big Picture mode for a controller, and a phone layout for Android.

## Download sources: the player supplies them

RecompDeck ships **no source and no game file**. Every download list is the player's own, kept
in the launcher's data folder, never in this repository.

A source is a JSON list in Hydra's shape:

```json
[
  {
    "name": "Example Game",
    "downloads": [
      {
        "title": "Example Game (v1.0)",
        "fileSize": "1.2 GB",
        "uploadDate": "2026-01-02T03:04:05.000Z",
        "uris": ["https://example.com/file.zip", "https://example.org/mirror.zip"]
      }
    ]
  }
]
```

Any site is accepted: the ones the launcher knows are read for their file, and any other link is
tried as a direct one. Sites only a debrid service can read (1fichier, Mega, torrents) work
through the optional debrid service (Real-Debrid, AllDebrid), whose key goes where the launcher
keeps its other secrets.

More in [docs/DOWNLOAD-SOURCES.md](docs/DOWNLOAD-SOURCES.md).

## Build it

```sh
cargo build                # the launcher (src-tauri)
cargo test                 # its tests
```

The UI is plain HTML/CSS/JS in `ui/`. Releases are built with Tauri (`cargo tauri build`), for
Windows, macOS, Linux and Android.

## Docs

- [docs/DOWNLOAD-SOURCES.md](docs/DOWNLOAD-SOURCES.md): the source format, matching, what the launcher never does.
- [docs/DEVELOPERS.md](docs/DEVELOPERS.md): what a recomp's `recomplauncher.json` can say.
- [docs/SETUP-INPUTS.md](docs/SETUP-INPUTS.md): the named setup inputs.
- [CONTRIBUTING.md](CONTRIBUTING.md): the review rules.

## License

GPL-3.0-or-later. RecompDeck is a fork of
[RecompLauncher](https://github.com/elripalda/RecompLauncher) by Ruben L. and its contributors:
their work is the base of this one, and the GPL keeps it credited. No game content is included.
