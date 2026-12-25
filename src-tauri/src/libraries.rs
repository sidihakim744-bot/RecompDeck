//! Self-Hosted Libraries: named libraries of game files the player ALREADY stores, scanned and
//! matched against the recomps, so the launcher can say "you have a copy of this game — use it
//! instead of downloading it again". A third system, separate from Download Sources (sources.rs:
//! Hydra JSON → download links): sources find where to get a game, libraries find what you have.
//!
//! Three kinds:
//! - `folder` — a local folder; its subfolders go through the disc scanner (roms::scan).
//! - `share` — a network share: UNC on Windows (`\\UNRAID\Games`), a mount on Linux/macOS
//!   (`/mnt/nas/Games`). Path-based, the same scan as a folder.
//! - `server` — an HTTP(S) `index.json` (fetched and parsed; see `parse_index`).
//!
//! Read-only by design: the launcher reads these files, it never changes them.
//!
//! The index.json format a self-hosted server publishes:
//! ```json
//! {
//!   "version": 1,
//!   "name": "My Game Server",
//!   "games": [
//!     {
//!       "name": "The Legend of Zelda: Ocarina of Time",
//!       "console": "n64",
//!       "region": "USA",
//!       "files": [
//!         { "url": "http://192.168.1.100:8080/roms/zelda-oot.z64", "size": 33554432, "sha256": "hex…" }
//!       ]
//!     }
//!   ]
//! }
//! ```
//! A file's `url` is absolute, or relative to the index URL (resolved against it); `size` (bytes)
//! and `sha256` are optional. A plain directory-listing page is NOT an index: a body that isn't
//! JSON with a `games` list is the error `lib-server-fetch`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::State;

use crate::{cached_catalog, catalog, compat, matching, profile, roms, trail, App, Error, Res};

/// What a library holds, and where: a local folder, a network share, or a server's index.json.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Folder,
    Share,
    Server,
}

/// One library the player added.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Library {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// A path (folder/share) or a URL (server).
    pub location: String,
    pub enabled: bool,
    /// Unix seconds.
    pub added: u64,
}

/// One game/file found by a scan (raw, before matching to a recomp).
///
/// No Deserialize: `kind` is one of the three fixed words, which serde can only read as a borrow
/// of the input — the scan cache reads through `CachedEntry` and hands back the literal.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct LibraryEntry {
    pub library_id: String,
    pub library_name: String,
    /// "folder" | "share" | "server".
    pub kind: &'static str,
    /// The game/file name.
    pub game: String,
    /// The local path (folder/share), "" for a server.
    pub path: String,
    /// The server file URL, "" for folder/share.
    pub url: String,
    pub size: u64,
    pub region: String,
    pub console: String,
    /// Whether the file's disc ID is one the catalog lists as a known dump (a scan's best before
    /// it knows which game a file is; the matching stage is what verifies a copy for real).
    pub verified_dump: bool,
}

/// A scanned entry matched to a recomp (what the recomp page shows).
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct LibraryCopy {
    pub library_id: String,
    pub library_name: String,
    pub kind: &'static str,
    pub game: String,
    pub path: String,
    pub url: String,
    pub size: u64,
    pub region: String,
    pub console: String,
    /// "verified" | "metadata" | "manual" — the same copy levels the rest of the launcher uses.
    pub level: &'static str,
    pub verified_dump: bool,
}

/// The player's libraries, as saved.
const FILE: &str = "libraries.json";
/// Where a libraries.json that won't parse is kept, the way compat.rs keeps a corrupt report:
/// never thrown away, never silently replaced.
const BROKEN_FILE: &str = "libraries.broken.json";
/// What the last scan found, and when.
const SCAN_FILE: &str = "library-scan.json";
/// How long a scan is trusted as it is: a missing or older one is scanned again.
const SCAN_FRESH_SECS: u64 = 3600;

#[derive(Serialize)]
struct Store {
    v: u32,
    libraries: Vec<Library>,
}

// ---------- persistence ----------

/// Reads libraries.json. Missing: no libraries. A file that won't parse (or isn't shaped like a
/// store): set aside as libraries.broken.json, and no libraries returned — the way compat.rs
/// keeps a corrupt report file, the player's libraries are never silently dropped. Individual bad
/// rows are skipped, not fatal.
pub fn load(dir: &Path) -> Vec<Library> {
    let f = dir.join(FILE);
    let Ok(bytes) = std::fs::read(&f) else {
        return vec![];
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        set_aside(&f);
        return vec![];
    };
    let Value::Object(obj) = &value else {
        set_aside(&f);
        return vec![];
    };
    match obj.get("libraries") {
        Some(Value::Array(items)) => items.iter().filter_map(|i| serde_json::from_value::<Library>(i.clone()).ok()).collect(),
        None | Some(Value::Null) => vec![],
        Some(_) => {
            set_aside(&f);
            vec![]
        }
    }
}

fn set_aside(f: &Path) {
    // Keep the bad file next to the good name so nothing is lost.
    let broken = f.with_file_name(BROKEN_FILE);
    let _ = std::fs::rename(f, &broken);
}

/// Writes libraries.json atomically: a uniquely named tmp file in the same folder, then a rename
/// (the way provenance.rs writes), so a launcher closed halfway never leaves the file cut short.
pub fn save(dir: &Path, libs: &[Library]) -> std::io::Result<()> {
    let store = Store { v: 1, libraries: libs.to_vec() };
    let bytes = serde_json::to_vec_pretty(&store).unwrap_or_default();
    crate::provenance::write_atomic(&dir.join(FILE), &bytes)
}

/// What the last scan found, and when (`library-scan.json`).
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ScanCache {
    /// Unix seconds the scan ran.
    pub when: u64,
    pub entries: Vec<LibraryEntry>,
}

/// A scan cache entry as it lies on disk: `kind` a plain string, since a cached entry is read
/// back without borrowing from the file.
#[derive(Deserialize)]
struct CachedEntry {
    #[serde(default)]
    library_id: String,
    #[serde(default)]
    library_name: String,
    kind: String,
    #[serde(default)]
    game: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    region: String,
    #[serde(default)]
    console: String,
    #[serde(default)]
    verified_dump: bool,
}

impl CachedEntry {
    /// The entry as the scan keeps it. A cache carrying a kind that isn't one of the three fixed
    /// words isn't ours anymore: refused, so the scan runs again.
    fn into_entry(self) -> Option<LibraryEntry> {
        let kind = match self.kind.as_str() {
            "folder" => "folder",
            "share" => "share",
            "server" => "server",
            _ => return None,
        };
        Some(LibraryEntry {
            library_id: self.library_id,
            library_name: self.library_name,
            kind,
            game: self.game,
            path: self.path,
            url: self.url,
            size: self.size,
            region: self.region,
            console: self.console,
            verified_dump: self.verified_dump,
        })
    }
}

#[derive(Deserialize)]
struct CachedScan {
    #[serde(default)]
    when: u64,
    #[serde(default)]
    entries: Vec<CachedEntry>,
}

/// The last scan as saved: None when there is none, it can't be read, or it carries an entry that
/// isn't shaped like one of ours. A cache is read again, never set aside.
pub fn load_scan(dir: &Path) -> Option<ScanCache> {
    let bytes = std::fs::read(dir.join(SCAN_FILE)).ok()?;
    let raw: CachedScan = serde_json::from_slice(&bytes).ok()?;
    Some(ScanCache {
        when: raw.when,
        entries: raw.entries.into_iter().map(CachedEntry::into_entry).collect::<Option<Vec<_>>>()?,
    })
}

/// Saves the scan cache, atomically (the way libraries.json is written).
pub fn save_scan(dir: &Path, cache: &ScanCache) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(cache).unwrap_or_default();
    crate::provenance::write_atomic(&dir.join(SCAN_FILE), &bytes)
}

/// A change to the libraries changes what a scan would find: the scan cache is dropped, so the
/// next match scans again. It's a cache — nothing of the player's is lost, it's read again.
fn invalidate_scan(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(SCAN_FILE));
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ---------- validation ----------

/// The kind a name string says, or the stable code saying why it doesn't: "lib-bad-kind".
pub fn parse_kind(kind: &str) -> Result<Kind, &'static str> {
    match kind {
        "folder" => Ok(Kind::Folder),
        "share" => Ok(Kind::Share),
        "server" => Ok(Kind::Server),
        _ => Err("lib-bad-kind"),
    }
}

/// The kind as entries and copies spell it: "folder", "share" or "server".
pub fn kind_word(kind: &Kind) -> &'static str {
    match kind {
        Kind::Folder => "folder",
        Kind::Share => "share",
        Kind::Server => "server",
    }
}



/// A name the player can live with: not empty, not longer than 60 characters.
pub fn valid_name(name: &str) -> bool {
    let t = name.trim();
    !t.is_empty() && t.chars().count() <= 60
}

/// A location the kind accepts. A server: an http(s) URL. A folder or share: an absolute path, a
/// Windows UNC share (`\\server\share`) or a drive path (`C:\Games`) — the shapes a library's
/// location takes on any of the three platforms. Whether the path exists is not asked here: a NAS
/// that isn't mounted yet is still a library, and the scan says when it isn't there.
pub fn valid_location(kind: &Kind, location: &str) -> bool {
    let l = location.trim();
    if l.is_empty() {
        return false;
    }
    match kind {
        Kind::Server => l.starts_with("http://") || l.starts_with("https://"),
        Kind::Folder | Kind::Share => is_path_location(l),
    }
}

fn is_path_location(l: &str) -> bool {
    if l.starts_with("\\\\") {
        return true;
    }
    let b = l.as_bytes();
    if b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        return true;
    }
    Path::new(l).is_absolute()
}

// ---------- adding, renaming, turning off, removing ----------

/// Adds a library: checked, given an id and the time, saved. The stable codes (lib-bad-name,
/// lib-bad-kind, lib-bad-location, lib-duplicate) come back as Error::Msg for the UI to translate;
/// a disk that won't write is Error::Io.
pub fn add_library(dir: &Path, name: &str, kind: &str, location: &str) -> Res<Library> {
    if !valid_name(name) {
        return Err(Error::Msg("lib-bad-name".into()));
    }
    let kind = parse_kind(kind).map_err(|code| Error::Msg(code.to_string()))?;
    let location = location.trim().to_string();
    if !valid_location(&kind, &location) {
        return Err(Error::Msg("lib-bad-location".into()));
    }
    let mut libs = load(dir);
    if libs.iter().any(|l| l.kind == kind && l.location == location) {
        return Err(Error::Msg("lib-duplicate".into()));
    }
    let lib = Library {
        id: compat::new_id(&format!("library:{}:{location}:{name}", kind_word(&kind))),
        name: name.trim().to_string(),
        kind,
        location,
        enabled: true,
        added: now(),
    };
    libs.push(lib.clone());
    save(dir, &libs)?;
    invalidate_scan(dir);
    Ok(lib)
}

/// Removes a library by id. Err: lib-not-found.
pub fn remove_library(dir: &Path, id: &str) -> Res<bool> {
    let mut libs = load(dir);
    let before = libs.len();
    libs.retain(|l| l.id != id);
    if libs.len() == before {
        return Err(Error::Msg("lib-not-found".into()));
    }
    save(dir, &libs)?;
    invalidate_scan(dir);
    Ok(true)
}

/// Turns a library on or off. Err: lib-not-found.
pub fn set_enabled(dir: &Path, id: &str, on: bool) -> Res<bool> {
    let mut libs = load(dir);
    let Some(lib) = libs.iter_mut().find(|l| l.id == id) else {
        return Err(Error::Msg("lib-not-found".into()));
    };
    lib.enabled = on;
    save(dir, &libs)?;
    invalidate_scan(dir);
    Ok(true)
}

/// Renames a library. Err: lib-bad-name, or lib-not-found.
pub fn rename_library(dir: &Path, id: &str, name: &str) -> Res<Library> {
    if !valid_name(name) {
        return Err(Error::Msg("lib-bad-name".into()));
    }
    let mut libs = load(dir);
    let Some(lib) = libs.iter_mut().find(|l| l.id == id) else {
        return Err(Error::Msg("lib-not-found".into()));
    };
    lib.name = name.trim().to_string();
    let lib = lib.clone();
    save(dir, &libs)?;
    invalidate_scan(dir);
    Ok(lib)
}

// ---------- commands ----------

/// The libraries the player has added, as saved.
#[tauri::command(async)]
pub fn library_list(st: State<'_, App>) -> Res<Vec<Library>> {
    Ok(load(&st.dir))
}

/// Adds a library. Err carries a stable code (lib-bad-name, lib-bad-kind, lib-bad-location,
/// lib-duplicate) for the UI to translate.
#[tauri::command(async)]
pub fn library_add(st: State<'_, App>, name: String, kind: String, location: String) -> Res<Library> {
    add_library(&st.dir, &name, &kind, &location)
}

/// Removes a library by id (Err: lib-not-found).
#[tauri::command(async)]
pub fn library_remove(st: State<'_, App>, id: String) -> Res<bool> {
    remove_library(&st.dir, &id)
}

/// Turns a library on or off (Err: lib-not-found).
#[tauri::command(async)]
pub fn library_set_enabled(st: State<'_, App>, id: String, on: bool) -> Res<bool> {
    set_enabled(&st.dir, &id, on)
}

/// Renames a library (Err: lib-bad-name, or lib-not-found).
#[tauri::command(async)]
pub fn library_rename(st: State<'_, App>, id: String, name: String) -> Res<Library> {
    rename_library(&st.dir, &id, &name)
}

/// Scans every enabled library and saves the result: the player pressed the button, so the scan
/// is fresh even while the cache is. A server that didn't answer is skipped with a trail note.
#[tauri::command]
pub async fn library_scan_all(st: State<'_, App>) -> Res<Vec<LibraryEntry>> {
    let entries = scan_stored(&st).await;
    let _ = save_scan(&st.dir, &ScanCache { when: now(), entries: entries.clone() });
    Ok(entries)
}

/// Every recomp's compatible copies in the player's libraries, by recomp id. A recomp with no
/// library copy is simply absent. Uses the scan cache while it's fresh (within the hour), and
/// scans again when it isn't.
#[tauri::command]
pub async fn library_matches(st: State<'_, App>) -> Res<HashMap<String, Vec<LibraryCopy>>> {
    let cat = cached_catalog(&st);
    let installed: HashSet<PathBuf> = st.lib.lock().unwrap().installed.values().map(|g| g.path.clone()).collect();
    let fresh = load_scan(&st.dir).filter(|c| c.when.saturating_add(SCAN_FRESH_SECS) > now());
    let entries = match fresh {
        Some(cache) => cache.entries,
        None => {
            let entries = scan_stored(&st).await;
            let _ = save_scan(&st.dir, &ScanCache { when: now(), entries: entries.clone() });
            entries
        }
    };
    let mut out = match_local(&entries, &cat, &installed);
    for (id, copies) in match_server(&entries, &cat) {
        out.entry(id).or_default().extend(copies);
    }
    Ok(out)
}

// ---------- the scan ----------

/// The scan both commands share, over the saved libraries that are enabled.
async fn scan_stored(st: &App) -> Vec<LibraryEntry> {
    let libs: Vec<Library> = load(&st.dir).into_iter().filter(|l| l.enabled).collect();
    let dumps = catalog_dump_ids(&cached_catalog(st));
    // The folder and share half is disk work: on a blocking thread, the way fs_list does it.
    let disks = libs.clone();
    let local = tauri::async_runtime::spawn_blocking(move || scan_local_libraries(&disks, &dumps)).await.unwrap_or_default();
    let mut entries = local;
    entries.extend(scan_server_libraries(&libs, &st.http).await);
    entries
}

/// Every disc ID the catalog lists as a known dump, for any of its games: a scan asks whether a
/// file's ID is one of these, without knowing yet which game the file is.
pub fn catalog_dump_ids(cat: &Value) -> Vec<String> {
    cat.get("apps").and_then(Value::as_array).into_iter().flatten().flat_map(roms::copy_ids).collect()
}

/// The folder and share libraries' files, through the disc scanner (roms::scan). A server library
/// is not the disc scanner's.
pub fn scan_local_libraries(libs: &[Library], dumps: &[String]) -> Vec<LibraryEntry> {
    let mut out = vec![];
    for lib in libs {
        if !matches!(lib.kind, Kind::Folder | Kind::Share) {
            continue;
        }
        let found = roms::scan(&[PathBuf::from(&lib.location)]);
        out.extend(local_entries(lib, &found, dumps));
    }
    out
}

/// What a scan of a folder or share library found, as entries: the scanner's own reading of each
/// file, plus whether its disc ID is one the catalog lists as a known dump.
pub fn local_entries(lib: &Library, found: &[roms::RomFile], dumps: &[String]) -> Vec<LibraryEntry> {
    found
        .iter()
        .map(|r| {
            let known = !dumps.is_empty() && roms::copy_id(&r.path).is_some_and(|id| dumps.iter().any(|w| id.starts_with(w)));
            LibraryEntry {
                library_id: lib.id.clone(),
                library_name: lib.name.clone(),
                kind: kind_word(&lib.kind),
                game: r.title.clone(),
                path: r.path.display().to_string(),
                url: String::new(),
                size: r.size,
                region: r.region.clone(),
                console: r.system.clone(),
                verified_dump: known,
            }
        })
        .collect()
}

/// An index.json's files as entries of a server library. The scan only says what the index
/// published: a server file can't be dump-verified without downloading it (fast-follow), so
/// verified_dump stays false.
pub fn server_entries(lib: &Library, files: &[IndexFileEntry]) -> Vec<LibraryEntry> {
    files
        .iter()
        .map(|f| LibraryEntry {
            library_id: lib.id.clone(),
            library_name: lib.name.clone(),
            kind: kind_word(&Kind::Server),
            game: f.game.clone(),
            path: String::new(),
            url: f.url.clone(),
            size: f.size,
            region: f.region.clone(),
            console: f.console.clone(),
            verified_dump: false,
        })
        .collect()
}

/// One file an index.json lists, its URL resolved against the index's own.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct IndexFileEntry {
    pub game: String,
    pub console: String,
    pub region: String,
    pub url: String,
    pub size: u64,
    /// Hex, when the index publishes it: for a verified match once a catalog can confirm hashes.
    pub sha256: String,
}

/// Parses an index.json body against the URL it came from, resolving each file's URL against it.
/// A body that isn't JSON, or has no `games` list (a directory-listing page, say), is not an
/// index: Err("lib-server-fetch"). An index with no games is an index with nothing in it.
pub fn parse_index(body: &str, index_url: &str) -> Result<Vec<IndexFileEntry>, &'static str> {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return Err("lib-server-fetch");
    };
    let Some(games) = value.get("games").and_then(Value::as_array) else {
        return Err("lib-server-fetch");
    };
    let mut out = vec![];
    for g in games {
        let game = g.get("name").and_then(Value::as_str).unwrap_or("");
        if game.is_empty() {
            continue;
        }
        let console = g.get("console").and_then(Value::as_str).unwrap_or("").to_string();
        let region = g.get("region").and_then(Value::as_str).unwrap_or("").to_string();
        for f in g.get("files").and_then(Value::as_array).into_iter().flatten() {
            let url = f.get("url").and_then(Value::as_str).unwrap_or("");
            if url.is_empty() {
                continue;
            }
            out.push(IndexFileEntry {
                game: game.to_string(),
                console: console.clone(),
                region: region.clone(),
                url: resolve_url(index_url, url),
                size: f.get("size").and_then(Value::as_u64).unwrap_or(0),
                sha256: f.get("sha256").and_then(Value::as_str).unwrap_or("").to_string(),
            });
        }
    }
    Ok(out)
}

/// A file's URL as published, resolved against the index's own URL. Absolute (http:// or https://)
/// URLs are kept; everything else is resolved against the index's folder: "x" and "./x" sit beside
/// the index, "/x" is the server's root, and "../x" walks up a folder — never above the root.
fn resolve_url(base: &str, href: &str) -> String {
    if href.is_empty() {
        return String::new();
    }
    if href.starts_with("http://") || href.starts_with("https://") {
        return href.to_string();
    }
    let Some(sep) = base.find("://") else { return String::new() };
    // The server's root, "scheme://host[:port]": what an href starting with "/" is against.
    let root_end = base[sep + 3..].find('/').map(|i| sep + 3 + i).unwrap_or(base.len());
    let root = &base[..root_end];
    // The index's own folder: the base up to and including its last "/", past the server root.
    let dir = match base.rfind('/') {
        Some(i) if i >= root_end => base[..=i].to_string(),
        _ => format!("{root}/"),
    };
    let joined = if href.starts_with('/') {
        format!("{root}{href}")
    } else {
        format!("{dir}{}", href.strip_prefix("./").unwrap_or(href))
    };
    // Walk "/../" out of the joined path, one folder at a time, never above the server's root.
    let mut out = joined;
    while let Some(i) = out.find("/../") {
        let Some(j) = out[..i].rfind('/') else { break };
        if j < root.len() {
            break;
        }
        out = format!("{}{}", &out[..j], &out[i + 3..]);
    }
    out
}

/// Downloads an index.json. Any trouble — no answer, a status that isn't success, a body that
/// won't read — is the same code: the server didn't hand over an index. The player's own server is
/// asked directly, not through net::send: the resting gates there are for public sites, and a scan
/// is a button the player pressed for their own server.
async fn fetch_index(http: &reqwest::Client, url: &str) -> Result<String, &'static str> {
    let r = http.get(url).timeout(crate::net::QUICK).send().await.map_err(|_| "lib-server-fetch")?;
    if !r.status().is_success() {
        return Err("lib-server-fetch");
    }
    r.text().await.map_err(|_| "lib-server-fetch")
}

/// One server library's files: its index.json fetched and parsed. Err is the stable code
/// "lib-server-fetch": the server didn't hand over an index.
pub async fn scan_server(lib: &Library, http: &reqwest::Client) -> Result<Vec<LibraryEntry>, &'static str> {
    let body = fetch_index(http, &lib.location).await?;
    let files = parse_index(&body, &lib.location)?;
    Ok(server_entries(lib, &files))
}

/// The server libraries' files. A server that didn't answer is skipped with a trail note: one bad
/// server must not take the whole scan down.
pub async fn scan_server_libraries(libs: &[Library], http: &reqwest::Client) -> Vec<LibraryEntry> {
    let mut out = vec![];
    for lib in libs.iter().filter(|l| l.kind == Kind::Server) {
        match scan_server(lib, http).await {
            Ok(entries) => out.extend(entries),
            Err(code) => trail::note(format!("library scan: {} ({}) didn't answer ({code})", lib.name, lib.location)),
        }
    }
    out
}

// ---------- matching ----------

/// A folder/share entry back to the shape the disc scanner found it in, for match_catalog.
pub fn rom_file_of(e: &LibraryEntry) -> roms::RomFile {
    roms::RomFile {
        path: PathBuf::from(&e.path),
        system: e.console.clone(),
        title: e.game.clone(),
        region: e.region.clone(),
        size: e.size,
    }
}

fn copy_of(e: &LibraryEntry, level: &'static str) -> LibraryCopy {
    LibraryCopy {
        library_id: e.library_id.clone(),
        library_name: e.library_name.clone(),
        kind: e.kind,
        game: e.game.clone(),
        path: e.path.clone(),
        url: e.url.clone(),
        size: e.size,
        region: e.region.clone(),
        console: e.console.clone(),
        level,
        verified_dump: e.verified_dump,
    }
}

/// The console code a scan or a server index names ("n64", "ps2"), in the canonical spelling
/// matching.rs keeps, when the launcher knows it. None when the console is unknown or missing: an
/// unknown console rules nothing out, the same way a title with no console suffix does.
pub fn console_of(code: &str) -> Option<&'static str> {
    matching::title_console(&format!("({})", code.trim()))
}

/// The level a folder/share file matches its recomp at, or None when it isn't this game's copy.
/// Honest, mirroring copies_for: a known dump (the catalog lists this file's disc ID) is
/// "verified"; a name that agrees well enough to offer is "metadata"; a weak name with nothing to
/// check by is "manual". A name-only match is never verified — only the file's own disc ID says
/// that. A file the game's own copy check refuses isn't offered — unless the check is a common
/// file every game of the console has (generic), which can't tell one game from another.
pub fn local_level(app: &Value, r: &roms::RomFile) -> Option<&'static str> {
    // An update or DLC is named for its game but never a copy of it.
    if roms::is_extra_package(r) {
        return None;
    }
    let known = roms::known_dump(app, &r.path);
    // The game's own copy rules, from its catalog entry alone (the game needn't be installed).
    let need = profile::find(Path::new(""), "", app).and_then(|p| p.main_copy());
    if let Some(need) = &need {
        if !need.generic && profile::check_copy(need, &r.path).is_err() {
            return None;
        }
    }
    if known {
        return Some("verified");
    }
    let queries = matching::recomp_name_queries(app, crate::str_of(app, "name"));
    let alike = matching::name_match(&queries, &r.title).map(|m| m.points).unwrap_or(0);
    let checkable = need.as_ref().is_some_and(matching::checkable);
    let console_ok = matching::console_allows(&matching::accepted_consoles(app), console_of(&r.system));
    matching::copy_level(false, alike, checkable, console_ok)
}

/// Folder/share entries matched to recomps. Mirrors copies_for's honesty: a game the launcher
/// installed isn't anyone's copy of itself, and an update or DLC is never the game. The same file
/// can sit in more than one library (the same folder added twice): each library it was found in
/// gets its own copy line.
pub fn match_local(entries: &[LibraryEntry], cat: &Value, installed: &HashSet<PathBuf>) -> HashMap<String, Vec<LibraryCopy>> {
    let found: Vec<roms::RomFile> = entries
        .iter()
        .filter(|e| !e.path.is_empty())
        .filter(|e| !installed.contains(Path::new(&e.path)))
        .map(rom_file_of)
        .filter(|r| !roms::is_extra_package(r))
        .collect();
    let matched = roms::match_catalog(cat, &found);
    let mut out: HashMap<String, Vec<LibraryCopy>> = HashMap::new();
    for (id, r) in matched {
        let Some(app) = catalog::app(cat, &id) else { continue };
        let Some(level) = local_level(app, &r) else { continue };
        let here = r.path.display().to_string();
        for e in entries.iter().filter(|e| e.path == here) {
            out.entry(id.clone()).or_default().push(copy_of(e, level));
        }
    }
    out
}

/// Server entries matched to recomps by name. A file on a server can't be checked by its disc ID
/// or its contents without downloading it, so a match is offered at "metadata" — the name agreeing
/// well enough to offer it (the bar matching.rs sets for calling a copy a name match). The console
/// the index names must be one the recomp is for; an unknown console rules nothing out. Region is
/// carried, not filtered on: the catalog doesn't say which region a recomp is built for, so it
/// would only hide real matches. A server file is never "verified": its sha256 can't be confirmed
/// against anything the catalog carries yet.
pub fn match_server(entries: &[LibraryEntry], cat: &Value) -> HashMap<String, Vec<LibraryCopy>> {
    let mut out: HashMap<String, Vec<LibraryCopy>> = HashMap::new();
    let Some(apps) = cat.get("apps").and_then(Value::as_array) else { return out };
    for e in entries.iter().filter(|e| !e.url.is_empty()) {
        let console = console_of(&e.console);
        for app in apps {
            let id = crate::str_of(app, "id");
            if id.is_empty() {
                continue;
            }
            if !matching::console_allows(&matching::accepted_consoles(app), console) {
                continue;
            }
            let queries = matching::recomp_name_queries(app, crate::str_of(app, "name"));
            let Some(m) = matching::name_match(&queries, &e.game) else { continue };
            if m.points < matching::NAME_STRONG_MIN {
                continue;
            }
            out.entry(id.to_string()).or_default().push(copy_of(e, "metadata"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    /// A fresh temp dir, unique per test and process, removed when the test ends.
    struct Temp(PathBuf);

    impl Temp {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> Temp {
        let dir = std::env::temp_dir().join(format!("rl-libraries-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&dir).unwrap();
        Temp(dir)
    }

    fn lib(id: &str, kind: Kind, location: &str) -> Library {
        Library { id: id.into(), name: format!("Lib {id}"), kind, location: location.into(), enabled: true, added: 1 }
    }

    fn folder_lib(dir: &Path) -> Library {
        lib("l1", Kind::Folder, dir.to_str().unwrap())
    }

    fn server_lib(id: &str, location: &str) -> Library {
        lib(id, Kind::Server, location)
    }

    fn entry(path: &str, game: &str) -> LibraryEntry {
        LibraryEntry {
            library_id: "l1".into(),
            library_name: "My games".into(),
            kind: "folder",
            game: game.into(),
            path: path.into(),
            url: String::new(),
            size: 0,
            region: "US".into(),
            console: "n64".into(),
            verified_dump: false,
        }
    }

    fn server_entry(game: &str, console: &str) -> LibraryEntry {
        LibraryEntry {
            library_id: "s1".into(),
            library_name: "Server".into(),
            kind: "server",
            game: game.into(),
            path: String::new(),
            url: format!("http://s/{game}.z64"),
            size: 0,
            region: String::new(),
            console: console.into(),
            verified_dump: false,
        }
    }

    fn err_of<T: std::fmt::Debug>(r: Result<T, Error>) -> String {
        match r {
            Err(Error::Msg(m)) => m,
            other => panic!("expected a coded error, got: {other:?}"),
        }
    }

    /// A fake N64 ROM the disc scanner recognises: a valid header, the title at 0x20, the region
    /// byte at 0x3E and, when given, a cartridge game code at 0x3B. The code's last byte is the
    /// region byte too, so the two don't always agree — the tests ask for what they need.
    fn fake_rom(title: &str, region: u8, code: Option<&str>) -> Vec<u8> {
        let mut h = vec![0u8; 4096];
        h[0..4].copy_from_slice(&[0x80, 0x37, 0x12, 0x40]);
        h[0x20..0x20 + title.len()].copy_from_slice(title.as_bytes());
        for b in &mut h[0x20 + title.len()..0x34] {
            *b = b' ';
        }
        h[0x3E] = region;
        if let Some(c) = code {
            h[0x3B..0x3F].copy_from_slice(c.as_bytes());
        }
        h
    }

    /// A tiny XEX2 header with an execution info carrying this title ID, the way roms.rs's own
    /// tests build one: what copy_id reads to say which game an Xbox 360 copy is.
    fn xex(title: u32) -> Vec<u8> {
        let mut b = vec![0u8; 0x100];
        b[..4].copy_from_slice(b"XEX2");
        b[0x14..0x18].copy_from_slice(&1u32.to_be_bytes());
        b[0x18..0x1C].copy_from_slice(&0x0004_0006u32.to_be_bytes());
        b[0x1C..0x20].copy_from_slice(&0x28u32.to_be_bytes());
        b[0x28 + 12..0x28 + 16].copy_from_slice(&title.to_be_bytes());
        b
    }

    /// A one-answer HTTP server on the loopback interface: enough to fetch an index.json for
    /// real, without touching the network. Its thread panics if no request arrives, so a broken
    /// fetch fails the test instead of hanging it.
    fn stub_server(body: &str) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let body = body.to_string();
        let thread = std::thread::spawn(move || {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && std::time::Instant::now() < until => std::thread::sleep(std::time::Duration::from_millis(5)),
                    Err(e) => panic!("the request did not arrive: {e}"),
                }
            };
            // Accepted sockets inherit nonblocking mode on some platforms: read with a timeout.
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut buf = [0; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
            }
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(body.as_bytes());
        });
        (base, thread)
    }

    // ---------- persistence ----------

    #[test]
    fn libraries_survive_a_round_trip() {
        let dir = temp("roundtrip");
        let libs = vec![lib("a", Kind::Folder, "/games/a"), lib("b", Kind::Share, "\\\\unraid\\Games"), lib("c", Kind::Server, "http://s/index.json")];
        save(dir.path(), &libs).unwrap();
        assert_eq!(load(dir.path()), libs);
        let raw: Value = serde_json::from_slice(&std::fs::read(dir.path().join("libraries.json")).unwrap()).unwrap();
        assert_eq!(raw["v"], 1);
        assert_eq!(raw["libraries"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn a_missing_file_is_no_libraries() {
        let dir = temp("missing");
        assert!(load(dir.path()).is_empty());
        assert!(!dir.path().join("libraries.broken.json").exists());
    }

    #[test]
    fn a_corrupt_file_is_set_aside_not_lost() {
        let dir = temp("corrupt");
        std::fs::write(dir.path().join("libraries.json"), b"{ this is not json").unwrap();
        assert!(load(dir.path()).is_empty());
        assert!(dir.path().join("libraries.broken.json").is_file());
        assert!(!dir.path().join("libraries.json").exists());
    }

    #[test]
    fn a_wrongly_shaped_file_is_set_aside() {
        let dir = temp("shape");
        std::fs::write(dir.path().join("libraries.json"), br#"{"v":1,"libraries":"nope"}"#).unwrap();
        assert!(load(dir.path()).is_empty());
        assert!(dir.path().join("libraries.broken.json").is_file());
    }

    #[test]
    fn a_bad_row_is_skipped_not_fatal() {
        let dir = temp("rows");
        std::fs::write(dir.path().join("libraries.json"), br#"{"v":1,"libraries":[{"id":"a","name":"A","kind":"folder","location":"/a","enabled":true,"added":1},42]}"#).unwrap();
        let libs = load(dir.path());
        assert_eq!(libs.len(), 1);
        assert_eq!(libs[0].id, "a");
        assert!(!dir.path().join("libraries.broken.json").exists());
    }

    #[test]
    fn the_scan_cache_round_trips() {
        let dir = temp("cachecache");
        let cache = ScanCache { when: 5, entries: vec![entry("/games/sm64.z64", "Super Mario 64"), server_entry("Zelda", "n64")] };
        save_scan(dir.path(), &cache).unwrap();
        assert_eq!(load_scan(dir.path()), Some(cache));
    }

    #[test]
    fn a_cache_that_isnt_shaped_like_ours_is_read_again() {
        let dir = temp("badcache");
        // A kind that isn't one of the three fixed words: the cache is refused.
        std::fs::write(dir.path().join("library-scan.json"), br#"{"when":5,"entries":[{"kind":"wat"}]}"#).unwrap();
        assert!(load_scan(dir.path()).is_none());
        // An entry missing the fields a scan always fills: read with their defaults.
        std::fs::write(dir.path().join("library-scan.json"), br#"{"when":5,"entries":[{"kind":"folder"}]}"#).unwrap();
        let cache = load_scan(dir.path()).unwrap();
        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.entries[0].kind, "folder");
        assert!(cache.entries[0].game.is_empty());
    }

    // ---------- adding, renaming, turning off, removing ----------

    /// A folder or share location the platform's validator accepts. Windows has no `/`-rooted
    /// paths: `Path::is_absolute()` is false for `/games` there, so the same test path becomes
    /// a drive-letter one (`C:\games`), which every system accepts.
    #[cfg(not(windows))]
    fn folder_loc(p: &str) -> String {
        p.to_string()
    }

    #[cfg(windows)]
    fn folder_loc(p: &str) -> String {
        format!("C:{}", p.replace('/', "\\"))
    }

    #[test]
    fn add_each_kind() {
        let dir = temp("add");
        let a = add_library(dir.path(), "My games", "folder", &folder_loc("/games")).unwrap();
        assert_eq!(a.kind, Kind::Folder);
        assert!(a.enabled);
        assert_eq!(a.id.len(), 32);
        assert!(a.id.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(a.added > 0);
        let b = add_library(dir.path(), "NAS", "share", "\\\\unraid\\Games").unwrap();
        assert_eq!(b.kind, Kind::Share);
        let c = add_library(dir.path(), "Server", "server", "http://192.168.1.10:8080/index.json").unwrap();
        assert_eq!(c.kind, Kind::Server);
        let listed = load(dir.path());
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].name, "My games");
    }

    #[test]
    fn add_rejects_names_that_are_empty_or_too_long() {
        let dir = temp("badname");
        assert_eq!(err_of(add_library(dir.path(), "", "folder", "/g")), "lib-bad-name");
        assert_eq!(err_of(add_library(dir.path(), "   ", "folder", "/g")), "lib-bad-name");
        let long = "x".repeat(61);
        assert_eq!(err_of(add_library(dir.path(), &long, "folder", "/g")), "lib-bad-name");
        let ok = "x".repeat(60);
        assert!(add_library(dir.path(), &ok, "folder", &folder_loc("/g")).is_ok());
    }

    #[test]
    fn add_rejects_kinds_that_are_not_libraries() {
        let dir = temp("badkind");
        assert_eq!(err_of(add_library(dir.path(), "X", "ftp", "/g")), "lib-bad-kind");
        assert_eq!(err_of(add_library(dir.path(), "X", "", "/g")), "lib-bad-kind");
    }

    #[test]
    fn add_rejects_locations_the_kind_does_not_take() {
        let dir = temp("badloc");
        assert_eq!(err_of(add_library(dir.path(), "X", "folder", "")), "lib-bad-location");
        // A relative path for a folder or share.
        assert_eq!(err_of(add_library(dir.path(), "X", "folder", "games")), "lib-bad-location");
        assert_eq!(err_of(add_library(dir.path(), "X", "share", "games")), "lib-bad-location");
        // A non-http URL for a server.
        assert_eq!(err_of(add_library(dir.path(), "X", "server", "ftp://h/index.json")), "lib-bad-location");
        // The shapes a location takes.
        assert!(add_library(dir.path(), "UNC", "share", "\\\\unraid\\Games").is_ok());
        assert!(add_library(dir.path(), "Mount", "folder", &folder_loc("/mnt/nas/Games")).is_ok());
        assert!(add_library(dir.path(), "Drive", "share", "C:\\Games").is_ok());
        assert!(add_library(dir.path(), "Http", "server", "http://h/i.json").is_ok());
        assert!(add_library(dir.path(), "Https", "server", "https://h/i.json").is_ok());
    }

    #[test]
    fn add_rejects_the_same_place_twice() {
        let dir = temp("dup");
        add_library(dir.path(), "A", "folder", &folder_loc("/games")).unwrap();
        assert_eq!(err_of(add_library(dir.path(), "B", "folder", &folder_loc("/games"))), "lib-duplicate");
        // The same place as another kind is a different library.
        assert!(add_library(dir.path(), "B", "share", &folder_loc("/games")).is_ok());
    }

    #[test]
    fn rename_toggle_and_remove() {
        let dir = temp("crud");
        let a = add_library(dir.path(), "Old name", "folder", &folder_loc("/games")).unwrap();
        let renamed = rename_library(dir.path(), &a.id, "New name").unwrap();
        assert_eq!(renamed.name, "New name");
        assert_eq!(renamed.id, a.id);
        assert_eq!(err_of(rename_library(dir.path(), &a.id, "")), "lib-bad-name");
        assert!(set_enabled(dir.path(), &a.id, false).unwrap());
        assert!(!load(dir.path())[0].enabled);
        assert!(set_enabled(dir.path(), &a.id, true).unwrap());
        assert!(load(dir.path())[0].enabled);
        assert!(remove_library(dir.path(), &a.id).unwrap());
        assert!(load(dir.path()).is_empty());
        assert_eq!(err_of(remove_library(dir.path(), &a.id)), "lib-not-found");
        assert_eq!(err_of(set_enabled(dir.path(), &a.id, true)), "lib-not-found");
        assert_eq!(err_of(rename_library(dir.path(), &a.id, "X")), "lib-not-found");
    }

    #[test]
    fn changes_drop_the_scan_cache() {
        let dir = temp("cache");
        let a = add_library(dir.path(), "A", "folder", &folder_loc("/games")).unwrap();
        save_scan(dir.path(), &ScanCache { when: 1, entries: vec![] }).unwrap();
        assert!(load_scan(dir.path()).is_some());
        set_enabled(dir.path(), &a.id, false).unwrap();
        assert!(load_scan(dir.path()).is_none());
        save_scan(dir.path(), &ScanCache { when: 1, entries: vec![] }).unwrap();
        rename_library(dir.path(), &a.id, "B").unwrap();
        assert!(load_scan(dir.path()).is_none());
        save_scan(dir.path(), &ScanCache { when: 1, entries: vec![] }).unwrap();
        remove_library(dir.path(), &a.id).unwrap();
        assert!(load_scan(dir.path()).is_none());
    }

    // ---------- the scan ----------

    #[test]
    fn scan_local_maps_what_the_disc_scanner_finds() {
        let dir = temp("scanlocal");
        std::fs::write(dir.path().join("sm64.z64"), fake_rom("SUPER MARIO 64", b'E', None)).unwrap();
        std::fs::write(dir.path().join("notes.txt"), b"not a game").unwrap();
        let entries = scan_local_libraries(&[folder_lib(dir.path())], &[]);
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(e.library_id, "l1");
        assert_eq!(e.library_name, "Lib l1");
        assert_eq!(e.kind, "folder");
        assert_eq!(e.game, "SUPER MARIO 64");
        assert_eq!(e.region, "US");
        assert_eq!(e.console, "n64");
        assert_eq!(e.path, dir.path().join("sm64.z64").display().to_string());
        assert!(e.url.is_empty());
        assert!(!e.verified_dump);
        // A server library is not the disc scanner's.
        let servers = vec![server_lib("s1", "http://s/index.json")];
        assert!(scan_local_libraries(&servers, &[]).is_empty());
    }

    #[test]
    fn scan_local_marks_files_whose_disc_id_the_catalog_knows() {
        let dir = temp("dumps");
        // The game code's last byte is the region byte too: "4" is no region the scanner reads,
        // which is fine — this asks only about the disc ID.
        std::fs::write(dir.path().join("zl64.z64"), fake_rom("ZELDA", b'4', Some("ZL64"))).unwrap();
        let libs = vec![folder_lib(dir.path())];
        let known = catalog_dump_ids(&json!({"apps": [{"id": "z", "game": "Zelda", "copy_ids": ["ZL64"]}]}));
        assert!(scan_local_libraries(&libs, &known)[0].verified_dump);
        let other = catalog_dump_ids(&json!({"apps": [{"id": "z", "game": "Zelda", "copy_ids": ["XXXX"]}]}));
        assert!(!scan_local_libraries(&libs, &other)[0].verified_dump);
    }

    #[test]
    fn entries_carry_the_scanner_s_reading() {
        let share = lib("l2", Kind::Share, "\\\\unraid\\Games");
        let r = roms::RomFile { path: PathBuf::from("/mnt/nas/Games/game.iso"), system: "gc".into(), title: "Game".into(), region: "Europe".into(), size: 123 };
        let entries = local_entries(&share, &[r], &["GZLE01".to_string()]);
        assert_eq!(entries[0].kind, "share");
        assert_eq!(entries[0].game, "Game");
        assert_eq!(entries[0].path, "/mnt/nas/Games/game.iso");
        assert_eq!(entries[0].size, 123);
        assert_eq!(entries[0].region, "Europe");
        assert_eq!(entries[0].console, "gc");
        // The file's disc ID can't be read (it isn't there): not a known dump.
        assert!(!entries[0].verified_dump);
    }

    #[test]
    fn server_entries_carry_what_the_index_published() {
        let files = vec![IndexFileEntry { game: "Zelda".into(), console: "n64".into(), region: "USA".into(), url: "http://s/zelda.z64".into(), size: 33554432, sha256: "abc".into() }];
        let entries = server_entries(&server_lib("s1", "http://s/index.json"), &files);
        assert_eq!(entries[0].kind, "server");
        assert_eq!(entries[0].game, "Zelda");
        assert_eq!(entries[0].url, "http://s/zelda.z64");
        assert!(entries[0].path.is_empty());
        assert_eq!(entries[0].size, 33554432);
        // A server file can't be dump-verified without downloading it.
        assert!(!entries[0].verified_dump);
    }

    #[test]
    fn rom_file_of_carries_the_entry_back() {
        let r = rom_file_of(&entry("/games/sm64.z64", "Super Mario 64"));
        assert_eq!(r.path, PathBuf::from("/games/sm64.z64"));
        assert_eq!(r.system, "n64");
        assert_eq!(r.title, "Super Mario 64");
        assert_eq!(r.region, "US");
        assert_eq!(r.size, 0);
    }

    // ---------- index.json ----------

    #[test]
    fn parse_index_reads_the_games_and_their_files() {
        let body = r#"{
            "version": 1,
            "name": "My Game Server",
            "games": [
                {
                    "name": "The Legend of Zelda: Ocarina of Time",
                    "console": "n64",
                    "region": "USA",
                    "files": [
                        { "url": "http://192.168.1.100:8080/roms/zelda-oot.z64", "size": 33554432, "sha256": "hex" },
                        { "url": "roms/oot-disc2.z64" }
                    ]
                },
                { "name": "", "files": [{ "url": "x" }] },
                { "name": "No files" }
            ]
        }"#;
        let files = parse_index(body, "http://192.168.1.100:8080/index.json").unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].game, "The Legend of Zelda: Ocarina of Time");
        assert_eq!(files[0].url, "http://192.168.1.100:8080/roms/zelda-oot.z64");
        assert_eq!(files[0].size, 33554432);
        assert_eq!(files[0].sha256, "hex");
        assert_eq!(files[0].console, "n64");
        assert_eq!(files[0].region, "USA");
        // A relative URL is resolved against the index's own.
        assert_eq!(files[1].url, "http://192.168.1.100:8080/roms/oot-disc2.z64");
        assert_eq!(files[1].size, 0);
    }

    #[test]
    fn parse_index_rejects_what_is_not_an_index() {
        assert_eq!(parse_index("<html>Index of /games</html>", "http://h/i.json").unwrap_err(), "lib-server-fetch");
        assert_eq!(parse_index("not json at all", "http://h/i.json").unwrap_err(), "lib-server-fetch");
        assert_eq!(parse_index("{}", "http://h/i.json").unwrap_err(), "lib-server-fetch");
        assert_eq!(parse_index(r#"{"games": "nope"}"#, "http://h/i.json").unwrap_err(), "lib-server-fetch");
        assert_eq!(parse_index("[]", "http://h/i.json").unwrap_err(), "lib-server-fetch");
        // An index with no games is an index with nothing in it.
        assert!(parse_index(r#"{"version":1,"games":[]}"#, "http://h/i.json").unwrap().is_empty());
    }

    #[test]
    fn resolve_url_resolves_against_the_index() {
        let base = "http://192.168.1.100:8080/games/index.json";
        // An absolute URL is its own.
        assert_eq!(resolve_url(base, "http://other/x.z64"), "http://other/x.z64");
        assert_eq!(resolve_url(base, "https://other/x.z64"), "https://other/x.z64");
        // Beside the index, and "./" says the same.
        assert_eq!(resolve_url(base, "zelda.z64"), "http://192.168.1.100:8080/games/zelda.z64");
        assert_eq!(resolve_url(base, "./zelda.z64"), "http://192.168.1.100:8080/games/zelda.z64");
        // A folder under the index.
        assert_eq!(resolve_url(base, "roms/zelda.z64"), "http://192.168.1.100:8080/games/roms/zelda.z64");
        // The server's root.
        assert_eq!(resolve_url(base, "/zelda.z64"), "http://192.168.1.100:8080/zelda.z64");
        // Up out of the index's folder.
        assert_eq!(resolve_url(base, "../other/zelda.z64"), "http://192.168.1.100:8080/other/zelda.z64");
        // The index at the server's root, and one with a query.
        assert_eq!(resolve_url("http://h/index.json", "x.z64"), "http://h/x.z64");
        assert_eq!(resolve_url("http://h", "x.z64"), "http://h/x.z64");
        assert_eq!(resolve_url("http://h/a/index.json?x=1", "b.z64"), "http://h/a/b.z64");
        // Walking above the server's root stops at it.
        assert_eq!(resolve_url("http://h/index.json", "../../x.z64"), "http://h/../../x.z64");
        // A base that isn't a URL resolves to nothing, and the file is skipped.
        assert!(resolve_url("not a url", "x.z64").is_empty());
        assert!(resolve_url(base, "").is_empty());
    }

    // ---------- server fetch (loopback stubs, no network) ----------

    #[tokio::test]
    async fn scan_server_fetches_and_parses_a_live_index() {
        let body = r#"{"version":1,"name":"My server","games":[{"name":"Super Mario 64","console":"n64","region":"USA","files":[{"url":"sm64.z64","size":10}]}]}"#;
        let (base, server) = stub_server(body);
        let lib = server_lib("s1", &format!("{base}/index.json"));
        let entries = scan_server(&lib, &reqwest::Client::new()).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].game, "Super Mario 64");
        assert_eq!(entries[0].url, format!("{base}/sm64.z64"));
        assert_eq!(entries[0].kind, "server");
        assert!(!entries[0].verified_dump);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn one_bad_server_does_not_take_the_scan_down() {
        let body = r#"{"version":1,"games":[{"name":"Super Mario 64","files":[{"url":"sm64.z64"}]}]}"#;
        let (base, server) = stub_server(body);
        // The dead one first: the scan must carry on to the alive one.
        let libs = vec![server_lib("dead", "http://127.0.0.1:99999/index.json"), server_lib("alive", &format!("{base}/index.json"))];
        let entries = scan_server_libraries(&libs, &reqwest::Client::new()).await;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].library_id, "alive");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn a_directory_listing_page_is_not_an_index() {
        let (base, server) = stub_server("<html><body><a href='../'>Index of /games</a></body></html>");
        let lib = server_lib("s1", &format!("{base}/"));
        let err = scan_server(&lib, &reqwest::Client::new()).await.unwrap_err();
        assert_eq!(err, "lib-server-fetch");
        server.join().unwrap();
    }

    // ---------- matching ----------

    #[test]
    fn a_name_only_match_is_not_verified() {
        let cat = json!({"apps": [{"id": "sm64", "game": "Super Mario 64", "origin": "n64", "name": "Super Mario 64"}]});
        let app = catalog::app(&cat, "sm64").unwrap();
        // A file that isn't there: no disc ID to read, nothing to check — the name is all there is.
        let rom = roms::RomFile { path: PathBuf::from("/nowhere/sm64.z64"), system: "n64".into(), title: "Super Mario 64".into(), region: "US".into(), size: 0 };
        let level = local_level(app, &rom).unwrap();
        assert_eq!(level, "metadata");
        assert_ne!(level, "verified");
    }

    #[test]
    fn a_known_dump_is_verified() {
        let dir = temp("verified");
        // An Xbox 360 game folder: its default.xex carries the title ID the catalog lists.
        std::fs::create_dir_all(dir.path().join("disc")).unwrap();
        std::fs::write(dir.path().join("disc/default.xex"), xex(0x4541_07EC)).unwrap();
        let cat = json!({"apps": [{"id": "nfs", "game": "Need for Speed", "origin": "x360", "copy_ids": ["454107EC"]}]});
        let app = catalog::app(&cat, "nfs").unwrap();
        let rom = roms::RomFile { path: dir.path().join("disc"), system: "x360".into(), title: "Need for Speed".into(), region: String::new(), size: 0 };
        assert_eq!(local_level(app, &rom), Some("verified"));
    }

    #[test]
    fn a_weak_name_is_manual_and_an_unrelated_file_is_nothing() {
        let cat = json!({"apps": [{"id": "rpg", "game": "Super Mario Tennis", "origin": "n64"}]});
        let app = catalog::app(&cat, "rpg").unwrap();
        let weak = roms::RomFile { path: PathBuf::from("/nowhere/rpg.z64"), system: "n64".into(), title: "Super Mario RPG".into(), region: String::new(), size: 0 };
        // Two of three words agree (66): too weak to offer as a name match, and there is nothing
        // to check by, so it is offered as "manual" — the player sets it up by hand anyway.
        assert_eq!(local_level(app, &weak), Some("manual"));
        let unrelated = roms::RomFile { path: PathBuf::from("/nowhere/zelda.z64"), system: "n64".into(), title: "The Legend of Zelda".into(), region: String::new(), size: 0 };
        assert_eq!(local_level(app, &unrelated), None);
    }

    #[test]
    fn match_local_offers_files_and_skips_installed_games() {
        let cat = json!({"apps": [{"id": "sm64", "game": "Super Mario 64", "origin": "n64"}]});
        let e = entry("/nowhere/sm64.z64", "Super Mario 64");
        let out = match_local(&[e.clone()], &cat, &HashSet::new());
        let copies = out.get("sm64").expect("the file matches its recomp");
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].level, "metadata");
        assert_eq!(copies[0].library_id, "l1");
        assert_eq!(copies[0].kind, "folder");
        // A game the launcher installed isn't anyone's copy of itself.
        let installed: HashSet<PathBuf> = [PathBuf::from("/nowhere/sm64.z64")].into();
        assert!(match_local(&[e], &cat, &installed).is_empty());
    }

    #[test]
    fn match_server_offers_by_name_and_console() {
        let cat = json!({"apps": [{"id": "oot", "game": "The Legend of Zelda: Ocarina of Time", "origin": "n64", "name": "Ocarina of Time"}]});
        let e = server_entry("The Legend of Zelda: Ocarina of Time", "n64");
        let out = match_server(&[e], &cat);
        let copies = out.get("oot").expect("the name matches");
        assert_eq!(copies[0].level, "metadata");
        assert_eq!(copies[0].kind, "server");
        // A console the recomp isn't for: no match.
        let wrong = server_entry("The Legend of Zelda: Ocarina of Time", "ps2");
        assert!(match_server(&[wrong], &cat).is_empty());
        // An unknown console rules nothing out.
        let blank = server_entry("The Legend of Zelda: Ocarina of Time", "");
        assert!(match_server(&[blank], &cat).contains_key("oot"));
        // An unrelated name: no match.
        let other = server_entry("Super Mario 64", "n64");
        assert!(match_server(&[other], &cat).is_empty());
    }

    #[test]
    fn console_of_reads_known_consoles() {
        assert_eq!(console_of("n64"), Some("n64"));
        assert_eq!(console_of("ps2"), Some("ps2"));
        assert_eq!(console_of(" GameCube "), Some("gc"));
        assert_eq!(console_of("wat"), None);
        assert_eq!(console_of(""), None);
        // "pc" is deliberately not a console suffix in matching.rs: it rules nothing out.
        assert_eq!(console_of("pc"), None);
    }
}