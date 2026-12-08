//! Finding which recomp a downloaded game belongs to: a copy the launcher gets from a download
//! source is matched against each recomp's manifest by what the manifest checks (a file the copy
//! must hold, disc or cartridge ids, a known good dump's CRC32 and size), never by its name alone.
//!
//! The recomp registry is the Catalogue and the Library (catalog.rs, library.rs); this module only
//! says how well a folder fits one recomp's game copy, so the setup can then take it as its input.

use crate::profile::{self, GameCopy};
use std::io::Read;
use std::path::{Path, PathBuf};

/// How many files a scan looks at: a game folder can hold tens of thousands (a disc image
/// unpacked), and the copies a recomp reads are always among the first few thousand.
pub const MAX_FILES: usize = 5000;

/// Every file under a folder (breadth first, so shallow files come first), at most `max`.
pub fn files_in(dir: &Path, max: usize) -> Vec<PathBuf> {
    let mut out = vec![];
    let mut queue = vec![dir.to_path_buf()];
    while let Some(d) = queue.first().cloned() {
        queue.remove(0);
        let Ok(read) = std::fs::read_dir(&d) else { continue };
        for entry in read.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                queue.push(path);
            } else if kind.is_file() {
                out.push(path);
                if out.len() >= max {
                    return out;
                }
            }
        }
    }
    out
}

/// CRC32 of a whole file, as the dumps list it (hex, lower case in the manifest).
pub fn crc32_file(p: &Path) -> std::io::Result<u32> {
    let mut f = std::fs::File::open(p)?;
    let mut h = crc32fast::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize())
}

/// One file of the downloaded folder, as read once: its path, size and lower-case name.
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub path: PathBuf,
    pub size: u64,
    pub name: String,
}

/// Every file of a folder, read once. A candidate recomp is then checked against it with no
/// more than the reads its own manifest asks for: a marker's name or a dump's size first, and
/// the file itself only when one of those says it may be the copy.
#[derive(Debug, Default)]
pub struct FileIndex {
    pub files: Vec<FileInfo>,
}

impl FileIndex {
    pub fn scan(dir: &Path, max: usize) -> FileIndex {
        let files = files_in(dir, max)
            .into_iter()
            .map(|path| {
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                FileInfo { path, size, name }
            })
            .collect();
        FileIndex { files }
    }

    fn named(&self, name: &str) -> impl Iterator<Item = &FileInfo> {
        let n = name.to_lowercase();
        self.files.iter().filter(move |f| f.name == n)
    }

    fn sized(&self, size: u64) -> impl Iterator<Item = &FileInfo> {
        self.files.iter().filter(move |f| size == 0 || f.size == size)
    }

    /// The files an id or build id could be read from: disc images, ROMs and packages, at most
    /// `max` of them. Reading every file of a big folder would take minutes for nothing.
    fn maybe_image(&self, max: usize) -> Vec<&FileInfo> {
        const EXT: &[&str] = &["iso", "nup", "nx", "n64", "z64", "v64", "rom", "gcm", "wbfs", "xci", "nsp", "bin", "img", "gdi", "chd", "cso", "rvz", "wad", "xbe", "xex", "dol", "gba", "nds", "3ds", "cia", "zip", "7z"];
        self.files
            .iter()
            .filter(|f| f.path.extension().and_then(|e| e.to_str()).map(|e| EXT.contains(&e.to_lowercase().as_str())).unwrap_or(false))
            .take(max)
            .collect()
    }
}

/// The check asks for a file inside the copy and nothing more (see profile::check_copy: a
/// file's own name isn't checked, so a check like that passes on any file and means nothing).
fn only_a_marker(c: &profile::Check) -> bool {
    !c.file.is_empty() && c.xdvdfs.is_empty() && c.iso9660.is_empty() && c.nup_build_id.is_empty() && c.n64_region.is_empty() && c.n64_id.is_empty() && c.n64_rev.is_none() && c.ids.is_empty()
}

/// The best file of a folder for one recomp's copy: (points, copy). None when nothing fits.
/// 3: a known good dump (its size and CRC32 both match). 2: the manifest's own check passed.
/// Only what the manifest names is read: a marker's file name or a dump's size first, and the
/// file itself only when one of those says it may be the copy.
pub fn best_for(copy: &GameCopy, index: &FileIndex) -> Option<(u32, PathBuf)> {
    // A dump's size narrows it to a few files, and only those are read whole (their CRC32).
    for dump in &copy.dumps {
        for f in index.sized(dump.size).take(20) {
            if let Ok(c) = crc32_file(&f.path) {
                if format!("{c:08x}").eq_ignore_ascii_case(dump.crc32.trim()) {
                    return Some((3, f.path.clone()));
                }
            }
        }
    }
    if copy.check.is_empty() {
        return None;
    }
    // The check asks for a marker inside the copy: the folder that holds it is the copy. The
    // copy's own kind (an iso, say) is about the input's formats, checked again when it's picked,
    // and would refuse a folder before the marker is even looked at.
    let try_folder = |marker: &str| -> Option<(u32, PathBuf)> {
        for f in index.named(marker).take(20) {
            let parent = f.path.parent()?;
            let mut as_folder = copy.clone();
            as_folder.kind = "iso_or_folder".into();
            if profile::check_copy(&as_folder, parent).is_ok() {
                return Some((2, parent.to_path_buf()));
            }
        }
        None
    };
    if only_a_marker(&copy.check) {
        return try_folder(&copy.check.file);
    }
    // A check on a file itself (a disc or cartridge id, a build id): only plausible images are
    // read, and only the first ones.
    for f in index.maybe_image(50) {
        if profile::check_copy(copy, &f.path).is_ok() {
            return Some((2, f.path.clone()));
        }
    }
    if !copy.check.file.is_empty() {
        return try_folder(&copy.check.file);
    }
    None
}

/// A recomp's copy as the manifest describes it, if the manifest says anything to check it by
/// (otherwise any file would "match" and the association would be silent nonsense).
pub fn checkable(copy: &GameCopy) -> bool {
    copy.checks_anything()
}

/// The words of a game name that mean something, with the usual noise folded out: case,
/// punctuation, roman numerals ("III" is "3"), and words like "the" or "edition".
fn words(s: &str) -> Vec<String> {
    let mut out = vec![];
    for w in s.to_lowercase().replace('&', " and ").split(|c: char| !c.is_alphanumeric()) {
        if w.is_empty() || matches!(w, "the" | "a" | "an" | "of" | "and" | "edition" | "remastered" | "enhanced" | "definitive" | "deluxe") {
            continue;
        }
        let w = match w {
            "iii" => "3",
            "ii" => "2",
            "iv" => "4",
            "vi" => "6",
            "vii" => "7",
            "viii" => "8",
            "ix" => "9",
            "v" => "5",
            other => other,
        };
        out.push(w.to_string());
    }
    out
}

/// How alike two game names are (0-100): the share of the shorter name's words the longer one
/// has too. A hint for the player to confirm, never a match on its own.
pub fn name_score(a: &str, b: &str) -> u32 {
    let (wa, wb) = (words(a), words(b));
    if wa.is_empty() || wb.is_empty() {
        return 0;
    }
    let (small, big) = if wa.len() <= wb.len() { (&wa, &wb) } else { (&wb, &wa) };
    let hit = small.iter().filter(|w| big.contains(w)).count();
    (hit * 100 / small.len()) as u32
}

/// One recomp's candidate, as the setup screen lists it.
pub fn describe(p: &profile::Profile) -> String {
    p.inputs.iter().find(|i| i.role == "game" || i.role == "disc").map(|i| i.label.clone()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("recompdeck-match-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_known_dump_matches_by_size_and_crc32() {
        let d = temp("dump");
        let f = d.join("game.iso");
        std::fs::write(&f, b"hello world").unwrap();
        let index = FileIndex::scan(&d, 100);
        let crc = format!("{:08x}", crc32_file(&f).unwrap());
        let copy = GameCopy { dumps: vec![profile::Dump { name: "USA".into(), size: 11, crc32: crc.clone() }], ..Default::default() };
        assert_eq!(best_for(&copy, &index), Some((3, f.clone())));
        // Same dump, wrong CRC32: not that copy.
        let other = GameCopy { dumps: vec![profile::Dump { name: "USA".into(), size: 11, crc32: "00000000".into() }], ..Default::default() };
        assert_eq!(best_for(&other, &index), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_file_the_manifest_checks_matches_through_its_folder() {
        let d = temp("check");
        let f = d.join("default.xex");
        std::fs::write(&f, b"x").unwrap();
        let index = FileIndex::scan(&d, 100);
        let copy = GameCopy { check: profile::Check { file: "default.xex".into(), ..Default::default() }, ..Default::default() };
        // A marker alone: the folder that holds it is the copy the recomp reads.
        assert_eq!(best_for(&copy, &index), Some((2, d.clone())));
        let other = GameCopy { check: profile::Check { file: "other.xex".into(), ..Default::default() }, ..Default::default() };
        assert_eq!(best_for(&other, &index), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn names_are_compared_by_their_meaningful_words() {
        assert_eq!(name_score("Grand Theft Auto V Enhanced", "Grand Theft Auto V"), 100);
        assert_eq!(name_score("HellSlave II: Judgment of the Archon", "HellSlave 2 Judgment of the Archon"), 100);
        assert_eq!(name_score("The Witcher 3: Wild Hunt", "Witcher 3 Wild Hunt - Game of the Year Edition"), 100);
        assert!(name_score("Resident Evil 4", "Resident Evil 2") < 70);
        assert_eq!(name_score("", "Anything"), 0);
    }

    #[test]
    fn a_copy_with_nothing_to_check_is_not_matched() {
        let copy = GameCopy::default();
        assert!(!checkable(&copy));
    }

    #[test]
    fn files_come_back_breadth_first_and_stop_at_the_max() {
        let d = temp("files");
        std::fs::create_dir_all(d.join("sub")).unwrap();
        std::fs::write(d.join("top.bin"), b"1").unwrap();
        std::fs::write(d.join("sub").join("deep.bin"), b"2").unwrap();
        let all = files_in(&d, 10);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0], d.join("top.bin"));
        assert_eq!(files_in(&d, 1).len(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_best_file_of_a_folder_wins_over_a_weaker_one() {
        let d = temp("best");
        let weak = d.join("default.xex");
        std::fs::write(&weak, b"x").unwrap();
        let strong = d.join("disc.iso");
        std::fs::write(&strong, b"disc contents").unwrap();
        let crc = format!("{:08x}", crc32_file(&strong).unwrap());
        let size = std::fs::metadata(&strong).unwrap().len();
        let copy = GameCopy {
            check: profile::Check { file: "default.xex".into(), ..Default::default() },
            dumps: vec![profile::Dump { name: "USA".into(), size, crc32: crc }],
            ..Default::default()
        };
        let (points, file) = best_for(&copy, &FileIndex::scan(&d, 10)).unwrap();
        assert_eq!(points, 3);
        assert_eq!(file, strong);
        let _ = std::fs::remove_dir_all(&d);
    }
}
