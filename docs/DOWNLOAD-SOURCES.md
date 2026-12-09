# Download sources

RecompDeck can download a game's files from lists the player supplies, install them in the
Library, and match them to a recomp so it sets itself up. The launcher ships no source and no
game file: every list is the player's own, kept in the launcher's data folder, never in this
repository.

## The list format

A source is a JSON file (a link to one, or a file on this PC) in Hydra's shape:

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

- Each game can have several downloads (copies of it), and each download several links.
- The links are grouped by site: one site's group is one copy (all of its parts are
  downloaded), and the next group is the fallback when one fails.
- Any site is accepted. A site the launcher knows is read for its file (PixelDrain,
  MediaFire, Gofile); any other link is tried as a direct file link.
- Sites only a debrid service can read (1fichier, Mega, magnets) need that service.

## Adding and managing sources

Settings → Download sources:

- add a list by its link, import a local JSON file, or import a saved list of sources;
- each source has its own name, colour, on/off switch and place in the list;
- its games show in the Catalog with its badge;
- its games browser searches and sorts what it holds, and checks each game's links
  (works, gone, unknown);
- Export writes the list of source links to a folder you pick.

The download starts by itself from the best copy (the one on the most sites) when you press
Download: no option to pick.

## Debrid (optional)

A debrid service (Real-Debrid, AllDebrid) unlocks the sites the launcher can't read and makes
downloads faster. Its key goes where the launcher keeps its other secrets (the system's
credential store when there is one), never in the settings file, a log or an error message.
Real-Debrid can also be signed in with its OAuth2 device flow, with an app client id.

## The availability note on a recomp's page

When one of the player's sources holds a game whose title matches a recomp's original game, the
recomp's page says so above its buttons: the copy that was found, and a Download button that
opens the copies the player can choose from. Nothing is downloaded from that note by itself: the
player picks a copy, and the download starts as usual.

The note is asked for once per recomp and kept until the sources change. A lookup that found
nothing is asked again on a later redraw, so a source added afterwards shows up without a restart.

## Matching a downloaded game to a recomp

Before downloading an original game, the launcher can suggest a source title when it resembles
a recomp's name, original game name, an alias, or other available name metadata. It ranks the
choices; it never treats a name alone as proof. Only a strong name match is offered for an
original game to download; prose such as an Easy Setup label is not a game title and is never
used as one. The player chooses a source title explicitly, or chooses no source title and uses
a recomp's manual setup.

Once a downloaded game is installed, the launcher checks its files against each recomp's
manifest and offers what matches, in three levels:

- **Verified**: a known dump (size and CRC32) or the manifest's own check matched.
- **Metadata**: the name looks alike, but nothing checked the files: you confirm.
- **Manual**: the recomp declares nothing to check by: its files are picked by hand in its
  Easy Setup page.

Nothing is matched silently. Choosing a recomp fills its input with your file and runs its
setup, including its prepare step (shown before you agree). A recomp without checksums is
never dropped: it stays available for manual setup.

## What the launcher never does

- It never ships, hosts or commits a source list or a game file.
- It never fetches a source the player didn't add.
- It never reports an unavailable download as done: a link that fails says why, and the next
  site is tried.
