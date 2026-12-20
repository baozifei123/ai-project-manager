//! Explicit initialization test. Never call a tool or return server output.
use super::{codex, collect, t3code};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(12);
const MAX: u64 = 1024 * 1024;
static BUSY: Mutex<()> = Mutex::new(());
pub type Results = Vec<Outcome>;

pub(super) struct Target {
    name: String,
    source: String,
    config: Value,
}
impl Target {
    pub(super) fn new(name: &str, source: &str, config: &Value) -> Self {
        Self {
            name: name.into(),
            source: source.into(),
            config: config.clone(),
        }
    }
    fn test(self) -> Outcome {
        let start = Instant::now();
        let c = &self.config;
        let status = if c.get("url").is_some() {
            http(c)
        } else if let Some(cmd) = c["command"].as_str() {
            stdio(cmd, c)
        } else {
            Err(Status::Unsupported)
        };
        Outcome {
            name: self.name,
            source: self.source,
            status: status.err().unwrap_or(Status::Ready),
            elapsed_ms: start.elapsed().as_millis() as u64,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub name: String,
    pub source: String,
    pub status: Status,
    pub elapsed_ms: u64,
}
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Ready,
    Missing,
    Launch,
    Network,
    Auth,
    Timeout,
    Handshake,
    Unsupported,
    Server,
}
type Test = Result<(), Status>;

fn init() -> Value {
    json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"aipm","version":env!("CARGO_PKG_VERSION")}}})
}
const INITIALIZED: &str = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;

fn validate(msg: &Value) -> Result<String, Status> {
    if msg["jsonrpc"] != "2.0" || msg["id"] != 1 {
        return Err(Status::Handshake);
    }
    if matches!(
        msg.pointer("/error/code").and_then(Value::as_i64),
        Some(401 | 403)
    ) {
        return Err(Status::Auth);
    }
    let r = &msg["result"];
    if !r["protocolVersion"].is_string()
        || !r["serverInfo"]["name"].is_string()
        || !r["capabilities"].is_object()
    {
        return Err(Status::Handshake);
    }
    Ok(r["protocolVersion"].as_str().unwrap_or_default().to_owned())
}
fn response(input: impl Read, sse: bool) -> Result<String, Status> {
    let mut data = String::new();
    for line in BufReader::new(input.take(MAX)).lines() {
        let line = line.map_err(|e| {
            let mut inner = std::error::Error::source(&e);
            while let Some(err) = inner {
                if err
                    .downcast_ref::<reqwest::Error>()
                    .is_some_and(|r| r.is_timeout())
                {
                    return Status::Timeout;
                }
                inner = err.source();
            }
            if e.kind() == std::io::ErrorKind::TimedOut {
                Status::Timeout
            } else {
                Status::Handshake
            }
        })?;
        if sse {
            if let Some(part) = line.strip_prefix("data:") {
                data.push_str(part.trim_start());
                data.push('\n');
            }
            if !line.is_empty() {
                continue;
            }
        } else {
            data.push_str(&line);
        }
        if data.trim().is_empty() {
            continue;
        }
        if let Ok(msg) = serde_json::from_str::<Value>(&data) {
            if msg.get("id").is_some() {
                return validate(&msg);
            }
            data.clear();
        } else if sse {
            return Err(Status::Handshake);
        }
    }
    Err(Status::Handshake)
}

fn http_error(e: reqwest::Error) -> Status {
    if e.is_timeout() {
        Status::Timeout
    } else {
        Status::Network
    }
}
fn check_status(status: reqwest::StatusCode) -> Test {
    match status.as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err(Status::Auth),
        408 | 504 => Err(Status::Timeout),
        429 | 500..=599 => Err(Status::Server),
        _ => Err(Status::Handshake),
    }
}
fn http(c: &Value) -> Test {
    use reqwest::{
        blocking::Client,
        header::{HeaderMap, HeaderName, HeaderValue},
    };
    let url = url::Url::parse(c["url"].as_str().ok_or(Status::Unsupported)?)
        .map_err(|_| Status::Unsupported)?;
    if !matches!(url.scheme(), "https" | "http") || c.get("http_headers_helper").is_some() {
        return Err(Status::Unsupported);
    }
    let mut headers = HeaderMap::new();
    for field in ["headers", "http_headers", "env_http_headers"] {
        if let Some(map) = c[field].as_object() {
            for (key, val) in map {
                let s = val.as_str().ok_or(Status::Unsupported)?;
                let value = if field == "env_http_headers" {
                    std::env::var(s).map_err(|_| Status::Auth)?
                } else {
                    s.to_owned()
                };
                headers.insert(
                    HeaderName::from_bytes(key.as_bytes()).map_err(|_| Status::Unsupported)?,
                    HeaderValue::from_str(&value).map_err(|_| Status::Unsupported)?,
                );
            }
        }
    }
    if let Some(key) = c["bearer_token_env_var"].as_str() {
        let token = std::env::var(key).map_err(|_| Status::Auth)?;
        if token.trim().is_empty() {
            return Err(Status::Auth);
        }
        headers.insert(
            "authorization",
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| Status::Auth)?,
        );
    }
    headers.insert(
        "accept",
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    let mut builder = Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    if matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        builder = builder.no_proxy();
    }
    let client = builder.build().map_err(http_error)?;
    let start = Instant::now();
    let res = client
        .post(url.clone())
        .headers(headers.clone())
        .json(&init())
        .send()
        .map_err(http_error)?;
    check_status(res.status())?;
    let sse = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.starts_with("text/event-stream"));
    if let Some(session) = res.headers().get("mcp-session-id") {
        headers.insert("mcp-session-id", session.clone());
    }
    let version = response(res, sse)?;
    let remaining = TIMEOUT
        .checked_sub(start.elapsed())
        .ok_or(Status::Timeout)?;
    let notified = client
        .post(url)
        .headers(headers)
        .header(
            "mcp-protocol-version",
            HeaderValue::from_str(&version).map_err(|_| Status::Handshake)?,
        )
        .header("content-type", "application/json")
        .timeout(remaining)
        .body(INITIALIZED)
        .send()
        .map_err(http_error)?;
    check_status(notified.status())
}

fn stdio(cmd: &str, c: &Value) -> Test {
    let mut command = Command::new(cmd);
    if let Some(args) = c["args"].as_array() {
        for arg in args {
            command.arg(arg.as_str().ok_or(Status::Unsupported)?);
        }
    }
    if let Some(cwd) = c["cwd"].as_str() {
        command.current_dir(cwd);
    }
    if let Some(env) = c["env"].as_object() {
        for (key, val) in env {
            command.env(key, val.as_str().ok_or(Status::Unsupported)?);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Status::Missing
            } else {
                Status::Launch
            }
        })?;
    #[cfg(windows)]
    let job = super::windows::job(&child);
    let mut stdin = child.stdin.take().ok_or(Status::Launch)?;
    let stdout = child.stdout.take().ok_or(Status::Launch)?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let status = (|| {
            writeln!(stdin, "{}", init()).map_err(|_| Status::Handshake)?;
            response(stdout, false)?;
            writeln!(stdin, "{INITIALIZED}").map_err(|_| Status::Handshake)
        })();
        let _ = tx.send(status);
    });
    let result = rx.recv_timeout(TIMEOUT).unwrap_or(Err(Status::Timeout));
    #[cfg(windows)]
    drop(job);
    let _ = child.kill();
    let _ = child.wait();
    result
}

pub fn run(t3: Option<&str>) -> Result<Results, String> {
    let _guard = BUSY.try_lock().map_err(|_| "连接测试正在进行")?;
    #[cfg(windows)]
    if super::windows::elevated() {
        return Err("请以普通用户身份运行连接测试".into());
    }
    let mut targets = Vec::new();
    collect(
        &codex::codex_home_dir(),
        &t3code::resolve_t3_home(t3),
        None,
        None,
        false,
        Some(&mut targets),
    )?;
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .map_err(|_| "无法启动测试线程")?;
    Ok(pool.install(|| targets.into_par_iter().map(Target::test).collect()))
}

pub fn desktop(t3: Option<&str>) -> Result<Results, String> {
    #[cfg(windows)]
    if super::windows::elevated() {
        let _guard = BUSY.try_lock().map_err(|_| "连接测试正在进行")?;
        return super::windows::user_probe();
    }
    run(t3)
}

pub fn reply_file(id: uuid::Uuid) -> std::path::PathBuf {
    std::env::temp_dir().join(format!("aipm-mcp-{id}.json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    const GOOD: &str = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"mock","version":"1"}}}"#;

    #[test]
    fn accepts_stdio_json_and_event_stream_only_with_matching_id() {
        assert_eq!(response(GOOD.as_bytes(), false), Ok("2025-06-18".into()));
        let stream = format!(": keepalive\n\nevent: message\ndata: {GOOD}\n\n");
        assert_eq!(response(stream.as_bytes(), true), Ok("2025-06-18".into()));
        assert_eq!(
            response(GOOD.replace("\"id\":1", "\"id\":2").as_bytes(), false),
            Err(Status::Handshake)
        );
        assert_eq!(
            response("not json".as_bytes(), false),
            Err(Status::Handshake)
        );
        assert_eq!(
            validate(&json!({"jsonrpc":"2.0","id":1,"error":{"code":403}})),
            Err(Status::Auth)
        );
    }

    #[test]
    fn distinguishes_auth_network_missing_and_bad_configuration() {
        use reqwest::StatusCode;
        assert_eq!(check_status(StatusCode::UNAUTHORIZED), Err(Status::Auth));
        assert_eq!(
            check_status(StatusCode::GATEWAY_TIMEOUT),
            Err(Status::Timeout)
        );
        assert_eq!(
            check_status(StatusCode::SERVICE_UNAVAILABLE),
            Err(Status::Server)
        );
        assert_eq!(
            http(&json!({"url":"file:///tmp/a"})),
            Err(Status::Unsupported)
        );
        let missing = tempfile::tempdir().unwrap().path().join("absent.exe");
        assert_eq!(
            stdio(missing.to_str().unwrap(), &json!({})),
            Err(Status::Missing)
        );
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        assert_eq!(
            http(&json!({"url":format!("http://{closed}/")})),
            Err(Status::Network)
        );
    }

    #[test]
    fn real_http_init_sends_configured_header_without_exposing_it() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut len = 0;
            let mut auth = false;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.strip_prefix("content-length: ") {
                    len = n.trim().parse::<usize>().unwrap();
                }
                auth |= line.contains("private-example");
            }
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap()["method"],
                "initialize"
            );
            assert!(auth);
            write!(socket,"HTTP/1.1 200 OK\r\nConnection: close\r\nMcp-Session-Id: mock-session\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",GOOD.len(),GOOD).unwrap();
            drop(socket);
            let (mut next, _) = listener.accept().unwrap();
            next.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut data = Vec::new();
            let mut part = [0; 1024];
            while !data.ends_with(INITIALIZED.as_bytes()) {
                let n = next.read(&mut part).unwrap();
                assert_ne!(n, 0);
                data.extend_from_slice(&part[..n]);
            }
            assert!(String::from_utf8(data)
                .unwrap()
                .contains("mcp-session-id: mock-session"));
            write!(next, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let out = Target::new(
            "mock",
            "Codex",
            &json!({"url":url,"http_headers":{"Authorization":"Bearer private-example"}}),
        )
        .test();
        server.join().unwrap();
        assert_eq!(out.status, Status::Ready);
        assert!(!serde_json::to_string(&out)
            .unwrap()
            .contains("private-example"));
    }

    #[test]
    fn only_enabled_entries_are_probed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::write(
            dir.join("config.toml"),
            "[mcp_servers.x]\ncommand='none'\nenabled=false\n[mcp_servers.y]\ncommand='example'\n",
        )
        .unwrap();
        let mut targets = vec![];
        collect(dir, dir, None, None, false, Some(&mut targets)).unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].name, "y");
    }
}
