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
//! A download takes only the files `select_files` picks (see there): when the game's archive
//! is essentially the whole torrent, the loose files packed beside it — samples, posters,
//! notes — never land on disk; for a loose folder only the obvious sample/trailer junk is
//! skipped. The metadata a caller guards against is still the whole torrent; only the
//! download and its progress are about the selection. The caller's download-speed limit is
//! snapshotted when a download starts and applied to that torrent's ratelimits for its
//! whole run: changing the setting mid-download takes effect on the next download (or a
//! resume that starts the torrent afresh), never mid-flight.

use crate::{Error, Res};
use librqbit::api::{Api, LiveStats, TorrentIdOrHash};
use serde::Serialize;
use librqbit::limits::LimitsConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ListOnlyResponse, Magnet, ManagedTorrent,
    Session, SessionOptions, TorrentStats, TorrentStatsState,
};
use std::borrow::Cow;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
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

/// One poll's answer to "is it moving", for `StallWatch`: how far into the download it
/// is, whether librqbit has live stats for it yet, and its speed and connected peers.
#[derive(Debug, Clone, Copy, PartialEq)]
struct StallSample {
    at_secs: u64,
    live: bool,
    speed_bps: u64,
    live_peers: u64,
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

static SESSION: OnceLock<Arc<Session>> = OnceLock::new();

/// The one session every download through this module shares, started on first use. Its
/// default folder is never written to: every download names its own output folder.
async fn session() -> Res<Arc<Session>> {
    if let Some(s) = SESSION.get() {
        return Ok(s.clone());
    }
    let folder = std::env::temp_dir().join("recompdeck-torrent");
    let made = Session::new_with_opts(folder, shared_options())
        .await
        .map_err(|e| Error::Msg(format!("Couldn't start torrent downloads: {e:#}")))?;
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

/// The list-only core behind `metadata`, against a caller-supplied session (the tests seed and
/// leech locally with their own sessions). Also returns the .torrent bytes, so a download that
/// follows does not resolve a magnet link a second time.
async fn metadata_with(
    session: &Arc<Session>,
    source: &TorrentSource,
    timeout: Duration,
    cancel: &AtomicBool,
    initial_peers: Option<Vec<SocketAddr>>,
) -> Res<(TorrentMeta, Vec<u8>)> {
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
            Ok((meta_from(&listed), torrent_bytes))
        }
        _ => Err(Error::Msg("Couldn't read that torrent's information.".into())),
    }
}

/// What a finished download leaves behind: the files on disk, and how many bytes were uploaded
/// getting them (zero for a download-only client; the tests assert exactly that).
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

/// The download core behind `download`, against a caller-supplied session. Cancelling pauses
/// the torrent and leaves its files in place, so a later run resumes from them; deleting
/// anything is the install wiring's call, not this spike's.
async fn download_with(
    session: &Arc<Session>,
    source: &TorrentSource,
    out_dir: &Path,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(BtProgress) + Send + Sync),
    initial_peers: Option<Vec<SocketAddr>>,
    disable_trackers: bool,
    download_limit_bps: u64,
) -> Res<Outcome> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    // Resolve first: the file list to verify against is known before any byte lands, and for a
    // magnet link the peers are asked once, not twice.
    let (meta, torrent_bytes) = metadata_with(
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
    // Only the selected files are downloaded (see `select_files`); progress and the
    // anticipated finish are about those bytes, not the whole torrent the caller guarded
    // against from `metadata`. The speed limit is the caller's snapshot at this start:
    // librqbit fixes a torrent's ratelimits when it creates the torrent and offers no
    // per-torrent update, so a later change applies to the next download.
    let selected = select_files(&meta);
    let selected_total: u64 = selected
        .iter()
        .fold(0u64, |acc, &i| acc.saturating_add(meta.files[i].len));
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
    let mut handle = add_selected(session, &torrent_bytes, make_opts()).await?;

    let started = std::time::Instant::now();
    let mut watch = StallWatch::new();
    loop {
        if cancelled(cancel) {
            let _ = session.pause(&handle).await;
            return Err(Error::Cancelled);
        }
        let stats = handle.stats();
        if let Some(e) = &stats.error {
            return Err(Error::Msg(format!("The torrent download failed: {e}")));
        }
        // librqbit's own totals change meaning between its initializing state (the whole
        // torrent) and its live one (the selected files): report our selection throughout,
        // clamped, so checking a resumed download can never claim more than was selected.
        let p = bt_progress(selected_total, &stats, &selected, &selected_lens);
        let action = watch.on_sample(StallSample {
            at_secs: started.elapsed().as_secs(),
            live: stats.live.is_some(),
            speed_bps: p.speed_bps,
            live_peers: p.live_peers,
        });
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
                let _ = session.pause(&handle).await;
                let _ = session.unpause(&handle).await;
            }
            StallAction::ReAdd => {
                let id = torrent_id(&meta.infohash)?;
                let _ = session.delete(id, false).await;
                handle = add_selected(session, &torrent_bytes, make_opts()).await?;
            }
            StallAction::GiveUp => {
                return Err(Error::Msg(
                    "The torrent download stopped making progress, and restarting it didn't help.".into(),
                ));
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    let uploaded_bytes = handle.stats().uploaded_bytes;
    // Only the selected files are verified and returned: they are what was downloaded, and
    // what the caller may place. The rest of the torrent was never asked for.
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
    paths.sort();
    // librqbit's storage creates a file for every declared torrent file before downloading
    // any of them, selected or not: take the unselected ones away again, so a skipped
    // sample is absent from the folder (and from any whole-folder placing of it), not an
    // empty namesake. Every path here is a checked torrent-relative one inside `out_dir`.
    let chosen: std::collections::HashSet<usize> = selected.iter().copied().collect();
    for (i, f) in meta.files.iter().enumerate() {
        if !chosen.contains(&i) {
            let _ = std::fs::remove_file(out_dir.join(&f.relative_path));
        }
    }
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
    let (meta, _) = metadata_with(&session().await?, source, timeout, cancel, None).await?;
    Ok(meta)
}

/// Downloads the selected files of a torrent (see `select_files`) into `out_dir`, reporting
/// progress over those files' bytes as it goes. Existing files are reused, so an interrupted
/// download resumes with the same selection. Cancelling pauses the torrent and keeps its
/// files; a finished download is checked file by file (selected files only) against the
/// metadata and returns their absolute paths, sorted.
///
/// `download_limit_bps` is the caller's download-speed limit in bytes a second (0 for
/// none), snapshotted here at the start and applied to this torrent for its whole run;
/// uploads stay at the floor regardless. The caller owns where the number comes from (the
/// install wiring passes the player's `dl_limit_kbps` setting, converted): this module
/// only applies it, once.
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
    let outcome = download_with(&session().await?, source, out_dir, cancel, on_progress, None, false, download_limit_bps).await?;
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
        let folder = std::env::temp_dir().join("recompdeck-torrent-test-seed");
        let session = Session::new_with_opts(folder, opts).await.unwrap();
        let addr = session.listen_addr().unwrap();
        (session, addr)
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

        let (meta, _) = metadata_with(&leech, &source, Duration::from_secs(30), &cancel, peers.clone())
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
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true, 0),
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

        // The infohash helpers work against this session: pause, resume, then forget the
        // torrent (keeping its files, which the asserts above already read).
        let handle = handle_of(&leech, &infohash).await.unwrap();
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
        let (meta, _) = metadata_with(&leech, &source, Duration::from_secs(30), &cancel, peers.clone())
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
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true, 0),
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
        StallSample { at_secs, live: true, speed_bps: 0, live_peers: 0 }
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
        let initializing = StallSample { at_secs: 600, live: false, speed_bps: 0, live_peers: 0 };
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
        let moving = StallSample { at_secs: 85, live: true, speed_bps: 1024, live_peers: 0 };
        assert_eq!(watch.on_sample(moving), StallAction::None);
        assert_eq!(stall_window(&mut watch, 90), StallAction::PauseUnpause);
    }

    #[test]
    fn peers_without_speed_do_not_count_as_a_stall() {
        // Somebody is connected, just not sending yet: the stall condition needs both
        // no speed and nobody connected.
        let mut watch = StallWatch::new();
        let waiting_on_peers = StallSample { at_secs: 500, live: true, speed_bps: 0, live_peers: 2 };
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

    #[test]
    fn torrent_ratelimits_keep_the_upload_floor_and_apply_the_download_limit() {
        assert_eq!(torrent_limits(0), upload_floor());
        let capped = torrent_limits(10 * 1024);
        assert_eq!(capped.download_bps, std::num::NonZeroU32::new(10 * 1024));
        assert_eq!(capped.upload_bps, std::num::NonZeroU32::new(1));
        // An absurd limit clamps into librqbit's range instead of wrapping around.
        assert_eq!(torrent_limits(u64::MAX).download_bps, std::num::NonZeroU32::new(u32::MAX));
    }
}
