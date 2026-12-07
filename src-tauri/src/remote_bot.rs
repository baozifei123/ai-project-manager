use crate::actions;
use crate::agent_stealth::{self, AgentSessionEntry};
use crate::db::Database;
use crate::models::{RemoteBotConfig, RemoteBotStatus};
use crate::session_search;
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{connect, Message};

const FRAME_METHOD_CONTROL: i32 = 0;
const FRAME_METHOD_DATA: i32 = 1;
const UNIQUE_PUSH_WINDOW_SECS: u64 = 15 * 60;

// ─────────────────────────────────────────────────────────────────────────────
// Pure-Rust Feishu pbbp2.Frame protobuf wire codec (proto2 spec, zero protoc)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PbHeader {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PbFrame {
    pub seq_id: u64,
    pub log_id: u64,
    pub service: i32,
    pub method: i32,
    pub headers: Vec<PbHeader>,
    pub payload_encoding: Option<String>,
    pub payload_type: Option<String>,
    pub payload: Option<Vec<u8>>,
    pub log_id_new: Option<String>,
}

impl PbFrame {
    pub fn header(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key == key)
            .map(|h| h.value.as_str())
    }

    pub fn ping(service: i32) -> Self {
        Self {
            seq_id: 0,
            log_id: 0,
            service,
            method: FRAME_METHOD_CONTROL,
            headers: vec![PbHeader {
                key: "type".to_string(),
                value: "ping".to_string(),
            }],
            payload_encoding: None,
            payload_type: None,
            payload: None,
            log_id_new: None,
        }
    }

    pub fn build_ack(&self, biz_rt_ms: u128, code: i32) -> Self {
        let mut headers = self.headers.clone();
        headers.push(PbHeader {
            key: "biz_rt".to_string(),
            value: biz_rt_ms.to_string(),
        });
        Self {
            seq_id: self.seq_id,
            log_id: self.log_id,
            service: self.service,
            method: self.method,
            headers,
            payload_encoding: self.payload_encoding.clone(),
            payload_type: self.payload_type.clone(),
            payload: Some(format!(r#"{{"code":{code}}}"#).into_bytes()),
            log_id_new: self.log_id_new.clone(),
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(128);
        // proto2 required scalars (tags 1..4) are always written on the wire
        write_tag(&mut buf, 1, 0);
        write_varint(&mut buf, self.seq_id);
        write_tag(&mut buf, 2, 0);
        write_varint(&mut buf, self.log_id);
        write_tag(&mut buf, 3, 0);
        write_varint(&mut buf, self.service as i64 as u64);
        write_tag(&mut buf, 4, 0);
        write_varint(&mut buf, self.method as i64 as u64);

        for h in &self.headers {
            let mut hb = Vec::with_capacity(h.key.len() + h.value.len() + 8);
            write_len_field(&mut hb, 1, h.key.as_bytes());
            write_len_field(&mut hb, 2, h.value.as_bytes());
            write_len_field(&mut buf, 5, &hb);
        }
        if let Some(ref s) = self.payload_encoding {
            write_len_field(&mut buf, 6, s.as_bytes());
        }
        if let Some(ref s) = self.payload_type {
            write_len_field(&mut buf, 7, s.as_bytes());
        }
        if let Some(ref p) = self.payload {
            write_len_field(&mut buf, 8, p);
        }
        if let Some(ref s) = self.log_id_new {
            write_len_field(&mut buf, 9, s.as_bytes());
        }
        buf
    }

    pub fn decode(data: &[u8]) -> Result<Self, String> {
        let mut frame = Self::default();
        let mut pos = 0usize;
        while pos < data.len() {
            let tag = read_varint(data, &mut pos)?;
            let field_num = (tag >> 3) as u32;
            let wire_type = (tag & 0x07) as u8;
            match (field_num, wire_type) {
                (1, 0) => frame.seq_id = read_varint(data, &mut pos)?,
                (2, 0) => frame.log_id = read_varint(data, &mut pos)?,
                (3, 0) => frame.service = read_varint(data, &mut pos)? as i32,
                (4, 0) => frame.method = read_varint(data, &mut pos)? as i32,
                (5, 2) => {
                    let slice = read_len_slice(data, &mut pos)?;
                    frame.headers.push(decode_header(slice)?);
                }
                (6, 2) => {
                    let slice = read_len_slice(data, &mut pos)?;
                    frame.payload_encoding = Some(String::from_utf8_lossy(slice).into_owned());
                }
                (7, 2) => {
                    let slice = read_len_slice(data, &mut pos)?;
                    frame.payload_type = Some(String::from_utf8_lossy(slice).into_owned());
                }
                (8, 2) => {
                    let slice = read_len_slice(data, &mut pos)?;
                    frame.payload = Some(slice.to_vec());
                }
                (9, 2) => {
                    let slice = read_len_slice(data, &mut pos)?;
                    frame.log_id_new = Some(String::from_utf8_lossy(slice).into_owned());
                }
                (_, wt) => skip_wire_field(data, &mut pos, wt)?,
            }
        }
        Ok(frame)
    }
}

fn write_tag(buf: &mut Vec<u8>, field_num: u32, wire_type: u8) {
    write_varint(buf, ((field_num as u64) << 3) | (wire_type as u64));
}

fn write_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut byte = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
        }
        buf.push(byte);
        if v == 0 {
            break;
        }
    }
}

fn write_len_field(buf: &mut Vec<u8>, field_num: u32, bytes: &[u8]) {
    write_tag(buf, field_num, 2);
    write_varint(buf, bytes.len() as u64);
    buf.extend_from_slice(bytes);
}

fn read_varint(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut result = 0u64;
    let mut shift = 0u32;
    while *pos < data.len() {
        let b = data[*pos];
        *pos += 1;
        result |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 64 {
            return Err("protobuf varint overflow".to_string());
        }
    }
    Err("unexpected EOF reading protobuf varint".to_string())
}

fn read_len_slice<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len = read_varint(data, pos)? as usize;
    if *pos + len > data.len() {
        return Err("unexpected EOF reading length-delimited field".to_string());
    }
    let slice = &data[*pos..*pos + len];
    *pos += len;
    Ok(slice)
}

fn skip_wire_field(data: &[u8], pos: &mut usize, wire_type: u8) -> Result<(), String> {
    match wire_type {
        0 => {
            let _ = read_varint(data, pos)?;
            Ok(())
        }
        1 => {
            if *pos + 8 > data.len() {
                return Err("EOF skipping fixed64".to_string());
            }
            *pos += 8;
            Ok(())
        }
        2 => {
            let _ = read_len_slice(data, pos)?;
            Ok(())
        }
        5 => {
            if *pos + 4 > data.len() {
                return Err("EOF skipping fixed32".to_string());
            }
            *pos += 4;
            Ok(())
        }
        other => Err(format!("unsupported protobuf wire type {other}")),
    }
}

fn decode_header(data: &[u8]) -> Result<PbHeader, String> {
    let mut key = String::new();
    let mut value = String::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let tag = read_varint(data, &mut pos)?;
        let field_num = (tag >> 3) as u32;
        let wire_type = (tag & 0x07) as u8;
        match (field_num, wire_type) {
            (1, 2) => key = String::from_utf8_lossy(read_len_slice(data, &mut pos)?).into_owned(),
            (2, 2) => value = String::from_utf8_lossy(read_len_slice(data, &mut pos)?).into_owned(),
            (_, wt) => skip_wire_field(data, &mut pos, wt)?,
        }
    }
    Ok(PbHeader { key, value })
}

struct FragmentBucket {
    parts: Vec<Option<Vec<u8>>>,
    created: Instant,
}

struct FrameReassembler {
    buckets: HashMap<String, FragmentBucket>,
}

impl FrameReassembler {
    fn new() -> Self {
        Self {
            buckets: HashMap::new(),
        }
    }

    fn push(&mut self, msg_id: &str, sum: usize, seq: usize, payload: Vec<u8>) -> Option<Vec<u8>> {
        if sum <= 1 {
            return Some(payload);
        }
        if seq >= sum || sum > 64 {
            return None;
        }
        let now = Instant::now();
        self.buckets
            .retain(|_, b| now.duration_since(b.created) < Duration::from_secs(10));

        let bucket = self
            .buckets
            .entry(msg_id.to_string())
            .or_insert_with(|| FragmentBucket {
                parts: vec![None; sum],
                created: now,
            });
        if bucket.parts.len() != sum {
            return None;
        }
        bucket.parts[seq] = Some(payload);
        if bucket.parts.iter().all(Option::is_some) {
            let done = self.buckets.remove(msg_id)?;
            let mut merged = Vec::new();
            for part in done.parts.into_iter().flatten() {
                merged.extend_from_slice(&part);
            }
            Some(merged)
        } else {
            None
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime state, session routing memory, and token cache
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct TrackedSessionRef {
    pub job_id: String,
    pub session_id: String,
    pub cwd: String,
    pub name: String,
    /// `"claude"` | `"agy"`
    pub engine: String,
    pub pushed_at: Instant,
}

#[derive(Debug, Clone)]
struct CachedTenantToken {
    cache_key: String,
    token: String,
    expires_at: Instant,
}

struct RuntimeState {
    status: RemoteBotStatus,
    token_cache: Option<CachedTenantToken>,
    /// Feishu outbound `message_id` -> corresponding Claude session (for quote-reply routing)
    pushed_messages: HashMap<String, TrackedSessionRef>,
    pushed_message_order: VecDeque<String>,
    /// Most recently pushed session (used for direct unquoted reply within 15 minutes)
    recent_pushes: VecDeque<TrackedSessionRef>,
    /// Last `/list` numbered session snapshot (for `#1 <msg>` replies)
    last_listed_sessions: Vec<TrackedSessionRef>,
    /// Deduplication ring for Feishu event_id / message_id
    seen_event_ids: VecDeque<String>,
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self {
            status: RemoteBotStatus {
                feishu_state: "disabled".to_string(),
                ..Default::default()
            },
            token_cache: None,
            pushed_messages: HashMap::new(),
            pushed_message_order: VecDeque::new(),
            recent_pushes: VecDeque::new(),
            last_listed_sessions: Vec::new(),
            seen_event_ids: VecDeque::new(),
        }
    }
}

impl RuntimeState {
    fn record_seen(&mut self, id: &str) -> bool {
        if id.is_empty() {
            return true;
        }
        if self.seen_event_ids.iter().any(|x| x == id) {
            return false;
        }
        self.seen_event_ids.push_back(id.to_string());
        while self.seen_event_ids.len() > 256 {
            self.seen_event_ids.pop_front();
        }
        true
    }

    fn record_pushed_session(&mut self, feishu_msg_id: Option<&str>, session: TrackedSessionRef) {
        if let Some(mid) = feishu_msg_id.filter(|s| !s.is_empty()) {
            self.pushed_messages
                .insert(mid.to_string(), session.clone());
            self.pushed_message_order.push_back(mid.to_string());
            while self.pushed_message_order.len() > 160 {
                if let Some(old) = self.pushed_message_order.pop_front() {
                    self.pushed_messages.remove(&old);
                }
            }
        }
        self.recent_pushes
            .retain(|r| r.job_id.to_lowercase() != session.job_id.to_lowercase());
        self.recent_pushes.push_front(session);
        while self.recent_pushes.len() > 24 {
            self.recent_pushes.pop_back();
        }
    }

    /// Resolve an unquoted message only when there is a single unambiguous session
    /// pushed within the last 15 minutes.
    fn resolve_unique_recent_push(&self) -> Option<TrackedSessionRef> {
        let now = Instant::now();
        let active: Vec<&TrackedSessionRef> = self
            .recent_pushes
            .iter()
            .filter(|r| now.duration_since(r.pushed_at).as_secs() <= UNIQUE_PUSH_WINDOW_SECS)
            .collect();
        if active.len() == 1 {
            Some(active[0].clone())
        } else {
            None
        }
    }
}

struct RemoteBotController {
    generation: AtomicU64,
    wake_lock: Mutex<u64>,
    wake_cv: Condvar,
    /// Dedicated wake signal for `session_poller_loop` so `/bind` can wake the poller
    /// immediately WITHOUT incrementing `generation` (which would drop the live Feishu WS).
    poller_generation: AtomicU64,
    poller_wake_lock: Mutex<u64>,
    poller_wake_cv: Condvar,
    runtime: Mutex<RuntimeState>,
    http: reqwest::blocking::Client,
}

static CONTROLLER: OnceLock<Arc<RemoteBotController>> = OnceLock::new();

fn controller() -> &'static Arc<RemoteBotController> {
    CONTROLLER.get_or_init(|| {
        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new());
        Arc::new(RemoteBotController {
            generation: AtomicU64::new(1),
            wake_lock: Mutex::new(1),
            wake_cv: Condvar::new(),
            poller_generation: AtomicU64::new(1),
            poller_wake_lock: Mutex::new(1),
            poller_wake_cv: Condvar::new(),
            runtime: Mutex::new(RuntimeState::default()),
            http,
        })
    })
}

fn wake_session_poller() {
    let ctrl = controller();
    let next = ctrl.poller_generation.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut wl) = ctrl.poller_wake_lock.lock() {
        *wl = next;
        ctrl.poller_wake_cv.notify_all();
    }
}

pub fn get_status(db: &Database) -> RemoteBotStatus {
    let cfg = db.get_remote_bot_config().unwrap_or_default();
    let mut st = controller()
        .runtime
        .lock()
        .map(|r| r.status.clone())
        .unwrap_or_default();
    st.feishu_bound_open_id = cfg.feishu_bound_open_id;
    st.feishu_bound_chat_id = cfg.feishu_bound_chat_id;
    if !cfg.feishu_enabled {
        st.feishu_connected = false;
        st.feishu_state = "disabled".to_string();
    }
    st
}

pub fn notify_config_updated(db: &Database) {
    let ctrl = controller();
    let next_gen = ctrl.generation.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut wl) = ctrl.wake_lock.lock() {
        *wl = next_gen;
        ctrl.wake_cv.notify_all();
    }
    wake_session_poller();
    if let Ok(mut rt) = ctrl.runtime.lock() {
        rt.token_cache = None;
        if let Ok(cfg) = db.get_remote_bot_config() {
            rt.status.feishu_bound_open_id = cfg.feishu_bound_open_id;
            rt.status.feishu_bound_chat_id = cfg.feishu_bound_chat_id;
            if !cfg.feishu_enabled {
                rt.status.feishu_connected = false;
                rt.status.feishu_state = "disabled".to_string();
                rt.status.feishu_last_error = None;
            }
        }
    }
}

pub fn start_background_services(app: AppHandle, db: Database) {
    let app_ws = app.clone();
    let db_ws = db.clone();
    std::thread::Builder::new()
        .name("feishu-ws-supervisor".to_string())
        .spawn(move || feishu_supervisor_loop(app_ws, db_ws))
        .ok();

    std::thread::Builder::new()
        .name("remote-bot-session-poller".to_string())
        .spawn(move || session_poller_loop(app, db))
        .ok();
}

// ─────────────────────────────────────────────────────────────────────────────
// Feishu REST API + Generic One-Way Webhook helpers
// ─────────────────────────────────────────────────────────────────────────────

fn feishu_base_url(domain: &str) -> &'static str {
    if domain.trim() == "lark" {
        "https://open.larksuite.com"
    } else {
        "https://open.feishu.cn"
    }
}

fn get_tenant_access_token(cfg: &RemoteBotConfig) -> Result<String, String> {
    if cfg.feishu_app_id.trim().is_empty() || cfg.feishu_app_secret.trim().is_empty() {
        return Err("请先填写飞书 App ID 和 App Secret".to_string());
    }
    let cache_key = format!(
        "{}:{}:{}",
        cfg.feishu_domain, cfg.feishu_app_id, cfg.feishu_app_secret
    );
    let ctrl = controller();
    if let Ok(rt) = ctrl.runtime.lock() {
        if let Some(ref c) = rt.token_cache {
            if c.cache_key == cache_key && Instant::now() < c.expires_at {
                return Ok(c.token.clone());
            }
        }
    }

    let url = format!(
        "{}/open-apis/auth/v3/tenant_access_token/internal",
        feishu_base_url(&cfg.feishu_domain)
    );
    let resp = ctrl
        .http
        .post(&url)
        .json(&json!({
            "app_id": cfg.feishu_app_id.trim(),
            "app_secret": cfg.feishu_app_secret.trim()
        }))
        .send()
        .map_err(|e| format!("请求飞书 token 失败: {e}"))?;
    let body: Value = resp
        .json()
        .map_err(|e| format!("解析飞书 token 响应失败: {e}"))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 {
        let msg = body
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        return Err(format!("获取飞书 tenant_access_token 失败 ({code}): {msg}"));
    }
    let token = body
        .get("tenant_access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| "飞书响应缺少 tenant_access_token".to_string())?
        .to_string();
    let expire_secs = body
        .get("expire")
        .and_then(Value::as_u64)
        .unwrap_or(7200)
        .saturating_sub(120)
        .max(60);

    if let Ok(mut rt) = ctrl.runtime.lock() {
        rt.token_cache = Some(CachedTenantToken {
            cache_key,
            token: token.clone(),
            expires_at: Instant::now() + Duration::from_secs(expire_secs),
        });
    }
    Ok(token)
}

#[derive(Debug)]
struct WsEndpointInfo {
    url: String,
    service_id: i32,
    ping_interval_secs: u64,
    reconnect_interval_secs: u64,
}

fn fetch_ws_endpoint(cfg: &RemoteBotConfig) -> Result<WsEndpointInfo, String> {
    if cfg.feishu_app_id.trim().is_empty() || cfg.feishu_app_secret.trim().is_empty() {
        return Err("请先填写飞书 App ID 和 App Secret".to_string());
    }
    let url = format!("{}/callback/ws/endpoint", feishu_base_url(&cfg.feishu_domain));
    let resp = controller()
        .http
        .post(&url)
        .header("locale", "zh")
        .json(&json!({
            "AppID": cfg.feishu_app_id.trim(),
            "AppSecret": cfg.feishu_app_secret.trim()
        }))
        .send()
        .map_err(|e| format!("获取飞书长连接地址失败: {e}"))?;
    let body: Value = resp
        .json()
        .map_err(|e| format!("解析飞书长连接地址响应失败: {e}"))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 {
        let msg = body
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("请检查 App ID / App Secret 及是否已在飞书后台开启「使用长连接接收事件」");
        return Err(format!("飞书长连接鉴权失败 ({code}): {msg}"));
    }
    let data = body
        .get("data")
        .ok_or_else(|| "飞书长连接响应缺少 data 字段".to_string())?;
    let ws_url = data
        .get("URL")
        .and_then(Value::as_str)
        .ok_or_else(|| "飞书长连接响应缺少 URL".to_string())?
        .to_string();
    let client_cfg = data.get("ClientConfig");
    let ping_interval = client_cfg
        .and_then(|c| c.get("PingInterval"))
        .and_then(Value::as_u64)
        .unwrap_or(120)
        .clamp(15, 300);
    let reconnect_interval = client_cfg
        .and_then(|c| c.get("ReconnectInterval"))
        .and_then(Value::as_u64)
        .unwrap_or(15)
        .clamp(5, 120);

    let parsed = url::Url::parse(&ws_url).map_err(|e| format!("无效的飞书 WS URL: {e}"))?;
    let service_id = parsed
        .query_pairs()
        .find(|(k, _)| k == "service_id")
        .and_then(|(_, v)| v.parse::<i32>().ok())
        .unwrap_or(0);

    Ok(WsEndpointInfo {
        url: ws_url,
        service_id,
        ping_interval_secs: ping_interval,
        reconnect_interval_secs: reconnect_interval,
    })
}

fn send_feishu_text(
    cfg: &RemoteBotConfig,
    receive_id_type: &str,
    receive_id: &str,
    text: &str,
) -> Result<String, String> {
    let token = get_tenant_access_token(cfg)?;
    let url = format!(
        "{}/open-apis/im/v1/messages?receive_id_type={receive_id_type}",
        feishu_base_url(&cfg.feishu_domain)
    );
    let content_str = serde_json::to_string(&json!({ "text": text })).map_err(|e| e.to_string())?;
    let resp = controller()
        .http
        .post(&url)
        .bearer_auth(&token)
        .json(&json!({
            "receive_id": receive_id,
            "msg_type": "text",
            "content": content_str
        }))
        .send()
        .map_err(|e| format!("发送飞书消息失败: {e}"))?;
    let body: Value = resp
        .json()
        .map_err(|e| format!("解析飞书发信响应失败: {e}"))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 {
        let msg = body.get("msg").and_then(Value::as_str).unwrap_or("未知错误");
        return Err(format!("飞书发信失败 ({code}): {msg}"));
    }
    let msg_id = body
        .pointer("/data/message_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if let Ok(mut rt) = controller().runtime.lock() {
        rt.status.last_push_at = Some(Utc::now().to_rfc3339());
        rt.status.sent_count += 1;
    }
    Ok(msg_id)
}

fn reply_feishu_text(cfg: &RemoteBotConfig, parent_message_id: &str, text: &str) -> Result<String, String> {
    let token = get_tenant_access_token(cfg)?;
    let url = format!(
        "{}/open-apis/im/v1/messages/{parent_message_id}/reply",
        feishu_base_url(&cfg.feishu_domain)
    );
    let content_str = serde_json::to_string(&json!({ "text": text })).map_err(|e| e.to_string())?;
    let resp = controller()
        .http
        .post(&url)
        .bearer_auth(&token)
        .json(&json!({
            "msg_type": "text",
            "content": content_str
        }))
        .send()
        .map_err(|e| format!("回复飞书消息失败: {e}"))?;
    let body: Value = resp
        .json()
        .map_err(|e| format!("解析飞书回复响应失败: {e}"))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code != 0 {
        let msg = body.get("msg").and_then(Value::as_str).unwrap_or("未知错误");
        return Err(format!("飞书回复失败 ({code}): {msg}"));
    }
    let msg_id = body
        .pointer("/data/message_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if let Ok(mut rt) = controller().runtime.lock() {
        rt.status.last_push_at = Some(Utc::now().to_rfc3339());
        rt.status.sent_count += 1;
    }
    Ok(msg_id)
}

fn send_feishu_to_bound_owner(cfg: &RemoteBotConfig, text: &str) -> Result<String, String> {
    if !cfg.feishu_bound_chat_id.trim().is_empty() {
        send_feishu_text(cfg, "chat_id", cfg.feishu_bound_chat_id.trim(), text)
    } else if !cfg.feishu_bound_open_id.trim().is_empty() {
        send_feishu_text(cfg, "open_id", cfg.feishu_bound_open_id.trim(), text)
    } else {
        Err("尚未绑定飞书账号：请在飞书中给机器人发送 /bind 完成绑定".to_string())
    }
}

pub fn build_webhook_payload(webhook_url: &str, title: &str, body: &str) -> Value {
    let lower = webhook_url.to_lowercase();
    let combined = format!("{title}\n{body}");
    if lower.contains("qyapi.weixin.qq.com") {
        // WeCom group robot
        json!({
            "msgtype": "markdown",
            "markdown": {
                "content": format!("**{title}**\n{body}")
            }
        })
    } else if lower.contains("open.feishu.cn/open-apis/bot")
        || lower.contains("open.larksuite.com/open-apis/bot")
    {
        // Feishu custom group bot
        json!({
            "msg_type": "text",
            "content": { "text": combined }
        })
    } else if lower.contains("oapi.dingtalk.com") {
        // DingTalk custom group bot
        json!({
            "msgtype": "text",
            "text": { "content": combined }
        })
    } else if lower.contains("api.day.app") || lower.contains("/bark") {
        // Bark push
        json!({
            "title": title,
            "body": body,
            "group": "AIProjectManager"
        })
    } else {
        // Universal fallback compatible with most JSON webhooks
        json!({
            "title": title,
            "body": body,
            "text": combined,
            "msg_type": "text",
            "content": { "text": combined }
        })
    }
}

pub fn send_generic_webhook(webhook_url: &str, title: &str, body: &str) -> Result<String, String> {
    let url = webhook_url.trim();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Webhook URL 必须以 http:// 或 https:// 开头".to_string());
    }
    let payload = build_webhook_payload(url, title, body);
    let resp = controller()
        .http
        .post(url)
        .json(&payload)
        .send()
        .map_err(|e| format!("Webhook 请求失败: {e}"))?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Webhook 返回 HTTP {status}: {text}"));
    }
    if let Ok(mut rt) = controller().runtime.lock() {
        rt.status.last_push_at = Some(Utc::now().to_rfc3339());
        rt.status.sent_count += 1;
    }
    Ok(format!("Webhook 推送成功 (HTTP {})", status.as_u16()))
}

pub fn send_test_notification(db: &Database, channel: &str) -> Result<String, String> {
    let cfg = db.get_remote_bot_config()?;
    let title = "AI 项目管理器 · 测试提醒";
    let body = "连接正常！后续 Claude 等待确认或完成任务时，这里会第一时间推送通知。";
    match channel {
        "feishu" => {
            if cfg.feishu_app_id.trim().is_empty() || cfg.feishu_app_secret.trim().is_empty() {
                return Err("请先保存飞书 App ID 和 App Secret".to_string());
            }
            if cfg.feishu_bound_chat_id.trim().is_empty() && cfg.feishu_bound_open_id.trim().is_empty() {
                // Verify credentials at minimum so user gets actionable feedback
                let _ = get_tenant_access_token(&cfg)?;
                return Err(
                    "飞书凭证校验通过！请先在飞书中打开该机器人并发送 /bind 完成账号绑定，然后再测试推送。"
                        .to_string(),
                );
            }
            let mid = send_feishu_to_bound_owner(&cfg, &format!("🔔 {title}\n{body}\n\n回复 /list 可查看当前活跃会话。"))?;
            Ok(format!("飞书测试消息已送达 (ID: {mid})"))
        }
        "webhook" => send_generic_webhook(&cfg.webhook_url, title, body),
        other => Err(format!("未知测试通道: {other}")),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Feishu Long-Connection WebSocket Supervisor
// ─────────────────────────────────────────────────────────────────────────────

fn set_ws_stream_read_timeout(stream: &MaybeTlsStream<TcpStream>, timeout: Duration) {
    match stream {
        MaybeTlsStream::Plain(tcp) => {
            let _ = tcp.set_read_timeout(Some(timeout));
        }
        MaybeTlsStream::NativeTls(tls) => {
            let _ = tls.get_ref().set_read_timeout(Some(timeout));
        }
        _ => {}
    }
}

fn update_feishu_status(
    connected: bool,
    state: &str,
    last_error: Option<String>,
    app: &AppHandle,
    db: &Database,
) {
    if let Ok(mut rt) = controller().runtime.lock() {
        rt.status.feishu_connected = connected;
        rt.status.feishu_state = state.to_string();
        rt.status.feishu_last_error = last_error;
    }
    let snapshot = get_status(db);
    let _ = app.emit("remote-bot-status-changed", &snapshot);
}

fn feishu_supervisor_loop(app: AppHandle, db: Database) {
    let mut backoff_secs = 4u64;
    loop {
        let gen_before = controller().generation.load(Ordering::SeqCst);
        let cfg = db.get_remote_bot_config().unwrap_or_default();
        if !cfg.feishu_enabled
            || cfg.feishu_app_id.trim().is_empty()
            || cfg.feishu_app_secret.trim().is_empty()
        {
            update_feishu_status(false, "disabled", None, &app, &db);
            wait_until_config_change(gen_before);
            backoff_secs = 4;
            continue;
        }

        update_feishu_status(false, "connecting", None, &app, &db);
        let ep = match fetch_ws_endpoint(&cfg) {
            Ok(info) => info,
            Err(err) => {
                update_feishu_status(false, "error", Some(err), &app, &db);
                sleep_interruptible(Duration::from_secs(backoff_secs), gen_before);
                backoff_secs = (backoff_secs * 2).min(60);
                continue;
            }
        };

        let ws_res = connect(ep.url.as_str());
        let (mut socket, _) = match ws_res {
            Ok(pair) => pair,
            Err(err) => {
                update_feishu_status(
                    false,
                    "error",
                    Some(format!("建立飞书 WebSocket 连接失败: {err}")),
                    &app,
                    &db,
                );
                sleep_interruptible(Duration::from_secs(backoff_secs), gen_before);
                backoff_secs = (backoff_secs * 2).min(60);
                continue;
            }
        };

        set_ws_stream_read_timeout(socket.get_ref(), Duration::from_millis(800));
        backoff_secs = 4;
        update_feishu_status(true, "connected", None, &app, &db);

        let mut ping_interval = Duration::from_secs(ep.ping_interval_secs);
        let mut last_ping = Instant::now();
        let mut reassembler = FrameReassembler::new();

        loop {
            if controller().generation.load(Ordering::SeqCst) != gen_before {
                let _ = socket.close(None);
                break;
            }

            if last_ping.elapsed() >= ping_interval {
                let ping_bytes = PbFrame::ping(ep.service_id).encode();
                if let Err(err) = socket.send(Message::Binary(ping_bytes)) {
                    update_feishu_status(
                        false,
                        "reconnecting",
                        Some(format!("心跳发送失败，准备重连: {err}")),
                        &app,
                        &db,
                    );
                    break;
                }
                last_ping = Instant::now();
            }

            match socket.read() {
                Ok(Message::Binary(bin)) => {
                    let received_at = Instant::now();
                    if let Ok(frame) = PbFrame::decode(&bin) {
                        if frame.method == FRAME_METHOD_CONTROL {
                            if frame.header("type") == Some("pong") {
                                if let Some(ref payload) = frame.payload {
                                    if let Ok(v) = serde_json::from_slice::<Value>(payload) {
                                        if let Some(secs) =
                                            v.get("PingInterval").and_then(Value::as_u64)
                                        {
                                            ping_interval =
                                                Duration::from_secs(secs.clamp(15, 300));
                                        }
                                    }
                                }
                            }
                        } else if frame.method == FRAME_METHOD_DATA {
                            let msg_type = frame.header("type").unwrap_or_default();
                            let sum = frame
                                .header("sum")
                                .and_then(|s| s.parse::<usize>().ok())
                                .unwrap_or(1);
                            let seq = frame
                                .header("seq")
                                .and_then(|s| s.parse::<usize>().ok())
                                .unwrap_or(0);
                            let msg_id = frame.header("message_id").unwrap_or_default();
                            let raw_payload = frame.payload.clone().unwrap_or_default();

                            // Always ack promptly (<3s) before heavy background dispatch
                            let ack = frame.build_ack(received_at.elapsed().as_millis(), 200);
                            let _ = socket.send(Message::Binary(ack.encode()));

                            if msg_type == "event" {
                                if let Some(full_bytes) =
                                    reassembler.push(msg_id, sum, seq, raw_payload)
                                {
                                    let app_ev = app.clone();
                                    let db_ev = db.clone();
                                    std::thread::spawn(move || {
                                        handle_feishu_event_bytes(&app_ev, &db_ev, &full_bytes);
                                    });
                                }
                            }
                        }
                    }
                }
                Ok(Message::Ping(p)) => {
                    let _ = socket.send(Message::Pong(p));
                }
                Ok(Message::Close(_)) => {
                    update_feishu_status(
                        false,
                        "reconnecting",
                        Some("飞书服务端主动断开连接，正在重连".to_string()),
                        &app,
                        &db,
                    );
                    break;
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(ref io_err))
                    if matches!(io_err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    // Normal read timeout: loop back to check generation & ping timer
                }
                Err(err) => {
                    update_feishu_status(
                        false,
                        "reconnecting",
                        Some(format!("连接中断，正在重连: {err}")),
                        &app,
                        &db,
                    );
                    break;
                }
            }
        }

        if controller().generation.load(Ordering::SeqCst) == gen_before {
            sleep_interruptible(
                Duration::from_secs(ep.reconnect_interval_secs.min(backoff_secs)),
                gen_before,
            );
            backoff_secs = (backoff_secs * 2).min(60);
        }
    }
}

fn wait_until_config_change(gen_before: u64) {
    let ctrl = controller();
    if let Ok(mut wl) = ctrl.wake_lock.lock() {
        while ctrl.generation.load(Ordering::SeqCst) == gen_before {
            match ctrl.wake_cv.wait(wl) {
                Ok(g) => wl = g,
                Err(_) => break,
            }
        }
    }
}

fn wait_poller_until_wake(poller_gen_before: u64) {
    let ctrl = controller();
    if let Ok(mut wl) = ctrl.poller_wake_lock.lock() {
        while ctrl.poller_generation.load(Ordering::SeqCst) == poller_gen_before {
            match ctrl.poller_wake_cv.wait(wl) {
                Ok(g) => wl = g,
                Err(_) => break,
            }
        }
    }
}

fn sleep_poller_interruptible(dur: Duration, poller_gen_before: u64) {
    let ctrl = controller();
    let deadline = Instant::now() + dur;
    if let Ok(mut wl) = ctrl.poller_wake_lock.lock() {
        while ctrl.poller_generation.load(Ordering::SeqCst) == poller_gen_before {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            match ctrl.poller_wake_cv.wait_timeout(wl, deadline - now) {
                Ok((g, res)) => {
                    wl = g;
                    if res.timed_out() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }
}

fn sleep_interruptible(dur: Duration, gen_before: u64) {
    let ctrl = controller();
    let deadline = Instant::now() + dur;
    if let Ok(mut wl) = ctrl.wake_lock.lock() {
        while ctrl.generation.load(Ordering::SeqCst) == gen_before {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            match ctrl.wake_cv.wait_timeout(wl, deadline - now) {
                Ok((g, res)) => {
                    wl = g;
                    if res.timed_out() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Inbound Message Parsing, Security & Command Routing
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundCommand {
    Bind,
    Help,
    Status,
    List,
    NewTask {
        engine_override: Option<String>,
        project_hint: String,
        prompt: String,
    },
    IndexedReply { index: usize, content: String },
    TextReply(String),
}

/// Strip Feishu `@_user_1` mention tokens and trim whitespace.
pub fn clean_feishu_text(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for tok in raw.split_whitespace() {
        if tok.starts_with("@_user_") {
            continue;
        }
        parts.push(tok);
    }
    parts.join(" ").trim().to_string()
}

pub fn parse_inbound_command(raw_text: &str) -> Option<InboundCommand> {
    let text = clean_feishu_text(raw_text);
    if text.is_empty() {
        return None;
    }
    let lower = text.to_lowercase();
    if lower == "/bind" || lower == "bind" {
        return Some(InboundCommand::Bind);
    }
    if lower == "/help" || lower == "help" || text == "帮助" {
        return Some(InboundCommand::Help);
    }
    if lower == "/status" || text == "状态" {
        return Some(InboundCommand::Status);
    }
    if lower == "/list" || text == "列表" {
        return Some(InboundCommand::List);
    }
    if let Some(rest) = text
        .strip_prefix("/new ")
        .or_else(|| text.strip_prefix("/NEW "))
    {
        let mut trimmed = rest.trim();
        let mut engine_override: Option<String> = None;
        if let Some(after) = trimmed.strip_prefix("--agy ").or_else(|| trimmed.strip_prefix("--AGY ")) {
            engine_override = Some("agy".to_string());
            trimmed = after.trim();
        } else if let Some(after) = trimmed
            .strip_prefix("--claude ")
            .or_else(|| trimmed.strip_prefix("--CLAUDE "))
        {
            engine_override = Some("claude".to_string());
            trimmed = after.trim();
        }
        let mut split = trimmed.splitn(2, char::is_whitespace);
        let project_hint = split.next().unwrap_or_default().trim().to_string();
        let prompt = split.next().unwrap_or_default().trim().to_string();
        if !project_hint.is_empty() && !prompt.is_empty() {
            return Some(InboundCommand::NewTask {
                engine_override,
                project_hint,
                prompt,
            });
        }
    }
    if let Some(rest) = text.strip_prefix('#') {
        let digit_len = rest.chars().take_while(|c| c.is_ascii_digit()).count();
        if digit_len > 0 {
            let num_str: String = rest.chars().take(digit_len).collect();
            let after: String = rest.chars().skip(digit_len).collect();
            let content = after.trim().to_string();
            if let Ok(idx) = num_str.parse::<usize>() {
                if idx >= 1 && !content.is_empty() {
                    return Some(InboundCommand::IndexedReply {
                        index: idx,
                        content,
                    });
                }
            }
        }
    }
    Some(InboundCommand::TextReply(text))
}

fn handle_feishu_event_bytes(app: &AppHandle, db: &Database, bytes: &[u8]) {
    let Ok(val) = serde_json::from_slice::<Value>(bytes) else {
        return;
    };
    let event_type = val
        .pointer("/header/event_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if event_type != "im.message.receive_v1" {
        return;
    }

    let event_id = val
        .pointer("/header/event_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let msg_id = val
        .pointer("/event/message/message_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let dedup_key = if !event_id.is_empty() {
        event_id
    } else {
        msg_id
    };

    if let Ok(mut rt) = controller().runtime.lock() {
        if !rt.record_seen(dedup_key) {
            return;
        }
        rt.status.last_event_at = Some(Utc::now().to_rfc3339());
        rt.status.received_count += 1;
    }

    // Ignore bot's own messages
    let sender_type = val
        .pointer("/event/sender/sender_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if sender_type == "app" || sender_type == "bot" {
        return;
    }

    let open_id = val
        .pointer("/event/sender/sender_id/open_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let chat_id = val
        .pointer("/event/message/chat_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let chat_type = val
        .pointer("/event/message/chat_type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let parent_id = val
        .pointer("/event/message/parent_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let root_id = val
        .pointer("/event/message/root_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let msg_type = val
        .pointer("/event/message/message_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if msg_type != "text" {
        return;
    }

    let raw_content = val
        .pointer("/event/message/content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let text_str = serde_json::from_str::<Value>(raw_content)
        .ok()
        .and_then(|v| v.get("text").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();

    let Some(cmd) = parse_inbound_command(&text_str) else {
        return;
    };

    let mut cfg = match db.get_remote_bot_config() {
        Ok(c) => c,
        Err(_) => return,
    };

    // Security gate: strict owner whitelist (first-time /bind only allowed in private P2P DM)
    if cfg.feishu_bound_open_id.trim().is_empty() {
        if cmd == InboundCommand::Bind {
            if !chat_type.is_empty() && chat_type != "p2p" {
                let _ = reply_feishu_text(
                    &cfg,
                    msg_id,
                    "🔒 为防止群聊成员抢绑主人账号，首次绑定请在与机器人的私聊（单聊）中发送 /bind。",
                );
                return;
            }
            if open_id.is_empty() {
                let _ = reply_feishu_text(&cfg, msg_id, "⚠️ 未读取到发送者 open_id，请在飞书应用权限中开启通讯录/用户基础信息权限。");
                return;
            }
            cfg.feishu_bound_open_id = open_id;
            if !chat_id.is_empty() {
                cfg.feishu_bound_chat_id = chat_id;
            }
            if db.save_remote_bot_config(&cfg).is_ok() {
                // Wake session_poller_loop immediately without dropping the live Feishu WS
                wake_session_poller();
                let snapshot = get_status(db);
                let _ = app.emit("remote-bot-status-changed", &snapshot);
                let _ = reply_feishu_text(
                    &cfg,
                    msg_id,
                    "✅ 绑定成功！本机 AI 项目管理器已锁定仅执行你的消息。\n\n常用玩法：\n• 收到提醒后直接「引用回复」→ 原会话继续执行\n• /list → 查看最近会话清单（回复 #1 内容 即可续聊）\n• /status → 查看待确认与运行中总数\n• /new <项目名> <任务> → 远程新开后台任务",
                );
            }
        } else {
            let _ = reply_feishu_text(
                &cfg,
                msg_id,
                "🔒 尚未绑定主人账号，请在与机器人的私聊中发送 /bind 完成绑定后再操作本机 Claude。",
            );
        }
        return;
    }

    if open_id != cfg.feishu_bound_open_id.trim() {
        // Silently drop messages from non-owner accounts
        return;
    }

    if cmd == InboundCommand::Bind {
        if !chat_id.is_empty() && cfg.feishu_bound_chat_id != chat_id {
            cfg.feishu_bound_chat_id = chat_id;
            let _ = db.save_remote_bot_config(&cfg);
            wake_session_poller();
            let snapshot = get_status(db);
            let _ = app.emit("remote-bot-status-changed", &snapshot);
        }
        let _ = reply_feishu_text(&cfg, msg_id, "✅ 已刷新当前会话为提醒推送目标。");
        return;
    }

    match cmd {
        InboundCommand::Help => {
            let _ = reply_feishu_text(
                &cfg,
                msg_id,
                "🤖 AI 项目管理器 · 飞书远程控制（Claude + 反重力双引擎）\n• 引用提醒卡片回复 → 精准续聊原会话（自动识别 Claude / 反重力）\n• 15 分钟内仅 1 条推送时可直接发文字续聊\n• /list → 列出活跃/最近会话（回 #1 你的指令）\n• /status → 查看双引擎待确认 / 运行中 / 未读汇总\n• /new [--agy|--claude] <项目名> <任务描述> → 远程派发后台任务",
            );
        }
        InboundCommand::Status => {
            let text = build_status_summary_text(db);
            let _ = reply_feishu_text(&cfg, msg_id, &text);
        }
        InboundCommand::List => {
            let text = build_and_cache_session_list_text(db);
            let _ = reply_feishu_text(&cfg, msg_id, &text);
        }
        InboundCommand::NewTask {
            engine_override,
            project_hint,
            prompt,
        } => {
            handle_remote_new_task(
                &cfg,
                db,
                msg_id,
                engine_override.as_deref(),
                &project_hint,
                &prompt,
            );
        }
        InboundCommand::IndexedReply { index, content } => {
            let target = controller()
                .runtime
                .lock()
                .ok()
                .and_then(|rt| rt.last_listed_sessions.get(index.saturating_sub(1)).cloned());
            match target {
                Some(session_ref) => {
                    dispatch_remote_session_reply(app, db, &cfg, msg_id, &session_ref, &content);
                }
                None => {
                    let list_text = build_and_cache_session_list_text(db);
                    let _ = reply_feishu_text(
                        &cfg,
                        msg_id,
                        &format!("⚠️ 编号 #{index} 无效或列表已过期，请按下方最新编号回复：\n\n{list_text}"),
                    );
                }
            }
        }
        InboundCommand::TextReply(content) => {
            // 1. Quoted reply lookup (parent_id or root_id)
            let quoted_target = controller().runtime.lock().ok().and_then(|rt| {
                parent_id
                    .as_deref()
                    .and_then(|pid| rt.pushed_messages.get(pid).cloned())
                    .or_else(|| {
                        root_id
                            .as_deref()
                            .and_then(|rid| rt.pushed_messages.get(rid).cloned())
                    })
            });

            if let Some(session_ref) = quoted_target {
                dispatch_remote_session_reply(app, db, &cfg, msg_id, &session_ref, &content);
                return;
            }

            // 2. Unambiguous unique push within last 15 minutes
            let unique_recent = controller()
                .runtime
                .lock()
                .ok()
                .and_then(|rt| rt.resolve_unique_recent_push());
            if let Some(session_ref) = unique_recent {
                dispatch_remote_session_reply(app, db, &cfg, msg_id, &session_ref, &content);
                return;
            }

            // 3. Ambiguous: refuse to guess and show numbered list
            let list_text = build_and_cache_session_list_text(db);
            let _ = reply_feishu_text(
                &cfg,
                msg_id,
                &format!("❓ 当前无法确定你要回复哪个会话（避免发错项目）。请「引用」某条提醒卡片回复，或按下方编号回复 `#1 你的内容`：\n\n{list_text}"),
            );
        }
        InboundCommand::Bind => {}
    }
}

fn project_basename(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| path.to_string())
}

fn build_status_summary_text(db: &Database) -> String {
    let settings = db.get_settings().unwrap_or_default();
    let claude_part = match agent_stealth::inspect_agent_stealth_state() {
        Ok(mut ov) => {
            if let Ok((baseline, map)) = db.get_unread_watermarks() {
                agent_stealth::apply_unread_watermarks(&mut ov, &baseline, &map);
            }
            let blocked = ov
                .visible_agents
                .iter()
                .filter(|a| a.is_live && a.state == "blocked")
                .count();
            let working = ov
                .visible_agents
                .iter()
                .filter(|a| a.is_live && a.state == "working")
                .count();
            format!(
                "• Claude：待确认 {blocked} · 运行中 {working} · 未读完成 {} · 可见 {}（隐身 {}）",
                ov.unread_count,
                ov.visible_agents.len(),
                ov.hidden_count
            )
        }
        Err(_) => "• Claude：暂时无法读取会话状态".to_string(),
    };
    let agy_sessions = crate::antigravity::list_agy_sessions(settings.include_agy_desktop_sessions);
    let agy_blocked = agy_sessions
        .iter()
        .filter(|s| s.is_live && s.state == "blocked")
        .count();
    let agy_working = agy_sessions
        .iter()
        .filter(|s| s.is_live && s.state == "working")
        .count();
    let default_label = if settings.default_ai_engine == "agy" {
        "反重力 (agy)"
    } else {
        "Claude Code"
    };
    format!(
        "📊 本机双引擎状态总览（默认：{default_label}）\n{claude_part}\n• 反重力：待确认 {agy_blocked} · 运行中 {agy_working} · 会话总计 {} 条",
        agy_sessions.len()
    )
}

fn build_and_cache_session_list_text(db: &Database) -> String {
    let settings = db.get_settings().unwrap_or_default();
    let mut refs: Vec<TrackedSessionRef> = Vec::new();
    let mut lines: Vec<String> = Vec::new();

    if let Ok(mut ov) = agent_stealth::inspect_agent_stealth_state() {
        if let Ok((baseline, map)) = db.get_unread_watermarks() {
            agent_stealth::apply_unread_watermarks(&mut ov, &baseline, &map);
        }
        let mut agents = ov.visible_agents;
        agents.sort_by(|a, b| {
            let rank = |x: &AgentSessionEntry| {
                if x.is_live && x.state == "blocked" {
                    0
                } else if x.is_unread {
                    1
                } else if x.is_live && x.state == "working" {
                    2
                } else if x.is_live {
                    3
                } else {
                    4
                }
            };
            rank(a)
                .cmp(&rank(b))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });

        for agent in agents.into_iter().take(6) {
            let Some(sid) = agent.session_id.clone().filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(cwd) = agent.cwd.clone().filter(|s| !s.is_empty()) else {
                continue;
            };
            let badge = if agent.is_live && agent.state == "blocked" {
                "⏳待确认"
            } else if agent.is_unread {
                "🔴未读完成"
            } else if agent.is_live && agent.state == "working" {
                "⚙️运行中"
            } else if agent.is_live {
                "🟢空闲"
            } else {
                "⚪已结束"
            };
            let title = agent
                .name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| agent.id.clone());
            let proj = project_basename(&cwd);
            let idx = refs.len() + 1;
            lines.push(format!("#{idx} [Claude·{badge}] {proj} · {title}"));
            refs.push(TrackedSessionRef {
                job_id: agent.id,
                session_id: sid,
                cwd,
                name: title,
                engine: "claude".to_string(),
                pushed_at: Instant::now(),
            });
        }
    }

    let agy_sessions = crate::antigravity::list_agy_sessions(settings.include_agy_desktop_sessions);
    for s in agy_sessions.into_iter().take(5) {
        let Some(cwd) = s.cwd.clone().filter(|c| !c.is_empty()) else {
            continue;
        };
        let badge = if s.is_live && s.state == "blocked" {
            "⏳待确认"
        } else if s.is_live && s.state == "working" {
            "⚙️运行中"
        } else {
            "⚪空闲"
        };
        let proj = project_basename(&cwd);
        let idx = refs.len() + 1;
        lines.push(format!("#{idx} [反重力·{badge}] {proj} · {}", s.name));
        refs.push(TrackedSessionRef {
            job_id: format!("agy:{}", s.id),
            session_id: s.id,
            cwd,
            name: s.name,
            engine: "agy".to_string(),
            pushed_at: Instant::now(),
        });
    }

    if let Ok(mut rt) = controller().runtime.lock() {
        rt.last_listed_sessions = refs;
    }

    if lines.is_empty() {
        "当前没有可续聊的本地会话。你可以发送 `/new <项目名> <任务>` 新开一个后台任务。".to_string()
    } else {
        format!(
            "📋 最近双引擎会话（回复 `#编号 你的消息` 即可续聊）：\n{}",
            lines.join("\n")
        )
    }
}

fn handle_remote_new_task(
    cfg: &RemoteBotConfig,
    db: &Database,
    msg_id: &str,
    engine_override: Option<&str>,
    project_hint: &str,
    prompt: &str,
) {
    let projects = db.list_projects().unwrap_or_default();
    let label_of = |p: &crate::models::ProjectRecord| -> String {
        p.display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| p.folder_name.clone())
    };
    let hint_lower = project_hint.to_lowercase();
    let matched = projects
        .iter()
        .find(|p| {
            label_of(p).to_lowercase() == hint_lower
                || p.folder_name.to_lowercase() == hint_lower
                || project_basename(&p.path).to_lowercase() == hint_lower
        })
        .or_else(|| {
            projects.iter().find(|p| {
                label_of(p).to_lowercase().contains(&hint_lower)
                    || p.folder_name.to_lowercase().contains(&hint_lower)
                    || project_basename(&p.path).to_lowercase().contains(&hint_lower)
            })
        });

    let Some(project) = matched else {
        let names: Vec<String> = projects.iter().take(10).map(&label_of).collect();
        let _ = reply_feishu_text(
            cfg,
            msg_id,
            &format!(
                "⚠️ 未找到匹配「{project_hint}」的项目。\n已有项目示例：{}",
                names.join("、")
            ),
        );
        return;
    };

    let proj_label = label_of(project);
    let settings = db.get_settings().unwrap_or_default();
    let chosen_engine = engine_override
        .map(ToString::to_string)
        .or_else(|| project.preferred_ai_engine.clone())
        .unwrap_or_else(|| settings.default_ai_engine.clone());

    if chosen_engine == "agy" {
        if settings.auto_trust_managed_projects {
            crate::antigravity::ensure_agy_directory_trusted_quietly(&project.path);
        }
        let _ = reply_feishu_text(
            cfg,
            msg_id,
            &format!("🚀 已通过【反重力 CLI】在项目「{proj_label}」启动任务，执行完成后会把结论推回这里。"),
        );
        let cfg_bg = cfg.clone();
        let proj_path = project.path.clone();
        let prompt_bg = prompt.to_string();
        let proj_label_bg = proj_label.clone();
        let msg_id_bg = msg_id.to_string();
        std::thread::spawn(move || {
            match crate::antigravity::run_agy_print_turn_sync(
                &proj_path,
                &prompt_bg,
                None,
                &settings,
            ) {
                Ok((cid_opt, reply)) => {
                    let snippet: String = reply.chars().take(1200).collect();
                    let body = format!(
                        "✅ 反重力任务已完成 · {proj_label_bg}\n\n{snippet}\n\n💡 直接「引用本消息」回复即可继续下一轮追问。"
                    );
                    if let Ok(pushed_mid) = reply_feishu_text(&cfg_bg, &msg_id_bg, &body) {
                        if let Some(cid) = cid_opt {
                            if let Ok(mut rt) = controller().runtime.lock() {
                                rt.record_pushed_session(
                                    Some(&pushed_mid),
                                    TrackedSessionRef {
                                        job_id: format!("agy:{cid}"),
                                        session_id: cid,
                                        cwd: proj_path,
                                        name: prompt_bg.chars().take(48).collect(),
                                        engine: "agy".to_string(),
                                        pushed_at: Instant::now(),
                                    },
                                );
                            }
                        }
                    }
                }
                Err(err) => {
                    let _ = reply_feishu_text(
                        &cfg_bg,
                        &msg_id_bg,
                        &format!("❌ 反重力执行失败（{proj_label_bg}）：{err}"),
                    );
                }
            }
        });
        return;
    }

    match actions::launch_claude_background_task(&project.path, prompt, false, None) {
        Ok(out) => {
            let _ = reply_feishu_text(
                cfg,
                msg_id,
                &format!(
                    "🚀 已通过【Claude Code】在项目「{proj_label}」启动后台任务！完成后会自动把结论推回这里。\n{}",
                    out.chars().take(180).collect::<String>()
                ),
            );
        }
        Err(err) => {
            let _ = reply_feishu_text(cfg, msg_id, &format!("❌ 启动后台任务失败：{err}"));
        }
    }
}

fn dispatch_remote_session_reply(
    app: &AppHandle,
    db: &Database,
    cfg: &RemoteBotConfig,
    inbound_msg_id: &str,
    session: &TrackedSessionRef,
    reply_text: &str,
) {
    if session.engine == "agy" {
        let settings = db.get_settings().unwrap_or_default();
        let proj_name = project_basename(&session.cwd);
        let _ = reply_feishu_text(
            cfg,
            inbound_msg_id,
            &format!("🚀 已向【反重力】「{proj_name} · {}」发送续聊指令，执行完成后将自动回复结果。", session.name),
        );
        let cfg_bg = cfg.clone();
        let sess_bg = session.clone();
        let reply_bg = reply_text.to_string();
        let mid_bg = inbound_msg_id.to_string();
        let app_bg = app.clone();
        let db_bg = db.clone();
        std::thread::spawn(move || {
            let _ = db_bg.mark_agent_sessions_read(
                &[format!("agy:{}", sess_bg.session_id)],
                &Utc::now().to_rfc3339(),
            );
            let _ = app_bg.emit("agent-stealth-changed", ());
            match crate::antigravity::run_agy_print_turn_sync(
                &sess_bg.cwd,
                &reply_bg,
                Some(&sess_bg.session_id),
                &settings,
            ) {
                Ok((cid_opt, reply)) => {
                    let snippet: String = reply.chars().take(1200).collect();
                    let body = format!(
                        "✅ 反重力续聊完成 · {proj_name} · {}\n\n{snippet}\n\n💡 继续「引用本消息」回复可接着追问。",
                        sess_bg.name
                    );
                    if let Ok(pushed_mid) = reply_feishu_text(&cfg_bg, &mid_bg, &body) {
                        if let Ok(mut rt) = controller().runtime.lock() {
                            let mut updated = sess_bg.clone();
                            if let Some(cid) = cid_opt {
                                updated.session_id = cid;
                            }
                            updated.pushed_at = Instant::now();
                            rt.record_pushed_session(Some(&pushed_mid), updated);
                        }
                    }
                }
                Err(err) => {
                    let _ = reply_feishu_text(
                        &cfg_bg,
                        &mid_bg,
                        &format!("❌ 反重力续聊失败（{}）：{err}", sess_bg.name),
                    );
                }
            }
        });
        return;
    }

    // Inspect fresh state before dispatching: NEVER kill an actively working session!
    let live_entry = agent_stealth::inspect_agent_stealth_state()
        .ok()
        .and_then(|ov| {
            ov.visible_agents
                .into_iter()
                .find(|a| a.id.eq_ignore_ascii_case(&session.job_id))
        });

    if let Some(ref e) = live_entry {
        if e.is_live && e.state == "working" {
            let _ = reply_feishu_text(
                cfg,
                inbound_msg_id,
                &format!(
                    "⏳ 会话「{} · {}」仍在执行中，为避免强行中断当前任务已暂缓发送；请等本轮完成后再引用回复。",
                    project_basename(&session.cwd),
                    session.name
                ),
            );
            return;
        }
    }

    let is_live = live_entry.as_ref().map(|a| a.is_live).unwrap_or(false);
    let stop_id = if is_live {
        Some(session.job_id.as_str())
    } else {
        None
    };

    match actions::resume_claude_session_in_background(
        &session.cwd,
        &session.session_id,
        reply_text,
        stop_id,
    ) {
        Ok(_) => {
            let _ = db.mark_agent_sessions_read(&[session.job_id.clone()], &Utc::now().to_rfc3339());
            agent_stealth::invalidate_stealth_cache();
            let _ = app.emit("agent-stealth-changed", ());
            let ack_text = format!(
                "🚀 已向「{} · {}」发送回复，正在后台继续执行（遵循本机权限策略）。完成后会自动把结论推回这里。",
                project_basename(&session.cwd),
                session.name
            );
            if let Ok(reply_mid) = reply_feishu_text(cfg, inbound_msg_id, &ack_text) {
                if let Ok(mut rt) = controller().runtime.lock() {
                    let mut updated = session.clone();
                    updated.pushed_at = Instant::now();
                    rt.record_pushed_session(Some(&reply_mid), updated);
                }
            }
        }
        Err(err) => {
            let _ = reply_feishu_text(
                cfg,
                inbound_msg_id,
                &format!("❌ 向会话「{}」发送回复失败：{err}", session.name),
            );
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Background Session Poller (pushes blocked & completed transitions to phone)
// ─────────────────────────────────────────────────────────────────────────────

fn session_poller_loop(_app: AppHandle, db: Database) {
    let mut prev_state_by_id: HashMap<String, String> = HashMap::new();
    let mut initialized = false;

    loop {
        let pgen_before = controller().poller_generation.load(Ordering::SeqCst);
        let cfg = match db.get_remote_bot_config() {
            Ok(c) => c,
            Err(_) => {
                sleep_poller_interruptible(Duration::from_secs(8), pgen_before);
                continue;
            }
        };
        let feishu_ready = cfg.feishu_enabled
            && !cfg.feishu_app_id.trim().is_empty()
            && !cfg.feishu_app_secret.trim().is_empty()
            && (!cfg.feishu_bound_chat_id.trim().is_empty()
                || !cfg.feishu_bound_open_id.trim().is_empty());
        let webhook_ready = cfg.webhook_enabled && !cfg.webhook_url.trim().is_empty();

        if !feishu_ready && !webhook_ready {
            // Park with zero wakeups until user enables Feishu/Webhook or completes /bind
            initialized = false;
            prev_state_by_id.clear();
            wait_poller_until_wake(pgen_before);
            continue;
        }

        sleep_poller_interruptible(Duration::from_secs(8), pgen_before);
        if controller().poller_generation.load(Ordering::SeqCst) != pgen_before {
            continue;
        }

        let mut next_map: HashMap<String, String> = HashMap::new();
        if let Ok(ov) = agent_stealth::inspect_agent_stealth_state_cached(Duration::from_secs(3)) {
            for a in &ov.visible_agents {
                let eff = if a.is_live && a.state == "blocked" {
                    "live_blocked".to_string()
                } else {
                    a.state.clone()
                };
                let prev = prev_state_by_id.get(&a.id).cloned();
                next_map.insert(a.id.clone(), eff.clone());

                if !initialized {
                    continue;
                }

                let title = a
                    .name
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| a.id.clone());
                let proj = a
                    .cwd
                    .as_deref()
                    .map(project_basename)
                    .unwrap_or_else(|| "未知项目".to_string());

                if eff == "live_blocked"
                    && prev.as_deref() != Some("live_blocked")
                    && cfg.notify_on_blocked
                {
                    let headline = format!("⏳ Claude 等待确认 · {proj}");
                    let body = format!(
                        "会话：{title}\n状态：已暂停等待输入或审批\n\n💡 如需文字回复方案，可直接「引用本消息」回复；若是高危工具权限弹窗请回电脑确认。"
                    );
                    push_transition_alert(&cfg, feishu_ready, webhook_ready, a, &title, &headline, &body);
                } else if prev.as_deref() == Some("working")
                    && eff == "done"
                    && cfg.notify_on_completed
                {
                    let summary_snippet = session_search::extract_session_summary(
                        a.session_id.as_deref(),
                        Some(&a.id),
                    )
                    .map(|ex| ex.summary.chars().take(420).collect::<String>())
                    .unwrap_or_else(|_| "本轮执行已完成，可回到终端查看详细输出。".to_string());

                    let headline = format!("✅ Claude 任务已完成 · {proj}");
                    let body = format!(
                        "会话：{title}\n结论摘要：\n{summary_snippet}\n\n💡 直接「引用本消息」回复即可继续下一轮追问。"
                    );
                    push_transition_alert(&cfg, feishu_ready, webhook_ready, a, &title, &headline, &body);
                }
            }
        }

        // Poll Antigravity CLI sessions for blocked / completed transitions
        let include_desktop = db
            .get_settings()
            .map(|s| s.include_agy_desktop_sessions)
            .unwrap_or(false);
        for s in crate::antigravity::list_agy_sessions(include_desktop) {
            let key = format!("agy:{}", s.id);
            let eff = s.state.clone();
            let prev = prev_state_by_id.get(&key).cloned();
            next_map.insert(key.clone(), eff.clone());

            if !initialized {
                continue;
            }
            let proj = s
                .cwd
                .as_deref()
                .map(project_basename)
                .unwrap_or_else(|| "未知项目".to_string());

            if eff == "blocked" && prev.as_deref() != Some("blocked") && cfg.notify_on_blocked {
                let headline = format!("⏳ 反重力等待确认 · {proj}");
                let body = format!(
                    "会话：{}\n状态：已暂停等待输入或审批\n\n💡 可直接「引用本消息」回复，或回终端运行 agy -r {}",
                    s.name, s.id
                );
                push_agy_transition_alert(&cfg, feishu_ready, webhook_ready, &s, &headline, &body);
            } else if prev.as_deref() == Some("working")
                && eff == "idle"
                && cfg.notify_on_completed
            {
                let snippet = if !s.preview.trim().is_empty() {
                    s.preview.clone()
                } else {
                    "本轮执行已完成，可回到终端查看详细输出。".to_string()
                };
                let headline = format!("✅ 反重力任务已完成 · {proj}");
                let body = format!(
                    "会话：{}\n最近摘要：\n{snippet}\n\n💡 直接「引用本消息」回复即可继续下一轮追问。",
                    s.name
                );
                push_agy_transition_alert(&cfg, feishu_ready, webhook_ready, &s, &headline, &body);
            }
        }

        prev_state_by_id = next_map;
        initialized = true;
    }
}

fn push_transition_alert(
    cfg: &RemoteBotConfig,
    feishu_ready: bool,
    webhook_ready: bool,
    agent: &AgentSessionEntry,
    title: &str,
    headline: &str,
    body: &str,
) {
    let full_text = format!("{headline}\n{body}");
    if feishu_ready {
        if let Ok(msg_id) = send_feishu_to_bound_owner(cfg, &full_text) {
            if let (Some(sid), Some(cwd)) = (agent.session_id.clone(), agent.cwd.clone()) {
                if let Ok(mut rt) = controller().runtime.lock() {
                    rt.record_pushed_session(
                        Some(&msg_id),
                        TrackedSessionRef {
                            job_id: agent.id.clone(),
                            session_id: sid,
                            cwd,
                            name: title.to_string(),
                            engine: "claude".to_string(),
                            pushed_at: Instant::now(),
                        },
                    );
                }
            }
        }
    }
    if webhook_ready {
        let _ = send_generic_webhook(&cfg.webhook_url, headline, body);
    }
}

fn push_agy_transition_alert(
    cfg: &RemoteBotConfig,
    feishu_ready: bool,
    webhook_ready: bool,
    session: &crate::models::AgySessionEntry,
    headline: &str,
    body: &str,
) {
    let full_text = format!("{headline}\n{body}");
    if feishu_ready {
        if let Ok(msg_id) = send_feishu_to_bound_owner(cfg, &full_text) {
            if let Some(cwd) = session.cwd.clone() {
                if let Ok(mut rt) = controller().runtime.lock() {
                    rt.record_pushed_session(
                        Some(&msg_id),
                        TrackedSessionRef {
                            job_id: format!("agy:{}", session.id),
                            session_id: session.id.clone(),
                            cwd,
                            name: session.name.clone(),
                            engine: "agy".to_string(),
                            pushed_at: Instant::now(),
                        },
                    );
                }
            }
        }
    }
    if webhook_ready {
        let _ = send_generic_webhook(&cfg.webhook_url, headline, body);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pbbp2_frame_roundtrip_and_ack_match_wire_spec() {
        let ping = PbFrame::ping(7);
        let bytes = ping.encode();
        // Required proto2 fields 1..4 must be emitted even when seq_id/log_id/method == 0
        assert_eq!(&bytes[0..8], &[0x08, 0x00, 0x10, 0x00, 0x18, 0x07, 0x20, 0x00]);
        let decoded = PbFrame::decode(&bytes).unwrap();
        assert_eq!(decoded, ping);
        assert_eq!(decoded.header("type"), Some("ping"));

        let data_frame = PbFrame {
            seq_id: 42,
            log_id: 999,
            service: 7,
            method: FRAME_METHOD_DATA,
            headers: vec![
                PbHeader {
                    key: "type".into(),
                    value: "event".into(),
                },
                PbHeader {
                    key: "message_id".into(),
                    value: "m-1".into(),
                },
            ],
            payload_encoding: Some("json".into()),
            payload_type: Some("im.message.receive_v1".into()),
            payload: Some(br#"{"hello":"world"}"#.to_vec()),
            log_id_new: Some("log-new".into()),
        };
        let rt = PbFrame::decode(&data_frame.encode()).unwrap();
        assert_eq!(rt, data_frame);

        let ack = rt.build_ack(12, 200);
        assert_eq!(ack.header("biz_rt"), Some("12"));
        assert_eq!(ack.payload.as_deref(), Some(&br#"{"code":200}"#[..]));
    }

    #[test]
    fn fragment_reassembler_joins_out_of_order_chunks() {
        let mut r = FrameReassembler::new();
        assert!(r.push("mid1", 2, 1, b"world".to_vec()).is_none());
        let joined = r.push("mid1", 2, 0, b"hello-".to_vec()).unwrap();
        assert_eq!(joined, b"hello-world");
    }

    #[test]
    fn inbound_command_parser_handles_mentions_commands_and_indexed_replies() {
        assert_eq!(
            parse_inbound_command("@_user_1 /bind"),
            Some(InboundCommand::Bind)
        );
        assert_eq!(
            parse_inbound_command("  /list  "),
            Some(InboundCommand::List)
        );
        assert_eq!(
            parse_inbound_command("/new AI项目管理器 跑一下全部测试"),
            Some(InboundCommand::NewTask {
                engine_override: None,
                project_hint: "AI项目管理器".to_string(),
                prompt: "跑一下全部测试".to_string(),
            })
        );
        assert_eq!(
            parse_inbound_command("/new --agy AI项目管理器 检查构建状态"),
            Some(InboundCommand::NewTask {
                engine_override: Some("agy".to_string()),
                project_hint: "AI项目管理器".to_string(),
                prompt: "检查构建状态".to_string(),
            })
        );
        assert_eq!(
            parse_inbound_command("#2 全按推荐执行"),
            Some(InboundCommand::IndexedReply {
                index: 2,
                content: "全按推荐执行".to_string(),
            })
        );
        assert_eq!(
            parse_inbound_command("@_user_1 继续下一步"),
            Some(InboundCommand::TextReply("继续下一步".to_string()))
        );
    }

    #[test]
    fn webhook_payload_adapts_to_wecom_feishu_dingtalk_and_bark() {
        let wecom = build_webhook_payload(
            "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
            "标题",
            "正文",
        );
        assert_eq!(wecom["msgtype"], "markdown");

        let feishu = build_webhook_payload(
            "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
            "标题",
            "正文",
        );
        assert_eq!(feishu["msg_type"], "text");

        let bark = build_webhook_payload("https://api.day.app/push", "标题", "正文");
        assert_eq!(bark["title"], "标题");
        assert_eq!(bark["body"], "正文");
    }
}
