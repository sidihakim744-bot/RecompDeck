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
//! DHT, which a magnet link with no initial peers needs to find anyone to ask for its
//! metadata; the tests build their own sessions with DHT off and a loopback peer instead
//! (see `download_only_options`).

use crate::{Error, Res};
use librqbit::api::TorrentIdOrHash;
use librqbit::limits::LimitsConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ListOnlyResponse, Magnet, ManagedTorrent,
    Session, SessionOptions,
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
/// it stays separate here so torrent.rs does not depend on install.rs.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BtProgress {
    pub done_bytes: u64,
    pub total_bytes: u64,
    /// Bytes a second right now.
    pub speed_bps: u64,
}

/// The upload ratelimit for a download-only client: the smallest the API allows, under the
/// `disable-upload` enforcement that refuses piece requests outright.
fn upload_floor() -> LimitsConfig {
    LimitsConfig { upload_bps: std::num::NonZeroU32::new(1), download_bps: None }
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
/// port) and no uploads.
fn shared_options() -> SessionOptions {
    let mut opts = download_only_options();
    opts.dht = Some(Default::default());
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
    let opts = AddTorrentOptions {
        overwrite: true,
        only_files: None,
        output_folder: Some(out),
        initial_peers,
        disable_trackers,
        ratelimits: upload_floor(),
        ..Default::default()
    };
    let add = AddTorrent::TorrentFileBytes(torrent_bytes.into());
    let resp = session
        .add_torrent(add, Some(opts))
        .await
        .map_err(|e| Error::Msg(format!("Couldn't start that torrent: {e:#}")))?;
    let handle = resp
        .into_handle()
        .ok_or_else(|| Error::Msg("Couldn't start that torrent.".into()))?;
    // A torrent an earlier paused run left paused in this session transfers again from its
    // files, but only once running: unpause it (a fresh torrent is already running, so
    // this is a no-op there).
    let _ = session.unpause(&handle).await;

    loop {
        if cancelled(cancel) {
            let _ = session.pause(&handle).await;
            return Err(Error::Cancelled);
        }
        let stats = handle.stats();
        if let Some(e) = &stats.error {
            return Err(Error::Msg(format!("The torrent download failed: {e}")));
        }
        let speed_bps = stats.live.as_ref().map_or(0, |l| l.download_speed.as_bytes());
        on_progress(BtProgress {
            done_bytes: stats.progress_bytes,
            total_bytes: stats.total_bytes,
            speed_bps,
        });
        if stats.finished {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    let uploaded_bytes = handle.stats().uploaded_bytes;
    let mut paths = Vec::new();
    for f in &meta.files {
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

/// Downloads every file of a torrent into `out_dir`, reporting progress as it goes. Existing
/// files are reused, so an interrupted download resumes. Cancelling pauses the torrent and
/// keeps its files; a finished download is checked file by file against the metadata and
/// returns their absolute paths, sorted.
pub async fn download(
    source: &TorrentSource,
    out_dir: &Path,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(BtProgress) + Send + Sync),
) -> Res<Vec<PathBuf>> {
    if cancelled(cancel) {
        return Err(Error::Cancelled);
    }
    let outcome = download_with(&session().await?, source, out_dir, cancel, on_progress, None, false).await?;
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
            download_with(&leech, &source, out_dir.path(), &cancel, &report, peers, true),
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
    fn the_shared_session_runs_dht_but_the_test_sessions_do_not() {
        // Real downloads need DHT to find peers for a magnet's metadata; the loopback tests
        // seed and leech with DHT off, and neither session listens or uploads.
        let shared = shared_options();
        assert!(shared.dht.is_some());
        assert!(shared.listen.is_none());
        assert!(shared.disable_upload);
        let test = download_only_options();
        assert!(test.dht.is_none());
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
}
