//! Source discovery registries: directories that list download sources, which the player
//! browses and then adds through the usual source road (`source_add`). A registry is only
//! an index of source links — nothing in it is a game list itself, and browsing one never
//! adds anything.
//!
//! No registry is supplied by the launcher: Discovery opens empty, and a registry
//! appears here only when the player adds its own link, turned on by that gesture.
//! Those choices live with the player's other settings (`ui.registries`), in the app's
//! data folder — never in the project. The catalogue behind a registry stays the
//! directory's own community list; its statuses are passed through exactly as listed.

use crate::Error;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PAGE_LIMIT: u64 = 100;
const MAX_PAGES: u64 = 20;
const CACHE_SECS: u64 = 60 * 60;
/// How long one registry may take in a search across all of them, before it is
/// reported as not answering and the rest still show: a slow directory must not
/// hold the whole answer hostage.
const SEARCH_TIMEOUT_SECS: u64 = 20;

fn url_error() -> Error {
    Error::Msg("That isn't a registry link the launcher can use.".into())
}

fn shape_error() -> Error {
    Error::Msg("That registry answered in a shape the launcher doesn't read.".into())
}

/// One configured registry, as the player keeps it in `ui.registries`.
#[derive(Debug, Clone, PartialEq)]
pub struct Registry {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub url: String,
    pub enabled: bool,
}

impl Registry {
    /// What Settings shows, and the shape a saved registry is kept in: the player's
    /// own entries (an older build's saved fields are read back the same way).
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "kind": self.kind,
            "url": self.url,
            "enabled": self.enabled,
        })
    }
}

/// A stable short id for a registry added by URL, so re-adding the same link finds the
/// same entry instead of making a second one.
fn registry_id(url: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("reg-{h:016x}")
}

/// A registry link as it may be kept: a plain https address, no credentials, no fragment.
/// Anything else (http, a pasted name, credentials in the link) is refused whole.
pub fn validate_registry_url(raw: &str) -> Result<String, Error> {
    let text = raw.trim();
    if text.is_empty() || text.len() > 2048 || text.chars().any(|c| c.is_whitespace() || c == '\\') {
        return Err(url_error());
    }
    let u = reqwest::Url::parse(text).map_err(|_| url_error())?;
    if u.scheme() != "https" || u.host_str().is_none() || !u.username().is_empty() || u.password().is_some() || u.fragment().is_some() {
        return Err(url_error());
    }
    Ok(text.to_string())
}

/// The registries the player actually saved (`ui.registries`): hand-edited or broken
/// entries are skipped instead of losing the rest, and a missing `enabled` reads as off
/// — a registry is fetched only after an explicit turn-on.
pub fn stored(ui: &Value) -> Vec<Registry> {
    let mut out: Vec<Registry> = vec![];
    let Some(list) = ui.get("registries").and_then(Value::as_array) else { return out };
    for item in list {
        let (Some(id), Some(raw_url)) = (item.get("id").and_then(Value::as_str), item.get("url").and_then(Value::as_str)) else { continue };
        let Ok(url) = validate_registry_url(raw_url) else { continue };
        if id.trim().is_empty() || out.iter().any(|r: &Registry| r.id == id || normalize_url(&r.url) == normalize_url(&url)) {
            continue;
        }
        let name = item.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| crate::sources::label(&url));
        let kind = item.get("kind").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| "custom".to_string());
        let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        out.push(Registry { id: id.to_string(), name, kind, url, enabled });
    }
    out
}

/// Every registry Settings shows: exactly the saved ones (`ui.registries`, validated
/// by `stored`). Nothing is proposed on top of them, so a player who has added
/// nothing sees an empty list. A registry saved by an older build — the former
/// proposed default included — is simply one of the saved ones here and stays
/// listed exactly as saved; only the proposal is gone.
pub fn listed(ui: &Value) -> Vec<Registry> {
    stored(ui)
}

/// Put the registries the core has saved into a settings copy that is about to
/// replace them: registries change only through their own commands, so a window
/// holding an older copy must not erase them by saving something else (the same
/// reason the proxy and save folder are kept in `save_settings`). The legacy
/// `registry_default_removed` flag is no longer read or written, so it needs no
/// keeping; the saved `registries` themselves — former default entry included —
/// are what must survive.
pub fn keep_in(ui: &mut Value, saved_ui: &Value) {
    if !ui.is_object() {
        return;
    }
    for key in ["registries"] {
        match saved_ui.get(key) {
            Some(v) => ui[key] = v.clone(),
            None => {
                if let Some(map) = ui.as_object_mut() {
                    map.remove(key);
                }
            }
        }
    }
}

pub fn not_found() -> Error {
    Error::Msg("That registry isn't in your list.".into())
}

pub fn find<'a>(list: &'a [Registry], id: &str) -> Option<&'a Registry> {
    list.iter().find(|r| r.id == id)
}

/// Add (or turn on) the registry at `url`. Re-adding a link already listed turns that
/// entry on instead of making a copy — adding it was the player's explicit gesture.
/// Every link is added the same way, as a custom registry with a stable id from the
/// link; an entry saved by an older build for the same link is found by its
/// normalized link and turned on as it stands, id and name included. The second
/// element is the caller's legacy dismissed-flag slot: no registry is proposed any
/// more, so no change settles it and it is always `None`.
pub fn add_to(mut list: Vec<Registry>, raw_url: &str) -> Result<(Vec<Registry>, Option<bool>), Error> {
    let url = validate_registry_url(raw_url)?;
    let key = normalize_url(&url);
    if let Some(r) = list.iter_mut().find(|r| normalize_url(&r.url) == key) {
        r.enabled = true;
        return Ok((list, None));
    }
    let entry = Registry { id: registry_id(&url), name: crate::sources::label(&url), kind: "custom".to_string(), url, enabled: true };
    list.push(entry);
    Ok((list, None))
}

/// Turn one registry on or off (still only ever fetched when the player browses it).
/// The second element is the caller's legacy dismissed-flag slot, always `None`:
/// no registry is proposed any more, so nothing settles it.
pub fn set_enabled_in(mut list: Vec<Registry>, id: &str, enabled: bool) -> Result<(Vec<Registry>, Option<bool>), Error> {
    let Some(r) = list.iter_mut().find(|r| r.id == id) else { return Err(not_found()) };
    r.enabled = enabled;
    Ok((list, None))
}

/// Remove one registry. The second element is the caller's legacy dismissed-flag
/// slot, always `None`: no registry is proposed any more, so nothing settles it.
pub fn remove_from(mut list: Vec<Registry>, id: &str) -> Result<(Vec<Registry>, Option<bool>), Error> {
    if find(&list, id).is_none() {
        return Err(not_found());
    }
    list.retain(|r| r.id != id);
    Ok((list, None))
}

/// One source a registry lists, as browsing shows it. Statuses go through exactly as
/// the directory lists them; nothing here ranks or endorses them.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub name: String,
    pub url: String,
    pub description: Option<String>,
    pub games_count: Option<u64>,
    pub status: Vec<String>,
}

/// One page of a registry's answer: its entries, and the directory's page count when
/// it gave one (a plain list has none — it is the whole answer in one page).
#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    pub entries: Vec<Entry>,
    pub total_pages: Option<u64>,
}

/// Whether a directory entry's link is a source list the launcher may offer: a plain
/// https `.json` address. Http, other files, credentials and fragments are left out —
/// the import itself then re-checks the link the same way a typed one is checked.
pub fn valid_source_url(raw: &str) -> bool {
    let text = raw.trim();
    if text.is_empty() || text.chars().any(|c| c.is_whitespace() || c == '\\') {
        return false;
    }
    let Ok(u) = reqwest::Url::parse(text) else { return false };
    u.scheme() == "https"
        && u.host_str().is_some()
        && u.username().is_empty()
        && u.password().is_none()
        && u.fragment().is_none()
        && u.path().to_lowercase().ends_with(".json")
}

fn entry_of(item: &Value) -> Option<Entry> {
    let name = [item.get("title"), item.get("name")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|s| !s.is_empty())?
        .to_string();
    let url = item.get("url").and_then(Value::as_str)?.trim().to_string();
    if !valid_source_url(&url) {
        return None;
    }
    let description = item.get("description").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let games_count = item.get("gamesCount").and_then(|v| v.as_u64().or_else(|| v.as_i64().filter(|n| *n >= 0).map(|n| n as u64)));
    let status = match item.get("status") {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).filter(|s| !s.is_empty()).collect(),
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.clone()],
        _ => vec![],
    };
    Some(Entry { name, url, description, games_count, status })
}

fn entries_of(list: &[Value]) -> Vec<Entry> {
    list.iter().filter_map(entry_of).collect()
}

/// One registry answer, in either shape it comes in: a directory page
/// (`{"sources": [...], "totalPages": n}`) or a plain list (`[{...}]`). Any other
/// shape is refused whole rather than half-read.
pub fn parse_page(data: &Value) -> Result<Page, Error> {
    if let Some(list) = data.get("sources").and_then(Value::as_array) {
        let total_pages = data.get("totalPages").and_then(Value::as_u64);
        return Ok(Page { entries: entries_of(list), total_pages });
    }
    if let Some(list) = data.as_array() {
        return Ok(Page { entries: entries_of(list), total_pages: None });
    }
    Err(shape_error())
}

/// The pages one browse will ask for: the directory's own count when it gave one,
/// always at least the first page and never more than the bound — a registry that
/// claims a thousand pages is read for twenty.
pub fn page_plan(total_pages: Option<u64>) -> Vec<u64> {
    let last = total_pages.unwrap_or(1).clamp(1, MAX_PAGES);
    (1..=last).collect()
}

/// The address of one page of a registry: its own parameters kept, `page`/`limit`/`q`
/// set for this ask (the player's search word, when there is one).
pub fn page_url(base: &str, page: u64, query: &str) -> Result<String, Error> {
    let mut u = reqwest::Url::parse(base).map_err(|_| url_error())?;
    let mut pairs: Vec<(String, String)> = u
        .query_pairs()
        .filter(|(k, _)| k != "page" && k != "limit" && k != "q")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    pairs.push(("page".to_string(), page.to_string()));
    pairs.push(("limit".to_string(), PAGE_LIMIT.to_string()));
    let q = query.trim();
    if !q.is_empty() {
        pairs.push(("q".to_string(), q.to_string()));
    }
    u.set_query(None);
    u.query_pairs_mut().extend_pairs(pairs);
    Ok(u.to_string())
}

/// The same address the way comparisons see it: scheme and host folded, the default
/// port and a trailing slash gone — so a source added by hand and the same source a
/// directory lists are recognised as one.
pub fn normalize_url(raw: &str) -> String {
    let text = raw.trim();
    let Ok(u) = reqwest::Url::parse(text) else { return text.to_string() };
    let scheme = u.scheme().to_lowercase();
    let host = u.host_str().unwrap_or("").to_lowercase();
    let port = match u.port() {
        Some(p) if !((scheme == "https" && p == 443) || (scheme == "http" && p == 80)) => format!(":{p}"),
        _ => String::new(),
    };
    let mut path = u.path().to_string();
    if path.len() > 1 {
        path = path.trim_end_matches('/').to_string();
    }
    let query = u.query().filter(|q| !q.is_empty()).map_or_else(String::new, |q| format!("?{q}"));
    format!("{scheme}://{host}{port}{path}{query}")
}

/// Whether `url` is already one of the player's sources (compared normalized, see
/// `normalize_url`): the one answer both the browse list and the Add button use.
pub fn has_source(url: &str, existing: &[String]) -> bool {
    let key = normalize_url(url);
    existing.iter().any(|u| normalize_url(u) == key)
}

fn entry_json(e: &Entry, existing: &[String]) -> Value {
    json!({
        "name": e.name,
        "url": e.url,
        "description": e.description,
        "gamesCount": e.games_count,
        "status": e.status,
        "alreadyAdded": has_source(&e.url, existing),
    })
}

/// Entries with a repeated link kept once (first listing wins): a registry that
/// ignores the page it was asked for would otherwise repeat its first page twenty
/// times into one long list.
fn dedupe(entries: Vec<Entry>) -> Vec<Entry> {
    let mut seen: Vec<String> = vec![];
    let mut out: Vec<Entry> = vec![];
    for e in entries {
        let key = normalize_url(&e.url);
        if !seen.contains(&key) {
            seen.push(key);
            out.push(e);
        }
    }
    out
}

type Cache = HashMap<String, (Instant, Vec<Entry>)>;
static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

fn cache_key(url: &str, query: &str) -> String {
    format!("{}\n{}", normalize_url(url), query.trim().to_lowercase())
}

fn cached(key: &str) -> Option<Vec<Entry>> {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    match map.get(key) {
        Some((at, entries)) if at.elapsed() < Duration::from_secs(CACHE_SECS) => Some(entries.clone()),
        _ => None,
    }
}

fn store_cached(key: String, entries: &[Entry]) {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    guard.get_or_insert_with(HashMap::new).insert(key, (Instant::now(), entries.to_vec()));
}

async fn fetch_page(http: &reqwest::Client, base: &str, query: &str, page: u64) -> Result<Page, Error> {
    let url = page_url(base, page, query)?;
    let ua = format!("RecompDeck/{} (source discovery)", env!("CARGO_PKG_VERSION"));
    let resp = http
        .get(&url)
        .header(reqwest::header::USER_AGENT, ua)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| Error::Msg(format!("Couldn't reach the registry: {e}")))?;
    if !resp.status().is_success() {
        return Err(Error::Msg(format!("The registry answered {}.", resp.status().as_u16())));
    }
    let data: Value = resp.json().await.map_err(|_| shape_error())?;
    parse_page(&data)
}

/// One registry's entries for a search word: its pages (bounded, `page_plan`),
/// twenty-at-a-time shape checks (`parse_page`), for one hour kept in memory per
/// registry and search word. A registry that is off is never fetched.
async fn browse_entries(http: &reqwest::Client, reg: &Registry, query: &str) -> Result<Vec<Entry>, Error> {
    if !reg.enabled {
        return Err(Error::Msg("That registry is off. Turn it on to browse it.".into()));
    }
    let key = cache_key(&reg.url, query);
    let entries = match cached(&key) {
        Some(hit) => hit,
        None => {
            let first = fetch_page(http, &reg.url, query, 1).await?;
            let mut all = first.entries;
            for page in page_plan(first.total_pages).into_iter().skip(1) {
                all.extend(fetch_page(http, &reg.url, query, page).await?.entries);
            }
            let all = dedupe(all);
            store_cached(key, &all);
            all
        }
    };
    Ok(entries)
}

/// Browse one registry: its sources with the directory's own statuses, each already
/// marked when the player has it. `alreadyAdded` is worked out at the end, against
/// the sources the player has now, so a cached page still answers truly.
pub async fn browse(http: &reqwest::Client, reg: &Registry, query: &str, existing: &[String]) -> Result<Vec<Value>, Error> {
    Ok(browse_entries(http, reg, query).await?.iter().map(|e| entry_json(e, existing)).collect())
}

/// Merge what several registries answered into the one list a search across all of
/// them shows, plus one line per registry that was asked. The same source listed by
/// more than one registry (by its normalized link, `normalize_url`) appears once —
/// the first listing wins its name, description, count and statuses — carrying every
/// registry that listed it (`registries`, with the first one's name also as
/// `registry`), and marked already added against the player's sources now. A
/// registry that failed contributes its line and no entries, so one refusal loses
/// nothing the others answered. Pure: callers bring the answers, this only joins them.
pub fn merge_search_results(per_registry: &[(Registry, Result<Vec<Entry>, String>)], existing: &[String]) -> Value {
    let mut registries: Vec<Value> = vec![];
    let mut merged: Vec<Value> = vec![];
    let mut keys: Vec<String> = vec![];
    for (reg, result) in per_registry {
        match result {
            Ok(entries) => {
                registries.push(json!({"id": reg.id, "name": reg.name, "ok": true, "error": null, "count": entries.len()}));
                for e in entries {
                    let key = normalize_url(&e.url);
                    match keys.iter().position(|k| k == &key) {
                        Some(i) => {
                            let names = merged[i].get_mut("registries").and_then(Value::as_array_mut);
                            if let Some(names) = names {
                                if !names.iter().any(|n| n.as_str() == Some(reg.name.as_str())) {
                                    names.push(json!(reg.name));
                                }
                            }
                        }
                        None => {
                            keys.push(key);
                            let mut v = entry_json(e, existing);
                            v["registries"] = json!([reg.name]);
                            v["registry"] = json!(reg.name);
                            merged.push(v);
                        }
                    }
                }
            }
            Err(err) => registries.push(json!({"id": reg.id, "name": reg.name, "ok": false, "error": err, "count": 0})),
        }
    }
    json!({"entries": merged, "registries": registries})
}

/// Search every enabled registry at once for the player's search word: all of them
/// asked together, each within `SEARCH_TIMEOUT_SECS`, so one slow or broken
/// registry is reported in its own line and never blocks or blanks the others.
/// A registry that is off is left out entirely — never fetched, as in `browse` —
/// and with none on the answer is simply empty.
pub async fn search_all(http: &reqwest::Client, registries: &[Registry], query: &str, existing: &[String]) -> Value {
    let enabled: Vec<Registry> = registries.iter().filter(|r| r.enabled).cloned().collect();
    if enabled.is_empty() {
        return merge_search_results(&[], existing);
    }
    let asked = enabled.iter().map(|reg| async move {
        let out = tokio::time::timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS), browse_entries(http, reg, query)).await;
        let result = match out {
            Ok(Ok(entries)) => Ok(entries),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("That registry didn't answer in time.".to_string()),
        };
        (reg.clone(), result)
    });
    let per_registry = futures_util::future::join_all(asked).await;
    merge_search_results(&per_registry, existing)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory_page() -> Value {
        json!({
            "sources": [
                {"id": 7, "title": "Alpha Sources", "description": "A fictional list.", "url": "https://example.com/alpha.json", "gamesCount": 42, "status": ["Trusted", "Safe For Use"]},
                {"name": "Beta Sources", "description": null, "url": "https://example.org/beta.JSON", "status": ["Use At Your Own Risk"]}
            ],
            "total": 65, "page": 1, "limit": 100, "totalPages": 3
        })
    }

    #[test]
    fn a_directory_page_parses_with_its_statuses_as_listed() {
        let page = parse_page(&directory_page()).unwrap();
        assert_eq!(page.total_pages, Some(3));
        assert_eq!(page.entries.len(), 2);
        let a = &page.entries[0];
        assert_eq!(a.name, "Alpha Sources");
        assert_eq!(a.url, "https://example.com/alpha.json");
        assert_eq!(a.description.as_deref(), Some("A fictional list."));
        assert_eq!(a.games_count, Some(42));
        assert_eq!(a.status, vec!["Trusted", "Safe For Use"]);
        let b = &page.entries[1];
        assert_eq!(b.name, "Beta Sources");
        assert_eq!(b.description, None);
        assert_eq!(b.games_count, None);
        assert_eq!(b.status, vec!["Use At Your Own Risk"]);
    }

    #[test]
    fn a_plain_list_parses_by_title_or_name() {
        let page = parse_page(&json!([
            {"title": "One", "url": "https://a.example/one.json"},
            {"name": "Two", "url": "https://b.example/two.json", "gamesCount": 5, "status": "Trusted"},
            {"url": "https://c.example/three.json"},
            {"name": "No link", "url": "https://d.example/four.txt"}
        ]))
        .unwrap();
        assert_eq!(page.total_pages, None);
        assert_eq!(page.entries.len(), 2);
        assert_eq!(page.entries[0].name, "One");
        assert_eq!(page.entries[1].name, "Two");
        assert_eq!(page.entries[1].games_count, Some(5));
        assert_eq!(page.entries[1].status, vec!["Trusted"]);
    }

    #[test]
    fn only_https_json_links_without_credentials_are_offered() {
        assert!(valid_source_url("https://example.com/list.json"));
        assert!(valid_source_url("https://example.com/list.JSON?x=1"));
        assert!(!valid_source_url("http://example.com/list.json"));
        assert!(!valid_source_url("https://example.com/list.txt"));
        assert!(!valid_source_url("https://user:pass@example.com/list.json"));
        assert!(!valid_source_url("https://example.com/list.json#part"));
        assert!(!valid_source_url("not a link"));
    }

    #[test]
    fn a_registry_shape_the_launcher_doesnt_read_is_refused() {
        for data in [json!({}), json!({"sources": "x"}), json!(42), json!("x"), json!({"items": []})] {
            assert!(parse_page(&data).is_err(), "{data}");
        }
        let empty = parse_page(&json!({"sources": [], "totalPages": 1})).unwrap();
        assert!(empty.entries.is_empty());
    }

    #[test]
    fn pagination_never_passes_its_bound() {
        assert_eq!(page_plan(Some(3)), vec![1, 2, 3]);
        assert_eq!(page_plan(None), vec![1]);
        assert_eq!(page_plan(Some(0)), vec![1]);
        let many = page_plan(Some(999));
        assert_eq!(many.len(), 20);
        assert_eq!(*many.last().unwrap(), 20);
    }

    #[test]
    fn a_page_url_sets_page_limit_and_search_and_keeps_the_rest() {
        let url = page_url("https://example.com/api?page=9&keep=1", 2, " alpha q ").unwrap();
        let u = reqwest::Url::parse(&url).unwrap();
        let pairs: HashMap<String, String> = u.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        assert_eq!(pairs.get("page").unwrap(), "2");
        assert_eq!(pairs.get("limit").unwrap(), "100");
        assert_eq!(pairs.get("q").unwrap(), "alpha q");
        assert_eq!(pairs.get("keep").unwrap(), "1");
        let bare = page_url("https://example.com/list.json", 1, "").unwrap();
        assert!(!bare.contains("q="), "{bare}");
    }

    #[test]
    fn an_added_source_is_found_by_its_normalized_link() {
        let have = vec!["https://Example.COM:443/list.json/".to_string()];
        assert!(has_source("https://example.com/list.json", &have));
        assert!(!has_source("https://example.com/other.json", &have));
        assert!(!has_source("http://example.com/list.json", &have));
    }

    #[test]
    fn a_registry_link_must_be_plain_https() {
        assert_eq!(validate_registry_url(" https://example.com/api ").unwrap(), "https://example.com/api");
        for bad in ["", "http://example.com/api", "https://user@example.com/api", "https://example.com/api#f", "https://example.com/a b", "example.com/api"] {
            assert!(validate_registry_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn listed_is_empty_when_no_registry_is_stored() {
        assert!(listed(&json!({})).is_empty());
        assert!(listed(&json!({"registries": []})).is_empty());
    }

    #[test]
    fn a_stored_registry_is_listed_exactly_as_saved() {
        // The first entry is as the former proposed default saved it (id, name and
        // kind included): it stays listed as it stands, only the proposal is gone.
        let ui = json!({"registries": [
            {"id": "hydra-library", "name": "Hydra Library (community)", "kind": "directory", "url": "https://api.hydralibrary.com/sources", "enabled": false},
            {"id": "mine", "name": "Mine", "kind": "custom", "url": "https://example.com/api", "enabled": true}
        ]});
        let list = listed(&ui);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "hydra-library");
        assert_eq!(list[0].name, "Hydra Library (community)");
        assert_eq!(list[0].kind, "directory");
        assert_eq!(list[0].url, "https://api.hydralibrary.com/sources");
        assert!(!list[0].enabled);
        assert!(list[1].enabled);
    }

    #[test]
    fn adding_the_former_default_link_by_hand_makes_a_custom_registry() {
        // Pasting that link is the player's own act: it gets no special treatment,
        // just the custom entry (stable id from the link) any other link gets.
        let (one, dismissed) = add_to(vec![], "https://api.hydralibrary.com/sources").unwrap();
        assert_eq!(dismissed, None);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].kind, "custom");
        assert!(one[0].enabled);
        assert_ne!(one[0].id, "hydra-library");
        assert!(one[0].id.starts_with("reg-"), "{}", one[0].id);
        let (two, _) = add_to(one.clone(), "https://api.hydralibrary.com/sources").unwrap();
        assert_eq!(two.len(), 1);
        assert_eq!(two[0].id, one[0].id);
    }

    #[test]
    fn a_registry_serializes_as_a_plain_saved_entry() {
        let one = Registry { id: "mine".to_string(), name: "Mine".to_string(), kind: "custom".to_string(), url: "https://example.com/api".to_string(), enabled: true };
        assert_eq!(one.to_json(), json!({"id": "mine", "name": "Mine", "kind": "custom", "url": "https://example.com/api", "enabled": true}));
    }

    #[test]
    fn turning_a_stored_registry_on_and_off_changes_only_its_state() {
        let saved = Registry { id: "hydra-library".to_string(), name: "Hydra Library (community)".to_string(), kind: "directory".to_string(), url: "https://api.hydralibrary.com/sources".to_string(), enabled: false };
        let (on, dismissed) = set_enabled_in(vec![saved.clone()], "hydra-library", true).unwrap();
        assert!(on[0].enabled);
        assert_eq!(dismissed, None);
        let (off, _) = set_enabled_in(on, "hydra-library", false).unwrap();
        assert!(!off[0].enabled);
        assert!(set_enabled_in(vec![saved], "missing", true).is_err());
    }

    #[test]
    fn removing_a_stored_registry_removes_only_that_one() {
        let ui = json!({"registries": [
            {"id": "hydra-library", "name": "Hydra Library (community)", "kind": "directory", "url": "https://api.hydralibrary.com/sources", "enabled": true},
            {"id": "mine", "name": "Mine", "kind": "custom", "url": "https://example.com/api", "enabled": true}
        ]});
        let (left, dismissed) = remove_from(listed(&ui), "hydra-library").unwrap();
        assert_eq!(dismissed, None);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "mine");
        assert!(remove_from(left, "hydra-library").is_err());
    }

    #[test]
    fn adding_a_registry_dedupes_by_normalized_link_and_turns_it_on() {
        let (one, _) = add_to(vec![], "https://example.com/api").unwrap();
        let (two, _) = add_to(one.clone(), "https://Example.com:443/api/").unwrap();
        assert_eq!(two.len(), 1);
        assert!(two[0].enabled);
        assert_eq!(two[0].id, one[0].id);
        assert!(add_to(vec![], "http://example.com/api").is_err());
    }

    #[test]
    fn stored_registries_skip_broken_entries() {
        let ui = json!({"registries": [
            {"id": "a", "name": "Kept", "kind": "custom", "url": "https://example.com/api", "enabled": true},
            {"id": "b", "url": "http://example.com/api", "enabled": true},
            {"url": "https://example.com/no-id"},
            "junk"
        ]});
        let list = stored(&ui);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Kept");
        assert!(list[0].enabled);
    }

    #[test]
    fn repeated_listings_are_kept_once() {
        let entry = |name: &str| Entry { name: name.to_string(), url: "https://example.com/a.json".to_string(), description: None, games_count: None, status: vec![] };
        let out = dedupe(vec![entry("First"), entry("Again")]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "First");
    }

    #[test]
    fn a_settings_save_keeps_the_registries_the_core_saved() {
        let saved = json!({"registries": [{"id": "a", "url": "https://example.com/api", "enabled": true}]});
        let mut ui = json!({"registries": [], "other": 1});
        keep_in(&mut ui, &saved);
        assert_eq!(ui["registries"], saved["registries"]);
        assert_eq!(ui["other"], 1);
        keep_in(&mut ui, &json!({}));
        assert!(ui.get("registries").is_none());
    }

    #[tokio::test]
    async fn an_off_registry_is_never_fetched() {
        let off = reg("offdir", "Off Directory", false);
        let err = browse(&reqwest::Client::new(), &off, "", &[]).await.unwrap_err();
        assert!(err.to_string().contains("off"), "{err}");
    }

    fn reg(id: &str, name: &str, enabled: bool) -> Registry {
        Registry { id: id.to_string(), name: name.to_string(), kind: "custom".to_string(), url: format!("https://{id}.example/api"), enabled }
    }

    fn entry(name: &str, url: &str) -> Entry {
        Entry { name: name.to_string(), url: url.to_string(), description: None, games_count: None, status: vec![] }
    }

    #[test]
    fn search_merge_dedupes_by_normalized_link_and_keeps_every_provenance() {
        let first = reg("r1", "First Directory", true);
        let second = reg("r2", "Second Directory", true);
        let mut shared = entry("Shared (second listing)", "https://Example.COM:443/list.json/");
        shared.description = Some("The second listing's words.".to_string());
        shared.games_count = Some(99);
        shared.status = vec!["Use At Your Own Risk".to_string()];
        let mut winner = entry("Shared Sources", "https://example.com/list.json");
        winner.description = Some("The first listing's words.".to_string());
        winner.games_count = Some(7);
        winner.status = vec!["Trusted".to_string()];
        let merged = merge_search_results(&[
            (first, Ok(vec![winner, entry("Only First", "https://example.com/only-first.json")])),
            (second, Ok(vec![shared, entry("Only Second", "https://example.com/only-second.json")])),
        ], &[]);
        let entries = merged["entries"].as_array().unwrap();
        // First listing wins its fields; order is the order first seen, registry by registry.
        let names: Vec<&str> = entries.iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Shared Sources", "Only First", "Only Second"]);
        let shared = &entries[0];
        assert_eq!(shared["description"], "The first listing's words.");
        assert_eq!(shared["gamesCount"], 7);
        assert_eq!(shared["status"], json!(["Trusted"]));
        assert_eq!(shared["registries"], json!(["First Directory", "Second Directory"]));
        assert_eq!(shared["registry"], "First Directory");
        assert_eq!(entries[1]["registries"], json!(["First Directory"]));
        assert_eq!(entries[2]["registry"], "Second Directory");
        let registries = merged["registries"].as_array().unwrap();
        assert_eq!(registries.len(), 2);
        assert_eq!(registries[0]["count"], 2);
        assert_eq!(registries[0]["ok"], true);
        assert!(registries[0]["error"].is_null());
        assert_eq!(registries[1]["name"], "Second Directory");
    }

    #[test]
    fn search_merge_marks_what_the_player_already_has() {
        let one = reg("r1", "Only Directory", true);
        let merged = merge_search_results(&[
            (one, Ok(vec![entry("Have It", "https://example.com/have.json"), entry("Want It", "https://example.com/want.json")])),
        ], &["https://Example.com:443/have.json/".to_string()]);
        let entries = merged["entries"].as_array().unwrap();
        assert_eq!(entries[0]["alreadyAdded"], true);
        assert_eq!(entries[1]["alreadyAdded"], false);
    }

    #[test]
    fn search_merge_reports_a_failed_registry_without_losing_the_rest() {
        let down = reg("r1", "Down Directory", true);
        let up = reg("r2", "Up Directory", true);
        let merged = merge_search_results(&[
            (down, Err("The registry answered 403.".to_string())),
            (up, Ok(vec![entry("Still There", "https://example.com/still.json")])),
        ], &[]);
        let registries = merged["registries"].as_array().unwrap();
        assert_eq!(registries[0]["ok"], false);
        assert_eq!(registries[0]["error"], "The registry answered 403.");
        assert_eq!(registries[0]["count"], 0);
        assert_eq!(registries[1]["ok"], true);
        let entries = merged["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], "Still There");
        assert_eq!(entries[0]["registry"], "Up Directory");
    }

    #[tokio::test]
    async fn search_all_with_no_registry_on_answers_empty() {
        let off = [reg("r1", "First Off", false), reg("r2", "Also Off", false)];
        let out = search_all(&reqwest::Client::new(), &off, "anything", &[]).await;
        assert_eq!(out, json!({"entries": [], "registries": []}));
    }
}
