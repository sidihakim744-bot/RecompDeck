//! Recomp Compatibility Database: local records of what runs where. A report says
//! "this recomp release, this game copy, this system: runs / has issues / broken",
//! with enough context (game version, region, controller, ...) to be worth reading.
//!
//! Pure data and files only — no Tauri. One compat.json in the launcher's data
//! folder holds everything; a file that won't parse is set aside as
//! compat.broken.json, never thrown away, so a bad write never loses the reports.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// The local store file, and the name a file that won't parse is set aside under.
const FILE: &str = "compat.json";
const BROKEN_FILE: &str = "compat.broken.json";

/// Bounds `clean` enforces (chars, not bytes).
const GAME_MAX: usize = 200;
const TAG_MAX: usize = 120;
const VERSION_MAX: usize = 120;
const NOTE_MAX: usize = 1000;
/// A report that did not run cleanly has to say why, at least this much.
const NOTE_MIN_WITH_PROBLEM: usize = 15;

/// One test report: what was tested, and how it went.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Report {
    /// Local id, 32 hex chars (see `new_id`); empty until `add` assigns one.
    pub id: String,
    /// The recomp/game id from the launcher.
    pub game: String,
    /// The exact recomp release tag tested.
    pub recomp_tag: String,
    /// The original game/version/region tested.
    pub game_version: String,
    /// "windows" | "linux" | "macos" | "android"
    pub os: String,
    /// "x86_64" | "aarch64" | ...
    pub arch: String,
    /// Proton version, or "" when none.
    pub proton: String,
    /// Tested on a Steam Deck.
    pub deck: bool,
    /// Controller used, or "".
    pub controller: String,
    /// Game region/copy tested (e.g. "PAL", "NTSC-U", "eShop US").
    pub region: String,
    /// Copy verification: "verified" | "metadata" | "manual" | "none"
    pub match_level: String,
    /// The player's original copy was checked by the launcher.
    pub copy_checked: bool,
    /// setup_state reason at test time.
    pub setup_reason: String,
    /// Setup/config summary used.
    pub config: String,
    /// "runs" | "issues" | "broken"
    pub verdict: String,
    /// 0..=1000 chars; at least 15 when the verdict is not "runs".
    pub note: String,
    /// Unix seconds; the caller sets it (0 stays 0).
    pub created: u64,
    /// Launcher version.
    pub launcher: String,
}

/// The whole local store: one file, every report.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Store {
    /// Store format version (1).
    pub v: u32,
    pub reports: Vec<Report>,
}

/// Counted reports for one recomp tag.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct TagSummary {
    pub recomp_tag: String,
    pub total: usize,
    pub runs: usize,
    pub issues: usize,
    pub broken: usize,
}

/// One game's report counts, optionally for a single recomp tag.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub game: String,
    /// The filter applied (None = all tags).
    pub recomp_tag: Option<String>,
    pub total: usize,
    pub runs: usize,
    pub issues: usize,
    pub broken: usize,
    /// Reports whose copy was verified ("verified" match level).
    pub verified_copies: usize,
    /// Sorted by recomp_tag desc (newest first lexicographically).
    pub tags: Vec<TagSummary>,
}

/// What an import did.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Import {
    pub added: usize,
    pub skipped: usize,
    pub failed: usize,
}

/// Trims and bounds a report, and takes the launcher version from the caller.
/// The error is a stable code (the UI translates it with `t()`):
/// "compat-bad-verdict" | "compat-bad-game" | "compat-bad-tag" |
/// "compat-bad-version" | "compat-bad-note".
pub fn clean(mut r: Report, launcher: &str) -> Result<Report, String> {
    r.verdict = r.verdict.trim().to_string();
    if !matches!(r.verdict.as_str(), "runs" | "issues" | "broken") {
        return Err("compat-bad-verdict".to_string());
    }

    r.game = r.game.trim().to_string();
    if r.game.is_empty() || r.game.chars().count() > GAME_MAX {
        return Err("compat-bad-game".to_string());
    }

    r.recomp_tag = r.recomp_tag.trim().to_string();
    if r.recomp_tag.is_empty() || r.recomp_tag.chars().count() > TAG_MAX {
        return Err("compat-bad-tag".to_string());
    }

    r.game_version = r.game_version.trim().to_string();
    if r.game_version.chars().count() > VERSION_MAX {
        return Err("compat-bad-version".to_string());
    }

    r.note = r.note.trim().to_string();
    let note_len = r.note.chars().count();
    if note_len > NOTE_MAX || (r.verdict != "runs" && note_len < NOTE_MIN_WITH_PROBLEM) {
        return Err("compat-bad-note".to_string());
    }

    // Context fields are free text: never rejected, only clipped so one runaway
    // paste can't bloat the store.
    r.os = clip(&r.os, 60);
    r.arch = clip(&r.arch, 60);
    r.proton = clip(&r.proton, 60);
    r.controller = clip(&r.controller, 60);
    r.region = clip(&r.region, 60);
    r.match_level = clip(&r.match_level, 40);
    r.setup_reason = clip(&r.setup_reason, 40);
    r.config = clip(&r.config, 120);
    r.id = r.id.trim().to_string();
    r.launcher = clip(launcher, 200);
    // `created` stays as the caller set it (0 allowed).
    Ok(r)
}

fn clip(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// A local report id: 32 hex chars from an FNV-1a hash of the seed mixed with the
/// current second (no external crates). Same seed in the same second gives the
/// same id; a different second (or seed) gives another.
pub fn new_id(seed: &str) -> String {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut h = fnv1a(seed.as_bytes());
    h = fnv1a(&h.to_le_bytes());
    h ^= stamp;
    h = h.wrapping_mul(0x100000001b3);
    // Two 64-bit hashes, 16 hex chars each: 32 in all.
    let mut out = String::with_capacity(32);
    for _ in 0..2 {
        h = fnv1a(&h.to_le_bytes());
        out.push_str(&format!("{h:016x}"));
    }
    out
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Reads compat.json. Missing file: an empty store. A file that won't parse (or
/// isn't shaped like a store): set aside as compat.broken.json, and an empty
/// store is returned — the player's reports are never silently dropped.
pub fn load(dir: &Path) -> Store {
    let f = dir.join(FILE);
    let Ok(bytes) = std::fs::read(&f) else {
        return empty_store();
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        set_aside(&f);
        return empty_store();
    };
    match store_from(&value) {
        Some(mut s) => {
            if s.v == 0 {
                s.v = 1;
            }
            s
        }
        None => {
            set_aside(&f);
            empty_store()
        }
    }
}

fn empty_store() -> Store {
    Store { v: 1, reports: Vec::new() }
}

fn set_aside(f: &Path) {
    // Keep the bad file next to the good name so nothing is lost.
    let broken = f.with_file_name(BROKEN_FILE);
    let _ = std::fs::rename(f, &broken);
}

/// A store as a parsed JSON value: `{v, reports}`, or — for files written by the
/// export — a bare array of reports. Individual bad rows are skipped, not fatal.
fn store_from(value: &serde_json::Value) -> Option<Store> {
    match value {
        serde_json::Value::Array(items) => Some(Store { v: 1, reports: reports_from(items) }),
        serde_json::Value::Object(obj) => {
            let v = obj.get("v").and_then(serde_json::Value::as_u64).unwrap_or(1) as u32;
            let reports = match obj.get("reports") {
                None | Some(serde_json::Value::Null) => Vec::new(),
                Some(serde_json::Value::Array(items)) => reports_from(items),
                _ => return None,
            };
            Some(Store { v, reports })
        }
        _ => None,
    }
}

fn reports_from(items: &[serde_json::Value]) -> Vec<Report> {
    items.iter().filter_map(|i| serde_json::from_value::<Report>(i.clone()).ok()).collect()
}

/// Writes compat.json atomically: a uniquely named tmp file in the same folder,
/// then renamed over the old one (the same shape as `catalog::save_mine`), so a
/// launcher closed halfway never leaves the file cut short.
pub fn save(dir: &Path, s: &Store) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let f = dir.join(FILE);
    let tmp = f.with_extension(format!(
        "json.{}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut out = s.clone();
    if out.v == 0 {
        out.v = 1;
    }
    let bytes = serde_json::to_vec_pretty(&out).unwrap_or_default();
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &f)
}

/// Cleans a report, rejects a duplicate (same game, same fingerprint), gives it
/// an id when it has none, saves, and returns the new report with the store.
pub fn add(dir: &Path, r: Report, launcher: &str) -> Result<(Report, Store), String> {
    let r = clean(r, launcher)?;
    let mut s = load(dir);
    let fp = fingerprint(&r);
    let dup = s.reports.iter().any(|x| x.game == r.game && fingerprint(x) == fp);
    if dup {
        return Err("compat-duplicate".to_string());
    }
    let mut r = r;
    if r.id.is_empty() {
        r.id = new_id(&format!("{fp}|{}", r.created));
    }
    s.reports.push(r.clone());
    save(dir, &s).map_err(|e| e.to_string())?;
    Ok((r, s))
}

/// Takes one report out and saves. "compat-not-found" when no report of that
/// game carries that id.
pub fn remove(dir: &Path, game: &str, report_id: &str) -> Result<Store, String> {
    let mut s = load(dir);
    let before = s.reports.len();
    s.reports.retain(|r| !(r.game == game && r.id == report_id));
    if s.reports.len() == before {
        return Err("compat-not-found".to_string());
    }
    save(dir, &s).map_err(|e| e.to_string())?;
    Ok(s)
}

/// One game's reports, newest first.
pub fn list(s: &Store, game: &str) -> Vec<Report> {
    let mut out: Vec<Report> = s.reports.iter().filter(|r| r.game == game).cloned().collect();
    out.sort_by(|a, b| b.created.cmp(&a.created));
    out
}

/// One game's counts, optionally narrowed to a single recomp tag.
pub fn summary(s: &Store, game: &str, recomp_tag: Option<&str>) -> Summary {
    let filter = recomp_tag.map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let mut rows: Vec<&Report> = s.reports.iter().filter(|r| r.game == game).collect();
    if let Some(tag) = &filter {
        rows.retain(|r| r.recomp_tag.trim() == tag);
    }

    let mut out = Summary {
        game: game.to_string(),
        recomp_tag: filter,
        total: rows.len(),
        ..Default::default()
    };

    let mut tags: BTreeMap<String, TagSummary> = BTreeMap::new();
    for r in rows {
        match r.verdict.as_str() {
            "runs" => out.runs += 1,
            "issues" => out.issues += 1,
            "broken" => out.broken += 1,
            _ => {}
        }
        if r.match_level == "verified" {
            out.verified_copies += 1;
        }
        let tag = r.recomp_tag.trim().to_string();
        let entry = tags.entry(tag.clone()).or_insert_with(|| TagSummary {
            recomp_tag: tag.clone(),
            ..Default::default()
        });
        entry.total += 1;
        match r.verdict.as_str() {
            "runs" => entry.runs += 1,
            "issues" => entry.issues += 1,
            "broken" => entry.broken += 1,
            _ => {}
        }
    }

    out.tags = tags.into_values().collect();
    // Newest tag first, lexicographically.
    out.tags.sort_by(|a, b| b.recomp_tag.cmp(&a.recomp_tag));
    out
}

/// One game's reports as a pretty JSON array (what the import accepts).
pub fn export_json(s: &Store, game: &str) -> Result<String, String> {
    let rows = list(s, game);
    serde_json::to_string_pretty(&rows).map_err(|e| e.to_string())
}

/// Adds reports from a JSON array (or `{v, reports}`) into `s`, without writing
/// the file — the caller command saves. Each row is cleaned; rows already there
/// (same id, or same game and fingerprint) count skipped; rows that won't parse
/// or won't clean count failed. A document that is neither shape counts as one
/// failed import.
pub fn import_json(raw: &[u8], s: &mut Store, launcher: &str) -> Import {
    let mut out = Import::default();
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(raw) else {
        out.failed = 1;
        return out;
    };
    let items: &[serde_json::Value] = match &value {
        serde_json::Value::Array(a) => a,
        serde_json::Value::Object(o) => match o.get("reports") {
            Some(serde_json::Value::Array(a)) => a,
            None | Some(serde_json::Value::Null) => &[],
            _ => {
                out.failed = 1;
                return out;
            }
        },
        _ => {
            out.failed = 1;
            return out;
        }
    };

    for item in items {
        let Ok(found) = serde_json::from_value::<Report>(item.clone()) else {
            out.failed += 1;
            continue;
        };
        let Ok(r) = clean(found, launcher) else {
            out.failed += 1;
            continue;
        };
        let fp = fingerprint(&r);
        let dup = s.reports.iter().any(|x| {
            (!r.id.is_empty() && x.id == r.id) || (x.game == r.game && fingerprint(x) == fp)
        });
        if dup {
            out.skipped += 1;
            continue;
        }
        let mut r = r;
        if r.id.is_empty() {
            r.id = new_id(&format!("{fp}|{}", r.created));
        }
        s.reports.push(r);
        out.added += 1;
    }
    out
}

/// What makes two reports the same test: game, recomp tag, game version, system,
/// verdict and note (trimmed, whitespace collapsed). The `created` stamp is not
/// part of it, so the same test recorded twice is one report.
pub fn fingerprint(r: &Report) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}|{}",
        r.game.trim(),
        r.recomp_tag.trim(),
        r.game_version.trim(),
        r.os.trim(),
        r.arch.trim(),
        r.verdict.trim(),
        normalize_note(&r.note)
    )
}

fn normalize_note(note: &str) -> String {
    note.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let mut dir = std::env::temp_dir();
        dir.push(format!("recompdeck-compat-{}-{}-{}", std::process::id(), name, n));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A note long enough for a verdict that is not "runs" (>= 15 chars).
    const NOTE: &str = "Runs fine on my PC";

    fn report(game: &str, tag: &str, verdict: &str, created: u64) -> Report {
        Report {
            game: game.to_string(),
            recomp_tag: tag.to_string(),
            verdict: verdict.to_string(),
            note: NOTE.to_string(),
            created,
            ..Report::default()
        }
    }

    // ---------- clean ----------

    #[test]
    fn clean_trims_fields_and_takes_the_launcher() {
        let r = clean(
            Report {
                game: "  game-a ".into(),
                recomp_tag: " v1 ".into(),
                verdict: " runs ".into(),
                os: " linux ".into(),
                ..Report::default()
            },
            "  1.2.3 ",
        )
        .unwrap();
        assert_eq!(r.game, "game-a");
        assert_eq!(r.recomp_tag, "v1");
        assert_eq!(r.verdict, "runs");
        assert_eq!(r.os, "linux");
        assert_eq!(r.launcher, "1.2.3");
    }

    #[test]
    fn clean_clips_long_context_fields() {
        let r = clean(
            Report {
                os: "x".repeat(100),
                config: "y".repeat(300),
                launcher: "ignored".into(),
                ..report("g", "v1", "runs", 0)
            },
            &"z".repeat(300),
        )
        .unwrap();
        assert_eq!(r.os.chars().count(), 60);
        assert_eq!(r.config.chars().count(), 120);
        assert_eq!(r.launcher.chars().count(), 200);
    }

    #[test]
    fn clean_rejects_unknown_verdict() {
        let err = clean(report("g", "v1", "meh", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-verdict");
    }

    #[test]
    fn clean_rejects_bad_game() {
        let err = clean(report("   ", "v1", "runs", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-game");
        let err = clean(report(&"g".repeat(201), "v1", "runs", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-game");
        // Exactly at the bound is fine.
        let ok = clean(report(&"g".repeat(200), "v1", "runs", 0), "1.0");
        assert!(ok.is_ok());
    }

    #[test]
    fn clean_rejects_bad_tag() {
        let err = clean(report("g", "  ", "runs", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-tag");
        let err = clean(report("g", &"t".repeat(121), "runs", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-tag");
    }

    #[test]
    fn clean_rejects_long_version_but_not_empty() {
        let mut r = report("g", "v1", "runs", 0);
        r.game_version = "v".repeat(121);
        assert_eq!(clean(r.clone(), "1.0").unwrap_err(), "compat-bad-version");
        r.game_version = String::new();
        assert!(clean(r, "1.0").is_ok());
    }

    #[test]
    fn clean_note_rules() {
        // A verdict that is not "runs" needs at least 15 chars of note.
        let mut r = report("g", "v1", "issues", 0);
        r.note = "14 chars here!".to_string(); // 14
        assert_eq!(clean(r.clone(), "1.0").unwrap_err(), "compat-bad-note");
        r.note = "15 chars here!!".to_string(); // 15
        assert!(clean(r.clone(), "1.0").is_ok());
        // Nothing over 1000 chars, whatever the verdict.
        r.note = "n".repeat(1001);
        assert_eq!(clean(r, "1.0").unwrap_err(), "compat-bad-note");
        // "runs" may carry no note at all.
        let mut r = report("g", "v1", "runs", 0);
        r.note = String::new();
        assert!(clean(r, "1.0").is_ok());
    }

    // ---------- new_id / fingerprint ----------

    #[test]
    fn new_id_is_32_hex_chars() {
        let id = new_id("some-seed");
        assert_eq!(id.len(), 32);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        // Different seeds give different ids.
        assert_ne!(id, new_id("another-seed"));
    }

    #[test]
    fn fingerprint_normalizes_whitespace_of_parts() {
        let a = report("g", "v1", "runs", 0);
        let mut b = a.clone();
        b.game = " g ".into();
        b.note = format!("  {NOTE}  ").replace(' ', "   ");
        assert_eq!(fingerprint(&a), fingerprint(&b));

        // A different verdict is a different test.
        b.verdict = "issues".into();
        assert_ne!(fingerprint(&a), fingerprint(&b));
    }

    #[test]
    fn fingerprint_collapses_note_whitespace() {
        let a = report("g", "v1", "issues", 0);
        let mut b = a.clone();
        b.note = "Runs\t fine\n on  my   PC".to_string();
        assert_eq!(fingerprint(&a), fingerprint(&b));
    }

    // ---------- store file ----------

    #[test]
    fn load_missing_file_gives_empty_store() {
        let dir = temp_dir("missing");
        let s = load(&dir);
        assert_eq!(s.v, 1);
        assert!(s.reports.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_load_roundtrip() {
        let dir = temp_dir("roundtrip");
        let s = Store {
            v: 1,
            reports: vec![report("g", "v1", "runs", 7)],
        };
        save(&dir, &s).unwrap();
        let back = load(&dir);
        assert_eq!(back, s);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_replaces_the_old_file() {
        let dir = temp_dir("replace");
        save(&dir, &Store { v: 1, reports: vec![report("g", "v1", "runs", 1)] }).unwrap();
        save(&dir, &Store { v: 1, reports: vec![report("g", "v1", "runs", 2)] }).unwrap();
        let s = load(&dir);
        assert_eq!(s.reports.len(), 1);
        assert_eq!(s.reports[0].created, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_file_is_set_aside() {
        let dir = temp_dir("corrupt");
        std::fs::write(dir.join(FILE), b"{not json at all").unwrap();
        let s = load(&dir);
        assert_eq!(s.v, 1);
        assert!(s.reports.is_empty());
        assert!(dir.join(BROKEN_FILE).exists());
        assert!(!dir.join(FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bare_array_file_loads_as_reports() {
        let dir = temp_dir("array");
        let rows = vec![report("g", "v1", "runs", 1)];
        std::fs::write(dir.join(FILE), serde_json::to_vec(&rows).unwrap()).unwrap();
        let s = load(&dir);
        assert_eq!(s.reports.len(), 1);
        assert_eq!(s.reports[0].game, "g");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- add / list / remove ----------

    #[test]
    fn add_assigns_id_and_saves() {
        let dir = temp_dir("add");
        let (r, s) = add(&dir, report("g", "v1", "runs", 10), "1.0").unwrap();
        assert_eq!(r.id.len(), 32);
        assert_eq!(r.launcher, "1.0");
        assert_eq!(s.reports.len(), 1);
        // It is on disk, with the launcher stamp.
        let back = load(&dir);
        assert_eq!(back.reports.len(), 1);
        assert_eq!(back.reports[0].launcher, "1.0");
        assert_eq!(back.reports[0].id, r.id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_rejects_duplicates_per_game() {
        let dir = temp_dir("dup");
        add(&dir, report("g", "v1", "runs", 10), "1.0").unwrap();
        // Same game, same test: one report, however many times it is sent.
        let err = add(&dir, report("g", "v1", "runs", 99), "1.0").unwrap_err();
        assert_eq!(err, "compat-duplicate");
        // The same test on another game is a new report.
        let (r, _) = add(&dir, report("h", "v1", "runs", 10), "1.0").unwrap();
        assert_eq!(r.game, "h");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_rejects_bad_reports_without_saving() {
        let dir = temp_dir("addbad");
        let err = add(&dir, report("g", "v1", "meh", 0), "1.0").unwrap_err();
        assert_eq!(err, "compat-bad-verdict");
        assert!(!dir.join(FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_is_newest_first_and_per_game() {
        let dir = temp_dir("list");
        add(&dir, report("g", "v1", "runs", 10), "1.0").unwrap();
        add(
            &dir,
            Report { note: "Runs on the Deck too".into(), ..report("g", "v1", "runs", 20) },
            "1.0",
        )
        .unwrap();
        add(&dir, report("h", "v1", "runs", 30), "1.0").unwrap();
        let s = load(&dir);
        let rows = list(&s, "g");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].created, 20);
        assert_eq!(rows[1].created, 10);
        assert_eq!(list(&s, "h").len(), 1);
        assert!(list(&s, "nope").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_takes_one_out_and_saves() {
        let dir = temp_dir("remove");
        let (r, _) = add(&dir, report("g", "v1", "runs", 10), "1.0").unwrap();
        let s = remove(&dir, "g", &r.id).unwrap();
        assert!(s.reports.is_empty());
        assert!(load(&dir).reports.is_empty());
        // Gone is gone: asking again is an error, and other games are untouched.
        let err = remove(&dir, "g", &r.id).unwrap_err();
        assert_eq!(err, "compat-not-found");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- summary ----------

    #[test]
    fn summary_counts_and_tag_filter() {
        let dir = temp_dir("summary");
        add(&dir, report("g", "v1", "runs", 1), "1.0").unwrap();
        add(&dir, Report { note: "Stutters in the first level".into(), ..report("g", "v1", "issues", 2) }, "1.0").unwrap();
        add(&dir, Report { match_level: "verified".into(), ..report("g", "v2", "runs", 3) }, "1.0").unwrap();
        add(&dir, Report { note: "Does not start at all".into(), ..report("g", "v2", "broken", 4) }, "1.0").unwrap();
        add(&dir, report("h", "v1", "runs", 5), "1.0").unwrap();

        let s = load(&dir);
        let sum = summary(&s, "g", None);
        assert_eq!(sum.game, "g");
        assert_eq!(sum.total, 4);
        assert_eq!(sum.runs, 2);
        assert_eq!(sum.issues, 1);
        assert_eq!(sum.broken, 1);
        assert_eq!(sum.verified_copies, 1);
        assert_eq!(sum.recomp_tag, None);
        // Two tags, newest first.
        assert_eq!(sum.tags.len(), 2);
        assert_eq!(sum.tags[0].recomp_tag, "v2");
        assert_eq!(sum.tags[1].recomp_tag, "v1");
        assert_eq!(sum.tags[0].runs, 1);
        assert_eq!(sum.tags[0].broken, 1);
        assert_eq!(sum.tags[1].runs, 1);
        assert_eq!(sum.tags[1].issues, 1);

        // The tag filter narrows everything, tags included.
        let sum = summary(&s, "g", Some("v2"));
        assert_eq!(sum.recomp_tag.as_deref(), Some("v2"));
        assert_eq!(sum.total, 2);
        assert_eq!(sum.tags.len(), 1);
        assert_eq!(sum.tags[0].recomp_tag, "v2");

        // An empty filter means "all", and another game counts on its own.
        let sum = summary(&s, "g", Some("  "));
        assert_eq!(sum.total, 4);
        assert_eq!(summary(&s, "h", None).total, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- export / import ----------

    #[test]
    fn export_is_an_array_of_that_games_reports() {
        let dir = temp_dir("export");
        add(&dir, report("g", "v1", "runs", 1), "1.0").unwrap();
        add(&dir, Report { note: "Runs on the Deck too".into(), ..report("g", "v1", "runs", 2) }, "1.0").unwrap();
        add(&dir, report("h", "v1", "runs", 3), "1.0").unwrap();
        let s = load(&dir);
        let text = export_json(&s, "g").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(parsed.is_array());
        assert_eq!(parsed.as_array().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_import_roundtrip_with_dedup() {
        let dir = temp_dir("import");
        add(&dir, report("g", "v1", "runs", 1), "1.0").unwrap();
        add(&dir, Report { note: "Runs on the Deck too".into(), ..report("g", "v1", "runs", 2) }, "1.0").unwrap();
        let s1 = load(&dir);
        let text = export_json(&s1, "g").unwrap();

        // Into a fresh store: both come in.
        let mut s2 = Store::default();
        let imp = import_json(text.as_bytes(), &mut s2, "2.0");
        assert_eq!(imp, Import { added: 2, skipped: 0, failed: 0 });
        assert_eq!(s2.reports.len(), 2);

        // The same document again: both are already there.
        let imp = import_json(text.as_bytes(), &mut s2, "2.0");
        assert_eq!(imp, Import { added: 0, skipped: 2, failed: 0 });
        assert_eq!(s2.reports.len(), 2);

        // The import does not write the file: what is on disk is still the original.
        let before = load(&dir);
        assert!(before.reports.iter().all(|r| r.launcher == "1.0"));
        // Saving writes the imported store (replacing the file, not merging).
        save(&dir, &s2).unwrap();
        let back = load(&dir);
        assert_eq!(back.reports.len(), 2);
        assert!(back.reports.iter().all(|r| r.launcher == "2.0"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_accepts_object_form_and_assigns_ids() {
        let mut s = Store::default();
        let raw = json!({ "v": 1, "reports": [ report("g", "v1", "runs", 1) ] });
        let imp = import_json(raw.to_string().as_bytes(), &mut s, "1.0");
        assert_eq!(imp.added, 1);
        // A report that arrives without an id gets one.
        assert_eq!(s.reports[0].id.len(), 32);
    }

    #[test]
    fn import_counts_bad_rows_as_failed() {
        let mut s = Store::default();
        let raw = json!([
            report("g", "v1", "runs", 1),
            { "game": 123 },
            "not a report at all",
            { "game": "g", "recomp_tag": "v1", "verdict": "meh" }
        ]);
        let imp = import_json(raw.to_string().as_bytes(), &mut s, "1.0");
        assert_eq!(imp, Import { added: 1, skipped: 0, failed: 3 });
    }

    #[test]
    fn import_bad_document_counts_one_failure() {
        let mut s = Store::default();
        let imp = import_json(b"not json", &mut s, "1.0");
        assert_eq!(imp, Import { added: 0, skipped: 0, failed: 1 });
        let imp = import_json(b"\"just a string\"", &mut s, "1.0");
        assert_eq!(imp, Import { added: 0, skipped: 0, failed: 1 });
        assert!(s.reports.is_empty());
    }
}