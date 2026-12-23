//! Download provenance and install history: where every downloaded file came from, and how every
//! install ended.
//!
//! `downloads.json` has always kept what the Downloads page shows: one row per finished download
//! (id, name, tag, where it came from, size, seconds, time, update/verified flags). The
//! provenance fields added here (the exact URL, its host, the asset name, the size the release
//! announced, its digest, the source kind and the integrity verdict) sit on top of those rows.
//! Every field has a default on both sides, so a row written before this module still parses
//! (the new fields read as empty) and a row written now still parses for an older launcher.
//!
//! `installs.json` is new: one row per install/update attempt and its result ("done",
//! "rolled_back", "failed"), newest first, kept like the download history.
//!
//! Both files are written the way `catalog::save_mine` writes: a unique temp file next to the
//! real one, then a rename, so a launcher closed (or updated) halfway through never leaves a
//! file cut short, and a reader always sees either the old list or the new one.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Rows kept in each history file: the newest 200, the rest dropped.
const KEEP: usize = 200;

/// One finished download: what the Downloads page has always shown, plus the provenance of the
/// file (where it came from, what the release said it should be, and what was checked).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct DownloadRecord {
    // legacy fields the Downloads page already reads
    pub id: String,
    pub name: String,
    pub tag: String,
    pub from: String,
    pub repo: String,
    /// Real bytes downloaded.
    pub size: u64,
    pub secs: u64,
    /// Unix seconds.
    pub when: u64,
    pub update: bool,
    /// Checksum matched (legacy meaning).
    pub verified: bool,
    // provenance added now
    /// The exact asset URL downloaded.
    pub url: String,
    /// Host of `url`, lowercased, no port.
    pub host: String,
    /// The asset's file name.
    pub asset: String,
    /// The size the release announced (0 = unknown).
    pub expected_size: u64,
    /// Hex sha256 from the release digest (empty = none provided).
    pub sha256: String,
    /// "github" | "sourceforge" | "website" | "source" | "".
    pub source: String,
    /// "verified" | "unverified" | "mismatch".
    pub integrity: String,
}

/// One install or update attempt, and how it ended.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct InstallEvent {
    pub id: String,
    pub name: String,
    /// The tag installed from ("" for a first install).
    pub from_tag: String,
    /// The tag installed to.
    pub to_tag: String,
    /// "install" | "update".
    pub kind: String,
    /// "done" | "rolled_back" | "failed".
    pub result: String,
    pub detail: String,
    /// Unix seconds.
    pub when: u64,
}

/// The host of a download URL, lowercased, without port or credentials: what a record keeps to
/// say where a file came from. "" when the URL is empty or has no usable host.
pub fn host_of(url: &str) -> String {
    let url = url.trim();
    let Some((scheme, rest)) = url.split_once("://") else {
        return String::new();
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return String::new();
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // Credentials ("user:pass@") are never part of the host; the last '@' separates them.
    let authority = authority.rsplit('@').next().unwrap_or("");
    // The host ends at the port's ':' - unless it's an IPv6 literal, whose brackets hold colons.
    let host = if authority.starts_with('[') {
        match authority.find(']') {
            Some(close) => &authority[..=close],
            None => return String::new(),
        }
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host = host.to_ascii_lowercase();
    let ok = !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '[' | ']' | ':'));
    if ok {
        host
    } else {
        String::new()
    }
}

/// What a record says about the file it just got: the checksum verdict when there is one, else
/// the size check when the release announced a size, else nothing was checked.
pub fn integrity_of(verified: bool, expected_size: u64, real_size: u64) -> &'static str {
    if verified {
        "verified"
    } else if expected_size > 0 && real_size != expected_size {
        "mismatch"
    } else {
        "unverified"
    }
}

/// A unique temp name next to `path`: the file's own name plus the process id and a counter,
/// the way `catalog::save_mine` names its temp file, so two writes never share one.
fn tmp_path(path: &Path, n: u64) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}-{}.tmp", std::process::id(), n));
    path.with_file_name(name)
}

/// Writes `bytes` to `path` in one step: a unique temp file in the same folder, then a rename
/// (the way `catalog::save_mine` writes), so a reader never sees a half-written file and a
/// failed write leaves the old copy in place.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = tmp_path(path, NEXT.fetch_add(1, Ordering::Relaxed));
    std::fs::write(&tmp, bytes)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// A list file as kept on disk: [] when there is no file, it can't be read, or it isn't a list
/// of records anymore.
fn read_list<T: DeserializeOwned>(file: &Path) -> Vec<T> {
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Puts `item` at the front of `file`'s list, keeps the newest `keep` rows, writes atomically.
fn add_newest<T>(file: &Path, item: T, keep: usize) -> std::io::Result<()>
where
    T: Serialize + DeserializeOwned,
{
    let mut list: Vec<T> = read_list(file);
    list.insert(0, item);
    list.truncate(keep);
    let bytes = serde_json::to_vec_pretty(&list)?;
    write_atomic(file, &bytes)
}

fn downloads_file(dir: &Path) -> PathBuf {
    dir.join("downloads.json")
}

fn installs_file(dir: &Path) -> PathBuf {
    dir.join("installs.json")
}

/// The download history on disk, newest first as kept: [] when there is none or it can't be read.
pub fn load(dir: &Path) -> Vec<DownloadRecord> {
    read_list(&downloads_file(dir))
}

/// Adds one download to the history, newest first, keeping the newest 200.
pub fn note(dir: &Path, rec: DownloadRecord) -> std::io::Result<()> {
    add_newest(&downloads_file(dir), rec, KEEP)
}

/// The install history on disk, newest first: [] when there is none or it can't be read.
pub fn installs(dir: &Path) -> Vec<InstallEvent> {
    read_list(&installs_file(dir))
}

/// Adds one install/update event to the history, newest first, keeping the newest 200.
pub fn note_install(dir: &Path, ev: InstallEvent) -> std::io::Result<()> {
    add_newest(&installs_file(dir), ev, KEEP)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder under the system's temp dir, removed when the test ends (even on failure),
    /// so tests never share state and leave nothing behind.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> TempDir {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("recompdeck-provenance-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn rec(id: &str) -> DownloadRecord {
        DownloadRecord { id: id.to_string(), ..Default::default() }
    }

    #[test]
    fn host_of_reads_the_host_and_ignores_port_and_userinfo() {
        assert_eq!(host_of("https://github.com/owner/repo/releases/download/v1/game.zip"), "github.com");
        assert_eq!(host_of("https://EXAMPLE.com:8443/a/b"), "example.com");
        assert_eq!(host_of("http://user:pass@example.com/x"), "example.com");
        assert_eq!(host_of("HTTP://SourceForge.Net/download"), "sourceforge.net");
        assert_eq!(host_of("https://[::1]:8080/x"), "[::1]");
    }

    #[test]
    fn host_of_is_empty_for_empty_or_invalid() {
        assert_eq!(host_of(""), "");
        assert_eq!(host_of("not a url"), "");
        assert_eq!(host_of("https://"), "");
        assert_eq!(host_of("file:///tmp/x"), "");
    }

    #[test]
    fn integrity_of_prefers_verified_then_mismatch_then_unverified() {
        assert_eq!(integrity_of(true, 100, 50), "verified");
        assert_eq!(integrity_of(false, 100, 100), "unverified");
        assert_eq!(integrity_of(false, 100, 99), "mismatch");
        assert_eq!(integrity_of(false, 0, 50), "unverified");
    }

    #[test]
    fn note_keeps_newest_first_and_caps_at_200() {
        let t = TempDir::new("note");
        for i in 0..5 {
            note(&t.0, rec(&format!("d{i}"))).unwrap();
        }
        let list = load(&t.0);
        assert_eq!(list.len(), 5);
        assert_eq!(list[0].id, "d4");
        assert_eq!(list[4].id, "d0");

        for i in 0..205 {
            note(&t.0, rec(&format!("x{i}"))).unwrap();
        }
        let list = load(&t.0);
        assert_eq!(list.len(), 200);
        assert_eq!(list[0].id, "x204");
        assert_eq!(list[199].id, "x5");
    }

    #[test]
    fn note_roundtrips_every_provenance_field() {
        let t = TempDir::new("roundtrip");
        let rec = DownloadRecord {
            id: "g1".into(),
            name: "Some Game".into(),
            tag: "v1.2".into(),
            from: "github".into(),
            repo: "a/b".into(),
            size: 4096,
            secs: 12,
            when: 1700000000,
            update: true,
            verified: false,
            url: "https://github.com/a/b/releases/download/v1.2/game.zip".into(),
            host: "github.com".into(),
            asset: "game.zip".into(),
            expected_size: 4096,
            sha256: "ab".into(),
            source: "github".into(),
            integrity: "unverified".into(),
        };
        note(&t.0, rec.clone()).unwrap();
        assert_eq!(load(&t.0), vec![rec]);
    }

    #[test]
    fn load_parses_legacy_rows_with_empty_provenance() {
        let t = TempDir::new("legacy");
        let legacy = r#"[{"id":"g1","name":"Some Game","tag":"v1.2","from":"github","repo":"a/b","size":1234,"secs":7,"when":1700000000,"update":false,"verified":true}]"#;
        std::fs::write(t.0.join("downloads.json"), legacy).unwrap();
        let list = load(&t.0);
        assert_eq!(list.len(), 1);
        let r = &list[0];
        assert_eq!(r.id, "g1");
        assert_eq!(r.verified, true);
        assert_eq!(r.url, "");
        assert_eq!(r.host, "");
        assert_eq!(r.asset, "");
        assert_eq!(r.expected_size, 0);
        assert_eq!(r.sha256, "");
        assert_eq!(r.source, "");
        assert_eq!(r.integrity, "");

        // A new record lands in front of the legacy one, and the legacy row survives the write.
        note(&t.0, rec("g2")).unwrap();
        let list = load(&t.0);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "g2");
        assert_eq!(list[1].id, "g1");
        assert_eq!(list[1].verified, true);
    }

    #[test]
    fn load_survives_a_corrupt_file() {
        let t = TempDir::new("corrupt");
        std::fs::write(t.0.join("downloads.json"), b"not json at all").unwrap();
        assert!(load(&t.0).is_empty());
        // The corrupt file doesn't block a new record: it is replaced with a valid history.
        note(&t.0, rec("g1")).unwrap();
        let list = load(&t.0);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "g1");
    }

    #[test]
    fn write_atomic_overwrites_cleanly_and_leaves_no_temp_file() {
        let t = TempDir::new("atomic");
        let f = t.0.join("installs.json");
        write_atomic(&f, b"first").unwrap();
        write_atomic(&f, b"second").unwrap();
        assert_eq!(std::fs::read(&f).unwrap(), b"second");
        // Only the real file is in the folder: every write went through a temp renamed away.
        let files: Vec<_> = std::fs::read_dir(&t.0).unwrap().filter_map(|e| e.ok()).collect();
        assert_eq!(files.len(), 1);
        // The write makes the folder when it isn't there yet.
        let nested = t.0.join("sub").join("file.json");
        write_atomic(&nested, b"{}").unwrap();
        assert_eq!(std::fs::read(&nested).unwrap(), b"{}");
    }

    #[test]
    fn installs_roundtrip_newest_first_and_capped() {
        let t = TempDir::new("installs");
        assert!(installs(&t.0).is_empty());
        let ev = InstallEvent {
            id: "g1".into(),
            name: "Some Game".into(),
            from_tag: "".into(),
            to_tag: "v1.2".into(),
            kind: "install".into(),
            result: "done".into(),
            detail: "".into(),
            when: 1700000000,
        };
        note_install(&t.0, ev.clone()).unwrap();
        let list = installs(&t.0);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0], ev);

        for i in 0..205 {
            let mut e = ev.clone();
            e.id = format!("e{i}");
            note_install(&t.0, e).unwrap();
        }
        let list = installs(&t.0);
        assert_eq!(list.len(), 200);
        assert_eq!(list[0].id, "e204");
        assert_eq!(list[199].id, "e5");
    }
}