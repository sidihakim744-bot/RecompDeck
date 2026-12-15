# Adding sources and downloading originals

This is the player guide for your own download sources: what a source is, how to add one,
how to check it is working, and how a download from it runs. The technical reference —
list format details, copy ranking, caching and link-checking rules — is in
[DOWNLOAD-SOURCES.md](DOWNLOAD-SOURCES.md).

Everything here is your own list and your own links. RecompDeck ships no source, hosts none
and commits none; yours stay in the launcher's data folder on this PC, never in the project
repository.

## What a source is

A source is a JSON list: game names, and for each game one or more **downloads** (copies),
each copy carrying its own links. This minimal example is entirely fictional:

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

- `name` — the game's name as it appears in the Catalog.
- `downloads` — the copies of that game, each with a `title`, its links in `uris`, and
  display values `fileSize` and `uploadDate` (both optional; they are only used to rank
  copies and to check a finished download for obvious truncation).
- `uris` — direct `http(s)` links and `magnet:` links. An entry with no name, or a copy
  with no link the launcher can read, is skipped when the list is parsed.

The format is the shape Hydra's own source files use, so a Hydra-style list you already
have works by link or by file. The parser also reads two variants: an object with a
`games` array, and a single pack (`{"name": ..., "downloads": [...]}` where each download
is one game, named by its `title`). See
[DOWNLOAD-SOURCES.md](DOWNLOAD-SOURCES.md#the-list-format) for the full reference.

## Adding a source

There are five ways in. All after the first launch start in
**Settings → Download sources**.

### 1. By link

1. Open **Settings → Download sources**.
2. Paste the list's link into **Add a source** and press **Add**.
3. The launcher fetches the list now and tells you how many games it added. Its games join
   the Catalog straight away, wearing the source's badge.

A link that isn't a readable list is refused with the reason — for example "That list has
no game with a link the launcher reads" when nothing in it parses into a game, or "The
source isn't a list the launcher reads" when the address doesn't answer with JSON. Nothing
is added in that case; fix the list or the link and try again (see
[Troubleshooting](#troubleshooting)).

### 2. From a file on this PC

1. In **Settings → Download sources**, press **Import a file…** and pick the JSON file.
2. A confirmation tells you how many games were added from it.

The launcher keeps the file's path, not a copy of your file in the project: the source is
stored as a `file://` path, and the file is read again on every refresh. So to update a
file source, edit the file, then press **Refresh** on its row in Settings.

### 3. Detected at first launch (Hydra and Ascendara)

During first-time setup, the wizard's **Download sources** screen looks for lists already
on this PC and lists them by app. Tick the ones you want and press **Import Selected**; a
progress window shows each import, and the screen ends with how many sources were
imported, skipped and failed. Already-added sources are tagged **Already added** and can't
be picked again, and an incompatible one is tagged **Not compatible** with its checkbox
disabled:

- **Ascendara** — the lists Ascendara itself saved on this PC are offered for import, with
  their game counts. Only your own saved lists are offered, never Ascendara's own index.
- **Hydra** — Hydra is shown as found, but its sources live in its own database
  (`hydra-db`), which this launcher deliberately does not read. The screen says so and
  offers nothing to tick; add the same list by its link (way 1) or by its file (way 2).

If nothing is found, the screen offers **Continue without importing** — you can add sources
later in Settings at any time. Detection runs in the wizard; there is no "detect again"
button in Settings.

### 4. From a browser link (deep link)

A `recompdeck://source?url=<encoded link>` link — for example one on a web page you trust —
opens a confirmation in the launcher showing the host and the full address, with the words
"Nothing is fetched until you confirm." Press **Add** and the list travels exactly the
same road as a link typed into Settings; **Cancel** fetches nothing. A link whose address
isn't a plain `http(s)` list address (or that carries credentials, a `#`, a backslash or
whitespace) gets no dialog at all. If the launcher is still in first-time setup, the
confirmation waits until setup finishes.

### 5. Discovering sources from a directory

A **registry** is a directory that lists sources — links to source lists like the
ones above — and **Settings → Download sources → Discover Sources** browses one.
One community directory is proposed there, off until you press **Enable**; you can
also add your own registry by its https link, and turn any of them on or off or
remove them again. Nothing is fetched from a registry until you turn it on and
press **Search**, and nothing is imported until you press **Add** on a listed
source — which then travels exactly the same road as a link typed in (way 1), so a
source that refuses or no longer answers is refused with the same message, and
nothing is added quietly. A source you already have reads **Added**. **Search all
registries**, at the top of Discover Sources, asks every registry you have turned on
at once instead: the same source listed by several appears once, with every registry
that listed it, and a registry that does not answer is named beside the rest rather
than blanking them.

Read the statuses as the directory's own words, shown as listed: they are a
community catalogue's moderation, not an official Hydra (or RecompDeck)
endorsement, and the catalogue is offered as-is.

## Checking a source is active, and managing it

**Settings → Download sources** lists every source you added, in your order. Each row
shows its name, a colour square, how many games it currently holds, when it was last read
("not read yet", "12 min ago", "3 h ago", …), and whether it is **Off**. Its games wear
that name and colour as a badge in the Catalog, so you can see where a game came from.

On each row you can:

- **Rename or recolour it** — type a name (up to 40 characters), pick a colour, press
  **Save**. The badge and the Catalog follow your name and colour.
- **Turn it On/Off** — while Off, the source stays in your list but its games do not show
  in the Catalog and do not count as available copies. Turn it back On and they return.
- **Browse its games** — **Games** opens the source's own browser: search, sort by name,
  sites or date, filter by *Ready to Download* / *Needs Debrid*, open a game, see each
  copy's hosts, or check a game's links (Works / Gone / Unknown — see
  [DOWNLOAD-SOURCES.md](DOWNLOAD-SOURCES.md#checking-links) for what those verdicts mean).
- **Move it** with ↑ / ↓ — your order is kept.
- **Refresh** it (or **Refresh all** below the list) — this re-fetches a linked list
  immediately; a linked list is otherwise considered fresh for 6 hours, and if the network
  fails the copy already on disk is kept. A file source is re-read from its file.
- **Remove** it — the source leaves your list and its games leave the Catalog. The file
  you imported from stays where it was on your disk.

Below the list:

- **Export…** writes your source links (just the links) to `download-sources.json` in a
  folder you pick — handy for moving to another PC.
- **Import sources…** reads such a saved link list back: each link is fetched, the ones
  that fail are left out and counted in a message, and the rest are added.

There is also a **Download the game too** switch on this page: when you install a recomp
for the first time, RecompDeck offers the original game from your sources as well. You
always confirm which copy — nothing downloads from a source on its own.

## Using a source: finding and downloading a game

### Finding a game

- **In the Catalog:** games from your sources appear alongside recomps, tagged with your
  source's badge.
- **On a recomp's cover:** if a recomp needs its original game and one of your enabled
  sources holds a compatible copy, the cover carries an **Available** badge (with a dot in
  the copy's console colour); if none does, a muted **Unavailable** chip says so before
  you open the page. These badges only appear for recomps that need an original, are not
  already in your Library, and are not source or Coming Soon entries.
- **On a recomp's page:** when a compatible copy is in your sources, the page names the
  copy it found above its buttons and its **Download** button opens the chooser below.
  Nothing downloads from that note by itself.

### Downloading in one press

Press **Download** once — no separate trip to a browser:

1. **Choose a copy.** The copies of the game found in your sources are shown grouped by
   console, each with a console badge, the source it came from, its match score, the
   sites it is on, its size, and **Needs Debrid** when that copy can only be read through
   a debrid service. One copy is tagged **Recommended** and starts focused. There are also
   **Without the Original Game** (install the recomp alone) and **Cancel** (starts
   nothing).
2. **Choose a host.** The hosts of the copy you picked are listed in the launcher's order:
   the recommended host is tagged **Recommended**, a host carrying several links shows the
   count ("3 links"), and **Needs Debrid** marks hosts readable only through a service.
   Hosts you cannot use right now stay visible but disabled — they cannot be chosen, and
   if a copy has no usable host at all the chooser says **That game has no download left.**
3. **The download tries your choice first** — the copy you picked, and within it the host
   you picked. If a host or copy fails, its downloaded files are removed (two copies are
   never mixed into one install) and the next host, then the next copy of the same game
   from your sources, is tried. The final failure message says why and how many download
   groups were actually tried.

Downloading directly from a source in the Catalog works the same way: a source game's page
(or the **Games** browser's download action) picks the best-ranked copy and starts it.
Either way the files download, unpack and land in your Library like any other game, with
the usual progress and pause/resume controls.

### Matching the downloaded original to the recomp

A name that merely resembles the recomp's original game is only ever a suggestion — it is
never treated as proof, and nothing is matched silently. Once the downloaded files are in
place, the launcher checks them against the recomp's own manifest and offers what matches
in three levels:

- **Verified** — the manifest's own check passed on the files (a known dump's size and
  CRC32, or the file/id the manifest checks). The files speaking beats the name: a
  verified hit keeps its level whatever the title says.
- **Metadata** — only the names agree well enough. Nothing checked the files, so you
  confirm.
- **Manual** — the recomp declares nothing to check by, and the names agree at the weaker
  bar. You pick the files by hand in its Easy Setup page.

Console matters for the name-based levels: a title that names a different known console
than the recomp's (say a "(PS2)" copy for a GameCube recomp) is not suggested. A title
that names no console, or one the launcher doesn't know, is *not* filtered out — most
source titles carry no suffix, and ruling those out would hide almost everything — so
read the console badge in the chooser before you confirm.

## Debrid: what it is and where to set it

A debrid service is optional. Set it up in the same place, under **Debrid (optional)** on
the **Settings → Download sources** page:

- **Debrid service** — choose **Real-Debrid** or **AllDebrid** (the two the launcher
  speaks to), paste your API key from that service's own site, and press **Save**. Or
  choose **None** to turn it off. With no key typed, pressing Save keeps the key already
  saved for that service.
- **Sign in with Real-Debrid** — alternative to typing a key: enter the app's client id,
  press **Sign In**, and enter the code shown on Real-Debrid's site. If the sign-in token
  later expires, sign in again; automatic renewal is not implemented.

The key is kept in your system's credential store when one is available (on Windows,
Credential Manager) — never in the settings file, a log, or an error message.

What it changes:

- Sites only a service can read (the launcher names 1fichier, Mega, Rapidgator,
  Nitroflare, Turbobit, Katfile and DDownload) unlock when a service is configured and
  supports the site. In the chooser those hosts are tagged **Needs Debrid** and disabled
  while no service is configured.
- A magnet or `.torrent` link goes through the service first when one is configured: the
  launcher hands it over, waits for the service to finish it there, and downloads the
  resulting files.
- With no service — or when the service fails on a torrent — the launcher falls back to
  its own built-in torrent download: metadata first, checked against the size the list
  shows and the free space on disk before any byte lands, then the download itself. That
  client is download-only: it never uploads and listens on no port. It takes the archive
  files out of the torrent (skipping samples and obvious junk), respects the global speed
  limit set in Settings, and pauses/resumes and cleans up like any other download.

Honest limits: **Available** in the chooser means "usable now according to the links and
your debrid setting" — it is not a promise the host will answer, and this guide does not
claim any live network test was run against a real host. A host marked available can
still fail when tried; that is what the fallback above is for.

## Troubleshooting

**"That list has no game with a link the launcher reads." / "…isn't a list the launcher
reads"**
The list didn't parse into any game: invalid JSON, the wrong shape, or every entry missing
a name or carrying no `http(s)`/`magnet:` link. Open the list and check it against
[the example above](#what-a-source-is); remember a game's links live under
`downloads[].uris`. A source that fails to add is not kept, so nothing half-broken is left
in your list. The message you saw at add time is the one to act on — the same refusal
applies to a link, a file, and a browser deep link.

**A source is listed but holds 0 games / "not read yet"**
It was read from disk with nothing parseable in it, or never fetched successfully. Press
**Refresh** on its row; if it still holds nothing, check the link still answers or the
file still exists where you put it. (A remote list that suddenly answers empty does not
replace the good copy already on disk.)

**No game is compatible / no Available badge**
Check, in order: the source is **On**; you refreshed it after fixing the file or link; the
title in your source actually resembles the recomp's original game (a completely
differently-titled copy won't be suggested on its name); and the recomp really needs an
original — an installed, source, or Coming Soon entry never gets the badge. If the titles
match but the console suffix differs (e.g. the copy says "(PS2)" and the recomp is for
another console), the copy is deliberately not suggested — use a list that carries the
right console's copy.

**"That game has no download left."**
The copies found a moment ago have nothing usable left: every host of the copy you picked
is disabled (typically **Needs Debrid** with no service configured), or the copy's options
couldn't be read any more. Go **Back** and pick a different copy, refresh the source,
browse the source's **Games** list to check its links, or configure a debrid service if
the copies you want need one.

**A torrent seems stuck**
A magnet first has to fetch its metadata from peers, with no other app's help: the lookup
is bounded (60 seconds by default), and a torrent nobody is seeding simply fails that
lookup — the launcher then tries the next host or copy rather than hanging. Expect the
same failure if the link is a v2-only torrent, which the launcher refuses with its own
message. If a list entry gives you only a `.torrent` file link and you are told it needs
its magnet link (or a debrid service), put the magnet link for the same torrent in that
entry instead — your torrent client can show it — or configure debrid, which reads the
file itself. Since the built-in client never uploads and opens no listening port, a
slow-but-alive torrent can also just be slow: pause it and resume later, or switch to a
different copy.

**A download failed part-way**
That is the fallback working as designed: the failed group's files were removed so copies
never mix, and the next host or copy was tried. The error you end with names the last
failure and how many download groups were tried. If every copy from every source failed,
the list's links themselves are most likely dead — the source browser's link check
(**Games → check links**) will tell you which ones are confirmed Gone versus merely
Unknown (see [DOWNLOAD-SOURCES.md](DOWNLOAD-SOURCES.md#checking-links)).

## Privacy

- Your source links and the fetched lists are kept in the launcher's own data folder on
  this PC (per-source cache files under a `sources` folder there). The project repository
  contains no source, and no game file.
- First-launch detection reads only the named fields of Ascendara's own saved-list files
  (name, link, game count) and does not read Hydra's database at all. Nothing is imported
  without your tick.
- A browser deep link fetches nothing until you confirm, with the host in front of you.
- A registry is asked only when you have turned it on and press **Search**; the
  registries you keep live in the launcher's data folder on this PC, like your
  sources, and a listed source is added only when you press **Add** on it.
- Your debrid key, if you set one, is stored in your system's credential store when one
  is available, and is never written to the settings file or shown back as text.
