//! BitTorrent downloads (magnet links and .torrent files) through librqbit.
//!
//! The install pipeline (`install_from_source` in lib.rs) calls this when a torrent link has
//! no configured debrid service to answer it, or that service failed: metadata first (the
//! caller checks sizes against it before any byte lands), then the download into the
//! caller's own folder. Everything librqbit is confined here, so no other module names one
//! of its types; the public surface below speaks in our own types, and this module knows
//! nothing about installing.
//!
//! The client never uploads: the session is built with librqbit's `disable-upload` enforcement
//! on top of a 1 byte/s upload ratelimit, and it listens on no port. The shared session runs
//! DHT and local discovery, which a magnet link with no initial peers needs to find anyone
//! to ask for its metadata; the tests build their own sessions with both off and a loopback
//! peer instead (see `download_only_options`).
//!
//! The shared session also persists its torrents to a fixed folder beside this module's
//! diagnostics file (`torrent-session`, see `session_state_folder`) with librqbit's
//! `fastresume` on, so a paused download resumes after a restart without re-hashing every
//! piece it already has — the full recheck cost a plain restart pays, every time. Two
//! guards make that safe. Only a paused download is left persisted: `download_with` forgets
//! a torrent (`session.delete(id, false)`, files kept) as soon as its run ends in success,
//! verified, or in definitive failure, so a finished torrent never resurrects at the next
//! launch. And because librqbit 9.1's fastresume validation samples only a few pieces and
//! treats a hash mismatch as a pass (its `check_piece` answers `Ok(false)` where the
//! validation looks for an error), a resumed file can be silently corrupt while librqbit
//! reports it finished: so before any path is returned, every piece covering the selected
//! files is re-hashed here against the metadata and any mismatch fails the download
//! (`verify_selected_pieces`). That final pass runs once per download and only over the
//! selection, instead of a full pass over the selected bytes on every resume.
//!
//! A download takes only the files `select_files` picks (see there): when the game's archive
//! is essentially the whole torrent, the loose files packed beside it — samples, posters,
//! notes — never land on disk; for a loose folder only the obvious sample/trailer junk is
//! skipped. The metadata a caller guards against is still the whole torrent; only the
//! download and its progress are about the selection. The caller's download-speed limit is
//! snapshotted when a download starts and applied to that torrent's ratelimits for its
//! whole run: changing the setting mid-download takes effect on the next download (or a
//! resume that starts the torrent afresh), never mid-flight. The caller passes that snapshot
//! already worked out — the lower of the global limit and any per-download limit for this
//! torrent, with the while-a-game-is-running cap included when a game is running at the
//! start — so this module just applies the one number it is handed, at creation and again
//! (unchanged) at a stall watchdog's re-add.

use crate::{Error, Res};
use librqbit::api::{Api, LiveStats, TorrentIdOrHash};
use serde::Serialize;
use librqbit::limits::LimitsConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ListOnlyResponse, Magnet, ManagedTorrent,
    Session, SessionOptions, SessionPersistenceConfig, TorrentStats, TorrentStatsState,
};
use sha1::{Digest, Sha1};
use std::borrow::Cow;
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// How long a metadata lookup waits by default (a magnet link has to fetch its .torrent from
/// peers first). Callers pass their own timeout to `metadata` instead when they care.
pub const DEFAULT_METADATA_TIMEOUT: Duration = Duration::from_secs(60);

/// Where a torrent comes from: a magnet link, or the bytes of a .torrent file.
#[derive(Debug, Clone)]
pub enum TorrentSource {
    Magnet(String),
    TorrentBytes(Vec<u8>),
}

impl TorrentSource {
    fn to_add(&self) -> AddTorrent<'_> {
        match self {
            TorrentSource::Magnet(magnet) => AddTorrent::Url(Cow::Borrowed(magnet)),
            TorrentSource::TorrentBytes(bytes) => AddTorrent::TorrentFileBytes(bytes.clone().into()),
        }
    }
}

/// One file inside a torrent, as the metadata declares it.
#[derive(Debug, Clone, PartialEq)]
pub struct TorrentFile {
    /// Path inside the torrent (below the folder the download lands in).
    pub relative_path: PathBuf,
    pub len: u64,
}

/// What a torrent is, before any bytes move: its file list and overall size.
#[derive(Debug, Clone, PartialEq)]
pub struct TorrentMeta {
    /// Hex infohash, the torrent's identity.
    pub infohash: String,
    pub files: Vec<TorrentFile>,
    pub total_bytes: u64,
}

/// Download progress, in plain numbers. The install wiring maps this onto install::Progress;
/// it stays separate here so torrent.rs does not depend on install.rs. Done and total are
/// always about our selected files (see `select_files`), never the whole torrent librqbit
/// counts while it is still initializing; the rest is what librqbit already worked out for
/// the live torrent (its peer counts and its own time remaining), reported as 0/None while
/// that is not known yet.
#[derive(Debug, Clone, PartialEq)]
pub struct BtProgress {
    pub done_bytes: u64,
    pub total_bytes: u64,
    /// Bytes a second right now.
    pub speed_bps: u64,
    /// Peers connected right now.
    pub live_peers: u64,
    /// Of the live peers, how many have the whole torrent.
    pub live_seeders: u64,
    /// Peers this torrent has seen so far, connected or not.
    pub seen_peers: u64,
    /// librqbit's estimate of the time left, in seconds (none until it has a speed to
    /// estimate from).
    pub eta_secs: Option<u64>,
    /// Bytes had per selected file, in the selection's order, each clamped to its file's
    /// length (zeros while librqbit has no per-file numbers yet).
    pub file_progress: Vec<u64>,
}

/// How long a live torrent may sit at no speed with nobody connected before the download
/// restarts it (see `StallWatch`): long enough that a slow start — peers still being
/// found — is never mistaken for a stall.
const STALL_WINDOW_SECS: u64 = 90;

/// Recovery attempts one download gets before it is given up on.
const STALL_MAX_CYCLES: u32 = 3;

/// What a download that stopped making progress should do next.
#[derive(Debug, Clone, Copy, PartialEq)]
enum StallAction {
    /// Carry on polling.
    None,
    /// A pause and unpause: the cheap kick first, it re-asks librqbit to connect out again
    /// without forgetting anything.
    PauseUnpause,
    /// Forget the torrent (keeping its files) and add it again the same way: the fuller
    /// restart, for when the kick did not take.
    ReAdd,
    /// The retries are spent: fail the download the usual way, as the group error.
    GiveUp,
}

/// One poll's answer to "is it moving", for `StallWatch` and the diagnostics counters
/// below: how far into the download it is, whether librqbit has live stats for it yet,
/// its speed and connected peers, and the selected bytes it reports done.
#[derive(Debug, Clone, Copy, PartialEq)]
struct StallSample {
    at_secs: u64,
    live: bool,
    speed_bps: u64,
    live_peers: u64,
    done_bytes: u64,
}

/// Decides when a download that stopped making progress gets restarted. A stall is no
/// speed and no connected peer for a whole window, counted only once the torrent is
/// live — while it initializes (checking a resumed download's files, say) there is
/// nothing to restart yet, and the metadata wait before that never reaches the poll
/// loop at all. The first stall restarts cheaply (pause/unpause), later ones forget
/// and re-add the torrent; either way the window starts over, so a stall that survives
/// a restart escalates instead of looping at the cheap step, and after a bounded
/// number of cycles in one download the watch gives up rather than restarting forever.
/// Moving again (any speed, or anyone connected) resets the window, but the cycle
/// count is per download: restarts are a budget, not a reward for recovering earlier.
#[derive(Debug)]
struct StallWatch {
    window_secs: u64,
    max_cycles: u32,
    stall_since: Option<u64>,
    cycles: u32,
}

impl StallWatch {
    fn new() -> Self {
        StallWatch { window_secs: STALL_WINDOW_SECS, max_cycles: STALL_MAX_CYCLES, stall_since: None, cycles: 0 }
    }

    fn on_sample(&mut self, sample: StallSample) -> StallAction {
        if !sample.live {
            self.stall_since = None;
            return StallAction::None;
        }
        if sample.speed_bps > 0 || sample.live_peers > 0 {
            self.stall_since = None;
            return StallAction::None;
        }
        let since = *self.stall_since.get_or_insert(sample.at_secs);
        if sample.at_secs.saturating_sub(since) < self.window_secs {
            return StallAction::None;
        }
        self.stall_since = None;
        if self.cycles >= self.max_cycles {
            return StallAction::GiveUp;
        }
        self.cycles += 1;
        if self.cycles == 1 { StallAction::PauseUnpause } else { StallAction::ReAdd }
    }
}

/// The newest per-download records the diagnostics file keeps: enough to judge the last
/// few real downloads without the file growing for the life of the install.
const DIAG_MAX_RECORDS: usize = 50;

/// Local counters for one download, fed the same 250 ms poll samples as `StallWatch`
/// (see `download_with`). Nothing here leaves the machine: the counters are saved to
/// the diagnostics file at the end of the poll loop (see `record_diagnostics`) so a
/// later look can say whether stalls with peers connected were real, and how often
/// the watchdog had to step in.
///
/// A picker stall is a live sample at 0 B/s with at least one peer connected: peers
/// are there and nothing moves, which is the shape librqbit's unconfigurable internal
/// picker (priority by file name, then head/tail of a file) would leave, but also the
/// shape a bad network or bad peers leave — the counters cannot tell those apart.
/// Time is credited between consecutive
/// samples of one continuous picker stall, in whole seconds like `StallWatch`'s
/// window; a sample that breaks the stall (moving, no peers, initializing, or a
/// watchdog recovery) ends it, so the next stalled sample opens a new window and the
/// restart in between is never credited.
///
/// Bytes are credited per phase by the change in reported done bytes between
/// consecutive samples of the same phase (initializing or live). The change across a
/// phase change is dropped: librqbit's totals mean the whole torrent while
/// initializing and our selection once live, so a delta across that boundary would
/// credit bytes nobody necessarily downloaded in either phase.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct DiagWatch {
    picker_stall_secs: u64,
    picker_stall_windows: u64,
    recoveries_pause_unpause: u64,
    recoveries_readd: u64,
    bytes_initializing: u64,
    bytes_live: u64,
    /// When the previous sample fell, while a picker stall is continuous.
    picker_prev_at: Option<u64>,
    /// The previous sample's phase and done bytes, for the per-phase byte deltas.
    prev_done: Option<(bool, u64)>,
}

impl DiagWatch {
    fn on_sample(&mut self, sample: StallSample) {
        if let Some((was_live, was_done)) = self.prev_done {
            if was_live == sample.live {
                let gained = sample.done_bytes.saturating_sub(was_done);
                if sample.live {
                    self.bytes_live = self.bytes_live.saturating_add(gained);
                } else {
                    self.bytes_initializing = self.bytes_initializing.saturating_add(gained);
                }
            }
        }
        self.prev_done = Some((sample.live, sample.done_bytes));
        let picker_stall = sample.live && sample.speed_bps == 0 && sample.live_peers > 0;
        if !picker_stall {
            self.picker_prev_at = None;
            return;
        }
        match self.picker_prev_at {
            Some(prev_at) => {
                let gap = sample.at_secs.saturating_sub(prev_at);
                self.picker_stall_secs = self.picker_stall_secs.saturating_add(gap);
            }
            None => {
                self.picker_stall_windows = self.picker_stall_windows.saturating_add(1);
            }
        }
        self.picker_prev_at = Some(sample.at_secs);
    }

    /// Note a watchdog recovery and rearm the picker window: a stall that survives the
    /// restart is a new window, and the time the restart itself took is not counted as
    /// stall time (the torrent is paused, forgotten or initializing in between anyway).
    /// `GiveUp` and `None` are not recoveries and count nothing.
    fn on_recovery(&mut self, action: StallAction) {
        match action {
            StallAction::PauseUnpause => {
                self.recoveries_pause_unpause = self.recoveries_pause_unpause.saturating_add(1);
            }
            StallAction::ReAdd => {
                self.recoveries_readd = self.recoveries_readd.saturating_add(1);
            }
            StallAction::None | StallAction::GiveUp => {}
        }
        self.picker_prev_at = None;
    }
}

/// One finished poll loop's counters, as kept in the diagnostics file. `outcome` is
/// how the poll loop ended ("finished", "failed" or "cancelled"); `duration_secs` is
/// the poll loop's own length, from the first add to that ending — the metadata wait
/// before it is not part of a download's poll loop and is not counted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagRecord {
    pub infohash: String,
    pub outcome: String,
    pub duration_secs: u64,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub picker_stall_secs: u64,
    pub picker_stall_windows: u64,
    pub recoveries_pause_unpause: u64,
    pub recoveries_readd: u64,
    pub bytes_initializing: u64,
    pub bytes_live: u64,
}

/// The diagnostics file whole: cumulative totals over every recorded download, plus
/// the newest records (see `DIAG_MAX_RECORDS`). Totals keep counting past the records
/// kept, so they stay comparable across many downloads while the file stays small.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DiagFile {
    pub version: u32,
    pub downloads: u64,
    pub finished: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub picker_stall_secs: u64,
    pub picker_stall_windows: u64,
    pub recoveries_pause_unpause: u64,
    pub recoveries_readd: u64,
    pub total_duration_secs: u64,
    pub bytes_initializing: u64,
    pub bytes_live: u64,
    pub records: Vec<DiagRecord>,
}

/// The diagnostics file, beside the launcher's other state files. `data_dir_early` is
/// the same folder the launcher itself starts from (its portable folder when it has
/// one, else its app data folder), so the file lands next to `library.json` and the
/// `sources` folder rather than in a place of this module's own invention.
fn diagnostics_path() -> Option<PathBuf> {
    crate::data_dir_early().map(|d| d.join("torrent-diagnostics.json"))
}

/// Every recorded download as last saved. Like `sources::load_health`, the file is a
/// cache of answers, not data anybody owns: absent or unreadable reads as no record,
/// and a single malformed entry is skipped instead of losing the rest.
fn load_diagnostics(path: &Path) -> DiagFile {
    let mut out: DiagFile = Default::default();
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(path).unwrap_or_default()) else {
        return out;
    };
    let Some(map) = raw.as_object() else { return out };
    let num = |k: &str| map.get(k).and_then(serde_json::Value::as_u64).unwrap_or(0);
    out.version = num("version") as u32;
    out.downloads = num("downloads");
    out.finished = num("finished");
    out.failed = num("failed");
    out.cancelled = num("cancelled");
    out.picker_stall_secs = num("picker_stall_secs");
    out.picker_stall_windows = num("picker_stall_windows");
    out.recoveries_pause_unpause = num("recoveries_pause_unpause");
    out.recoveries_readd = num("recoveries_readd");
    out.total_duration_secs = num("total_duration_secs");
    out.bytes_initializing = num("bytes_initializing");
    out.bytes_live = num("bytes_live");
    if let Some(records) = map.get("records").and_then(serde_json::Value::as_array) {
        for r in records {
            let Some(r) = r.as_object() else { continue };
            let n = |k: &str| r.get(k).and_then(serde_json::Value::as_u64).unwrap_or(0);
            let s = |k: &str| r.get(k).and_then(serde_json::Value::as_str).unwrap_or("").to_string();
            out.records.push(DiagRecord {
                infohash: s("infohash"),
                outcome: s("outcome"),
                duration_secs: n("duration_secs"),
                done_bytes: n("done_bytes"),
                total_bytes: n("total_bytes"),
                picker_stall_secs: n("picker_stall_secs"),
                picker_stall_windows: n("picker_stall_windows"),
                recoveries_pause_unpause: n("recoveries_pause_unpause"),
                recoveries_readd: n("recoveries_readd"),
                bytes_initializing: n("bytes_initializing"),
                bytes_live: n("bytes_live"),
            });
        }
    }
    out
}

/// Save the diagnostics, owner-only like the health records beside it (see
/// `secret::write_private`). The file stays small (cumulative totals plus the newest
/// records), so it is rewritten whole; a failed save loses nothing but the record.
fn save_diagnostics(path: &Path, diag: &DiagFile) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let records: Vec<serde_json::Value> = diag
        .records
        .iter()
        .map(|r| {
            serde_json::json!({
                "infohash": r.infohash,
                "outcome": r.outcome,
                "duration_secs": r.duration_secs,
                "done_bytes": r.done_bytes,
                "total_bytes": r.total_bytes,
                "picker_stall_secs": r.picker_stall_secs,
                "picker_stall_windows": r.picker_stall_windows,
                "recoveries_pause_unpause": r.recoveries_pause_unpause,
                "recoveries_readd": r.recoveries_readd,
                "bytes_initializing": r.bytes_initializing,
                "bytes_live": r.bytes_live,
            })
        })
        .collect();
    let value = serde_json::json!({
        "version": diag.version,
        "downloads": diag.downloads,
        "finished": diag.finished,
        "failed": diag.failed,
        "cancelled": diag.cancelled,
        "picker_stall_secs": diag.picker_stall_secs,
        "picker_stall_windows": diag.picker_stall_windows,
        "recoveries_pause_unpause": diag.recoveries_pause_unpause,
        "recoveries_readd": diag.recoveries_readd,
        "total_duration_secs": diag.total_duration_secs,
        "bytes_initializing": diag.bytes_initializing,
        "bytes_live": diag.bytes_live,
        "records": records,
    });
    let bytes = serde_json::to_vec(&value).map_err(std::io::Error::other)?;
    crate::secret::write_private(path, &bytes)
}

/// Serializes the load-modify-save of the diagnostics file, so two downloads ending
/// together cannot each fold into a stale copy and lose the other's record.
static DIAG_LOCK: Mutex<()> = Mutex::new(());

/// Fold one download's counters into the diagnostics file at `path`. Best-effort by
/// design: diagnostics must never fail (or slow) the download they describe, so a
/// save that cannot be written is simply lost, like the health records' saves.
fn record_diagnostics(path: &Path, record: DiagRecord) {
    let _guard = DIAG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut diag = load_diagnostics(path);
    diag.version = 1;
    diag.downloads = diag.downloads.saturating_add(1);
    match record.outcome.as_str() {
        "finished" => diag.finished = diag.finished.saturating_add(1),
        "failed" => diag.failed = diag.failed.saturating_add(1),
        "cancelled" => diag.cancelled = diag.cancelled.saturating_add(1),
        _ => {}
    }
    diag.picker_stall_secs = diag.picker_stall_secs.saturating_add(record.picker_stall_secs);
    diag.picker_stall_windows = diag.picker_stall_windows.saturating_add(record.picker_stall_windows);
    diag.recoveries_pause_unpause = diag.recoveries_pause_unpause.saturating_add(record.recoveries_pause_unpause);
    diag.recoveries_readd = diag.recoveries_readd.saturating_add(record.recoveries_readd);
    diag.total_duration_secs = diag.total_duration_secs.saturating_add(record.duration_secs);
    diag.bytes_initializing = diag.bytes_initializing.saturating_add(record.bytes_initializing);
    diag.bytes_live = diag.bytes_live.saturating_add(record.bytes_live);
    diag.records.push(record);
    let excess = diag.records.len().saturating_sub(DIAG_MAX_RECORDS);
    diag.records.drain(..excess);
    let _ = save_diagnostics(path, &diag);
}

/// Save one download's counters at `path` (nowhere when it is `None`, as in the tests'
/// own sessions, which must not write the player's real diagnostics file).
fn persist_diagnostics(
    path: Option<&Path>,
    watch: &DiagWatch,
    infohash: &str,
    outcome: &str,
    duration_secs: u64,
    done_bytes: u64,
    total_bytes: u64,
) {
    let Some(path) = path else { return };
    record_diagnostics(
        path,
        DiagRecord {
            infohash: infohash.to_string(),
            outcome: outcome.to_string(),
            duration_secs,
            done_bytes,
            total_bytes,
            picker_stall_secs: watch.picker_stall_secs,
            picker_stall_windows: watch.picker_stall_windows,
            recoveries_pause_unpause: watch.recoveries_pause_unpause,
            recoveries_readd: watch.recoveries_readd,
            bytes_initializing: watch.bytes_initializing,
            bytes_live: watch.bytes_live,
        },
    );
}

/// The diagnostics totals as a few plain lines, for a log or a report: how many
/// downloads were recorded, how long they sat live at 0 B/s with a peer connected,
/// and how often the watchdog restarted them. Reads the same numbers the file keeps;
/// it adds no count of its own.
pub fn summarize_diagnostics(diag: &DiagFile) -> String {
    format!(
        "Torrent diagnostics: {} downloads ({} finished, {} failed, {} cancelled)\n\
         picker stalls: {}s in {} windows (live, 0 B/s, at least one peer)\n\
         watchdog recoveries: {} pause/unpause, {} re-add\n\
         duration: {}s total\n\
         bytes: {} initializing, {} live\n\
         records kept: {} (newest)",
        diag.downloads,
        diag.finished,
        diag.failed,
        diag.cancelled,
        diag.picker_stall_secs,
        diag.picker_stall_windows,
        diag.recoveries_pause_unpause,
        diag.recoveries_readd,
        diag.total_duration_secs,
        diag.bytes_initializing,
        diag.bytes_live,
        diag.records.len(),
    )
}

/// The live half of a `BtProgress`, in plain numbers, before it is combined with the
/// selected files' bytes.
#[derive(Debug, Clone, Copy, PartialEq)]
struct LiveSample {
    live_peers: u64,
    live_seeders: u64,
    seen_peers: u64,
    eta_secs: Option<u64>,
}

/// librqbit's time remaining, in seconds. Its duration wrapper keeps the seconds private
/// and only hands them out serialized (`{duration: {secs, nanos}, human_readable}`), so
/// they are read back from that form instead of parsing its display text.
fn eta_secs_from_json(value: &serde_json::Value) -> Option<u64> {
    value.get("duration")?.get("secs")?.as_u64()
}

fn eta_secs_of(live: &LiveStats) -> Option<u64> {
    let remaining = live.time_remaining.as_ref()?;
    let value = serde_json::to_value(remaining).ok()?;
    eta_secs_from_json(&value)
}

/// One poll of librqbit's stats as the progress this module reports: our selection stays
/// the measure (done clamped to the selected total, per-file numbers only for the selected
/// files and clamped to each file's length), while speed, peer counts and the estimate
/// come from the live stats librqbit already computes. While the torrent is still
/// initializing there are no live stats, so those read 0/None and every selected file
/// reads 0 bytes had.
fn bt_progress(
    selected_total: u64,
    stats: &TorrentStats,
    selected: &[usize],
    selected_lens: &[u64],
) -> BtProgress {
    let sample = stats.live.as_ref().map(|live| {
        let peers = &live.snapshot.peer_stats;
        LiveSample {
            live_peers: u64::from(peers.live),
            live_seeders: u64::from(peers.live_seeders),
            seen_peers: u64::from(peers.seen),
            eta_secs: eta_secs_of(live),
        }
    });
    let file_progress = selected
        .iter()
        .zip(selected_lens)
        .map(|(&i, &len)| stats.file_progress.get(i).copied().unwrap_or(0).min(len))
        .collect();
    BtProgress {
        done_bytes: stats.progress_bytes.min(selected_total),
        total_bytes: selected_total,
        speed_bps: stats.live.as_ref().map_or(0, |l| l.download_speed.as_bytes()),
        live_peers: sample.map_or(0, |s| s.live_peers),
        live_seeders: sample.map_or(0, |s| s.live_seeders),
        seen_peers: sample.map_or(0, |s| s.seen_peers),
        eta_secs: sample.and_then(|s| s.eta_secs),
        file_progress,
    }
}

/// The upload ratelimit for a download-only client: the smallest the API allows, under the
/// `disable-upload` enforcement that refuses piece requests outright.
fn upload_floor() -> LimitsConfig {
    LimitsConfig { upload_bps: std::num::NonZeroU32::new(1), download_bps: None }
}

/// Ratelimits for one download: uploads stay at the floor above whatever happens, and the
/// download side takes the caller's limit (bytes a second, 0 for none) as librqbit counts
/// it — clamped into its `NonZeroU32` instead of wrapping on an absurd value.
fn torrent_limits(download_bps: u64) -> LimitsConfig {
    let download_bps = u32::try_from(download_bps.min(u64::from(u32::MAX))).ok().and_then(std::num::NonZeroU32::new);
    LimitsConfig { upload_bps: std::num::NonZeroU32::new(1), download_bps }
}

/// Whether a torrent file is one the install pipeline itself unpacks or places whole: the
/// archive kinds `assets::kind` names for `install::unpack` (zip, 7z, rar and the tarballs),
/// plus the disc images `.iso`/`.img` that `place_source_download` puts in whole as a
/// player's copy. Extensions the pipeline has no unpacker for (a bare `.tar`, a `.bz2`) are
/// not guessed at here.
fn is_archive(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let lower = name.to_lowercase();
    crate::assets::kind(&lower).is_some_and(|k| matches!(k, "zip" | "7z" | "rar" | "tar.gz" | "tar.xz" | "tar.zst"))
        || lower.ends_with(".iso")
        || lower.ends_with(".img")
}

/// Whether a file is the sample/trailer junk torrent packs carry beside the game: anything
/// under a `sample`/`samples` folder, a base name starting with sample/trailer/teaser, or a
/// video (.mp4/.mkv/.avi) with one of those words anywhere in its name. Nothing else is
/// junk — no filtering by size, and no generic .txt/.md exclusion, because a readme can be
/// what a setup step reads.
fn is_obvious_junk(path: &Path) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect();
    let Some(base) = parts.last() else { return false };
    let folders = &parts[..parts.len() - 1];
    if folders.iter().any(|d| d == "sample" || d == "samples") {
        return true;
    }
    if ["sample", "trailer", "teaser"].iter().any(|w| base.starts_with(w)) {
        return true;
    }
    let video = [".mp4", ".mkv", ".avi"].iter().any(|e| base.ends_with(e));
    video && ["sample", "trailer", "teaser"].iter().any(|w| base.contains(w))
}

/// The files of a torrent a download should actually take, by index into `meta.files`, in
/// torrent order. Torrent packs usually carry the game plus loose extras nobody installs
/// from, so:
///
/// - when the archives (see `is_archive`) make up at least 90% of the torrent, only those
///   archives are taken: the game is in them, and the samples/posters/notes beside them
///   are not downloaded at all;
/// - otherwise every file is taken except the obvious sample/trailer junk
///   (see `is_obvious_junk`): a loose game folder keeps everything it shipped with.
///
/// The selection is never empty for a torrent that has files (a torrent of nothing but
/// junk falls back to all of it), and it is a pure function of the metadata, so a resumed
/// download recomputes exactly the selection its paused run started with. Keeping the
/// rules this blunt is deliberate: they follow the pack's shape, never a game's name.
pub fn select_files(meta: &TorrentMeta) -> Vec<usize> {
    let all: Vec<usize> = (0..meta.files.len()).collect();
    if all.is_empty() {
        return all;
    }
    // u128 sums and a cross-multiplied comparison: neither the sums nor the 90% check can
    // overflow on a torrent of any size a u64 length can name.
    let total: u128 = meta.files.iter().map(|f| u128::from(f.len)).sum();
    let archives: Vec<usize> = meta
        .files
        .iter()
        .enumerate()
        .filter(|(_, f)| is_archive(&f.relative_path))
        .map(|(i, _)| i)
        .collect();
    let archive_total: u128 = archives.iter().map(|&i| u128::from(meta.files[i].len)).sum();
    if !archives.is_empty() && total > 0 && archive_total * 10 >= total * 9 {
        return archives;
    }
    let kept: Vec<usize> = meta
        .files
        .iter()
        .enumerate()
        .filter(|(_, f)| !is_obvious_junk(&f.relative_path))
        .map(|(i, _)| i)
        .collect();
    if kept.is_empty() { all } else { kept }
}

/// One file of a torrent as the file-choice step shows it: its index into `TorrentMeta::files`
/// (the selection's own numbering), its path inside the torrent and its length.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TorrentFileChoice {
    pub index: usize,
    pub name: String,
    pub size: u64,
}

/// Every file of `meta` as a choice for the player, in torrent order. The name is the torrent
/// path with `/` separators, whatever platform reads it.
pub fn file_choices(meta: &TorrentMeta) -> Vec<TorrentFileChoice> {
    meta.files
        .iter()
        .enumerate()
        .map(|(index, f)| TorrentFileChoice {
            index,
            name: f
                .relative_path
                .components()
                .filter_map(|c| match c {
                    Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/"),
            size: f.len,
        })
        .collect()
}

/// A player's choice checked against a torrent's metadata: sorted, deduplicated, and refused
/// when it picks nothing ("No file selected.") or names a file the torrent doesn't have. The
/// answer is the selection a download then takes exactly, instead of `select_files`' rule.
pub fn validate_selection(meta: &TorrentMeta, selection: &[usize]) -> Res<Vec<usize>> {
    let mut picked: Vec<usize> = selection.to_vec();
    picked.sort_unstable();
    picked.dedup();
    if picked.is_empty() {
        return Err(Error::Msg("No file selected.".into()));
    }
    if let Some(&bad) = picked.iter().find(|&&i| i >= meta.files.len()) {
        return Err(Error::Msg(format!("That torrent has no file number {bad}.")));
    }
    Ok(picked)
}

/// The bytes a selection would download, over the selected files' lengths. Indices are taken
/// as `validate_selection` left them (in range, no repeats); an out-of-range one counts nothing
/// rather than panicking, so a stale journal choice can never crash the guard that reads it.
pub fn selection_total(meta: &TorrentMeta, selection: &[usize]) -> u64 {
    selection.iter().fold(0u64, |acc, &i| acc.saturating_add(meta.files.get(i).map(|f| f.len).unwrap_or(0)))
}

/// Options for a download-only session with no network discovery at all: no listener, no
/// DHT, no local discovery, no uploads. The tests' leech sessions are built exactly like
/// this and pointed at a loopback seeder as their only peer.
fn download_only_options() -> SessionOptions {
    SessionOptions {
        dht: None,
        listen: None,
        disable_local_service_discovery: true,
        disable_upload: true,
        ratelimits: upload_floor(),
        ..Default::default()
    }
}

/// Options for the shared session every real download goes through: download-only like
/// above, plus DHT on — a magnet link carries no peers of its own, and without DHT the
/// launcher would have nobody to ask for its metadata. Still no listener (no incoming
/// port) and no uploads. Local service discovery is on (the test sessions keep it off,
/// being pointed at their loopback peer directly): another launcher on the same home
/// network seeding or leeching the same torrent is found over the LAN instead of being
/// missed until DHT or a tracker answers — discovery only announces and listens for
/// announcements, it opens no incoming port of its own.
fn shared_options() -> SessionOptions {
    let mut opts = download_only_options();
    opts.dht = Some(Default::default());
    opts.disable_local_service_discovery = false;
    opts
}

/// Turn persistence and fastresume on together for `folder`. They are one choice, not two:
/// persistence without fastresume restores the torrents at the next launch but makes each
/// one re-hash everything it has (librqbit's non-persistent bitfield factory), while
/// fastresume without persistence has nothing to resume from.
fn with_fast_resume(mut opts: SessionOptions, folder: PathBuf) -> SessionOptions {
    opts.fastresume = true;
    opts.persistence = Some(SessionPersistenceConfig::Json { folder: Some(folder) });
    opts
}

/// The shared session's options with persistence and fastresume on in `folder`: the same
/// download-only, listener-less, DHT-on session as `shared_options`, plus resume after a
/// restart (see the module doc for the guards that assumption needs).
fn persistent_shared_options(folder: PathBuf) -> SessionOptions {
    with_fast_resume(shared_options(), folder)
}

/// Where the shared session's persisted state lives: `torrent-session` inside the same
/// data folder the diagnostics file sits in (see `diagnostics_path`), never a temp folder —
/// a resume only survives a restart if the state does. `None` when that folder cannot be
/// worked out, in which case the shared session simply runs unpersisted.
fn session_state_folder() -> Option<PathBuf> {
    crate::data_dir_early().map(|d| d.join("torrent-session"))
}

/// Move an unreadable `session.json` in `folder` aside (`session.json.bad-<secs>-<pid>`),
/// keeping it for a later look instead of deleting it, and say whether one was moved.
///
/// A corrupt state file otherwise takes the whole session down at creation (librqbit
/// propagates its JSON error out of `Session::new_with_opts`), so no torrent could ever be
/// downloaded again until somebody found and removed the file by hand. The restart that
/// follows starts from empty state — a paused download rechecks its files in full, which
/// `verify_selected_pieces` makes safe — and the moved file is simply lost resume state,
/// never data. Only a state that actually failed to parse is moved: a creation error for
/// another reason (a network bind, say) leaves a good state file where it is.
fn quarantine_unreadable_state(folder: &Path, err_text: &str) -> bool {
    let state = folder.join("session.json");
    if !state.is_file() {
        return false;
    }
    let unreadable = err_text.contains("deserializing session database")
        || std::fs::read_to_string(&state)
            .map(|text| serde_json::from_str::<serde_json::Value>(&text).is_err())
            .unwrap_or(true);
    if !unreadable {
        return false;
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let aside = folder.join(format!("session.json.bad-{secs}-{}", std::process::id()));
    match std::fs::rename(&state, &aside) {
        Ok(()) => {
            eprintln!(
                "Torrent session state {} was unreadable; moved aside to {}.",
                state.display(),
                aside.display()
            );
            true
        }
        Err(_) => false,
    }
}

/// The error a session that would not start is reported as, with librqbit's context chain.
fn session_start_error<E: std::fmt::Display>(e: &E) -> Error {
    Error::Msg(format!("Couldn't start torrent downloads: {e:#}"))
}

/// Create a session through `make_opts`, quarantining an unreadable persisted state file
/// and retrying once with empty state when there is one (see
/// `quarantine_unreadable_state`); any other failure is reported as it stands. `make_opts`
/// is called per attempt because a failed creation consumes the options it was given.
async fn new_session_with_quarantine(
    default_folder: PathBuf,
    make_opts: impl Fn() -> SessionOptions,
    state_folder: Option<&Path>,
) -> Res<Arc<Session>> {
    match Session::new_with_opts(default_folder.clone(), make_opts()).await {
        Ok(session) => Ok(session),
        Err(e) => {
            let quarantined = state_folder.is_some_and(|f| quarantine_unreadable_state(f, &format!("{e:#}")));
            if !quarantined {
                return Err(session_start_error(&e));
            }
            Session::new_with_opts(default_folder, make_opts())
                .await
                .map_err(|e| session_start_error(&e))
        }
    }
}

static SESSION: OnceLock<Arc<Session>> = OnceLock::new();

/// The one session every download through this module shares, started on first use. Its
/// default folder is never written to: every download names its own output folder. Its
/// persisted state, when a data folder is available, lives in `session_state_folder`;
/// without one it runs unpersisted rather than in a temp folder a restart would lose.
async fn session() -> Res<Arc<Session>> {
    if let Some(s) = SESSION.get() {
        return Ok(s.clone());
    }
    let folder = std::env::temp_dir().join("recompdeck-torrent");
    let made = match session_state_folder() {
        Some(state_folder) => {
            let make_folder = state_folder.clone();
            new_session_with_quarantine(
                folder,
                move || persistent_shared_options(make_folder.clone()),
                Some(&state_folder),
            )
            .await?
        }
        None => Session::new_with_opts(folder, shared_options())
            .await
            .map_err(|e| Error::Msg(format!("Couldn't start torrent downloads: {e:#}")))?,
    };
    // Two callers racing first use may each build a session; the loser is dropped unused.
    let _ = SESSION.set(made);
    Ok(SESSION.get().unwrap().clone())
}

fn cancelled(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::Relaxed)
}

/// Awaits `fut`, but bounds the wait: the caller's `timeout`, or `cancel` set, ends it with a
/// plain error instead of waiting forever on a peer that never answers.
async fn bounded<F>(fut: F, timeout: Duration, cancel: &AtomicBool, what: &str) -> Res<F::Output>
where
    F: Future,
{
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    tokio::pin!(fut);
    let deadline = tokio::time::Instant::now() + timeout;
    let step = Duration::from_millis(50);
    loop {
        tokio::select! {
            out = &mut fut => return Ok(out),
            _ = tokio::time::sleep_until(deadline) => {
                return Err(Error::Msg(format!(
                    "Timed out after {} seconds waiting for {what}.",
                    timeout.as_secs()
                )));
            }
            _ = tokio::time::sleep(step) => {
                if cancelled(cancel) {
                    return Err(Error::Cancelled);
                }
            }
        }
    }
}

fn meta_from(listed: &ListOnlyResponse) -> TorrentMeta {
    let files = listed
        .info
        .iter_file_details()
        .map(|d| TorrentFile { relative_path: d.filename.to_pathbuf(), len: d.len })
        .collect::<Vec<_>>();
    let total_bytes = listed.info.lengths().total_length();
    TorrentMeta { infohash: listed.info_hash.as_string(), files, total_bytes }
}

/// A torrent's metadata can carry `../` paths; they must never be joined onto the output
/// folder, or a torrent could write outside it.
fn check_relative(path: &Path) -> Res<()> {
    let plain = !path.as_os_str().is_empty()
        && path.components().all(|c| matches!(c, Component::Normal(_)));
    if plain {
        Ok(())
    } else {
        Err(Error::Msg(format!("The torrent has an unsafe file path: {}", path.display())))
    }
}

/// The per-piece SHA-1 hashes a torrent's metadata declares, and the piece length they
/// were taken over. Kept beside `TorrentMeta` (whose public shape stays file-and-size
/// only) so the final integrity recheck (`verify_selected_pieces`) compares exactly what
/// the torrent itself declares.
#[derive(Debug, Clone, PartialEq)]
struct PieceHashes {
    piece_length: u64,
    hashes: Vec<[u8; 20]>,
}

fn piece_hashes_of(listed: &ListOnlyResponse) -> PieceHashes {
    let info = listed.info.info();
    let hashes = info
        .pieces
        .as_ref()
        .chunks(20)
        .filter(|chunk| chunk.len() == 20)
        .map(|chunk| {
            let mut hash = [0u8; 20];
            hash.copy_from_slice(chunk);
            hash
        })
        .collect();
    PieceHashes { piece_length: u64::from(info.piece_length), hashes }
}

/// The list-only core behind `metadata`, against a caller-supplied session (the tests seed and
/// leech locally with their own sessions). Also returns the .torrent bytes, so a download that
/// follows does not resolve a magnet link a second time, and the metadata's piece hashes
/// for `download_with`'s final recheck.
async fn metadata_with(
    session: &Arc<Session>,
    source: &TorrentSource,
    timeout: Duration,
    cancel: &AtomicBool,
    initial_peers: Option<Vec<SocketAddr>>,
) -> Res<(TorrentMeta, Vec<u8>, PieceHashes)> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    let opts = AddTorrentOptions { list_only: true, initial_peers, ..Default::default() };
    let fut = session.add_torrent(source.to_add(), Some(opts));
    let resp = bounded(fut, timeout, cancel, "the torrent's information").await?;
    let resp = resp.map_err(|e| Error::Msg(format!("Couldn't read that torrent: {e:#}")))?;
    match resp {
        AddTorrentResponse::ListOnly(listed) => {
            for f in listed.info.iter_file_details() {
                check_relative(&f.filename.to_pathbuf())?;
            }
            let torrent_bytes = listed.torrent_bytes.to_vec();
            Ok((meta_from(&listed), torrent_bytes, piece_hashes_of(&listed)))
        }
        _ => Err(Error::Msg("Couldn't read that torrent's information.".into())),
    }
}

/// What a finished download leaves behind: the files on disk, and how many bytes were uploaded
/// getting them (zero for a download-only client; the tests assert exactly that).
#[derive(Debug)]
struct Outcome {
    paths: Vec<PathBuf>,
    uploaded_bytes: u64,
}

/// Adds a torrent for downloading by its already-resolved bytes and takes its handle,
/// unpaused: a torrent an earlier paused run left paused in this session transfers again
/// from its files, but only once running (a fresh torrent is already running, so the
/// unpause is a no-op there). Used for the first add and for a stall watchdog re-add
/// alike, so both start the torrent exactly the same way.
async fn add_selected(
    session: &Arc<Session>,
    torrent_bytes: &[u8],
    opts: AddTorrentOptions,
) -> Res<Arc<ManagedTorrent>> {
    let add = AddTorrent::TorrentFileBytes(torrent_bytes.to_vec().into());
    let resp = session
        .add_torrent(add, Some(opts))
        .await
        .map_err(|e| Error::Msg(format!("Couldn't start that torrent: {e:#}")))?;
    let handle = resp
        .into_handle()
        .ok_or_else(|| Error::Msg("Couldn't start that torrent.".into()))?;
    let _ = session.unpause(&handle).await;
    Ok(handle)
}

/// Forget a torrent from the (persisted) session, keeping its files, so it cannot come
/// back at the next launch (see the module doc). Best-effort: a torrent that is not in
/// the session — the add that was being forgiven never landed, say — is already forgotten.
async fn forget_persisted(session: &Arc<Session>, infohash: &str) {
    if let Ok(id) = torrent_id(infohash) {
        let _ = session.delete(id, false).await;
    }
}

/// The error a piece that does not match the torrent's declared hash is reported as:
/// `relative` is the first selected file the piece touches.
fn integrity_error(out_dir: &Path, relative: &Path) -> Error {
    Error::Msg(format!(
        "Downloaded file {} failed its integrity check.",
        out_dir.join(relative).display()
    ))
}

/// The file behind the cached handle in `verify_selected_pieces`: reopens only when the
/// piece walk moves to a different file, which for long runs inside one file is most
/// pieces not opening anything at all.
fn cached_file<'a>(
    open: &'a mut Option<(usize, std::fs::File)>,
    index: usize,
    path: &Path,
) -> Res<&'a mut std::fs::File> {
    let stale = !matches!(open, Some((i, _)) if *i == index);
    if stale {
        *open = Some((index, std::fs::File::open(path)?));
    }
    Ok(&mut open.as_mut().expect("just opened or still open").1)
}

/// The final integrity recheck every finished download goes through before its paths are
/// handed back: re-hash, piece by piece in bounded reads, each piece that covers any of
/// the selected files, against the hashes the metadata declares. A piece straddling a
/// selected and an unselected file is hashed whole — both segments are on disk (the
/// unselected file is still the placeholder librqbit wrote the piece into; its removal
/// happens in the caller, after this) — while a piece covering only unselected files is
/// never read. Any mismatch or short read fails with the integrity error naming the
/// first selected file the piece touches, and the caller returns no paths.
///
/// This pass is what makes fastresume safe to use (see the module doc): it is the only
/// check that sees a corrupt-but-readable piece a resumed torrent believes it has.
/// Pieces are walked in torrent order, files strictly forward, so only the current
/// file is ever open and a piece's bytes are hashed as they stream past.
fn verify_selected_pieces(
    out_dir: &Path,
    meta: &TorrentMeta,
    selected: &[usize],
    pieces: &PieceHashes,
) -> Res<()> {
    // A selection of nothing (or only empty files) has no pieces to check.
    let selected_total: u64 = selected.iter().fold(0u64, |acc, &i| acc.saturating_add(meta.files[i].len));
    if selected_total == 0 {
        return Ok(());
    }
    let piece_length = pieces.piece_length;
    if piece_length == 0 {
        return Err(Error::Msg("That torrent's information couldn't be read.".into()));
    }
    // Each file's offset in the torrent stream (the concatenation of every file, selected
    // or not): a piece's bytes may come from several files, so this is the map from a
    // piece to the on-disk segments that compose it.
    let mut offsets: Vec<u64> = Vec::with_capacity(meta.files.len());
    let mut at = 0u64;
    for f in &meta.files {
        offsets.push(at);
        at = at.saturating_add(f.len);
    }
    let total_stream = at;
    let chosen: std::collections::HashSet<usize> = selected.iter().copied().collect();
    // The piece ranges the selection touches, merged: neighbouring files sharing a
    // boundary piece (or abutting pieces) become one range walked once.
    let mut order: Vec<usize> = selected.to_vec();
    order.sort_unstable();
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    for &i in &order {
        let len = meta.files[i].len;
        if len == 0 {
            continue;
        }
        let first = offsets[i] / piece_length;
        let past_last = offsets[i].saturating_add(len).div_ceil(piece_length);
        match ranges.last_mut() {
            Some((_, last)) if first <= *last => *last = (*last).max(past_last),
            _ => ranges.push((first, past_last)),
        }
    }
    let mut first_file = 0usize;
    let mut open: Option<(usize, std::fs::File)> = None;
    for &(first_piece, past_last) in &ranges {
        for piece in first_piece..past_last {
            let Some(expected) = pieces.hashes.get(piece as usize) else {
                return Err(Error::Msg("That torrent's information couldn't be read.".into()));
            };
            let stream_start = piece.saturating_mul(piece_length);
            let stream_end = stream_start.saturating_add(piece_length).min(total_stream);
            while first_file < meta.files.len()
                && offsets[first_file].saturating_add(meta.files[first_file].len) <= stream_start
            {
                first_file += 1;
            }
            let mut hasher = Sha1::new();
            let mut named: Option<&Path> = None;
            let mut fi = first_file;
            while fi < meta.files.len() && offsets[fi] < stream_end {
                let file_start = offsets[fi];
                let file_len = meta.files[fi].len;
                let file_end = file_start.saturating_add(file_len);
                if file_len > 0 && file_end > stream_start {
                    if chosen.contains(&fi) && named.is_none() {
                        named = Some(&meta.files[fi].relative_path);
                    }
                    let seg_start = file_start.max(stream_start);
                    let seg_end = file_end.min(stream_end);
                    let path = out_dir.join(&meta.files[fi].relative_path);
                    let file = cached_file(&mut open, fi, &path)?;
                    file.seek(SeekFrom::Start(seg_start - file_start))?;
                    let mut remaining = seg_end - seg_start;
                    let mut buf = [0u8; 64 * 1024];
                    while remaining > 0 {
                        let want = remaining.min(buf.len() as u64) as usize;
                        let read = file.read(&mut buf[..want])?;
                        if read == 0 {
                            break;
                        }
                        hasher.update(&buf[..read]);
                        remaining -= read as u64;
                    }
                    if remaining > 0 {
                        let relative = named.unwrap_or(&meta.files[fi].relative_path);
                        return Err(integrity_error(out_dir, relative));
                    }
                }
                fi += 1;
            }
            if hasher.finalize().as_slice() != expected.as_slice() {
                return Err(match named {
                    Some(relative) => integrity_error(out_dir, relative),
                    None => Error::Msg("A downloaded file failed its integrity check.".into()),
                });
            }
        }
    }
    Ok(())
}

/// The download core behind `download`, against a caller-supplied session. Cancelling pauses
/// the torrent and leaves its files (and its persisted entry) in place, so a later run
/// resumes from them. A run that ends any other way forgets the torrent — verified
/// success, a download error, a given-up stall — so nothing finished resurrects from the
/// persisted session at the next launch; deleting its files stays the install wiring's
/// call, exactly as before.
async fn download_with(
    session: &Arc<Session>,
    source: &TorrentSource,
    out_dir: &Path,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(BtProgress) + Send + Sync),
    initial_peers: Option<Vec<SocketAddr>>,
    disable_trackers: bool,
    download_limit_bps: u64,
    diag_path: Option<&Path>,
    requested: Option<&[usize]>,
) -> Res<Outcome> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    // Resolve first: the file list to verify against is known before any byte lands, and for a
    // magnet link the peers are asked once, not twice.
    let (meta, torrent_bytes, pieces) = metadata_with(
        session,
        source,
        DEFAULT_METADATA_TIMEOUT,
        cancel,
        initial_peers.clone(),
    )
    .await?;
    for f in &meta.files {
        check_relative(&f.relative_path)?;
    }
    let out = out_dir
        .to_str()
        .ok_or_else(|| Error::Msg("The download folder isn't a usable path.".into()))?
        .to_string();
    std::fs::create_dir_all(out_dir)?;
    // Only the selected files are downloaded; progress and the anticipated finish are about
    // those bytes, not the whole torrent the caller guarded against from `metadata`. The
    // selection is the caller's own when it gave one (the player's choice, already checked —
    // checked again here, so an empty or stale choice fails before any byte lands), and
    // `select_files`' rule otherwise. The speed limit is the caller's snapshot at this start:
    // librqbit fixes a torrent's ratelimits when it creates the torrent and offers no
    // per-torrent update, so a later change applies to the next download.
    let selected = match requested {
        Some(choice) => validate_selection(&meta, choice)?,
        None => select_files(&meta),
    };
    let selected_total: u64 = selection_total(&meta, &selected);
    let selected_lens: Vec<u64> = selected.iter().map(|&i| meta.files[i].len).collect();
    // The same options for the first add and for a watchdog re-add: same selection, same
    // folder, same snapshot of the speed limit, same initial peers.
    let make_opts = || AddTorrentOptions {
        overwrite: true,
        only_files: Some(selected.clone()),
        output_folder: Some(out.clone()),
        initial_peers: initial_peers.clone(),
        disable_trackers,
        ratelimits: torrent_limits(download_limit_bps),
        ..Default::default()
    };
    let mut handle = match add_selected(session, &torrent_bytes, make_opts()).await {
        Ok(handle) => handle,
        Err(e) => {
            // The add may have landed in the persisted session before failing; a retry
            // re-adds from the files (rechecking them), so forgetting costs time, never
            // correctness.
            forget_persisted(session, &meta.infohash).await;
            return Err(e);
        }
    };

    let started = std::time::Instant::now();
    let mut watch = StallWatch::new();
    // Local diagnostics for this download (see `DiagWatch`): fed the same samples as
    // the watchdog and saved when the poll loop ends, nowhere else. A download that
    // never reaches this loop (metadata or first add failed) leaves no record.
    let mut diag = DiagWatch::default();
    let mut last_done_bytes: u64 = 0;
    loop {
        if cancelled(cancel) {
            persist_diagnostics(diag_path, &diag, &meta.infohash, "cancelled", started.elapsed().as_secs(), last_done_bytes, selected_total);
            // Paused, not forgotten: the persisted entry (and the files) are what a later
            // run resumes from after a restart.
            let _ = session.pause(&handle).await;
            return Err(Error::Cancelled);
        }
        let stats = handle.stats();
        if let Some(e) = &stats.error {
            persist_diagnostics(diag_path, &diag, &meta.infohash, "failed", started.elapsed().as_secs(), last_done_bytes, selected_total);
            forget_persisted(session, &meta.infohash).await;
            return Err(Error::Msg(format!("The torrent download failed: {e}")));
        }
        // librqbit's own totals change meaning between its initializing state (the whole
        // torrent) and its live one (the selected files): report our selection throughout,
        // clamped, so checking a resumed download can never claim more than was selected.
        let p = bt_progress(selected_total, &stats, &selected, &selected_lens);
        let sample = StallSample {
            at_secs: started.elapsed().as_secs(),
            live: stats.live.is_some(),
            speed_bps: p.speed_bps,
            live_peers: p.live_peers,
            done_bytes: p.done_bytes,
        };
        let action = watch.on_sample(sample);
        diag.on_sample(sample);
        last_done_bytes = p.done_bytes;
        on_progress(p);
        if stats.finished {
            break;
        }
        // A stall (no speed, nobody connected, for a whole window once live) restarts
        // the torrent instead of waiting forever: pause/unpause first, then forget and
        // re-add from the bytes resolved above — the files already downloaded stay and
        // are rechecked, never re-asked for. The retries are bounded (see `StallWatch`);
        // spent, the download fails as a group error, as any other failure here does.
        match action {
            StallAction::None => {}
            StallAction::PauseUnpause => {
                diag.on_recovery(action);
                let _ = session.pause(&handle).await;
                let _ = session.unpause(&handle).await;
            }
            StallAction::ReAdd => {
                diag.on_recovery(action);
                let readded = match torrent_id(&meta.infohash) {
                    Ok(id) => {
                        let _ = session.delete(id, false).await;
                        add_selected(session, &torrent_bytes, make_opts()).await
                    }
                    Err(e) => Err(e),
                };
                match readded {
                    Ok(h) => handle = h,
                    Err(e) => {
                        persist_diagnostics(diag_path, &diag, &meta.infohash, "failed", started.elapsed().as_secs(), last_done_bytes, selected_total);
                        forget_persisted(session, &meta.infohash).await;
                        return Err(e);
                    }
                }
            }
            StallAction::GiveUp => {
                persist_diagnostics(diag_path, &diag, &meta.infohash, "failed", started.elapsed().as_secs(), last_done_bytes, selected_total);
                forget_persisted(session, &meta.infohash).await;
                return Err(Error::Msg(
                    "The torrent download stopped making progress, and restarting it didn't help.".into(),
                ));
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    // "finished" is the poll loop's ending (librqbit reported the torrent finished);
    // the on-disk size checks below can still fail the download afterwards.
    persist_diagnostics(diag_path, &diag, &meta.infohash, "finished", started.elapsed().as_secs(), last_done_bytes, selected_total);
    let uploaded_bytes = handle.stats().uploaded_bytes;
    // Only the selected files are verified and returned: they are what was downloaded, and
    // what the caller may place. The rest of the torrent was never asked for. Verification
    // is the size check that was already here, plus the final piece-hash recheck
    // (`verify_selected_pieces`) a fastresumed torrent needs before its files may be
    // served: either failing forgets the torrent like any other definitive failure, and
    // no path is returned for a file that did not verify.
    let verified: Res<Vec<PathBuf>> = (|| {
        let mut paths = Vec::new();
        for &i in &selected {
            let f = &meta.files[i];
            let path = out_dir.join(&f.relative_path);
            let on_disk = std::fs::metadata(&path)?.len();
            if on_disk != f.len {
                return Err(Error::Msg(format!(
                    "Downloaded file {} has the wrong size.",
                    path.display()
                )));
            }
            paths.push(path);
        }
        verify_selected_pieces(out_dir, &meta, &selected, &pieces)?;
        paths.sort();
        Ok(paths)
    })();
    let paths = match verified {
        Ok(paths) => paths,
        Err(e) => {
            forget_persisted(session, &meta.infohash).await;
            return Err(e);
        }
    };
    // librqbit's storage creates a file for every declared torrent file before downloading
    // any of them, selected or not: take the unselected ones away again, so a skipped
    // sample is absent from the folder (and from any whole-folder placing of it), not an
    // empty namesake. Every path here is a checked torrent-relative one inside `out_dir`.
    // This runs after the hash recheck on purpose: a piece straddling a selected and an
    // unselected file is hashed from both on-disk segments.
    let chosen: std::collections::HashSet<usize> = selected.iter().copied().collect();
    for (i, f) in meta.files.iter().enumerate() {
        if !chosen.contains(&i) {
            let _ = std::fs::remove_file(out_dir.join(&f.relative_path));
        }
    }
    // Verified: forget the torrent (files kept) before handing its paths back, so the
    // persisted session cannot resurrect a download that is already on disk complete.
    forget_persisted(session, &meta.infohash).await;
    Ok(Outcome { paths, uploaded_bytes })
}

/// What a torrent is called and how big, from a magnet link or .torrent bytes. Bounded by
/// `timeout` and by `cancel`; either one ends the wait with an error, never a hang.
pub async fn metadata(
    source: &TorrentSource,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Res<TorrentMeta> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    let (meta, _, _) = metadata_with(&session().await?, source, timeout, cancel, None).await?;
    Ok(meta)
}

/// Downloads the selected files of a torrent (see `select_files`) into `out_dir`, reporting
/// progress over those files' bytes as it goes. Existing files are reused, so an interrupted
/// download resumes with the same selection. Cancelling pauses the torrent and keeps its
/// files (and, in the shared session, its persisted entry, so the next launch resumes it);
/// a finished download is checked file by file (selected files only) and re-hashed piece
/// by piece against the metadata (see `verify_selected_pieces`) before its absolute
/// paths, sorted, are returned — and the torrent is then forgotten from the session,
/// files kept, so it does not come back at the next launch.
///
/// `download_limit_bps` is the caller's download-speed limit in bytes a second (0 for
/// none), snapshotted here at the start and applied to this torrent for its whole run;
/// uploads stay at the floor regardless. The caller owns where the number comes from (the
/// install wiring passes the lower of the player's `dl_limit_kbps` setting and any
/// per-download torrent limit, with the while-playing cap when a game is running at the
/// start, all converted): this module only applies it, once.
///
/// When the poll loop ends, its local counters (see `DiagWatch`) are folded into
/// `torrent-diagnostics.json` in the launcher's data folder, owner-only like the
/// sources' health records: picker-stall time (live, 0 B/s, a peer connected),
/// watchdog recoveries by kind, poll-loop duration and bytes per phase. The file is
/// local only — nothing in it is ever sent anywhere — and `summarize_diagnostics`
/// turns its totals into plain lines.
pub async fn download(
    source: &TorrentSource,
    out_dir: &Path,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(BtProgress) + Send + Sync),
    download_limit_bps: u64,
) -> Res<Vec<PathBuf>> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    let diag_path = diagnostics_path();
    let outcome = download_with(&session().await?, source, out_dir, cancel, on_progress, None, false, download_limit_bps, diag_path.as_deref(), None).await?;
    Ok(outcome.paths)
}

/// `download` with the player's own file choice instead of the automatic selection: exactly
/// the files of `selection` (indices into the torrent's metadata, checked by
/// `validate_selection` before any byte lands) are taken, and progress is over their bytes.
/// `None` is the automatic selection, as in `download`. A resumed download reuses the files
/// already in `out_dir` under this same selection, so the choice a paused run started with is
/// the one it finishes with.
pub async fn download_selected(
    source: &TorrentSource,
    out_dir: &Path,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(BtProgress) + Send + Sync),
    download_limit_bps: u64,
    selection: Option<&[usize]>,
) -> Res<Vec<PathBuf>> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    let diag_path = diagnostics_path();
    let outcome = download_with(&session().await?, source, out_dir, cancel, on_progress, None, false, download_limit_bps, diag_path.as_deref(), selection).await?;
    Ok(outcome.paths)
}

/// Whether a magnet link names only a v2 (BEP 52) torrent: it carries a `btmh` hash and no
/// `btih` one. The session lookups below (`pause`, `resume`, `delete` by infohash) speak
/// v1 ids only, so the install wiring refuses such a link as its own group instead of
/// downloading something it then cannot pause or forget by name.
pub fn v2_only_magnet(uri: &str) -> bool {
    let low = uri.to_lowercase();
    low.contains("urn:btmh:") && !low.contains("urn:btih:")
}

/// The downloads-folder name a torrent's files live under (`bt-{infohash}`). The infohash
/// comes back from metadata, so it is checked to be one plain component of hex characters:
/// a name built from it can then never point outside the downloads folder.
pub fn download_dir_name(infohash: &str) -> Res<String> {
    let plain = !infohash.is_empty() && infohash.chars().all(|c| c.is_ascii_hexdigit());
    if plain {
        Ok(format!("bt-{infohash}"))
    } else {
        Err(Error::Msg("That torrent's information couldn't be read.".into()))
    }
}

/// A hex infohash as the id librqbit's session looks torrents up by. Gone through a magnet
/// link's parser so the hex decoding stays librqbit's, not a second copy of it here.
fn torrent_id(infohash: &str) -> Res<TorrentIdOrHash> {
    let magnet = format!("magnet:?xt=urn:btih:{infohash}");
    let parsed = Magnet::parse(&magnet).ok().and_then(|m| m.as_id20());
    match parsed {
        Some(id) => Ok(TorrentIdOrHash::Hash(id)),
        None => Err(Error::Msg("That isn't a torrent infohash.".into())),
    }
}

async fn handle_of(session: &Arc<Session>, infohash: &str) -> Res<Arc<ManagedTorrent>> {
    let id = torrent_id(infohash)?;
    session
        .get(id)
        .ok_or_else(|| Error::Msg("That torrent isn't downloading.".into()))
}

/// Pauses a torrent this session is handling, by its hex infohash.
pub async fn pause(infohash: &str) -> Res<()> {
    let s = session().await?;
    let handle = handle_of(&s, infohash).await?;
    s.pause(&handle)
        .await
        .map_err(|e| Error::Msg(format!("Couldn't pause that torrent: {e:#}")))
}

/// Resumes a paused torrent this session is handling, by its hex infohash.
pub async fn resume(infohash: &str) -> Res<()> {
    let s = session().await?;
    let handle = handle_of(&s, infohash).await?;
    s.unpause(&handle)
        .await
        .map_err(|e| Error::Msg(format!("Couldn't resume that torrent: {e:#}")))
}

/// One live peer of a torrent, as librqbit's per-peer snapshot reports it: its address,
/// the state it is in, how it connected (TCP/uTP/SOCKS, when live), the client it says it
/// is, and the bytes fetched from and uploaded (always 0 here: download-only) to it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BtPeer {
    pub addr: String,
    pub state: String,
    pub kind: Option<String>,
    pub client: Option<String>,
    pub downloaded_bytes: u64,
    pub uploaded_bytes: u64,
}

/// The live peers of a torrent this session is handling, by its hex infohash, sorted by
/// address. librqbit's `Api` answers this from the session alone — no HTTP API server and
/// no listener come with it, so the download-only rule holds while asking.
pub async fn peers(infohash: &str) -> Res<Vec<BtPeer>> {
    peers_with(&session().await?, infohash).await
}

async fn peers_with(session: &Arc<Session>, infohash: &str) -> Res<Vec<BtPeer>> {
    let api = Api::new(session.clone(), None);
    let snapshot = api
        .api_peer_stats(torrent_id(infohash)?, Default::default())
        .map_err(|e| Error::Msg(format!("Those peers aren't available right now: {e}")))?;
    let mut out: Vec<BtPeer> = snapshot
        .peers
        .iter()
        .map(|(addr, p)| BtPeer {
            addr: addr.clone(),
            state: p.state.to_string(),
            kind: p.conn_kind.as_ref().map(|k| k.to_string()),
            client: p.client_name.clone(),
            downloaded_bytes: p.counters.fetched_bytes,
            uploaded_bytes: p.counters.uploaded_bytes,
        })
        .collect();
    out.sort_by(|a, b| a.addr.cmp(&b.addr));
    Ok(out)
}

/// Forgets a torrent this session is handling, by its hex infohash. Its files are deleted
/// only when `delete_files` says so.
pub async fn delete(infohash: &str, delete_files: bool) -> Res<()> {
    let s = session().await?;
    let id = torrent_id(infohash)?;
    s.delete(id, delete_files)
        .await
        .map_err(|e| Error::Msg(format!("Couldn't remove that torrent: {e:#}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use librqbit::spawn_utils::BlockingSpawner;
    use librqbit::{CreateTorrentOptions, ListenerMode, ListenerOptions, create_torrent};
    use std::io::Write;
    use std::net::Ipv4Addr;
    use std::sync::Mutex;

    // The repo's usual throwaway folder: unique per test, removed when the test ends.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("rl-torrent-{name}-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(bytes).unwrap();
    }

    /// One file's bytes: a repeating byte unique to the file, so a mix-up between files
    /// cannot pass.
    fn content(byte: u8, len: usize) -> Vec<u8> {
        vec![byte; len]
    }

    /// A seeder on loopback only: no DHT, no trackers, no discovery, an ephemeral port.
    /// Unlike the module's own sessions it must upload, or there is nothing to download.
    async fn seeder() -> (Arc<Session>, SocketAddr) {
        let listen = ListenerOptions {
            mode: ListenerMode::TcpOnly,
            listen_addr: (Ipv4Addr::LOCALHOST, 0).into(),
            ..Default::default()
        };
        let opts = SessionOptions {
            dht: None,
            disable_local_service_discovery: true,
            listen: Some(listen),
            ..Default::default()
        };
        // Unique per seeder: loopback tests run in parallel, and a shared session folder
        // let one test's seeder session interfere with another's.
        static NEXT_SEED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT_SEED.fetch_add(1, Ordering::Relaxed);
        let folder = std::env::temp_dir().join(format!("recompdeck-torrent-test-seed-{}-{n}", std::process::id()));
        let session = Session::new_with_opts(folder, opts).await.unwrap();
        let addr = session.listen_addr().unwrap();
        (session, addr)
    }

    /// A seeder that announces its real port to the test tracker: librqbit falls back to
    /// port 4240 in tracker announces when its listener was asked for an ephemeral port
    /// on loopback, so the port is probed first (bind, read, drop) and then given to the
    /// listener both as its bind and its announced port. The probe-to-bind race that
    /// leaves is retried a few times; a seeder that cannot bind simply tries another port.
    async fn seeder_with_announce() -> (Arc<Session>, SocketAddr) {
        for _ in 0..16 {
            let probe = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = probe.local_addr().unwrap().port();
            drop(probe);
            let listen = ListenerOptions {
                mode: ListenerMode::TcpOnly,
                listen_addr: (Ipv4Addr::LOCALHOST, port).into(),
                announce_port: Some(port),
                ..Default::default()
            };
            let opts = SessionOptions {
                dht: None,
                disable_local_service_discovery: true,
                listen: Some(listen),
                ..Default::default()
            };
            let folder = std::env::temp_dir().join("recompdeck-torrent-test-seed");
            if let Ok(session) = Session::new_with_opts(folder, opts).await {
                let addr = session.listen_addr().unwrap();
                assert_eq!(addr.port(), port);
                return (session, addr);
            }
        }
        panic!("no seeder could bind a probed loopback port");
    }

    /// A minimal UDP tracker on loopback (connect + announce, nothing else), running
    /// on its own thread for the life of the test process. The restart tests need it:
    /// a torrent a new session restores from persisted state gets no `initial_peers`
    /// (librqbit returns the already-managed handle without applying the new add's
    /// peer options), so the tracker the torrent itself announces to is the only way
    /// back to the seeder — exactly like DHT or a real tracker in production.
    fn start_udp_tracker() -> SocketAddr {
        let socket = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = socket.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut peers: std::collections::HashMap<[u8; 20], Vec<(u32, u16)>> = std::collections::HashMap::new();
            let mut buf = [0u8; 2048];
            loop {
                let Ok((len, src)) = socket.recv_from(&mut buf) else { continue };
                let req = &buf[..len];
                if req.len() < 16 {
                    continue;
                }
                let action = u32::from_be_bytes(req[8..12].try_into().unwrap());
                let txn: [u8; 4] = req[12..16].try_into().unwrap();
                let mut resp: Vec<u8> = Vec::new();
                match action {
                    0 => {
                        resp.extend_from_slice(&0u32.to_be_bytes());
                        resp.extend_from_slice(&txn);
                        resp.extend_from_slice(&0x1a2b_3c4d_5e6f_7788u64.to_be_bytes());
                    }
                    1 if req.len() >= 98 => {
                        let mut infohash = [0u8; 20];
                        infohash.copy_from_slice(&req[16..36]);
                        let announced_ip = u32::from_be_bytes(req[84..88].try_into().unwrap());
                        let ip = if announced_ip == 0 {
                            match src.ip() {
                                std::net::IpAddr::V4(v4) => u32::from(v4),
                                std::net::IpAddr::V6(_) => continue,
                            }
                        } else {
                            announced_ip
                        };
                        let announced_port = u16::from_be_bytes(req[96..98].try_into().unwrap());
                        let port = if announced_port == 0 { src.port() } else { announced_port };
                        let known = peers.entry(infohash).or_default();
                        if !known.contains(&(ip, port)) {
                            known.push((ip, port));
                        }
                        resp.extend_from_slice(&1u32.to_be_bytes());
                        resp.extend_from_slice(&txn);
                        resp.extend_from_slice(&60u32.to_be_bytes());
                        resp.extend_from_slice(&0u32.to_be_bytes());
                        resp.extend_from_slice(&(known.len() as u32).to_be_bytes());
                        for (peer_ip, peer_port) in known.iter() {
                            resp.extend_from_slice(&peer_ip.to_be_bytes());
                            resp.extend_from_slice(&peer_port.to_be_bytes());
                        }
                    }
                    _ => continue,
                }
                let _ = socket.send_to(&resp, src);
            }
        });
        addr
    }

    /// A seeded pack on loopback, ready to leech: the seed folder (kept alive by the
    /// caller), the .torrent bytes, the magnet, the infohash, the seeder's handle (for
    /// its uploaded-bytes counter), its session and its address. The files are given in
    /// `files` as (relative path, bytes); the caller decides the piece length, which
    /// the boundary-sensitive tests below rely on. The torrent announces to a local UDP
    /// tracker (see `start_udp_tracker`) and the seeder announces to it, so a leech
    /// session restarted over persisted state finds the seeder again on its own.
    async fn seeded_pack(
        name: &str,
        files: &[(&str, Vec<u8>)],
        piece_length: u32,
    ) -> (TempDir, Vec<u8>, String, String, Arc<ManagedTorrent>, Arc<Session>, SocketAddr) {
        let seed_dir = TempDir::new(name);
        let pack = seed_dir.path().join("pack");
        for (path, bytes) in files {
            write_file(&pack.join(path), bytes);
        }
        let tracker_addr = start_udp_tracker();
        let created = create_torrent(
            &pack,
            CreateTorrentOptions {
                piece_length: Some(piece_length),
                trackers: vec![format!("udp://{tracker_addr}")],
                ..Default::default()
            },
            &BlockingSpawner::new(1),
        )
        .await
        .unwrap();
        let torrent_bytes = created.as_bytes().unwrap().to_vec();
        let magnet = created.as_magnet().to_string();
        let infohash = created.info_hash().as_string();
        let (seed_session, seed_addr) = seeder_with_announce().await;
        let seed_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(pack.to_str().unwrap().to_string()),
            disable_trackers: false,
            ..Default::default()
        };
        let seed_handle = seed_session
            .add_torrent(AddTorrent::TorrentFileBytes(torrent_bytes.clone().into()), Some(seed_opts))
            .await
            .unwrap()
            .into_handle()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), seed_handle.wait_until_completed())
            .await
            .unwrap()
            .unwrap();
        // Let the seeder's first tracker announce land before any leech asks.
        tokio::time::sleep(Duration::from_millis(250)).await;
        (seed_dir, torrent_bytes, magnet, infohash, seed_handle, seed_session, seed_addr)
    }

    /// The loopback leech counterpart of the shared session's persistence: download-only
    /// like `download_only_options`, with fastresume over `state_folder`, so a test can
    /// let one session die and resume from a new one over the same state.
    async fn persistent_leech(state_folder: &Path, default_folder: &Path) -> Arc<Session> {
        let opts = with_fast_resume(download_only_options(), state_folder.to_path_buf());
        Session::new_with_opts(default_folder.to_path_buf(), opts).await.unwrap()
    }

    /// Download at `limit_bps` until at least `cancel_after` selected bytes are reported
    /// done, then cancel: the run ends paused with its files (and any persisted entry)
    /// in place, exactly like a player cancelling mid-download. Returns the progress
    /// reported at the cancel.
    async fn partially_download(
        session: Arc<Session>,
        source: TorrentSource,
        out_dir: PathBuf,
        seed_addr: SocketAddr,
        limit_bps: u64,
        cancel_after: u64,
    ) -> u64 {
        let done = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let done_seen = done.clone();
        let report = move |p: BtProgress| done_seen.store(p.done_bytes, Ordering::Relaxed);
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_seen = cancel.clone();
        let task = tokio::spawn(async move {
            download_with(
                &session,
                &source,
                &out_dir,
                &cancel_seen,
                &report,
                Some(vec![seed_addr]),
                false,
                limit_bps,
                None,
                None,
            )
            .await
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while done.load(Ordering::Relaxed) < cancel_after {
            assert!(std::time::Instant::now() < deadline, "download never reached {cancel_after} bytes");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        cancel.store(true, Ordering::Relaxed);
        let r = task.await.unwrap();
        assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
        done.load(Ordering::Relaxed)
    }

    /// A full download from `seed_addr`, asserting it ends within the usual bound.
    async fn full_download(
        session: &Arc<Session>,
        source: &TorrentSource,
        out_dir: &Path,
        seed_addr: SocketAddr,
    ) -> Outcome {
        let cancel = AtomicBool::new(false);
        let report = |_p: BtProgress| {};
        tokio::time::timeout(
            Duration::from_secs(60),
            download_with(session, source, out_dir, &cancel, &report, Some(vec![seed_addr]), false, 0, None, None),
        )
        .await
        .unwrap()
        .unwrap()
    }

    /// Flip every bit of the byte at `offset` in `path`, size unchanged.
    fn flip_byte(path: &Path, offset: usize) {
        let mut bytes = std::fs::read(path).unwrap();
        bytes[offset] ^= 0xFF;
        std::fs::write(path, &bytes).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn magnet_downloads_seeded_files_without_uploading() {
        // Seed tree: three files, one in a subfolder, sizes that cross piece boundaries.
        let seed_dir = TempDir::new("seed");
        let pack = seed_dir.path().join("pack");
        let files = [
            ("a.txt", content(b'a', 5_000)),
            ("sub/b.txt", content(b'b', 9_000)),
            ("c.txt", content(b'c', 3_000)),
        ];
        for (name, bytes) in &files {
            write_file(&pack.join(name), bytes);
        }
        let total: u64 = files.iter().map(|(_, b)| b.len() as u64).sum();

        let created = create_torrent(
            &pack,
            CreateTorrentOptions { piece_length: Some(16_384), ..Default::default() },
            &BlockingSpawner::new(1),
        )
        .await
        .unwrap();
        let torrent_bytes = created.as_bytes().unwrap().to_vec();
        let magnet = created.as_magnet().to_string();
        let infohash = created.info_hash().as_string();

        // Seed it from its own folder; the leech is told this peer directly, so no tracker,
        // DHT or discovery is involved anywhere.
        let (seed_session, seed_addr) = seeder().await;
        let seed_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(pack.to_str().unwrap().to_string()),
            disable_trackers: true,
            ..Default::default()
        };
        let seed_add = AddTorrent::TorrentFileBytes(torrent_bytes.clone().into());
        let seed_handle = seed_session
            .add_torrent(seed_add, Some(seed_opts))
            .await
            .unwrap()
            .into_handle()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), seed_handle.wait_until_completed())
            .await
            .unwrap()
            .unwrap();

        // Leech through this module's own code, on a session built exactly like the shared
        // one (download-only), pointed at the seeder as its only peer.
        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-leech"),
            download_only_options(),
        )
        .await
        .unwrap();
        let cancel = AtomicBool::new(false);
        let source = TorrentSource::Magnet(magnet);
        let peers = Some(vec![seed_addr]);

        let (meta, _, _) = metadata_with(&leech, &source, Duration::from_secs(30), &cancel, peers.clone())
            .await
            .unwrap();
        assert_eq!(meta.infohash, infohash);
        assert_eq!(meta.total_bytes, total);
        assert_eq!(meta.files.len(), files.len());

        let out_dir = TempDir::new("out");
        let seen: Arc<Mutex<Vec<BtProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let report = move |p: BtProgress| seen2.lock().unwrap().push(p);
        let outcome = tokio::time::timeout(
            Duration::from_secs(60),
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true, 0, None, None),
        )
        .await
        .unwrap()
        .unwrap();

        // Every file arrived byte for byte, at the path the metadata declares.
        assert_eq!(outcome.paths.len(), files.len());
        for (name, bytes) in &files {
            let got = std::fs::read(out_dir.path().join(name)).unwrap();
            assert_eq!(&got, bytes, "{name} differs");
        }
        // Returned paths are the ones on disk, sorted.
        let mut sorted = outcome.paths.clone();
        sorted.sort();
        assert_eq!(outcome.paths, sorted);
        // Progress reported the whole torrent by the end.
        let progress = seen.lock().unwrap();
        assert!(!progress.is_empty());
        let last = progress.last().unwrap();
        assert_eq!(last.done_bytes, total);
        assert_eq!(last.total_bytes, total);
        drop(progress);

        // Download-only held: the leech uploaded nothing to get its copies.
        assert_eq!(outcome.uploaded_bytes, 0);

        // The finished download already forgot the torrent (see `download_with`): it is
        // not handled any more, files kept on disk as read above.
        assert!(handle_of(&leech, &infohash).await.is_err());
        // The session operations the install wiring pauses and resumes with still work
        // on a torrent this session is handling: re-add from the same bytes and files,
        // pause, unpause, then forget it again.
        let re_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(out_dir.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        let handle = add_selected(&leech, &torrent_bytes, re_opts).await.unwrap();
        leech.pause(&handle).await.unwrap();
        leech.unpause(&handle).await.unwrap();
        let id = torrent_id(&infohash).unwrap();
        leech.delete(id, false).await.unwrap();
        assert!(handle_of(&leech, &infohash).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_live_peers_of_a_downloading_torrent_can_be_read() {
        // Seed one file big enough that a bridled download stays in flight while the
        // peers are asked: the snapshot is taken mid-download, not raced against the end.
        let seed_dir = TempDir::new("seed-peers");
        let pack = seed_dir.path().join("pack");
        let bytes = content(b'b', 2_000_000);
        write_file(&pack.join("big.bin"), &bytes);
        let created = create_torrent(
            &pack,
            CreateTorrentOptions { piece_length: Some(16_384), ..Default::default() },
            &BlockingSpawner::new(1),
        )
        .await
        .unwrap();
        let torrent_bytes = created.as_bytes().unwrap().to_vec();
        let magnet = created.as_magnet().to_string();
        let infohash = created.info_hash().as_string();

        let (seed_session, seed_addr) = seeder().await;
        let seed_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(pack.to_str().unwrap().to_string()),
            disable_trackers: true,
            ..Default::default()
        };
        let seed_handle = seed_session
            .add_torrent(AddTorrent::TorrentFileBytes(torrent_bytes.into()), Some(seed_opts))
            .await
            .unwrap()
            .into_handle()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), seed_handle.wait_until_completed())
            .await
            .unwrap()
            .unwrap();

        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-leech-peers"),
            download_only_options(),
        )
        .await
        .unwrap();
        let cancel = AtomicBool::new(false);
        let source = TorrentSource::Magnet(magnet);
        let out_dir = TempDir::new("out-peers");
        let report = |_p: BtProgress| {};
        let download = download_with(
            &leech,
            &source,
            out_dir.path(),
            &cancel,
            &report,
            Some(vec![seed_addr]),
            true,
            256 * 1024,
            None,
            None,
        );
        let probe = async {
            // Bounded: never outlived by much, so a failure reads as an empty snapshot
            // below rather than a hang.
            for _ in 0..400 {
                tokio::time::sleep(Duration::from_millis(25)).await;
                if let Ok(found) = peers_with(&leech, &infohash).await {
                    if !found.is_empty() {
                        return found;
                    }
                }
            }
            Vec::new()
        };
        let (outcome, found) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::join!(download, probe)
        })
        .await
        .unwrap();
        let outcome = outcome.unwrap();
        assert_eq!(outcome.uploaded_bytes, 0);
        assert_eq!(std::fs::read(out_dir.path().join("big.bin")).unwrap(), bytes);

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].addr, seed_addr.to_string());
        assert_eq!(found[0].state, "live");
        assert_eq!(found[0].kind.as_deref(), Some("tcp"));
        assert_eq!(found[0].uploaded_bytes, 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn peers_of_a_torrent_nobody_is_handling_is_an_error() {
        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-peers-none"),
            download_only_options(),
        )
        .await
        .unwrap();
        let r = peers_with(&leech, &"0".repeat(40)).await;
        assert!(r.is_err(), "{r:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_dominant_archive_downloads_without_the_sample_file() {
        // Seed tree: one big game archive and one small sample video beside it — the
        // archive is over 90% of the torrent, so the sample is never downloaded.
        let seed_dir = TempDir::new("seed-archive");
        let pack = seed_dir.path().join("pack");
        let archive = content(b'g', 20_000);
        let sample = content(b's', 1_000);
        write_file(&pack.join("game.zip"), &archive);
        write_file(&pack.join("sample.mp4"), &sample);

        let created = create_torrent(
            &pack,
            CreateTorrentOptions { piece_length: Some(16_384), ..Default::default() },
            &BlockingSpawner::new(1),
        )
        .await
        .unwrap();
        let torrent_bytes = created.as_bytes().unwrap().to_vec();
        let magnet = created.as_magnet().to_string();

        let (seed_session, seed_addr) = seeder().await;
        let seed_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(pack.to_str().unwrap().to_string()),
            disable_trackers: true,
            ..Default::default()
        };
        let seed_add = AddTorrent::TorrentFileBytes(torrent_bytes.clone().into());
        let seed_handle = seed_session
            .add_torrent(seed_add, Some(seed_opts))
            .await
            .unwrap()
            .into_handle()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), seed_handle.wait_until_completed())
            .await
            .unwrap()
            .unwrap();

        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-leech-archive"),
            download_only_options(),
        )
        .await
        .unwrap();
        let cancel = AtomicBool::new(false);
        let source = TorrentSource::Magnet(magnet);
        let peers = Some(vec![seed_addr]);

        // Metadata still describes the whole torrent; the selection is the archive alone.
        let (meta, _, _) = metadata_with(&leech, &source, Duration::from_secs(30), &cancel, peers.clone())
            .await
            .unwrap();
        assert_eq!(meta.total_bytes, 21_000);
        let archive_index = meta
            .files
            .iter()
            .position(|f| f.relative_path == Path::new("game.zip"))
            .unwrap();
        assert_eq!(select_files(&meta), vec![archive_index]);

        let out_dir = TempDir::new("out-archive");
        let seen: Arc<Mutex<Vec<BtProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let report = move |p: BtProgress| seen2.lock().unwrap().push(p);
        let outcome = tokio::time::timeout(
            Duration::from_secs(60),
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true, 0, None, None),
        )
        .await
        .unwrap()
        .unwrap();

        // The archive arrived byte for byte; the sample never landed in the output folder.
        assert_eq!(outcome.paths, vec![out_dir.path().join("game.zip")]);
        assert_eq!(std::fs::read(out_dir.path().join("game.zip")).unwrap(), archive);
        assert!(!out_dir.path().join("sample.mp4").exists());
        // Download-only held here too.
        assert_eq!(outcome.uploaded_bytes, 0);
        // Progress was about the selected bytes, not the whole torrent.
        let progress = seen.lock().unwrap();
        let last = progress.last().unwrap();
        assert_eq!(last.done_bytes, 20_000);
        assert_eq!(last.total_bytes, 20_000);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_partial_choice_downloads_only_the_chosen_files() {
        // Seed tree: a dominant archive, a sample, and notes. The automatic rule takes the
        // archive alone; the player's choice here is archive + notes — the sample is left
        // behind and both chosen files arrive byte for byte.
        let seed_dir = TempDir::new("seed-choice");
        let pack = seed_dir.path().join("pack");
        let archive = content(b'g', 30_000);
        let sample = content(b's', 1_000);
        let notes = content(b'n', 2_000);
        write_file(&pack.join("game.zip"), &archive);
        write_file(&pack.join("sample.mp4"), &sample);
        write_file(&pack.join("notes.txt"), &notes);

        let created = create_torrent(
            &pack,
            CreateTorrentOptions { piece_length: Some(16_384), ..Default::default() },
            &BlockingSpawner::new(1),
        )
        .await
        .unwrap();
        let torrent_bytes = created.as_bytes().unwrap().to_vec();
        let magnet = created.as_magnet().to_string();

        let (seed_session, seed_addr) = seeder().await;
        let seed_opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(pack.to_str().unwrap().to_string()),
            disable_trackers: true,
            ..Default::default()
        };
        let seed_add = AddTorrent::TorrentFileBytes(torrent_bytes.clone().into());
        let seed_handle = seed_session
            .add_torrent(seed_add, Some(seed_opts))
            .await
            .unwrap()
            .into_handle()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), seed_handle.wait_until_completed())
            .await
            .unwrap()
            .unwrap();

        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-leech-choice"),
            download_only_options(),
        )
        .await
        .unwrap();
        let cancel = AtomicBool::new(false);
        let source = TorrentSource::Magnet(magnet);
        let peers = Some(vec![seed_addr]);

        let (meta, _, _) = metadata_with(&leech, &source, Duration::from_secs(30), &cancel, peers.clone())
            .await
            .unwrap();
        let at = |name: &str| meta.files.iter().position(|f| f.relative_path == Path::new(name)).unwrap();
        let (zip, notes_i) = (at("game.zip"), at("notes.txt"));
        // The automatic rule would take the archive alone; the choice adds the notes.
        assert_eq!(select_files(&meta), vec![zip]);
        let choice = validate_selection(&meta, &[notes_i, zip]).unwrap();
        assert_eq!(choice, { let mut v = vec![zip, notes_i]; v.sort(); v });
        let chosen_total = selection_total(&meta, &choice);
        assert_eq!(chosen_total, 32_000);

        let out_dir = TempDir::new("out-choice");
        let seen: Arc<Mutex<Vec<BtProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let report = move |p: BtProgress| seen2.lock().unwrap().push(p);
        let outcome = tokio::time::timeout(
            Duration::from_secs(60),
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true, 0, None, Some(&choice)),
        )
        .await
        .unwrap()
        .unwrap();

        // Only the chosen files are returned and on disk, byte for byte; the sample never landed.
        let mut want = vec![out_dir.path().join("game.zip"), out_dir.path().join("notes.txt")];
        want.sort();
        // (Torrent order may spell the paths either way around; the set is what matters.)
        assert_eq!(outcome.paths.len(), 2);
        for p in &want {
            assert!(outcome.paths.contains(p), "{} missing from {:?}", p.display(), outcome.paths);
        }
        assert_eq!(std::fs::read(out_dir.path().join("game.zip")).unwrap(), archive);
        assert_eq!(std::fs::read(out_dir.path().join("notes.txt")).unwrap(), notes);
        assert!(!out_dir.path().join("sample.mp4").exists());
        assert_eq!(outcome.uploaded_bytes, 0);
        // Progress was about the chosen bytes (archive + notes), not the whole torrent.
        let progress = seen.lock().unwrap();
        let last = progress.last().unwrap();
        assert_eq!(last.done_bytes, chosen_total);
        assert_eq!(last.total_bytes, chosen_total);
    }

    #[tokio::test]
    async fn metadata_cancelled_before_it_starts_is_immediate() {
        // A cancel already set must end the call at once: no session, no peer, no wait.
        let cancel = AtomicBool::new(true);
        let magnet = format!("magnet:?xt=urn:btih:{}", "0".repeat(40));
        let start = std::time::Instant::now();
        let r = metadata(&TorrentSource::Magnet(magnet), Duration::from_secs(60), &cancel).await;
        assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn metadata_times_out_instead_of_hanging() {
        // A peer that accepts connections and never speaks the protocol: the metadata lookup
        // can only end through our bound, so it must come back with the timeout error.
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let silent_addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                match stream {
                    Ok(s) => held.push(s),
                    Err(_) => break,
                }
            }
        });

        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-timeout"),
            download_only_options(),
        )
        .await
        .unwrap();
        let cancel = AtomicBool::new(false);
        let magnet = format!("magnet:?xt=urn:btih:{}", "1".repeat(40));
        let start = std::time::Instant::now();
        let r = metadata_with(
            &leech,
            &TorrentSource::Magnet(magnet),
            Duration::from_secs(2),
            &cancel,
            Some(vec![silent_addr]),
        )
        .await;
        let err = r.unwrap_err();
        assert!(err.to_string().contains("Timed out"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn the_shared_session_runs_dht_and_discovery_but_the_test_sessions_do_not() {
        // Real downloads need DHT to find peers for a magnet's metadata and local
        // discovery to find peers on the same network; the loopback tests seed and leech
        // with both off, and neither session listens or uploads.
        let shared = shared_options();
        assert!(shared.dht.is_some());
        assert!(!shared.disable_local_service_discovery);
        assert!(shared.listen.is_none());
        assert!(shared.disable_upload);
        let test = download_only_options();
        assert!(test.dht.is_none());
        assert!(test.disable_local_service_discovery);
        assert!(test.listen.is_none());
        assert!(test.disable_upload);
        // The persistent shared session keeps all of that and adds fastresume over the
        // given folder — they come as a pair (see `with_fast_resume`), and the test
        // sessions stay unpersisted unless a test asks otherwise.
        let folder = std::env::temp_dir().join("recompdeck-torrent-test-state");
        let persistent = persistent_shared_options(folder.clone());
        assert!(persistent.fastresume);
        assert!(matches!(&persistent.persistence, Some(SessionPersistenceConfig::Json { folder: Some(f) }) if *f == folder));
        assert!(persistent.dht.is_some());
        assert!(!persistent.disable_local_service_discovery);
        assert!(persistent.listen.is_none());
        assert!(persistent.disable_upload);
        assert!(!test.fastresume);
        assert!(test.persistence.is_none());
    }

    #[test]
    fn a_v2_only_magnet_is_named_without_a_network() {
        let v2 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert!(v2_only_magnet(&format!("magnet:?xt=urn:btmh:1220{v2}")));
        assert!(!v2_only_magnet("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"));
        // A hybrid magnet carries both hashes, so it is not v2-only.
        assert!(!v2_only_magnet(&format!("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&xt=urn:btmh:1220{v2}")));
        assert!(!v2_only_magnet("https://example.org/game.torrent"));
    }

    #[test]
    fn a_torrent_download_folder_name_is_one_plain_component() {
        assert_eq!(download_dir_name("0123456789abcdef0123456789abcdef01234567").unwrap(), "bt-0123456789abcdef0123456789abcdef01234567");
        for bad in ["", "../escape", "a/b", "not hex!"] {
            assert!(download_dir_name(bad).is_err(), "{bad}");
        }
    }

    fn meta_of(files: &[(&str, u64)]) -> TorrentMeta {
        let files = files
            .iter()
            .map(|(p, len)| TorrentFile { relative_path: PathBuf::from(p), len: *len })
            .collect::<Vec<_>>();
        let total_bytes = files.iter().map(|f| f.len).sum();
        TorrentMeta { infohash: "0".repeat(40), files, total_bytes }
    }

    #[test]
    fn archives_at_ninety_percent_are_downloaded_alone() {
        // Exactly 90% counts: the loose poster and notes beside the archive are skipped.
        let meta = meta_of(&[("game.zip", 900), ("poster.jpg", 50), ("notes.nfo", 50)]);
        assert_eq!(select_files(&meta), vec![0]);
    }

    #[test]
    fn archives_below_ninety_percent_keep_the_loose_files_but_not_the_junk() {
        let meta = meta_of(&[("game.zip", 800), ("readme.txt", 100), ("sample.mp4", 100)]);
        assert_eq!(select_files(&meta), vec![0, 1]);
    }

    #[test]
    fn a_loose_folder_skips_samples_trailers_and_teasers_only() {
        let meta = meta_of(&[
            ("Game/Game.exe", 100),
            ("Game/sample/intro.mkv", 10),
            ("Game/SAMPLES/notes.bin", 10),
            ("Game/Trailer.mp4", 10),
            ("Game/game-teaser.mkv", 10),
            ("Game/SampleNotes.txt", 10),
            ("Game/readme.txt", 10),
            ("Game/my-sample-level.bin", 10),
        ]);
        // The readme and the non-video file merely containing "sample" stay: only the
        // obvious junk goes.
        assert_eq!(select_files(&meta), vec![0, 6, 7]);
    }

    #[test]
    fn a_torrent_of_nothing_but_junk_falls_back_to_everything() {
        let meta = meta_of(&[("sample/a.mkv", 10), ("trailer.mp4", 10)]);
        assert_eq!(select_files(&meta), vec![0, 1]);
    }

    #[test]
    fn a_single_archive_file_is_the_selection() {
        let meta = meta_of(&[("game.7z", 100)]);
        assert_eq!(select_files(&meta), vec![0]);
    }

    #[test]
    fn a_single_trailer_video_alone_is_still_selected() {
        let meta = meta_of(&[("trailer.mp4", 100)]);
        assert_eq!(select_files(&meta), vec![0]);
    }

    #[test]
    fn archive_suffixes_match_case_insensitively_and_compound() {
        let meta = meta_of(&[
            ("GAME.ZIP", 300),
            ("game.tar.gz", 300),
            ("x.7z", 300),
            ("disc.iso", 300),
            ("notes.txt", 10),
        ]);
        assert_eq!(select_files(&meta), vec![0, 1, 2, 3]);
    }

    #[test]
    fn the_selection_is_the_same_when_recomputed_for_a_resume() {
        let meta = meta_of(&[("Game/Game.exe", 100), ("Game/sample/intro.mkv", 10), ("Game/data.bin", 10)]);
        assert_eq!(select_files(&meta), select_files(&meta));
        assert_eq!(select_files(&meta), vec![0, 2]);
    }

    #[test]
    fn a_players_choice_is_sorted_deduplicated_and_summed() {
        let meta = meta_of(&[("game.zip", 20_000), ("sample.mp4", 1_000), ("pack/notes.txt", 500)]);
        // Out of order and repeated: the download takes each chosen file once, in torrent order.
        assert_eq!(validate_selection(&meta, &[2, 0, 2]).unwrap(), vec![0, 2]);
        assert_eq!(selection_total(&meta, &[0, 2]), 20_500);
        // The choice may include what the automatic rule leaves out (a sample here).
        assert_eq!(validate_selection(&meta, &[1]).unwrap(), vec![1]);
        assert_eq!(selection_total(&meta, &[1]), 1_000);
    }

    #[test]
    fn an_empty_choice_is_refused_and_an_unknown_file_is_named() {
        let meta = meta_of(&[("game.zip", 10), ("notes.txt", 5)]);
        let empty = validate_selection(&meta, &[]).unwrap_err().to_string();
        assert!(empty.contains("No file selected"), "{empty}");
        let bad = validate_selection(&meta, &[0, 7]).unwrap_err().to_string();
        assert!(bad.contains('7'), "{bad}");
        // A stale index counts nothing toward the total instead of panicking.
        assert_eq!(selection_total(&meta, &[0, 7]), 10);
    }

    #[test]
    fn file_choices_name_every_file_with_its_index_and_size() {
        let meta = meta_of(&[("Game/game.exe", 42), ("Game/sample/intro.mkv", 7)]);
        assert_eq!(
            file_choices(&meta),
            vec![
                TorrentFileChoice { index: 0, name: "Game/game.exe".into(), size: 42 },
                TorrentFileChoice { index: 1, name: "Game/sample/intro.mkv".into(), size: 7 },
            ]
        );
    }

    /// A live torrent's stats as librqbit reports them for the whole torrent: progress
    /// past our selection, per-file numbers for every file, a few peers.
    fn live_stats(progress_bytes: u64, file_progress: Vec<u64>) -> TorrentStats {
        let mut live = LiveStats::default();
        live.download_speed = 2.0f64.into();
        live.snapshot.peer_stats.live = 3;
        live.snapshot.peer_stats.live_seeders = 1;
        live.snapshot.peer_stats.seen = 7;
        TorrentStats {
            state: TorrentStatsState::Live,
            file_progress,
            error: None,
            progress_bytes,
            uploaded_bytes: 0,
            total_bytes: 1_000,
            finished: false,
            live: Some(live),
        }
    }

    #[test]
    fn live_stats_map_onto_our_selection_not_the_whole_torrent() {
        // Selected files 0 and 2 (100 and 300 bytes): the reported progress is about
        // those 400 bytes even though librqbit counted 900 of the torrent's 1000.
        let stats = live_stats(900, vec![80, 50, 999]);
        let p = bt_progress(400, &stats, &[0, 2], &[100, 300]);
        assert_eq!(p.done_bytes, 400);
        assert_eq!(p.total_bytes, 400);
        assert_eq!(p.speed_bps, 2 * 1024 * 1024);
        assert_eq!(p.live_peers, 3);
        assert_eq!(p.live_seeders, 1);
        assert_eq!(p.seen_peers, 7);
        // No estimate until librqbit has one.
        assert_eq!(p.eta_secs, None);
        // Only the selected files, each clamped to its own length.
        assert_eq!(p.file_progress, vec![80, 300]);
    }

    #[test]
    fn initializing_stats_report_no_live_numbers_and_zero_per_file() {
        // While initializing librqbit counts the whole torrent and has no live stats and
        // no per-file numbers: the selection is still the measure, clamped as before.
        let stats = TorrentStats {
            state: TorrentStatsState::Initializing { paused: false },
            file_progress: vec![],
            error: None,
            progress_bytes: 900,
            uploaded_bytes: 0,
            total_bytes: 1_000,
            finished: false,
            live: None,
        };
        let p = bt_progress(400, &stats, &[0, 2], &[100, 300]);
        assert_eq!(p.done_bytes, 400);
        assert_eq!(p.total_bytes, 400);
        assert_eq!(p.speed_bps, 0);
        assert_eq!(p.live_peers, 0);
        assert_eq!(p.live_seeders, 0);
        assert_eq!(p.seen_peers, 0);
        assert_eq!(p.eta_secs, None);
        assert_eq!(p.file_progress, vec![0, 0]);
    }

    #[test]
    fn an_estimate_is_read_from_librqbits_serialized_duration() {
        // The form librqbit serializes its time remaining in: seconds under `duration`.
        let value = serde_json::json!({"duration": {"secs": 3661, "nanos": 5}, "human_readable": "1h 1m"});
        assert_eq!(eta_secs_from_json(&value), Some(3661));
        assert_eq!(eta_secs_from_json(&serde_json::json!({"human_readable": "1h 1m"})), None);
        assert_eq!(eta_secs_from_json(&serde_json::Value::Null), None);
    }

    fn stall_sample(at_secs: u64) -> StallSample {
        StallSample { at_secs, live: true, speed_bps: 0, live_peers: 0, done_bytes: 0 }
    }

    /// A whole stall window from `start`: nothing before the window elapses, then the
    /// action the window earns.
    fn stall_window(watch: &mut StallWatch, start: u64) -> StallAction {
        assert_eq!(watch.on_sample(stall_sample(start)), StallAction::None);
        assert_eq!(watch.on_sample(stall_sample(start + 89)), StallAction::None);
        watch.on_sample(stall_sample(start + 90))
    }

    #[test]
    fn a_stall_counts_only_once_the_torrent_is_live() {
        // While initializing there is nothing to restart, however long it takes; the
        // window starts when the torrent first goes live.
        let mut watch = StallWatch::new();
        let initializing = StallSample { at_secs: 600, live: false, speed_bps: 0, live_peers: 0, done_bytes: 0 };
        assert_eq!(watch.on_sample(initializing), StallAction::None);
        assert_eq!(stall_window(&mut watch, 600), StallAction::PauseUnpause);
    }

    #[test]
    fn ninety_seconds_stalled_restarts_cheaply_first_then_by_readding() {
        let mut watch = StallWatch::new();
        assert_eq!(stall_window(&mut watch, 0), StallAction::PauseUnpause);
        // The restart is a fresh window, and a stall surviving it escalates.
        assert_eq!(stall_window(&mut watch, 200), StallAction::ReAdd);
        assert_eq!(stall_window(&mut watch, 400), StallAction::ReAdd);
    }

    #[test]
    fn moving_again_resets_the_stall_window() {
        let mut watch = StallWatch::new();
        assert_eq!(watch.on_sample(stall_sample(0)), StallAction::None);
        assert_eq!(watch.on_sample(stall_sample(80)), StallAction::None);
        // Bytes move: the stall that follows needs a whole new window.
        let moving = StallSample { at_secs: 85, live: true, speed_bps: 1024, live_peers: 0, done_bytes: 0 };
        assert_eq!(watch.on_sample(moving), StallAction::None);
        assert_eq!(stall_window(&mut watch, 90), StallAction::PauseUnpause);
    }

    #[test]
    fn peers_without_speed_do_not_count_as_a_stall() {
        // Somebody is connected, just not sending yet: the stall condition needs both
        // no speed and nobody connected.
        let mut watch = StallWatch::new();
        let waiting_on_peers = StallSample { at_secs: 500, live: true, speed_bps: 0, live_peers: 2, done_bytes: 0 };
        assert_eq!(watch.on_sample(waiting_on_peers), StallAction::None);
    }

    #[test]
    fn three_cycles_then_the_watch_gives_up() {
        let mut watch = StallWatch::new();
        assert_eq!(stall_window(&mut watch, 0), StallAction::PauseUnpause);
        assert_eq!(stall_window(&mut watch, 200), StallAction::ReAdd);
        assert_eq!(stall_window(&mut watch, 400), StallAction::ReAdd);
        assert_eq!(stall_window(&mut watch, 600), StallAction::GiveUp);
    }

    /// A live sample at 0 B/s with this many peers connected: the picker-stall shape.
    fn picker_sample(at_secs: u64, live_peers: u64) -> StallSample {
        StallSample { at_secs, live: true, speed_bps: 0, live_peers, done_bytes: 0 }
    }

    #[test]
    fn picker_stall_time_counts_live_zero_speed_with_peers() {
        let mut diag = DiagWatch::default();
        for at in [10, 20, 30] {
            diag.on_sample(picker_sample(at, 2));
        }
        // One continuous stall from the first to the last sample, one window.
        assert_eq!(diag.picker_stall_secs, 20);
        assert_eq!(diag.picker_stall_windows, 1);
        // Moving breaks it; stalling again opens a second window.
        diag.on_sample(StallSample { at_secs: 40, live: true, speed_bps: 1, live_peers: 2, done_bytes: 0 });
        diag.on_sample(picker_sample(50, 1));
        diag.on_sample(picker_sample(65, 1));
        assert_eq!(diag.picker_stall_secs, 35);
        assert_eq!(diag.picker_stall_windows, 2);
    }

    #[test]
    fn no_peers_or_initializing_never_counts_as_a_picker_stall() {
        let mut diag = DiagWatch::default();
        // The watchdog's stall shape (live, 0 B/s, nobody connected) is not this one.
        diag.on_sample(picker_sample(0, 0));
        diag.on_sample(picker_sample(100, 0));
        // Initializing is ignored whatever the peer count says.
        diag.on_sample(StallSample { at_secs: 200, live: false, speed_bps: 0, live_peers: 3, done_bytes: 0 });
        diag.on_sample(StallSample { at_secs: 300, live: false, speed_bps: 0, live_peers: 3, done_bytes: 0 });
        // Moving, even slowly, is not stalled.
        diag.on_sample(StallSample { at_secs: 400, live: true, speed_bps: 1, live_peers: 3, done_bytes: 0 });
        assert_eq!(diag.picker_stall_secs, 0);
        assert_eq!(diag.picker_stall_windows, 0);
    }

    #[test]
    fn a_recovery_counts_its_kind_and_rearms_the_picker_window() {
        let mut diag = DiagWatch::default();
        diag.on_sample(picker_sample(0, 1));
        diag.on_sample(picker_sample(10, 1));
        assert_eq!(diag.picker_stall_secs, 10);
        diag.on_recovery(StallAction::PauseUnpause);
        assert_eq!(diag.recoveries_pause_unpause, 1);
        assert_eq!(diag.recoveries_readd, 0);
        // Rearmed: the restart's own time is not credited, and this is a new window.
        diag.on_sample(picker_sample(20, 1));
        assert_eq!(diag.picker_stall_secs, 10);
        assert_eq!(diag.picker_stall_windows, 2);
        diag.on_sample(picker_sample(35, 1));
        assert_eq!(diag.picker_stall_secs, 25);
        diag.on_recovery(StallAction::ReAdd);
        assert_eq!(diag.recoveries_readd, 1);
        diag.on_sample(picker_sample(100, 1));
        assert_eq!(diag.picker_stall_secs, 25);
        assert_eq!(diag.picker_stall_windows, 3);
        // Giving up is not a recovery.
        diag.on_recovery(StallAction::GiveUp);
        assert_eq!(diag.recoveries_pause_unpause, 1);
        assert_eq!(diag.recoveries_readd, 1);
    }

    #[test]
    fn bytes_are_credited_to_the_phase_they_arrived_in() {
        let sample = |at_secs: u64, live: bool, done_bytes: u64| StallSample { at_secs, live, speed_bps: 1, live_peers: 1, done_bytes };
        let mut diag = DiagWatch::default();
        // Initializing gains 150; the phase change itself credits nothing.
        diag.on_sample(sample(0, false, 100));
        diag.on_sample(sample(1, false, 250));
        diag.on_sample(sample(2, true, 250));
        // Live gains 350; a later drop in reported progress credits nothing.
        diag.on_sample(sample(3, true, 600));
        diag.on_sample(sample(4, true, 550));
        // Back to initializing (a re-add rechecks): again nothing across the change.
        diag.on_sample(sample(5, false, 700));
        diag.on_sample(sample(6, false, 900));
        assert_eq!(diag.bytes_initializing, 350);
        assert_eq!(diag.bytes_live, 350);
    }

    fn diag_record(outcome: &str) -> DiagRecord {
        DiagRecord {
            infohash: "a".repeat(40),
            outcome: outcome.to_string(),
            duration_secs: 10,
            done_bytes: 1,
            total_bytes: 2,
            picker_stall_secs: 3,
            picker_stall_windows: 1,
            recoveries_pause_unpause: 0,
            recoveries_readd: 0,
            bytes_initializing: 4,
            bytes_live: 5,
        }
    }

    #[test]
    fn diagnostics_accumulate_across_downloads_and_summarize() {
        let dir = TempDir::new("diag");
        let path = dir.path().join("torrent-diagnostics.json");
        let mut first = diag_record("finished");
        first.duration_secs = 100;
        first.picker_stall_secs = 30;
        first.picker_stall_windows = 2;
        first.recoveries_pause_unpause = 1;
        first.bytes_initializing = 5;
        first.bytes_live = 15;
        record_diagnostics(&path, first);
        let mut second = diag_record("cancelled");
        second.infohash = "b".repeat(40);
        second.duration_secs = 50;
        second.picker_stall_secs = 10;
        second.recoveries_readd = 1;
        second.bytes_initializing = 0;
        second.bytes_live = 7;
        record_diagnostics(&path, second);

        let loaded = load_diagnostics(&path);
        assert_eq!(loaded.downloads, 2);
        assert_eq!(loaded.finished, 1);
        assert_eq!(loaded.failed, 0);
        assert_eq!(loaded.cancelled, 1);
        assert_eq!(loaded.picker_stall_secs, 40);
        assert_eq!(loaded.picker_stall_windows, 3);
        assert_eq!(loaded.recoveries_pause_unpause, 1);
        assert_eq!(loaded.recoveries_readd, 1);
        assert_eq!(loaded.total_duration_secs, 150);
        assert_eq!(loaded.bytes_initializing, 5);
        assert_eq!(loaded.bytes_live, 22);
        assert_eq!(loaded.records.len(), 2);
        assert_eq!(loaded.records[1].outcome, "cancelled");

        let summary = summarize_diagnostics(&loaded);
        assert!(summary.contains("2 downloads (1 finished, 0 failed, 1 cancelled)"), "{summary}");
        assert!(summary.contains("picker stalls: 40s in 3 windows"), "{summary}");
        assert!(summary.contains("watchdog recoveries: 1 pause/unpause, 1 re-add"), "{summary}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "diagnostics file is owner-only, like health.json");
        }
    }

    #[test]
    fn the_diagnostics_file_keeps_only_the_newest_records() {
        let dir = TempDir::new("diag-cap");
        let path = dir.path().join("torrent-diagnostics.json");
        let total = DIAG_MAX_RECORDS + 2;
        for i in 0..total {
            let mut record = diag_record("finished");
            record.infohash = format!("{i:040}");
            record_diagnostics(&path, record);
        }
        let loaded = load_diagnostics(&path);
        // The totals counted every download; the records kept are the newest ones.
        assert_eq!(loaded.downloads as usize, total);
        assert_eq!(loaded.records.len(), DIAG_MAX_RECORDS);
        assert_eq!(loaded.records[0].infohash, format!("{:040}", 2));
        assert_eq!(loaded.records[loaded.records.len() - 1].infohash, format!("{:040}", total - 1));
    }

    #[test]
    fn a_broken_diagnostics_entry_is_skipped_not_fatal() {
        let dir = TempDir::new("diag-broken");
        let path = dir.path().join("torrent-diagnostics.json");
        // One good record between junk: what can be read is kept, the rest is not.
        std::fs::write(&path, r#"{"downloads": 9, "records": [42, {"infohash": "ok", "outcome": "finished", "picker_stall_secs": 7}]}"#).unwrap();
        let loaded = load_diagnostics(&path);
        assert_eq!(loaded.downloads, 9);
        assert_eq!(loaded.records.len(), 1);
        assert_eq!(loaded.records[0].infohash, "ok");
        assert_eq!(loaded.records[0].picker_stall_secs, 7);
        // Nothing readable at all reads as no record, never as an error.
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(load_diagnostics(&path), DiagFile::default());
    }

    #[test]
    fn torrent_ratelimits_keep_the_upload_floor_and_apply_the_download_limit() {
        assert_eq!(torrent_limits(0), upload_floor());
        let capped = torrent_limits(10 * 1024);
        assert_eq!(capped.download_bps, std::num::NonZeroU32::new(10 * 1024));
        assert_eq!(capped.upload_bps, std::num::NonZeroU32::new(1));
        // An absurd limit clamps into librqbit's range instead of wrapping around.
        assert_eq!(torrent_limits(u64::MAX).download_bps, std::num::NonZeroU32::new(u32::MAX));
    }

    fn sha1_of(bytes: &[u8]) -> [u8; 20] {
        let mut hash = [0u8; 20];
        hash.copy_from_slice(&Sha1::digest(bytes));
        hash
    }

    #[test]
    fn the_final_hash_guard_covers_only_pieces_touching_selected_files() {
        // Two 6-byte files over 4-byte pieces: piece 0 is a's, piece 1 straddles a's
        // tail and b's head, piece 2 is b's alone. Selecting a alone must verify pieces
        // 0-1 (whole, straddle included) and ignore piece 2 entirely.
        let dir = TempDir::new("guard");
        let path_a = dir.path().join("a.bin");
        let path_b = dir.path().join("b.bin");
        std::fs::write(&path_a, b"abcdef").unwrap();
        std::fs::write(&path_b, b"ghijkl").unwrap();
        let meta = meta_of(&[("a.bin", 6), ("b.bin", 6)]);
        let pieces = PieceHashes {
            piece_length: 4,
            hashes: vec![sha1_of(b"abcd"), sha1_of(b"efgh"), sha1_of(b"ijkl")],
        };
        verify_selected_pieces(dir.path(), &meta, &[0], &pieces).unwrap();
        // Corruption inside an unselected-only piece: still fine for this selection.
        std::fs::write(&path_b, b"ghijkL").unwrap();
        verify_selected_pieces(dir.path(), &meta, &[0], &pieces).unwrap();
        // Corruption in the unselected segment of a straddling piece: the piece is
        // hashed whole, so this fails — naming the selected file it touches.
        std::fs::write(&path_b, b"GhijkL").unwrap();
        let err = verify_selected_pieces(dir.path(), &meta, &[0], &pieces).unwrap_err();
        assert!(err.to_string().contains("a.bin"), "{err}");
        assert!(err.to_string().contains("failed its integrity check"), "{err}");
        // And corruption in the selected file itself fails the same way.
        std::fs::write(&path_b, b"ghijkl").unwrap();
        std::fs::write(&path_a, b"Abcdef").unwrap();
        let err = verify_selected_pieces(dir.path(), &meta, &[0], &pieces).unwrap_err();
        assert!(err.to_string().contains("a.bin"), "{err}");
    }

    #[test]
    fn an_unreadable_session_state_is_moved_aside_only_when_it_is_unreadable() {
        let dir = TempDir::new("quarantine");
        let state = dir.path().join("session.json");
        // Garbage: moved aside, original gone, copy kept under the bad- name.
        std::fs::write(&state, "not json{{{").unwrap();
        assert!(quarantine_unreadable_state(dir.path(), "error deserializing session database: expected value"));
        assert!(!state.exists());
        let aside: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("session.json.bad-"))
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");
        // An empty file is just as unreadable.
        std::fs::write(&state, "").unwrap();
        assert!(quarantine_unreadable_state(dir.path(), "EOF while parsing a value"));
        // A readable state file behind an unrelated creation error stays put.
        std::fs::write(&state, "{}").unwrap();
        assert!(!quarantine_unreadable_state(dir.path(), "could not bind a port"));
        // No state file at all: nothing to quarantine.
        std::fs::remove_file(&state).unwrap();
        assert!(!quarantine_unreadable_state(dir.path(), "error deserializing session database: x"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_fastresumed_download_resumes_without_redownloading_what_it_has() {
        let files: Vec<(&str, Vec<u8>)> = vec![
            ("a.bin", content(b'a', 100_000)),
            ("b.bin", content(b'b', 80_000)),
            ("c.bin", content(b'c', 60_000)),
        ];
        let total: u64 = files.iter().map(|(_, b)| b.len() as u64).sum();
        let (_seed_dir, _bytes, magnet, infohash, seed_handle, _seed_session, seed_addr) =
            seeded_pack("seed-resume", &files, 16_384).await;
        let source = TorrentSource::Magnet(magnet);
        let state = TempDir::new("state-resume");
        let default_dir = TempDir::new("default-resume");
        let out_dir = TempDir::new("out-resume");

        // First run, at a trickle, cancelled about a third in: paused, files partial,
        // persisted entry in place.
        let session_a = persistent_leech(state.path(), default_dir.path()).await;
        let done_at_cancel = partially_download(
            session_a.clone(),
            source.clone(),
            out_dir.path().to_path_buf(),
            seed_addr,
            48 * 1024,
            72_000,
        )
        .await;
        assert!(done_at_cancel >= 72_000, "{done_at_cancel}");
        let uploaded_before = seed_handle.stats().uploaded_bytes;
        // The session dies; a new one over the same state folder restores the paused
        // torrent on its own (the entry a cancel deliberately keeps).
        drop(session_a);
        tokio::time::sleep(Duration::from_millis(250)).await;
        let session_b = persistent_leech(state.path(), default_dir.path()).await;
        assert!(handle_of(&session_b, &infohash).await.is_ok(), "paused torrent was not restored");

        // Resume to completion through `download_with` like any other run.
        let outcome = full_download(&session_b, &source, out_dir.path(), seed_addr).await;
        assert_eq!(outcome.uploaded_bytes, 0);
        for (name, bytes) in &files {
            assert_eq!(&std::fs::read(out_dir.path().join(name)).unwrap(), bytes, "{name} differs");
        }
        // What the seeder had to send again is at most what was left at the cancel,
        // plus generous slack for the bitfield flush window and the metadata — and
        // strictly less than the whole torrent, which is what a downloaded-again
        // resume would cost.
        let re_sent = seed_handle.stats().uploaded_bytes - uploaded_before;
        let remaining = total - done_at_cancel;
        assert!(re_sent <= remaining + 256 * 1024, "re-sent {re_sent}, remaining was {remaining}");
        assert!(re_sent < total, "re-sent {re_sent} of {total}");
        // Success forgets the torrent in this session too.
        assert!(handle_of(&session_b, &infohash).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn corruption_librqbit_misses_on_fastresume_is_caught_by_the_final_guard() {
        let files: Vec<(&str, Vec<u8>)> = vec![("a.bin", content(b'a', 100_000)), ("b.bin", content(b'b', 80_000))];
        let (_seed_dir, _bytes, magnet, infohash, _seed_handle, _seed_session, seed_addr) =
            seeded_pack("seed-corrupt", &files, 16_384).await;
        let source = TorrentSource::Magnet(magnet);
        let state = TempDir::new("state-corrupt");
        let default_dir = TempDir::new("default-corrupt");
        let out_dir = TempDir::new("out-corrupt");

        // Partial download, session dies, one byte of an already-held piece flips:
        // librqbit's fastresume validation lets this straight through (see the module
        // doc), so only the final guard can catch it.
        let session_a = persistent_leech(state.path(), default_dir.path()).await;
        partially_download(session_a.clone(), source.clone(), out_dir.path().to_path_buf(), seed_addr, 48 * 1024, 40_000).await;
        drop(session_a);
        tokio::time::sleep(Duration::from_millis(250)).await;
        flip_byte(&out_dir.path().join("a.bin"), 5);

        let session_b = persistent_leech(state.path(), default_dir.path()).await;
        let cancel = AtomicBool::new(false);
        let report = |_p: BtProgress| {};
        let r = tokio::time::timeout(
            Duration::from_secs(60),
            download_with(&session_b, &source, out_dir.path(), &cancel, &report, Some(vec![seed_addr]), false, 0, None, None),
        )
        .await
        .unwrap();
        let err = r.unwrap_err();
        assert!(err.to_string().contains("failed its integrity check"), "{err}");
        // A failed verification is a definitive failure: no paths were returned (the
        // Err above) and the torrent is forgotten, not left to resurrect.
        assert!(handle_of(&session_b, &infohash).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_finished_torrent_does_not_resurrect_in_a_new_session() {
        let files: Vec<(&str, Vec<u8>)> = vec![("a.bin", content(b'a', 30_000)), ("b.bin", content(b'b', 20_000))];
        let (_seed_dir, _bytes, magnet, infohash, _seed_handle, _seed_session, seed_addr) =
            seeded_pack("seed-noresurrect", &files, 8192).await;
        let source = TorrentSource::Magnet(magnet);
        let state = TempDir::new("state-noresurrect");
        let default_dir = TempDir::new("default-noresurrect");
        let out_dir = TempDir::new("out-noresurrect");

        let session_a = persistent_leech(state.path(), default_dir.path()).await;
        let outcome = full_download(&session_a, &source, out_dir.path(), seed_addr).await;
        assert_eq!(outcome.uploaded_bytes, 0);
        assert_eq!(outcome.paths.len(), files.len());
        drop(session_a);
        tokio::time::sleep(Duration::from_millis(250)).await;

        // A new session over the same state starts with no torrent at all: the finished
        // download was forgotten when it verified, entry and state files purged.
        let session_b = persistent_leech(state.path(), default_dir.path()).await;
        assert!(handle_of(&session_b, &infohash).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_corrupt_session_file_is_quarantined_and_downloads_still_work() {
        let state = TempDir::new("state-quarantine");
        std::fs::write(state.path().join("session.json"), "garbage{{{").unwrap();
        let default_dir = TempDir::new("default-quarantine");
        let state_folder = state.path().to_path_buf();
        let session = new_session_with_quarantine(
            default_dir.path().to_path_buf(),
            move || with_fast_resume(download_only_options(), state_folder.clone()),
            Some(state.path()),
        )
        .await
        .unwrap();
        // The unreadable file was moved aside, not deleted, and a fresh state began.
        assert!(!state.path().join("session.json").exists());
        let aside: Vec<String> = std::fs::read_dir(state.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("session.json.bad-"))
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");

        // And the session is fully usable.
        let files: Vec<(&str, Vec<u8>)> = vec![("a.bin", content(b'a', 30_000))];
        let (_seed_dir, _bytes, magnet, _infohash, _seed_handle, _seed_session, seed_addr) =
            seeded_pack("seed-quarantine", &files, 8192).await;
        let source = TorrentSource::Magnet(magnet);
        let out_dir = TempDir::new("out-quarantine");
        let outcome = full_download(&session, &source, out_dir.path(), seed_addr).await;
        assert_eq!(outcome.uploaded_bytes, 0);
        assert_eq!(std::fs::read(out_dir.path().join("a.bin")).unwrap(), files[0].1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn corruption_in_an_unselected_file_is_ignored_by_the_final_guard() {
        // Piece-aligned sizes in any file order: the archive's pieces and the sample's
        // piece never share a piece, so corrupting the sample — downloaded by nobody —
        // cannot fail a guard that only covers the selection.
        let archive = content(b'g', 32_768);
        let sample = content(b's', 4_096);
        let files: Vec<(&str, Vec<u8>)> = vec![("game.zip", archive.clone()), ("sample.mp4", sample.clone())];
        let (_seed_dir, _bytes, magnet, _infohash, _seed_handle, _seed_session, seed_addr) =
            seeded_pack("seed-unselected", &files, 4096).await;
        let source = TorrentSource::Magnet(magnet);
        let leech = Session::new_with_opts(
            std::env::temp_dir().join("recompdeck-torrent-test-leech-unselected"),
            download_only_options(),
        )
        .await
        .unwrap();
        let out_dir = TempDir::new("out-unselected");
        partially_download(leech.clone(), source.clone(), out_dir.path().to_path_buf(), seed_addr, 16 * 1024, 8_192).await;
        // Corrupt the sample file at its declared size (librqbit pre-created it empty,
        // having never been asked to write its piece): one flipped byte.
        let mut corrupted = sample;
        corrupted[10] ^= 0xFF;
        std::fs::write(out_dir.path().join("sample.mp4"), &corrupted).unwrap();

        let outcome = full_download(&leech, &source, out_dir.path(), seed_addr).await;
        assert_eq!(outcome.uploaded_bytes, 0);
        assert_eq!(outcome.paths, vec![out_dir.path().join("game.zip")]);
        assert_eq!(std::fs::read(out_dir.path().join("game.zip")).unwrap(), archive);
        assert!(!out_dir.path().join("sample.mp4").exists());
    }
}
