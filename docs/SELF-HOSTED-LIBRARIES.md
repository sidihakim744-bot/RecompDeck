# Self-Hosted Libraries

RecompDeck finds your games in three places. **Download sources** (see
[SOURCES.md](SOURCES.md)) are lists of *links* — games you download. **Console folders** are folders
the launcher scans for discs and images. And **Self-Hosted Libraries** are libraries of game files
you *already store*: a folder on your PC, a share on your NAS, or a server you run yourself.

A library never downloads anything and never changes a file. The launcher reads what you point it
at, works out which recomp each file is a copy of, and offers it to you — so a game you already own
on your NAS sets up from there instead of being downloaded a second time.

This is a separate system from Download sources on purpose: sources find *links to download*,
libraries find *files you have*. They do not mix, and a library is never uploaded anywhere.

## The three kinds

| Kind | What it is | Where you point it |
| --- | --- | --- |
| **Folder** | A folder on this PC. Subfolders are scanned too. | A local path you pick. |
| **Network share** | A share on your NAS or a private server. | Windows: a UNC path like `\\UNRAID\Games` (it uses your Windows share credentials, no drive letter needed). Linux/macOS: mount the share with your system first, then pick its mounted folder (like `/mnt/nas/Games`). |
| **Self-hosted server** | A private HTTP/HTTPS server that publishes an `index.json` of your games. | The full URL of the index, like `http://192.168.1.100:8080/index.json`. |

A plain directory-listing web page is **not** an index: a server library needs an `index.json` in
the format below. Everything else is read from the files themselves.

## Add and manage a library

**Settings → Self-Hosted Libraries**:

1. **Add a library** — give it a name, pick the kind (Folder / Network share / Self-hosted server),
   and point it at the location: choose a folder for a Folder or Network share, or type the index
   URL for a Self-hosted server.
2. **Scan libraries** — the launcher reads every library you have turned on and lists the games it
   found. A server that doesn't answer is skipped and says so; the rest still scan.
3. Each library has an **on/off** switch (off libraries are not scanned or matched), can be
   **renamed**, and can be **removed**. Removing a library forgets it; it never touches the files
   it pointed at.

Scans are cached for about an hour, so opening a game's page is quick; **Scan libraries** refreshes
them now.

## How a copy is matched

For each game a scan finds, the launcher works out which recomp it is a copy of, and how sure it is:

- **Verified** — the file is a known dump of that game (its disc ID or checksum is one the catalog
  recognises), or its own check passes.
- **Metadata** — the name and console match a recomp closely, but nothing proves it's the exact
  dump. You confirm it.
- **Manual** — only a weak name hint; treat it as a maybe.

A similar name alone is never *Verified*, and nothing is matched silently. A game the launcher
installed is never offered as a copy of itself, and updates/DLC are not mistaken for the game.

On a recomp's page, a game you already have shows under **In your self-hosted libraries**: which
library, the game, and how sure the match is. **Use it** sets the game up from that file (for a
folder or share, when the recomp is installed); a server copy is shown as available on your server.

## The `index.json` format

A self-hosted server publishes one `index.json`. Relative file URLs are resolved against the index's
own URL.

```json
{
  "version": 1,
  "name": "My Game Server",
  "games": [
    {
      "name": "The Legend of Zelda: Ocarina of Time",
      "console": "n64",
      "region": "USA",
      "files": [
        { "url": "roms/zelda-oot.z64", "size": 33554432, "sha256": "hex…" }
      ]
    }
  ]
}
```

- `version` — the format version (currently `1`).
- `name` — an optional display name for the server.
- `games[]` — each entry is one game:
  - `name` — the game's name (matched against recomps by name and console).
  - `console` — the console it's for (`n64`, `gamecube`, `ps2`, …), used to filter matches.
  - `region` — carried along; not used to filter (the catalog doesn't record a recomp's target region).
  - `files[]` — the game's files:
    - `url` — absolute (`http://…`/`https://…`), or relative to the index (`x`, `./x`, `x/y`, `/x`,
      `../x`).
    - `size` — bytes, optional.
    - `sha256` — hex digest, optional. (A server file is matched at the *metadata* level: the catalog
      carries disc IDs and CRC32 dumps but no file hashes yet, so a `sha256` can't be confirmed to
      *verified* yet.)
- A game with no name, or a file with no URL, is skipped. `games: []` is a valid empty index.
- A response that isn't JSON, or has no `games` array (a directory-listing page), is refused.

## What RecompDeck never does with a library

- never downloads from, uploads to, or changes a file in a library — it reads, it does not write;
- never sends your library locations, names, or contents anywhere — they stay in the launcher's data
  folder on this PC;
- never mixes a library into Download sources, or a source into a library;
- never guesses a match it can't support — a weak hint is *Manual*, and you confirm it.

## Current limits

These are planned, not built yet: a dedicated browse view for a library's games, automatic rescan
and folder watching, an offline cache when a NAS is briefly unreachable, duplicate detection across
libraries, cover/metadata lookup, downloading a server file to use it, and choosing between using a
copy in place and importing it into your library.
