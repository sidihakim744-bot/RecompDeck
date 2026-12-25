//! Companion protocol: the PC side of pairing the launcher with the RecompDeck phone app.
//!
//! A small HTTP/1.1 server on the LAN (plain TCP, `Connection: close`, JSON bodies) that lets a
//! paired phone view the library, jobs and updates, queue an install, and send a source URL.
//! Everything is behind one bearer token from the pairing link (QR code). No shell execution, no
//! file access, no launcher paths in responses. Pure std::net + serde, no Tauri, so tests run
//! without an app.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

/// Protocol version, exchanged in `/v1/ping` and `/v1/status` so the phone can refuse a PC that
/// speaks a different dialect.
pub const PROTOCOL: u32 = 1;

/// The port the server listens on unless the player changes it (Settings → Companion).
pub const DEFAULT_PORT: u16 = 8791;

// Request limits: the phone is the only client and sends tiny JSON bodies, so anything past these
// is a broken or hostile peer, not a real request.
const MAX_REQUEST_LINE: usize = 2 * 1024;
const MAX_HEADERS: usize = 8 * 1024;
const MAX_BODY: usize = 64 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

/// One game row for `/v1/library`. `state` is one of
/// ready|needs_setup|needs_copy|not_ready|installing (the phone translates it with `t()`).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct GameRow {
    pub id: String,
    pub name: String,
    pub tag: String,
    pub version: String,
    pub state: String,
}

/// One running or queued job for `/v1/jobs`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct JobRow {
    pub id: String,
    pub name: String,
    pub phase: String,
    pub pct: u8,
}

/// One updatable game for `/v1/updates`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct UpdateRow {
    pub id: String,
    pub name: String,
    pub installed_tag: String,
    pub latest_tag: String,
}

/// What `/v1/status` reports about the PC itself.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub name: String,
    pub version: String,
    pub games: usize,
    pub jobs: usize,
    pub updates: usize,
}

/// What the server needs from the launcher. The app implements this over its real state; the
/// tests use a mock. Errors are (http status, stable error code, message) so `handle` can turn
/// them straight into the JSON the phone expects.
pub trait Host: Send + Sync + 'static {
    fn status(&self) -> Status;
    fn library(&self) -> Vec<GameRow>;
    fn jobs(&self) -> Vec<JobRow>;
    fn updates(&self) -> Vec<UpdateRow>;
    /// Queue an install for `id`. Err codes: 404 "unknown_game", 409 "busy", 502 "failed".
    fn queue(&self, id: &str) -> Result<(), (u16, &'static str, String)>;
    /// Add a catalog source URL. Returns (name, games). Err codes: 400 "bad_url", 502 "source_failed".
    fn add_source(&self, url: &str) -> Result<(String, usize), (u16, &'static str, String)>;
}

/// A running server. Dropping it (or calling `stop`) ends the listen loop and joins the thread.
pub struct Server {
    stop: Arc<AtomicBool>,
    addr: SocketAddr,
    token: String,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Server {
    /// Bind `0.0.0.0:port` (port 0 picks a free one) and serve on a background thread until the
    /// Server is dropped. Connections are handled inline; each has a 5s read timeout so a stalled
    /// phone can't hold the loop forever.
    pub fn start(host: Arc<dyn Host>, port: u16, token: String) -> std::io::Result<Server> {
        let listener = TcpListener::bind(("0.0.0.0", port))?;
        let addr = listener.local_addr()?;
        let stop = Arc::new(AtomicBool::new(false));
        let loop_stop = Arc::clone(&stop);
        let loop_token = token.clone();
        let thread = std::thread::Builder::new()
            .name("companion".to_string())
            .spawn(move || {
                while !loop_stop.load(Ordering::Relaxed) {
                    let (mut stream, _peer) = match listener.accept() {
                        Ok(pair) => pair,
                        // A failed accept on a live listener is not worth the app dying over.
                        Err(_) => break,
                    };
                    if loop_stop.load(Ordering::Relaxed) {
                        break;
                    }
                    stream.set_read_timeout(Some(IO_TIMEOUT)).ok();
                    stream.set_write_timeout(Some(IO_TIMEOUT)).ok();
                    // Never let one bad peer take the server down: every error just closes it.
                    let _ = serve_conn(&*host, &loop_token, &mut stream);
                }
            })?;
        Ok(Server {
            stop,
            addr,
            token,
            thread: Some(thread),
        })
    }

    /// The address actually bound (useful when started on port 0).
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// The bearer token this server accepts, for building the pairing link.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Stop the server and wait for its thread. Drop does the same, so this is sugar for callers
    /// that want the wait to be explicit.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // The accept is blocking; connecting to ourselves makes it return so the loop can see
        // the stop flag. Nothing is sent on that socket. Loopback on the bound port, not the
        // bound address itself: the listener is on 0.0.0.0, which Windows refuses as a connect
        // target, and the loopback interface reaches the same listener on every system.
        let wake = SocketAddr::from(([127, 0, 0, 1], self.addr.port()));
        let _ = TcpStream::connect(wake);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// The QR text: `recompdeck://companion?host=<host>&port=<port>&token=<64hex>&name=<urlencoded>`.
/// The name is percent-encoded so spaces and accents survive the QR scan.
pub fn pairing_link(host: &str, port: u16, token: &str, name: &str) -> String {
    format!(
        "recompdeck://companion?host={}&port={}&token={}&name={}",
        host,
        port,
        token,
        percent_encode(name)
    )
}

/// Percent-encode everything outside the unreserved set (letters, digits, `-_.~`), so the name
/// round-trips through any QR scanner's URL parsing.
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// The PC's LAN address, by the usual std-only trick: "connect" a UDP socket to an address that
/// goes nowhere (TEST-NET-1); no packet is sent, the kernel just picks the route and reports the
/// local address. None when there is no non-loopback route.
pub fn lan_ip() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        return None;
    }
    Some(ip.to_string())
}

/// A fresh pairing token: 64 hex chars. Built from `usage::rand_byte()` mixed with the process id
/// and the call site's stack address, so two tokens in the same second still differ. Unguessable
/// enough for a LAN pairing; it is not a cryptographic key store.
pub fn token() -> String {
    let pid = std::process::id();
    let mut nonce = 0u64;
    let mut out = String::with_capacity(64);
    for i in 0..32 {
        // The nonce lives on this call's stack; its address differs between calls and processes.
        let here = &nonce as *const u64 as usize;
        let mut mix = crate::usage::rand_byte();
        mix ^= (pid as u32 & 0xff) as u8;
        mix ^= (here ^ (i as usize)).to_le_bytes()[i % 8];
        mix ^= (nonce >> ((i % 8) * 8)) as u8;
        nonce = nonce.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        out.push_str(&format!("{:02x}", mix));
    }
    out
}

/// The token for `dir/companion.json`, created on first use. A file with a missing or malformed
/// token is replaced by a fresh one (the old pairing simply stops working, which is the safe
/// direction).
pub fn load_token(dir: &Path) -> std::io::Result<String> {
    let path = dir.join("companion.json");
    if let Ok(raw) = std::fs::read(&path) {
        if let Ok(value) = serde_json::from_slice::<Value>(&raw) {
            if let Some(found) = value.get("token").and_then(Value::as_str) {
                if is_token(found) {
                    return Ok(found.to_string());
                }
            }
        }
    }
    let fresh = token();
    write_token_file(&path, &fresh)?;
    Ok(fresh)
}

fn is_token(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Written to a new file that takes the old one's place (catalog::save_mine style), so a crash
/// halfway never leaves a half-written token file.
fn write_token_file(path: &Path, token: &str) -> std::io::Result<()> {
    let tmp = tmp_path(path);
    std::fs::write(&tmp, serde_json::to_vec_pretty(&json!({ "token": token })).unwrap_or_default())?;
    std::fs::rename(&tmp, path)
}

fn tmp_path(path: &Path) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!("companion.json.{}-{}.tmp", std::process::id(), seq);
    path.with_file_name(name)
}

/// The pure request handler: (http status, JSON body). The socket layer parses the request and
/// calls this; tests call it directly. `auth` is the raw Authorization header value, `body` the
/// raw request body.
pub fn handle(host: &dyn Host, token: &str, method: &str, path: &str, auth: &str, body: &str) -> (u16, String) {
    // Endpoints take no query; the phone may still send one, so only the path matters.
    let path = path.split('?').next().unwrap_or(path);
    // Only /v1/* is guarded; anything else is simply unknown (404), token or not. GET /v1/ping
    // is the one public endpoint (the phone pings before it has a token to check).
    let guarded = path.starts_with("/v1/") && !(method == "GET" && path == "/v1/ping");
    if guarded && !authorized(auth, token) {
        return (401, error_json("unauthorized", ""));
    }
    match (method, path) {
        ("GET", "/v1/ping") => (200, json!({"app": "recompdeck", "v": PROTOCOL}).to_string()),
        ("GET", "/v1/status") => {
            let s = host.status();
            (
                200,
                json!({
                    "v": PROTOCOL,
                    "name": s.name,
                    "version": s.version,
                    "games": s.games,
                    "jobs": s.jobs,
                    "updates": s.updates,
                })
                .to_string(),
            )
        }
        ("GET", "/v1/library") => (200, json!({"games": host.library()}).to_string()),
        ("GET", "/v1/jobs") => (200, json!({"jobs": host.jobs()}).to_string()),
        ("GET", "/v1/updates") => (200, json!({"updates": host.updates()}).to_string()),
        ("POST", "/v1/queue") => queue(host, body),
        ("POST", "/v1/source") => source(host, body),
        // A known endpoint with the wrong method; an unknown path (even under /v1/) is 404.
        (_, "/v1/ping")
        | (_, "/v1/status")
        | (_, "/v1/library")
        | (_, "/v1/jobs")
        | (_, "/v1/updates")
        | (_, "/v1/queue")
        | (_, "/v1/source") => (405, error_json("method_not_allowed", "")),
        _ => (404, error_json("not_found", "")),
    }
}

fn authorized(auth: &str, token: &str) -> bool {
    auth == format!("Bearer {}", token)
}

fn error_json(code: &str, message: &str) -> String {
    if message.is_empty() {
        json!({"error": code}).to_string()
    } else {
        json!({"error": code, "message": message}).to_string()
    }
}

/// Read one required string field out of a JSON body, or map the failure to the right error:
/// unparsable JSON or a wrong-typed field is a bad request, not the endpoint's business.
fn string_field(body: &str, field: &str) -> Result<String, (u16, String)> {
    let parsed: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => return Err((400, error_json("bad_request", &e.to_string()))),
    };
    match parsed.get(field).and_then(Value::as_str) {
        Some(s) => Ok(s.to_string()),
        None => Err((400, error_json("bad_request", &format!("missing or invalid '{}'", field)))),
    }
}

fn queue(host: &dyn Host, body: &str) -> (u16, String) {
    let id = match string_field(body, "id") {
        Ok(id) if !id.trim().is_empty() => id,
        Ok(_) => return (400, error_json("bad_request", "missing 'id'")),
        Err((code, body)) => return (code, body),
    };
    match host.queue(&id) {
        Ok(()) => (200, json!({"queued": true}).to_string()),
        Err((code, err, message)) => (code, error_json(err, &message)),
    }
}

fn source(host: &dyn Host, body: &str) -> (u16, String) {
    let url = match string_field(body, "url") {
        Ok(url) => url,
        Err((code, body)) => return (code, body),
    };
    if !plausible_url(&url) {
        return (400, error_json("bad_url", ""));
    }
    match host.add_source(&url) {
        Ok((name, games)) => (200, json!({"added": true, "name": name, "games": games}).to_string()),
        Err((code, err, message)) => (code, error_json(err, &message)),
    }
}

/// Cheap shape check before handing the URL to the host: http(s) scheme, a non-empty authority
/// with no spaces. The real fetch does the proper validation and reports source_failed.
fn plausible_url(url: &str) -> bool {
    let rest = if let Some(r) = url.strip_prefix("https://") {
        r
    } else if let Some(r) = url.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty() && !authority.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// One connection: read the request within the limits, run `handle`, write one response, close.
/// Every failure path just ends the connection; a broken peer never panics the server.
fn serve_conn(host: &dyn Host, token: &str, stream: &mut TcpStream) -> std::io::Result<()> {
    let (head, mut extra) = read_head(stream)?;
    let request = match parse_head(&head) {
        Some(r) => r,
        // Unparsable or oversized head: answer 400 when we can, otherwise just close.
        None => {
            respond(stream, 400, &error_json("bad_request", "malformed request"))?;
            return Ok(());
        }
    };
    let body = match request.body_len {
        0 => String::new(),
        // Too big: refuse before reading it, so the peer's write fails fast instead of us
        // buffering megabytes from a hostile socket.
        len if len > MAX_BODY => {
            respond(stream, 400, &error_json("bad_request", "body too large"))?;
            return Ok(());
        }
        len => match read_body(stream, len, &mut extra) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).to_string(),
            Err(_) => {
                respond(stream, 400, &error_json("bad_request", "truncated body"))?;
                return Ok(());
            }
        },
    };
    let (status, body) = handle(host, token, &request.method, &request.path, &request.auth, &body);
    respond(stream, status, &body)
}

struct Request {
    method: String,
    path: String,
    auth: String,
    body_len: usize,
}

fn parse_head(head: &[u8]) -> Option<Request> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    if request_line.len() > MAX_REQUEST_LINE {
        return None;
    }
    let mut parts = request_line.split(' ');
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    // HTTP/1.0 peers send no version and no Host; both are fine to ignore here.
    let mut auth = String::new();
    let mut body_len = 0usize;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        let value = value.trim();
        if name.eq_ignore_ascii_case("authorization") {
            auth = value.to_string();
        } else if name.eq_ignore_ascii_case("content-length") {
            body_len = value.parse().ok()?;
        }
    }
    Some(Request {
        method,
        path,
        auth,
        body_len,
    })
}

/// Read until the blank line that ends the headers, bounded by MAX_HEADERS (the 2 KiB request
/// line limit is checked in parse_head; both fit under this budget). Returns the headers and any
/// body bytes that came in the same read: a client often sends both at once, and those bytes are
/// already out of the stream, so the body reader must start from them.
fn read_head(stream: &mut TcpStream) -> std::io::Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = head_end(&buf) {
            let (head, extra) = buf.split_at(end + 4);
            return Ok((head.to_vec(), extra.to_vec()));
        }
        if buf.len() > MAX_HEADERS {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "headers too large"));
        }
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "peer closed"));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Read exactly `len` body bytes, starting from whatever `extra` already holds from the head
/// read, then the rest from the stream.
fn read_body(stream: &mut TcpStream, len: usize, extra: &mut Vec<u8>) -> std::io::Result<Vec<u8>> {
    let mut buf = std::mem::take(extra);
    while buf.len() < len {
        let mut chunk = [0u8; 1024];
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "peer closed"));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    buf.truncate(len);
    Ok(buf)
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    }
}

fn respond(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason(status),
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    // Only the tests need a Mutex; imported here so the main module stays import-clean.
    use std::sync::Mutex;

    /// A Host with canned data and scripted queue/source behaviour, so each endpoint test checks
    /// one thing: the JSON that comes back matches what the Host returned.
    struct MockHost {
        queued: Mutex<Vec<String>>,
        sources: Mutex<Vec<String>>,
    }

    impl MockHost {
        fn new() -> Arc<MockHost> {
            Arc::new(MockHost {
                queued: Mutex::new(Vec::new()),
                sources: Mutex::new(Vec::new()),
            })
        }
    }

    impl Host for MockHost {
        fn status(&self) -> Status {
            Status {
                name: "Test PC".to_string(),
                version: "1.0.23".to_string(),
                games: 3,
                jobs: 1,
                updates: 2,
            }
        }
        fn library(&self) -> Vec<GameRow> {
            vec![
                GameRow {
                    id: "mario".to_string(),
                    name: "Super Mario".to_string(),
                    tag: "v1.2".to_string(),
                    version: "1.0".to_string(),
                    state: "ready".to_string(),
                },
                GameRow {
                    id: "zelda".to_string(),
                    name: "Zelda".to_string(),
                    tag: "v0.9".to_string(),
                    version: "1.1".to_string(),
                    state: "needs_setup".to_string(),
                },
            ]
        }
        fn jobs(&self) -> Vec<JobRow> {
            vec![JobRow {
                id: "mario".to_string(),
                name: "Super Mario".to_string(),
                phase: "download".to_string(),
                pct: 42,
            }]
        }
        fn updates(&self) -> Vec<UpdateRow> {
            vec![UpdateRow {
                id: "mario".to_string(),
                name: "Super Mario".to_string(),
                installed_tag: "v1.2".to_string(),
                latest_tag: "v1.3".to_string(),
            }]
        }
        fn queue(&self, id: &str) -> Result<(), (u16, &'static str, String)> {
            match id {
                "unknown" => Err((404, "unknown_game", String::new())),
                "busy" => Err((409, "busy", String::new())),
                "fail" => Err((502, "failed", "disk full".to_string())),
                _ => {
                    self.queued.lock().unwrap().push(id.to_string());
                    Ok(())
                }
            }
        }
        fn add_source(&self, url: &str) -> Result<(String, usize), (u16, &'static str, String)> {
            if !url.starts_with("http://") && !url.starts_with("https://") {
                return Err((400, "bad_url", String::new()));
            }
            self.sources.lock().unwrap().push(url.to_string());
            Ok(("My Sources".to_string(), 4))
        }
    }

    /// The fixed token the tests pair with (named differently from the real `token()` so both
    /// stay visible here).
    fn test_token() -> String {
        "ab".repeat(32)
    }

    /// Start a server on an ephemeral port for one test.
    fn start_server(host: Arc<MockHost>) -> Server {
        Server::start(host, 0, test_token()).expect("bind")
    }

    /// Where tests connect: the server listens on 0.0.0.0, which Windows refuses as a connect
    /// target, so tests always use loopback on the same port.
    fn loopback(server: &Server) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], server.local_addr().port()))
    }

    /// Send one raw request over a real socket, return (status, JSON body).
    fn request(server: &Server, raw: &str) -> (u16, Value) {
        let mut stream = TcpStream::connect(loopback(server)).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(5))).ok();
        stream.write_all(raw.as_bytes()).expect("write");
        stream.flush().ok();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).expect("read");
        let text = String::from_utf8_lossy(&buf).to_string();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (status, serde_json::from_str(body).unwrap_or(Value::Null))
    }

    fn get(server: &Server, path: &str, auth: Option<&str>) -> (u16, Value) {
        let mut raw = format!("GET {} HTTP/1.1\r\nHost: test\r\n", path);
        if let Some(a) = auth {
            raw.push_str(&format!("Authorization: {}\r\n", a));
        }
        raw.push_str("\r\n");
        request(server, &raw)
    }

    fn bearer() -> String {
        format!("Bearer {}", test_token())
    }

    fn post(server: &Server, path: &str, body: &str) -> (u16, Value) {
        let raw = format!(
            "POST {} HTTP/1.1\r\nHost: test\r\nAuthorization: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            path,
            bearer(),
            body.len(),
            body
        );
        request(server, &raw)
    }

    #[test]
    fn ping_needs_no_token() {
        let server = start_server(MockHost::new());
        let (status, body) = get(&server, "/v1/ping", None);
        assert_eq!(status, 200);
        assert_eq!(body["app"], "recompdeck");
        assert_eq!(body["v"], PROTOCOL);
    }

    #[test]
    fn status_without_token_is_unauthorized() {
        let server = start_server(MockHost::new());
        let (status, body) = get(&server, "/v1/status", None);
        assert_eq!(status, 401);
        assert_eq!(body["error"], "unauthorized");
    }

    #[test]
    fn status_with_wrong_token_is_unauthorized() {
        let server = start_server(MockHost::new());
        let (status, _) = get(&server, "/v1/status", Some("Bearer deadbeef"));
        assert_eq!(status, 401);
    }

    #[test]
    fn status_matches_host() {
        let server = start_server(MockHost::new());
        let (status, body) = get(&server, "/v1/status", Some(&bearer()));
        assert_eq!(status, 200);
        assert_eq!(body["v"], PROTOCOL);
        assert_eq!(body["name"], "Test PC");
        assert_eq!(body["version"], "1.0.23");
        assert_eq!(body["games"], 3);
        assert_eq!(body["jobs"], 1);
        assert_eq!(body["updates"], 2);
    }

    #[test]
    fn library_matches_host() {
        let server = start_server(MockHost::new());
        let (status, body) = get(&server, "/v1/library", Some(&bearer()));
        assert_eq!(status, 200);
        let games = body["games"].as_array().unwrap();
        assert_eq!(games.len(), 2);
        assert_eq!(games[0]["id"], "mario");
        assert_eq!(games[0]["state"], "ready");
        assert_eq!(games[1]["state"], "needs_setup");
    }

    #[test]
    fn jobs_and_updates_match_host() {
        let server = start_server(MockHost::new());
        let (_, body) = get(&server, "/v1/jobs", Some(&bearer()));
        assert_eq!(body["jobs"][0]["phase"], "download");
        assert_eq!(body["jobs"][0]["pct"], 42);
        let (_, body) = get(&server, "/v1/updates", Some(&bearer()));
        assert_eq!(body["updates"][0]["installed_tag"], "v1.2");
        assert_eq!(body["updates"][0]["latest_tag"], "v1.3");
    }

    #[test]
    fn queue_happy_path_reaches_host() {
        let host = MockHost::new();
        let server = start_server(Arc::clone(&host));
        let (status, body) = post(&server, "/v1/queue", r#"{"id":"mario"}"#);
        assert_eq!(status, 200);
        assert_eq!(body["queued"], true);
        assert_eq!(&*host.queued.lock().unwrap(), &["mario".to_string()]);
    }

    #[test]
    fn queue_unknown_game_is_404() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/queue", r#"{"id":"unknown"}"#);
        assert_eq!(status, 404);
        assert_eq!(body["error"], "unknown_game");
    }

    #[test]
    fn queue_busy_is_409() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/queue", r#"{"id":"busy"}"#);
        assert_eq!(status, 409);
        assert_eq!(body["error"], "busy");
    }

    #[test]
    fn queue_host_failure_is_502_with_message() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/queue", r#"{"id":"fail"}"#);
        assert_eq!(status, 502);
        assert_eq!(body["error"], "failed");
        assert_eq!(body["message"], "disk full");
    }

    #[test]
    fn queue_bad_json_is_400() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/queue", "not json");
        assert_eq!(status, 400);
        assert_eq!(body["error"], "bad_request");
    }

    #[test]
    fn queue_missing_id_is_400() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/queue", r#"{"other":"x"}"#);
        assert_eq!(status, 400);
        assert_eq!(body["error"], "bad_request");
    }

    #[test]
    fn source_happy_path_reaches_host() {
        let host = MockHost::new();
        let server = start_server(Arc::clone(&host));
        let (status, body) = post(&server, "/v1/source", r#"{"url":"https://example.com/cat.json"}"#);
        assert_eq!(status, 200);
        assert_eq!(body["added"], true);
        assert_eq!(body["name"], "My Sources");
        assert_eq!(body["games"], 4);
        assert_eq!(&*host.sources.lock().unwrap(), &["https://example.com/cat.json".to_string()]);
    }

    #[test]
    fn source_invalid_url_is_400_bad_url() {
        let server = start_server(MockHost::new());
        let (status, body) = post(&server, "/v1/source", r#"{"url":"ftp://example.com/x"}"#);
        assert_eq!(status, 400);
        assert_eq!(body["error"], "bad_url");
    }

    #[test]
    fn source_host_failure_is_502_source_failed() {
        // The mock accepts any http(s) URL; force the failure path through the pure handle test
        // below, and here check a malformed url never reaches the host.
        let host = MockHost::new();
        let server = start_server(Arc::clone(&host));
        let (status, _) = post(&server, "/v1/source", r#"{"url":"http://"}"#);
        assert_eq!(status, 400);
        assert!(host.sources.lock().unwrap().is_empty());
    }

    #[test]
    fn unknown_path_is_404() {
        let server = start_server(MockHost::new());
        let (status, body) = get(&server, "/v1/nope", Some(&bearer()));
        assert_eq!(status, 404);
        assert_eq!(body["error"], "not_found");
        let (status, body) = get(&server, "/other", None);
        assert_eq!(status, 404);
        assert_eq!(body["error"], "not_found");
    }

    #[test]
    fn wrong_method_is_405() {
        let server = start_server(MockHost::new());
        let raw = format!("DELETE /v1/status HTTP/1.1\r\nHost: test\r\nAuthorization: {}\r\n\r\n", bearer());
        let (status, body) = request(&server, &raw);
        assert_eq!(status, 405);
        assert_eq!(body["error"], "method_not_allowed");
    }

    #[test]
    fn oversized_body_is_refused_without_reading_it() {
        // Send only the headers claiming a huge body, then stop writing: the server must refuse
        // (400) instead of buffering it.
        let server = start_server(MockHost::new());
        let mut stream = TcpStream::connect(loopback(&server)).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(5))).ok();
        let raw = format!(
            "POST /v1/queue HTTP/1.1\r\nHost: test\r\nAuthorization: {}\r\nContent-Length: 70000\r\n\r\n",
            bearer()
        );
        stream.write_all(raw.as_bytes()).expect("write");
        stream.flush().ok();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).expect("read");
        let text = String::from_utf8_lossy(&buf).to_string();
        assert!(text.starts_with("HTTP/1.1 400"), "got: {}", &text[..text.len().min(40)]);
    }

    #[test]
    fn request_line_over_2k_is_refused() {
        let server = start_server(MockHost::new());
        let long_path = "/".to_string() + &"a".repeat(3000);
        let raw = format!("GET {} HTTP/1.1\r\nHost: test\r\n\r\n", long_path);
        let (status, _) = request(&server, &raw);
        assert_eq!(status, 400);
    }

    #[test]
    fn stop_ends_the_server() {
        let server = start_server(MockHost::new());
        let addr = loopback(&server);
        server.stop();
        // After stop the port is no longer served: connecting is refused.
        assert!(TcpStream::connect(addr).is_err());
    }

    #[test]
    fn pairing_link_encodes_the_name() {
        let link = pairing_link("192.168.1.10", 8791, &test_token(), "Mon PC & Café");
        assert_eq!(
            link,
            "recompdeck://companion?host=192.168.1.10&port=8791&token=abababababababababababababababababababababababababababababababab&name=Mon%20PC%20%26%20Caf%C3%A9"
        );
    }

    #[test]
    fn tokens_are_64_hex_and_differ() {
        let a = super::token();
        let b = super::token();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn load_token_roundtrip_and_recovery() {
        let dir = std::env::temp_dir().join(format!("recompdeck-companion-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("companion.json");
        let _ = std::fs::remove_file(&path);

        // First call creates a valid token file; the second returns the same token.
        let first = load_token(&dir).unwrap();
        assert!(is_token(&first));
        assert_eq!(load_token(&dir).unwrap(), first);

        // A corrupt file is replaced by a fresh token, not an error.
        std::fs::write(&path, b"{ not json").unwrap();
        let second = load_token(&dir).unwrap();
        assert!(is_token(&second));
        assert_ne!(second, first);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lan_ip_never_panics() {
        // Value depends on the network; the contract is only "Some(real ip) or None".
        if let Some(ip) = lan_ip() {
            assert!(!ip.is_empty());
            assert_ne!(ip, "127.0.0.1");
        }
    }

    // --- Pure `handle` cases (no sockets) ---

    #[test]
    fn handle_ping_without_auth() {
        let host = MockHost::new();
        let (status, body) = handle(&*host, &test_token(), "GET", "/v1/ping", "", "");
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["app"], "recompdeck");
    }

    #[test]
    fn handle_wrong_method_on_ping_is_405() {
        // POST /v1/ping is not the public ping: it needs the token, then 405.
        let host = MockHost::new();
        let (status, _) = handle(&*host, &test_token(), "POST", "/v1/ping", "", "");
        assert_eq!(status, 401);
        let (status, body) = handle(&*host, &test_token(), "POST", "/v1/ping", &bearer(), "");
        assert_eq!(status, 405);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["error"], "method_not_allowed");
    }

    #[test]
    fn handle_query_string_is_ignored() {
        let host = MockHost::new();
        let (status, _) = handle(&*host, &test_token(), "GET", "/v1/ping?x=1", "", "");
        assert_eq!(status, 200);
    }

    #[test]
    fn handle_non_v1_path_is_404_without_token() {
        let host = MockHost::new();
        let (status, body) = handle(&*host, &test_token(), "GET", "/secret", "", "");
        assert_eq!(status, 404);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["error"], "not_found");
    }

    #[test]
    fn handle_source_host_failure_maps_to_502() {
        struct FailHost;
        impl Host for FailHost {
            fn status(&self) -> Status {
                Status {
                    name: String::new(),
                    version: String::new(),
                    games: 0,
                    jobs: 0,
                    updates: 0,
                }
            }
            fn library(&self) -> Vec<GameRow> {
                vec![]
            }
            fn jobs(&self) -> Vec<JobRow> {
                vec![]
            }
            fn updates(&self) -> Vec<UpdateRow> {
                vec![]
            }
            fn queue(&self, _id: &str) -> Result<(), (u16, &'static str, String)> {
                Ok(())
            }
            fn add_source(&self, _url: &str) -> Result<(String, usize), (u16, &'static str, String)> {
                Err((502, "source_failed", "catalog unreachable".to_string()))
            }
        }
        let (status, body) = handle(&FailHost, &test_token(), "POST", "/v1/source", &bearer(), r#"{"url":"https://x.example/c.json"}"#);
        assert_eq!(status, 502);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "source_failed");
        assert_eq!(value["message"], "catalog unreachable");
    }

    #[test]
    fn plausible_url_shapes() {
        assert!(plausible_url("https://example.com/a.json"));
        assert!(plausible_url("http://192.168.1.5:8080/cat.json"));
        assert!(!plausible_url("ftp://example.com"));
        assert!(!plausible_url("https://"));
        assert!(!plausible_url("https://exa mple.com"));
        assert!(!plausible_url(""));
    }
}