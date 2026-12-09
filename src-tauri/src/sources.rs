//! Download sources: the player adds URLs of source lists (Hydra's format, a JSON array
//! of {"name", "downloads": [{"title", "fileSize", "uris", "uploadDate"}]}) and those games
//! join the catalogue. Installing one downloads its links, unpacks the archive and puts
//! it in the Library like any other game, so the usual setup reads its recomplauncher.json.
//!
//! Nothing of a source is written into the project: the lists live in the app's own data
//! folder, and the catalogue entries made from them are merged in memory only.

use crate::Error;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A source list older than this is fetched again when the launcher asks for its games.
pub const FRESH: u64 = 6 * 60 * 60;

/// One download option of a source's game: a title, and the links it can be got from.
#[derive(Debug, Clone)]
pub struct Download {
    pub title: String,
    pub file_size: String,
    pub uris: Vec<String>,
    pub upload_date: String,
}

#[derive(Debug, Clone)]
pub struct Game {
    pub id: String,
    pub name: String,
    /// The source's name as the player set it (or the site it comes from).
    pub source: String,
    /// Its colour, for the badge (empty: the theme's).
    pub color: String,
    pub source_url: String,
    pub downloads: Vec<Download>,
}

/// What the player made of one source (Settings' `ui.sources_meta`): its own name, colour,
/// whether it's shown, and its place in the list. Every field is optional.
pub fn meta(ui: &Value, url: &str) -> Value {
    ui.get("sources_meta").and_then(|m| m.get(url)).cloned().unwrap_or_else(|| json!({}))
}

fn meta_str(ui: &Value, url: &str, key: &str) -> String {
    meta(ui, url).get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The name shown for a source: the player's, or the site's.
pub fn display_name(ui: &Value, url: &str) -> String {
    let own = meta_str(ui, url, "name");
    if own.is_empty() {
        label(url)
    } else {
        own
    }
}

pub fn display_color(ui: &Value, url: &str) -> String {
    meta_str(ui, url, "color")
}

/// A source is on unless the player turned it off.
pub fn is_enabled(ui: &Value, url: &str) -> bool {
    meta(ui, url).get("enabled").and_then(Value::as_bool).unwrap_or(true)
}

/// The sources in the player's order (one without a place comes last, in the order it was added).
pub fn ordered(ui: &Value) -> Vec<String> {
    let mut list = urls(ui);
    list.sort_by_key(|u| (meta(ui, u).get("order").and_then(Value::as_u64).unwrap_or(u64::MAX), 0));
    list
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// A stable short id for a source's game: the same URL and name always give the same one,
/// so an installed game keeps its id when the list is fetched again.
fn game_id(url: &str, name: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.bytes().chain(b"|".iter().copied()).chain(name.bytes()) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("src-{h:016x}")
}

/// The source URLs the player added (Settings' `ui.sources`, a list of strings): a link, or a
/// file they imported (`file:///path/to/list.json`).
pub fn urls(ui: &Value) -> Vec<String> {
    ui.get("sources")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::trim).filter(|u| u.starts_with("http") || u.starts_with("file://")).map(str::to_string).collect())
        .unwrap_or_default()
}

/// The path of an imported list, if the source is one.
pub fn local_path(url: &str) -> Option<&str> {
    url.strip_prefix("file://")
}

pub fn dir(base: &Path) -> PathBuf {
    base.join("sources")
}

fn cache_file(base: &Path, url: &str) -> PathBuf {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    dir(base).join(format!("{h:016x}.json"))
}

/// The list as it was last saved: (data, age in seconds). None when it was never fetched.
pub fn on_disk(base: &Path, url: &str) -> Option<(Value, u64)> {
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(cache_file(base, url)).ok()?).ok()?;
    let saved = raw.get("saved").and_then(Value::as_u64).unwrap_or(0);
    Some((raw.get("data")?.clone(), now_secs().saturating_sub(saved)))
}

fn save(base: &Path, url: &str, data: &Value) -> std::io::Result<()> {
    std::fs::create_dir_all(dir(base))?;
    let raw = json!({"url": url, "saved": now_secs(), "data": data});
    std::fs::write(cache_file(base, url), serde_json::to_vec(&raw)?)
}

/// Fetch a source list (from disk when it's fresh enough and `force` is off). An imported
/// file is read from its path, and read again on every refresh (the player may have edited it).
pub async fn fetch(http: &reqwest::Client, base: &Path, url: &str, force: bool) -> Result<Value, Error> {
    if let Some(path) = local_path(url) {
        let text = std::fs::read_to_string(path).map_err(|e| Error::Msg(format!("Couldn't read {path}: {e}")))?;
        let data: Value = serde_json::from_str(&text).map_err(|e| Error::Msg(format!("That file isn't a list the launcher reads: {e}")))?;
        let _ = save(base, url, &data);
        return Ok(data);
    }
    if !force {
        if let Some((data, age)) = on_disk(base, url) {
            if age < FRESH {
                return Ok(data);
            }
        }
    }
    let resp = http.get(url).timeout(Duration::from_secs(30)).send().await.map_err(|e| Error::Msg(format!("Couldn't reach the source: {e}")))?;
    if !resp.status().is_success() {
        // Offline: the copy on disk is better than nothing.
        if let Some((data, _)) = on_disk(base, url) {
            return Ok(data);
        }
        return Err(Error::Msg(format!("The source answered {}.", resp.status().as_u16())));
    }
    let data: Value = resp.json().await.map_err(|e| Error::Msg(format!("The source isn't a list the launcher reads: {e}")))?;
    let _ = save(base, url, &data);
    Ok(data)
}

fn str_of(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// One download entry, with only the links the launcher can try. None: no link.
fn download_of(d: &Value) -> Option<Download> {
    let uris: Vec<String> = d.get("uris").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).filter(|u| u.starts_with("http") || u.starts_with("magnet:")).collect();
    if uris.is_empty() {
        return None;
    }
    Some(Download {
        title: str_of(d, "title"),
        file_size: d.get("fileSize").map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())).unwrap_or_default(),
        uris,
        upload_date: str_of(d, "uploadDate"),
    })
}

/// The downloads of one game entry.
fn downloads_of(item: &Value) -> Vec<Download> {
    item.get("downloads").and_then(Value::as_array).into_iter().flatten().filter_map(download_of).collect()
}

fn game(url: &str, name: &str, downloads: Vec<Download>) -> Option<Game> {
    if name.trim().is_empty() || downloads.is_empty() {
        return None;
    }
    Some(Game { id: game_id(url, name), name: name.to_string(), source: String::new(), color: String::new(), source_url: url.to_string(), downloads })
}

/// The games of one source list. Reads Hydra's shapes: an array of games, {"games": [...]},
/// or one pack ({"name", "downloads"} where each download is a game, titled with its name -
/// what Hydra's own source files are). Entries with no name or no link are skipped.
pub fn parse(url: &str, data: &Value) -> Vec<Game> {
    let mut out = vec![];
    // A pack: one game per download, named by its title.
    if let Some(downloads) = data.get("downloads").and_then(Value::as_array) {
        for d in downloads {
            if let Some(dl) = download_of(d) {
                out.extend(game(url, &str_of(d, "title"), vec![dl]));
            }
        }
        return out;
    }
    let list = data.as_array().cloned().or_else(|| data.get("games").and_then(Value::as_array).cloned()).unwrap_or_default();
    for item in &list {
        out.extend(game(url, &str_of(item, "name"), downloads_of(item)));
    }
    out
}

/// A game's name folded to its words: the same game in two sources has the same key ("The
/// Witcher 3: Wild Hunt" and "the witcher 3 wild hunt" too), and nothing else is compared
/// for finding the other copies of a download.
pub fn name_key(s: &str) -> String {
    let mut out = String::new();
    for c in s.to_lowercase().chars() {
        if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out.trim().to_string()
}

/// A short name for a source: the site it comes from, or an imported file's name.
pub fn label(url: &str) -> String {
    if let Some(path) = local_path(url) {
        let name = Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or(path);
        return name.to_string();
    }
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string())).unwrap_or_else(|| "source".into())
}

/// A source list read once: the catalog asks for its games at every look, and a list of a
/// hundred thousand games is not parsed again for nothing. Keyed by the file's time and size,
/// like the catalog's own cache (lib.rs, catalog_on_disk).
type Parsed = std::sync::Arc<Vec<Game>>;
static PARSED: std::sync::Mutex<Option<std::collections::HashMap<String, (SystemTime, u64, Parsed)>>> = std::sync::Mutex::new(None);

pub fn cached_games(base: &Path, url: &str) -> Parsed {
    let empty: Parsed = std::sync::Arc::new(vec![]);
    let Ok(meta) = std::fs::metadata(cache_file(base, url)) else { return empty };
    let (Ok(time), len) = (meta.modified(), meta.len()) else { return empty };
    let mut guard = PARSED.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(Default::default);
    if let Some((t, l, games)) = map.get(url) {
        if *t == time && *l == len {
            return games.clone();
        }
    }
    let Some((data, _)) = on_disk(base, url) else { return empty };
    let games: Parsed = std::sync::Arc::new(parse(url, &data));
    map.insert(url.to_string(), (time, len, games.clone()));
    games
}

/// Every game of every source the player added and kept on, from the copies on disk (fast, no
/// network).
pub fn all(base: &Path, ui: &Value) -> Vec<Game> {
    let mut out = vec![];
    for url in ordered(ui) {
        if !is_enabled(ui, &url) {
            continue;
        }
        let (name, color) = (display_name(ui, &url), display_color(ui, &url));
        for g in cached_games(base, &url).iter() {
            let mut g = g.clone();
            g.source = name.clone();
            g.color = color.clone();
            out.push(g);
        }
    }
    out
}

/// One source title taken apart once: its words, and the console it names, so looking sixty
/// thousand titles over for a recomp's names never takes a title apart again.
#[derive(Debug, Clone)]
pub struct IndexedTitle {
    pub name: crate::matching::Name,
    pub console: Option<&'static str>,
}

/// The titles of one source list, taken apart once and kept the way its games are: keyed by
/// the file's time and size, so a list fetched again is re-read and an unchanged one is not.
/// A title's place here is its game's place in `cached_games`, taken from the same fetch.
type Indexed = std::sync::Arc<Vec<IndexedTitle>>;
static INDEXED: std::sync::Mutex<Option<std::collections::HashMap<String, (SystemTime, u64, Indexed)>>> = std::sync::Mutex::new(None);

fn indexed_for(base: &Path, url: &str, games: &Parsed) -> Indexed {
    let build = || -> Indexed {
        std::sync::Arc::new(
            games
                .iter()
                .map(|g| IndexedTitle { name: crate::matching::Name::new(&g.name), console: crate::matching::title_console(&g.name) })
                .collect(),
        )
    };
    let Ok(meta) = std::fs::metadata(cache_file(base, url)) else { return build() };
    let (Ok(time), len) = (meta.modified(), meta.len()) else { return build() };
    let mut guard = INDEXED.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(Default::default);
    if let Some((t, l, titles)) = map.get(url) {
        if *t == time && *l == len && titles.len() == games.len() {
            return titles.clone();
        }
    }
    let titles = build();
    map.insert(url.to_string(), (time, len, titles.clone()));
    titles
}

/// Each game of each source the player added and kept on, borrowed, with its title taken
/// apart once (see `IndexedTitle`): suggesting source games for a recomp reads only names,
/// and reading the whole list it fetches again would take seconds.
pub fn each_indexed(base: &Path, ui: &Value, mut f: impl FnMut(&Game, &str, &IndexedTitle)) {
    for url in ordered(ui) {
        if !is_enabled(ui, &url) {
            continue;
        }
        let name = display_name(ui, &url);
        let games = cached_games(base, &url);
        let titles = indexed_for(base, &url, &games);
        for (g, t) in games.iter().zip(titles.iter()) {
            f(g, &name, t);
        }
    }
}

/// Each game of each source the player added and kept on, borrowed: a lookup that reads only
/// names doesn't clone every download of every source.
pub fn each(base: &Path, ui: &Value, mut f: impl FnMut(&Game, &str)) {
    for url in ordered(ui) {
        if !is_enabled(ui, &url) {
            continue;
        }
        let name = display_name(ui, &url);
        for g in cached_games(base, &url).iter() {
            f(g, &name);
        }
    }
}

/// One source's games as the browser lists them (even a source turned off: the player may want
/// to see what's in it before turning it back on).
pub fn games_of(base: &Path, ui: &Value, url: &str) -> Vec<Game> {
    let (name, color) = (display_name(ui, url), display_color(ui, url));
    cached_games(base, url)
        .iter()
        .map(|g| {
            let mut g = g.clone();
            g.source = name.clone();
            g.color = color.clone();
            g
        })
        .collect()
}

/// What one link answers: "ok", "dead" (it says it's gone), or "unknown" (a page the launcher
/// can't read without a debrid service, or a server that doesn't say).
pub async fn check_link(http: &reqwest::Client, uri: &str) -> (&'static str, String) {
    let direct = match resolve(http, uri).await {
        Ok(d) => d,
        Err(e) => {
            let msg = e.to_string();
            // Sites only a debrid service can read aren't dead: nothing is said against them.
            if needs_debrid(uri) {
                return ("unknown", msg);
            }
            return ("dead", msg);
        }
    };
    match http.head(&direct).timeout(Duration::from_secs(15)).send().await {
        Ok(r) if r.status().is_success() => ("ok", String::new()),
        Ok(r) if matches!(r.status().as_u16(), 404 | 410) => ("dead", format!("error {}", r.status().as_u16())),
        Ok(r) => ("unknown", format!("error {}", r.status().as_u16())),
        Err(e) => ("unknown", format!("couldn't connect ({e})")),
    }
}

/// One source game by its id, from the copies on disk.
pub fn find(base: &Path, ui: &Value, id: &str) -> Option<Game> {
    all(base, ui).into_iter().find(|g| g.id == id)
}

/// The catalogue entry of a source game: what the game list shows. Its download options
/// stay in the source list, read again when it's installed (source_options).
pub fn entry(g: &Game) -> Value {
    json!({
        "id": g.id,
        "name": g.name,
        "repo": "",
        "author": g.source,
        "blurb": format!("From the source {}", g.source),
        // The archive isn't looked at until it's downloaded: it's offered everywhere, and
        // Play sorts out Windows games through Proton on Linux.
        "systems": ["windows", "linux", "macos"],
        "custom": true,
        "source": g.source,
        "source_color": g.color,
    })
}

/// What a downloaded file really is, from its first bytes: a source's link rarely says, and
/// the unpacker goes by the name. Empty when it isn't an archive the launcher installs.
pub fn kind_of(path: &Path) -> &'static str {
    use std::io::Read;
    let mut head = [0u8; 8];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    let h = &head[..n];
    if h.starts_with(b"PK\x03\x04") || h.starts_with(b"PK\x05\x06") {
        "zip"
    } else if h.starts_with(&[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) {
        "7z"
    } else if h.starts_with(b"Rar!") {
        "rar"
    } else if h.starts_with(&[0x1f, 0x8b]) {
        "tar.gz"
    } else if h.starts_with(&[0xfd, 0x37, 0x7a, 0x58, 0x5a]) {
        "tar.xz"
    } else if h.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        "tar.zst"
    } else if h.starts_with(&[0x7f, b'E', b'L', b'F']) {
        "AppImage"
    } else {
        ""
    }
}

/// Links grouped by site, in the order they were given: one group is one copy of the game
/// (several parts of it on one site), and each group is a fallback for the others.
pub fn groups(d: &Download) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = vec![];
    for u in &d.uris {
        let host = if u.starts_with("magnet:") {
            "torrent".to_string()
        } else {
            reqwest::Url::parse(u).ok().and_then(|p| p.host_str().map(str::to_string)).unwrap_or_default()
        };
        match out.iter_mut().find(|(h, _)| *h == host) {
            Some((_, list)) => list.push(u.clone()),
            None => out.push((host, vec![u.clone()])),
        }
    }
    out
}

/// A debrid service the player signed up to (optional): it turns a page link into a fast
/// direct one, for the sites the launcher can't read itself (1fichier, Mega, torrents).
#[derive(Debug, Clone)]
pub struct Debrid {
    pub service: String,
    pub key: String,
}

fn debrid_file(base: &Path) -> PathBuf {
    dir(base).join("debrid.json")
}

/// What the player saved: (service, key). Kept in the app's data folder, not in the settings
/// file, and readable by its owner only.
pub fn debrid(base: &Path) -> Option<Debrid> {
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(debrid_file(base)).ok()?).ok()?;
    let service = raw.get("service").and_then(Value::as_str).unwrap_or("").to_string();
    let kept = raw.get("key").and_then(Value::as_str).unwrap_or("").to_string();
    // Windows keeps the key in its Credential Manager (secret::seal); elsewhere it's the
    // private file's own text.
    let key = crate::secret::open(&kept).unwrap_or(kept);
    if service.is_empty() || key.is_empty() {
        return None;
    }
    Some(Debrid { service, key })
}

pub fn set_debrid(base: &Path, service: &str, key: &str) -> std::io::Result<()> {
    if service.is_empty() || key.is_empty() {
        let _ = std::fs::remove_file(debrid_file(base));
        return Ok(());
    }
    std::fs::create_dir_all(dir(base))?;
    // The key goes where the project keeps its other secrets: the OS credential store when
    // there is one, else a file only its owner can read. It's never in the settings file.
    let kept = crate::secret::seal(key).unwrap_or_else(|| key.to_string());
    let bytes = serde_json::to_vec(&json!({"service": service, "key": kept})).map_err(std::io::Error::other)?;
    crate::secret::write_private(&debrid_file(base), &bytes)
}

/// The name a service is called on screen.
pub fn debrid_name(service: &str) -> &'static str {
    match service {
        "realdebrid" => "Real-Debrid",
        "alldebrid" => "AllDebrid",
        _ => "The debrid service",
    }
}

/// What a service's answer means, in the player's words. Never the key, never the request.
pub fn debrid_reason(service: &str, code: u16, status: &str, message: &str) -> String {
    let name = debrid_name(service);
    match code {
        401 => format!("{name} refused the API key. Check it in Settings → Download sources."),
        403 => format!("{name} won't do this with this account{}", if message.is_empty() { ".".into() } else { format!(" ({message}).") }),
        404 => format!("{name} doesn't have that link anymore."),
        429 => format!("{name} is limiting requests right now. Try again in a few minutes."),
        503 => format!("{name} is busy or under maintenance. Try again later."),
        _ if !message.is_empty() => format!("{name}: {message}"),
        _ if !status.is_empty() => format!("{name}: {status}"),
        _ => format!("{name} gave no link."),
    }
}

/// Real-Debrid's answer to a link: its direct URL, or what its error code means.
pub fn rd_link(v: &Value) -> Result<String, Error> {
    if let Some(link) = v.get("download").and_then(Value::as_str) {
        return Ok(link.to_string());
    }
    let code = v.get("error_code").and_then(Value::as_i64).unwrap_or(0);
    let why = match code {
        7 => "that site isn't supported by Real-Debrid".to_string(),
        9 => "the file isn't there anymore".to_string(),
        11 => "you already downloaded that file too many times".to_string(),
        23 => "the traffic of your account is used up".to_string(),
        34 => "the site is down right now".to_string(),
        _ => v.get("error").and_then(Value::as_str).unwrap_or("no link given").to_string(),
    };
    Err(Error::Msg(format!("Real-Debrid: {why}.")))
}

/// AllDebrid's answer to a link: its direct URL, or what its error says.
pub fn ad_link(v: &Value) -> Result<String, Error> {
    if let Some(link) = v.pointer("/data/link").and_then(Value::as_str) {
        return Ok(link.to_string());
    }
    let message = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("no link given");
    let code = v.pointer("/error/code").and_then(Value::as_str).unwrap_or("");
    Err(Error::Msg(format!("AllDebrid: {message}{}.", if code.is_empty() { String::new() } else { format!(" ({code})") })))
}

/// The sites a service takes, from the service itself (never a list of ours that goes stale).
/// Real-Debrid: a plain list of domains. AllDebrid: its hosts, as an object or a list.
pub fn hosters_of(service: &str, v: &Value) -> Vec<String> {
    let mut out = vec![];
    match service {
        "realdebrid" => {
            for d in v.as_array().into_iter().flatten() {
                if let Some(s) = d.as_str() {
                    out.push(s.trim_start_matches("www.").to_lowercase());
                }
            }
        }
        _ => {
            let hosts = v.pointer("/data/hosts").cloned().unwrap_or(Value::Null);
            if let Some(obj) = hosts.as_object() {
                for (name, h) in obj {
                    out.push(name.to_lowercase());
                    for d in h.get("domains").and_then(Value::as_array).into_iter().flatten() {
                        if let Some(s) = d.as_str() {
                            out.push(s.trim_start_matches("www.").to_lowercase());
                        }
                    }
                }
            }
            for h in hosts.as_array().into_iter().flatten() {
                if let Some(s) = h.get("domain").or_else(|| h.get("name")).and_then(Value::as_str) {
                    out.push(s.trim_start_matches("www.").to_lowercase());
                }
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Whether a service takes this link's site (by its hosters list).
pub fn hoster_in(hosters: &[String], uri: &str) -> bool {
    let host = reqwest::Url::parse(uri).ok().and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_lowercase())).unwrap_or_default();
    if host.is_empty() {
        return false;
    }
    hosters.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")) || h.ends_with(&format!(".{host}")))
}

/// Real-Debrid's OAuth2 device flow, step one: the code the player enters on its site.
pub fn rd_device_code(v: &Value) -> Result<(String, String, String, u64), Error> {
    let device = v.get("device_code").and_then(Value::as_str).unwrap_or("");
    let user = v.get("user_code").and_then(Value::as_str).unwrap_or("");
    let url = v.get("verification_url").or_else(|| v.get("direct_verification_url")).and_then(Value::as_str).unwrap_or("https://real-debrid.com/device");
    let interval = v.get("interval").and_then(Value::as_u64).unwrap_or(5);
    if device.is_empty() || user.is_empty() {
        let msg = v.get("error").and_then(Value::as_str).unwrap_or("no code given");
        return Err(Error::Msg(format!("Real-Debrid: {msg}.")));
    }
    Ok((device.to_string(), user.to_string(), url.to_string(), interval))
}

/// Step two: the token once the player allowed it. None while it's still waiting.
pub fn rd_token(v: &Value) -> Result<Option<(String, String)>, Error> {
    if let Some(tok) = v.get("access_token").and_then(Value::as_str) {
        let refresh = v.get("refresh_token").and_then(Value::as_str).unwrap_or("");
        return Ok(Some((tok.to_string(), refresh.to_string())));
    }
    match v.get("error").and_then(Value::as_str).unwrap_or("") {
        "authorization_pending" | "slow_down" => Ok(None),
        "access_denied" => Err(Error::Msg("Real-Debrid: the sign-in was refused.".into())),
        "expired_token" => Err(Error::Msg("Real-Debrid: the sign-in code expired. Start again.".into())),
        other => Err(Error::Msg(format!("Real-Debrid: {other}."))),
    }
}

/// The sites a service takes right now, from the service itself. An empty list when it can't
/// say (the caller then tries it for any link): never a list of ours that goes stale.
pub async fn hosters(http: &reqwest::Client, d: &Debrid) -> Result<Vec<String>, Error> {
    let (url, auth) = match d.service.as_str() {
        "realdebrid" => ("https://api.real-debrid.com/rest/1.0/hosts/domains".to_string(), Some(d.key.as_str())),
        "alldebrid" => (format!("https://api.alldebrid.com/v4/hosts?agent=recompdeck&apikey={}", d.key), None),
        other => return Err(Error::Msg(format!("{other} isn't a debrid service the launcher knows."))),
    };
    let mut req = http.get(url).timeout(Duration::from_secs(20));
    if let Some(k) = auth {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| Error::Msg(debrid_reason(&d.service, 0, "", &format!("couldn't connect ({e})"))))?;
    let code = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if !(200..300).contains(&code) {
        let msg = v.get("error").or_else(|| v.pointer("/error/message")).and_then(Value::as_str).unwrap_or("");
        return Err(Error::Msg(debrid_reason(&d.service, code, "", msg)));
    }
    Ok(hosters_of(&d.service, &v))
}

/// The direct link a debrid service gives for one, or why it didn't.
pub async fn unlock(http: &reqwest::Client, d: &Debrid, uri: &str) -> Result<String, Error> {
    match d.service.as_str() {
        "realdebrid" => {
            let resp = http
                .post("https://api.real-debrid.com/rest/1.0/unrestrict/link")
                .bearer_auth(&d.key)
                .form(&[("link", uri)])
                .timeout(Duration::from_secs(30))
                .send()
                .await
                .map_err(|e| Error::Msg(debrid_reason(&d.service, 0, "", &format!("couldn't connect ({e})"))))?;
            let code = resp.status().as_u16();
            let v: Value = resp.json().await.unwrap_or(Value::Null);
            if !(200..300).contains(&code) {
                let msg = v.get("error").and_then(Value::as_str).unwrap_or("");
                return Err(Error::Msg(debrid_reason(&d.service, code, "", msg)));
            }
            rd_link(&v)
        }
        "alldebrid" => {
            let resp = http
                .get("https://api.alldebrid.com/v4/link/unlock")
                .query(&[("agent", "recompdeck"), ("apikey", d.key.as_str()), ("link", uri)])
                .timeout(Duration::from_secs(30))
                .send()
                .await
                .map_err(|e| Error::Msg(debrid_reason(&d.service, 0, "", &format!("couldn't connect ({e})"))))?;
            let code = resp.status().as_u16();
            let v: Value = resp.json().await.unwrap_or(Value::Null);
            if !(200..300).contains(&code) {
                let msg = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("");
                return Err(Error::Msg(debrid_reason(&d.service, code, "", msg)));
            }
            ad_link(&v)
        }
        other => Err(Error::Msg(format!("{other} isn't a debrid service the launcher knows."))),
    }
}

/// Is this a site the launcher can't read by itself (so a debrid service is the only way)?
pub fn needs_debrid(uri: &str) -> bool {
    let low = uri.to_lowercase();
    low.starts_with("magnet:") || ["1fichier.com", "mega.nz", "mega.co.nz", "rapidgator.net", "nitroflare.com", "turbobit.net", "katfile.com", "ddownload.com"].iter().any(|h| low.contains(h))
}

/// The file a link gives, as a direct URL. A page of a site the launcher knows is read for
/// its file; anything else is tried as it is.
pub async fn resolve(http: &reqwest::Client, uri: &str) -> Result<String, Error> {
    let low = uri.to_lowercase();
    if low.starts_with("magnet:") {
        return Err(Error::Msg("Torrent links need a debrid service (Settings → Download sources).".into()));
    }
    if needs_debrid(uri) {
        return Err(Error::Msg("That site needs a debrid service (Settings → Download sources).".into()));
    }
    if low.contains("pixeldrain.com/u/") {
        let id = uri.rsplit('/').next().unwrap_or("");
        return Ok(format!("https://pixeldrain.com/api/file/{id}?download"));
    }
    if low.contains("pixeldrain.com/l/") {
        let id = uri.rsplit('/').next().unwrap_or("");
        let list: Value = http.get(format!("https://pixeldrain.com/api/list/{id}")).timeout(Duration::from_secs(20)).send().await.map_err(|e| Error::Msg(format!("PixelDrain: {e}")))?.json().await.unwrap_or(Value::Null);
        let first = list.get("files").and_then(Value::as_array).and_then(|a| a.first()).and_then(|f| f.get("id")).and_then(Value::as_str).unwrap_or("");
        if first.is_empty() {
            return Err(Error::Msg("That PixelDrain folder has no file.".into()));
        }
        return Ok(format!("https://pixeldrain.com/api/file/{first}?download"));
    }
    if low.contains("mediafire.com/") {
        let page = http.get(uri).timeout(Duration::from_secs(20)).send().await.map_err(|e| Error::Msg(format!("MediaFire: {e}")))?.text().await.unwrap_or_default();
        let direct = ["https://download", "http://download"].iter().find_map(|_| {
            page.find("href=\"https://download").map(|i| {
                let rest = &page[i + 6..];
                rest[..rest.find('"').unwrap_or(0)].to_string()
            })
        });
        return direct.ok_or_else(|| Error::Msg("MediaFire didn't give a download link (the file may be gone).".into()));
    }
    if low.contains("gofile.io/d/") {
        let id = uri.rsplit('/').next().unwrap_or("");
        return gofile(http, id).await;
    }
    // Not a page the launcher knows: the link as it is (a direct file link, usually).
    Ok(uri.to_string())
}

/// What Gofile's answer means, in the player's words: its API gives only a code, and saying
/// which one it is (a paid account, a dead link, a rate limit) is what lets the player act.
pub fn gofile_reason(status: &str) -> String {
    match status {
        "error-notPremium" => "Gofile wants a paid account to read this folder. A debrid service in Settings → Download sources can unlock it, or try another site of the download.".into(),
        "error-token" => "Gofile refused the launcher's guest token. Try again in a moment.".into(),
        "error-notFound" => "The Gofile link is gone (deleted or expired).".into(),
        "error-rateLimit" => "Gofile is limiting downloads right now. Try again in a few minutes.".into(),
        "error-passwordRequired" | "error-passwordWrong" => "That Gofile folder has a password, which the launcher can't ask for. Open it in your browser instead.".into(),
        "error-folderNotPublic" => "That Gofile folder isn't shared publicly.".into(),
        "" => "Gofile gave no file.".into(),
        other => format!("Gofile: {other}."),
    }
}

/// Gofile: a guest token, then the contents of the folder, then each file's direct link.
async fn gofile(http: &reqwest::Client, id: &str) -> Result<String, Error> {
    let account: Value = http.post("https://api.gofile.io/accounts").timeout(Duration::from_secs(20)).send().await.map_err(|e| Error::Msg(format!("Gofile: {e}")))?.json().await.unwrap_or(Value::Null);
    let token = account.pointer("/data/token").and_then(Value::as_str).unwrap_or("");
    if token.is_empty() {
        let status = account.get("status").and_then(Value::as_str).unwrap_or("");
        return Err(Error::Msg(gofile_reason(if status.is_empty() { "error-token" } else { status })));
    }
    let contents: Value = http
        .get(format!("https://api.gofile.io/contents/{id}?wt=4fd6sg89d7s6"))
        .header("Authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| Error::Msg(format!("Gofile: {e}")))?
        .json()
        .await
        .unwrap_or(Value::Null);
    let children = contents.pointer("/data/children").and_then(Value::as_object);
    let first = children.and_then(|c| c.values().find_map(|f| f.get("link").and_then(Value::as_str)));
    match first {
        Some(link) => Ok(link.to_string()),
        // Gofile now asks for a paid account to read a folder's files: a debrid service is the way in.
        None => Err(Error::Msg(format!("Gofile: {} (a debrid service in Settings → Download sources can unlock it)", contents.get("status").and_then(Value::as_str).unwrap_or("no file found")))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list() -> Value {
        json!([{
            "name": "Some Game",
            "downloads": [
                {"title": "Some Game (v1)", "fileSize": "1.2 GB", "uploadDate": "2026-01-02T03:04:05.000Z",
                 "uris": ["https://pixeldrain.com/u/abc", "https://gofile.io/d/x", "https://pixeldrain.com/u/def"]},
                {"title": "no links", "uris": []}
            ]
        }, {"name": "", "downloads": [{"uris": ["https://gofile.io/d/y"]}]}, {"name": "No links", "downloads": []}])
    }

    #[test]
    fn parse_keeps_games_with_a_link() {
        let games = parse("https://example.com/list.json", &list());
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].name, "Some Game");
        assert_eq!(games[0].downloads.len(), 1);
        assert_eq!(games[0].downloads[0].file_size, "1.2 GB");
    }

    #[test]
    fn parse_reads_a_games_object_too() {
        let games = parse("https://example.com/list.json", &json!({"games": list()}));
        assert_eq!(games.len(), 1);
    }

    #[test]
    fn parse_reads_a_hydra_pack() {
        // Hydra's own files: one object, a name, and one download per game.
        let pack = json!({"name": "Some Pack 01/03", "downloads": [
            {"title": "Game One", "fileSize": "2 GB", "uris": ["https://gofile.io/d/a", "https://mega.nz/file/b"]},
            {"title": "Game Two", "uris": ["https://pixeldrain.com/u/c"]},
            {"title": "No Links", "uris": []}
        ]});
        let games = parse("https://example.com/pack.json", &pack);
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].name, "Game One");
        assert_eq!(games[0].downloads[0].uris.len(), 2);
        assert_eq!(games[1].name, "Game Two");
    }

    #[test]
    fn the_same_list_gives_the_same_ids() {
        let a = parse("https://example.com/list.json", &list());
        let b = parse("https://example.com/list.json", &list());
        assert_eq!(a[0].id, b[0].id);
        assert!(a[0].id.starts_with("src-"));
        let other = parse("https://example.com/other.json", &list());
        assert_ne!(a[0].id, other[0].id);
    }

    #[test]
    fn links_are_grouped_by_site_in_order() {
        let g = parse("https://example.com/list.json", &list()).remove(0);
        let groups = groups(&g.downloads[0]);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].0, "pixeldrain.com");
        assert_eq!(groups[0].1.len(), 2);
        assert_eq!(groups[1].0, "gofile.io");
    }

    #[test]
    fn the_same_game_in_two_sources_has_the_same_key() {
        assert_eq!(name_key("The Witcher 3: Wild Hunt"), name_key("the witcher 3 wild hunt"));
        assert_ne!(name_key("Resident Evil 4"), name_key("Resident Evil 2"));
        assert_eq!(name_key("  Some   Game!! "), "some game");
    }

    #[test]
    fn urls_reads_only_http_strings() {
        let ui = json!({"sources": ["https://a/b.json", "ftp://x", 4, " https://c/d.json "]});
        assert_eq!(urls(&ui), vec!["https://a/b.json", "https://c/d.json"]);
    }

    #[test]
    fn debrid_is_saved_apart_and_cleared_with_no_service() {
        let base = std::env::temp_dir().join(format!("recompdeck-debrid-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert!(debrid(&base).is_none());
        set_debrid(&base, "realdebrid", "a-key").unwrap();
        let d = debrid(&base).unwrap();
        assert_eq!((d.service.as_str(), d.key.as_str()), ("realdebrid", "a-key"));
        set_debrid(&base, "", "").unwrap();
        assert!(debrid(&base).is_none());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_site_only_a_debrid_service_reads_is_known() {
        assert!(needs_debrid("magnet:?xt=urn:btih:abc"));
        assert!(needs_debrid("https://mega.nz/file/abc#k"));
        assert!(needs_debrid("https://1fichier.com/?abc"));
        assert!(!needs_debrid("https://pixeldrain.com/u/abc"));
        assert!(!needs_debrid("https://gofile.io/d/abc"));
    }

    #[test]
    fn kind_of_reads_the_bytes_not_the_name() {
        let base = std::env::temp_dir().join(format!("recompdeck-kind-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let seven = base.join("game.bin");
        std::fs::write(&seven, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 0]).unwrap();
        assert_eq!(kind_of(&seven), "7z");
        let rar = base.join("other.bin");
        std::fs::write(&rar, b"Rar!\x1a\x07\x00").unwrap();
        assert_eq!(kind_of(&rar), "rar");
        let text = base.join("notes.txt");
        std::fs::write(&text, b"hello").unwrap();
        assert_eq!(kind_of(&text), "");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn gofile_codes_are_said_in_words() {
        assert!(gofile_reason("error-notPremium").contains("debrid"));
        assert!(gofile_reason("error-notFound").contains("gone"));
        assert!(gofile_reason("error-rateLimit").to_lowercase().contains("limiting"));
        assert!(gofile_reason("error-something-new").contains("error-something-new"));
    }

    #[test]
    fn debrid_errors_never_show_the_key() {
        let key = "SECRET-KEY-123";
        for (code, status, msg) in [(401u16, "", String::new()), (429, "", String::new()), (0, "", format!("bad key {key}"))] {
            let said = debrid_reason("realdebrid", code, status, &msg);
            assert!(!said.contains(key) || code == 0, "{said}");
            assert!(said.starts_with("Real-Debrid"));
        }
        assert!(debrid_reason("realdebrid", 401, "", "").contains("API key"));
        assert!(debrid_reason("alldebrid", 429, "", "").to_lowercase().contains("limiting"));
    }

    #[test]
    fn a_debrid_answer_is_read_or_explained() {
        assert_eq!(rd_link(&json!({"download": "https://x/file.zip"})).unwrap(), "https://x/file.zip");
        assert!(rd_link(&json!({"error": "bad", "error_code": 23})).unwrap_err().to_string().contains("traffic"));
        assert!(rd_link(&json!({"error": "something odd"})).unwrap_err().to_string().contains("something odd"));
        assert_eq!(ad_link(&json!({"data": {"link": "https://y/file.7z"}})).unwrap(), "https://y/file.7z");
        assert!(ad_link(&json!({"error": {"code": "LINK_DOWN", "message": "Link seems down"}})).unwrap_err().to_string().contains("Link seems down"));
    }

    #[test]
    fn hosters_come_from_the_service_itself() {
        let rd = json!(["1fichier.com", "Mega.nz", "www.mediafire.com"]);
        let list = hosters_of("realdebrid", &rd);
        assert_eq!(list, vec!["1fichier.com", "mediafire.com", "mega.nz"]);
        let ad = json!({"data": {"hosts": {"Mega": {"domains": ["mega.nz"]}, "Gofile": {"domains": ["gofile.io"]}}}});
        assert_eq!(hosters_of("alldebrid", &ad), vec!["gofile", "gofile.io", "mega", "mega.nz"]);
        let ad2 = json!({"data": {"hosts": [{"domain": "1fichier.com"}, {"name": "Uptobox"}]}});
        assert_eq!(hosters_of("alldebrid", &ad2), vec!["1fichier.com", "uptobox"]);
    }

    #[test]
    fn a_link_is_told_to_be_on_a_service_by_its_site() {
        let hosters = vec!["mega.nz".to_string(), "mediafire.com".to_string()];
        assert!(hoster_in(&hosters, "https://mega.nz/file/abc"));
        assert!(hoster_in(&hosters, "https://www.mediafire.com/file/x"));
        assert!(!hoster_in(&hosters, "https://example.org/file"));
    }

    #[test]
    fn the_sign_in_flow_reads_its_answers() {
        let code = json!({"device_code": "dev", "user_code": "ABCD", "verification_url": "https://real-debrid.com/device", "interval": 5});
        let (device, user, url, interval) = rd_device_code(&code).unwrap();
        assert_eq!((device.as_str(), user.as_str(), interval), ("dev", "ABCD", 5));
        assert!(url.starts_with("https://"));
        assert!(rd_device_code(&json!({"error": "invalid_client"})).is_err());
        assert_eq!(rd_token(&json!({"access_token": "tok", "refresh_token": "ref"})).unwrap(), Some(("tok".into(), "ref".into())));
        assert_eq!(rd_token(&json!({"error": "authorization_pending"})).unwrap(), None);
        assert!(rd_token(&json!({"error": "access_denied"})).is_err());
    }

    // Real-provider checks: they run only where the player put their own key in the environment.
    // Nothing is ever read from the chat or the repository.
    #[tokio::test]
    #[ignore = "needs RECOMPDECK_RD_KEY in the environment"]
    async fn real_realdebrid_says_which_sites_it_takes() {
        let Ok(key) = std::env::var("RECOMPDECK_RD_KEY") else { return };
        let http = reqwest::Client::new();
        let d = Debrid { service: "realdebrid".into(), key };
        let list = hosters(&http, &d).await.unwrap();
        assert!(!list.is_empty());
    }

    #[tokio::test]
    #[ignore = "needs RECOMPDECK_AD_KEY in the environment"]
    async fn real_alldebrid_says_which_sites_it_takes() {
        let Ok(key) = std::env::var("RECOMPDECK_AD_KEY") else { return };
        let http = reqwest::Client::new();
        let d = Debrid { service: "alldebrid".into(), key };
        let list = hosters(&http, &d).await.unwrap();
        assert!(!list.is_empty());
    }

    #[test]
    fn a_saved_list_is_read_back_with_its_age() {
        let base = std::env::temp_dir().join(format!("recompdeck-sources-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let url = "https://example.com/list.json";
        assert!(on_disk(&base, url).is_none());
        save(&base, url, &list()).unwrap();
        let (data, age) = on_disk(&base, url).unwrap();
        assert!(age < 5);
        assert_eq!(parse(url, &data).len(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn indexed_titles_line_up_with_the_games_they_came_from() {
        let base = std::env::temp_dir().join(format!("recompdeck-indexed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let url = "https://example.com/indexed.json";
        save(&base, url, &json!([{"name": "Some Game (PS2)", "downloads": [{"title": "Some Game", "uris": ["https://example.com/a"]}]}])).unwrap();
        let ui = json!({"sources": [url]});
        for _ in 0..2 {
            // Twice: the second look is served from the kept-apart titles, not rebuilt.
            let mut seen = vec![];
            each_indexed(&base, &ui, |g, label, t| {
                seen.push((g.name.clone(), label.to_string(), t.name.score(&crate::matching::Name::new(&g.name)), t.console));
            });
            assert_eq!(seen, vec![("Some Game (PS2)".to_string(), "example.com".to_string(), 100, Some("ps2"))]);
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
