// v0.3.2：本机 HTTP MCP 服务。
// 运行在 MarkFlow 主进程内，仅监听 127.0.0.1，并用随机 Bearer token 鉴权；
// dsh 通过 ACP session/new 的 mcpServers 连接这里。
//
// 查询工具直接读取前端发布的应用状态快照；动作工具通过 Tauri 事件交给前端执行
// （打开文档、切换面板、编译 TeX、文件操作等），危险动作按权限决定是否要求前端内联确认。
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

const SERVER_NAME: &str = "markflow";
const ACTION_TIMEOUT: Duration = Duration::from_secs(600);
const RUNTIME_STATE_FILE: &str = "runtime-state.json";
const MAX_RUNTIME_STATE_BYTES: usize = 512 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpInfo {
    pub url: String,
    pub token: String,
    pub name: String,
    pub port: u16,
}

struct PendingAction {
    sender: mpsc::Sender<ActionResult>,
}

#[derive(Debug, Clone)]
struct ActionResult {
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
}

struct Inner {
    info: McpInfo,
    app: tauri::AppHandle,
    state: Mutex<Value>,
    pending: Mutex<HashMap<String, PendingAction>>,
    state_path: PathBuf,
}

pub struct McpState {
    inner: Arc<Inner>,
}

impl McpState {
    pub fn info(&self) -> McpInfo { self.inner.info.clone() }
}

impl Inner {
    fn set_state(&self, value: Value) {
        // 内存保留脱敏后的完整状态（旧编译工具仍需读取日志/问题）；磁盘只写投影后的紧凑 JSON。
        let clean = sanitize_state(&value);
        if let Ok(mut guard) = self.state.lock() { *guard = clean.clone(); }
        let disk = runtime_state_for_disk(&clean);
        if let Err(error) = write_runtime_state_file(&self.state_path, &disk) {
            eprintln!("MCP 运行态写盘失败（已忽略）：{error}");
        }
    }

    fn state(&self) -> Value {
        self.state.lock().map(|guard| guard.clone()).unwrap_or(Value::Null)
    }

    fn resolve_action(&self, request_id: &str, result: ActionResult) -> bool {
        if let Ok(mut guard) = self.pending.lock() {
            if let Some(pending) = guard.remove(request_id) {
                let _ = pending.sender.send(result);
                return true;
            }
        }
        false
    }

    fn request_action(&self, tool: &str, arguments: &Value, require_confirm: bool) -> Result<Value, String> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0);
        let request_id = format!("{nonce:x}");
        let (sender, receiver) = mpsc::channel();
        if let Ok(mut guard) = self.pending.lock() { guard.insert(request_id.clone(), PendingAction { sender }); }
        let payload = json!({
            "requestId": request_id,
            "tool": tool,
            "arguments": arguments,
            "requireConfirm": require_confirm,
        });
        if let Err(error) = self.app.emit_to("main", "ai://mcp-action", payload) {
            if let Ok(mut guard) = self.pending.lock() { guard.remove(&request_id); }
            return Err(format!("无法把动作交给应用执行：{error}"));
        }
        match receiver.recv_timeout(ACTION_TIMEOUT) {
            Ok(result) => {
                if result.ok { Ok(result.result.unwrap_or(json!({ "ok": true }))) }
                else { Err(result.error.unwrap_or_else(|| "应用动作失败".into())) }
            }
            Err(_) => {
                if let Ok(mut guard) = self.pending.lock() { guard.remove(&request_id); }
                Err("等待应用执行动作超时".into())
            }
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_millis() as u64).unwrap_or(0)
}

// 256 bit 来自系统 CSPRNG（getrandom），输出 64 位十六进制；不再使用时间/进程号拼接。
fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("无法获取系统安全随机数：{error}"))?;
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut token, "{byte:02x}");
    }
    Ok(token)
}

fn runtime_state_path(app: &tauri::AppHandle) -> PathBuf {
    let root = crate::ai::ai_temp_root(app).unwrap_or_else(|_| std::env::temp_dir().join("MarkFlowAI").join("temp"));
    root.join(RUNTIME_STATE_FILE)
}

fn bootstrap_state() -> Value {
    json!({ "schemaVersion": 1, "revision": 0, "updatedAt": now_millis(), "available": false })
}

// 启动时覆盖上次运行遗留的 runtime-state.json，避免 AI 读到过期状态。
fn reset_runtime_state_file(path: &Path) {
    let _ = std::fs::remove_file(path);
    if let Ok(bytes) = serde_json::to_vec(&bootstrap_state()) {
        let _ = crate::persistence::atomic_write(path, &bytes);
    }
}

fn sensitive_key(key: &str) -> bool {
    let normalized: String = key.chars().filter(|c| !matches!(c, '_' | '-' | ' ')).flat_map(|c| c.to_lowercase()).collect();
    normalized.contains("token")
        || normalized.contains("secret")
        || normalized.contains("password")
        || normalized.contains("passwd")
        || normalized.contains("apikey")
        || normalized.contains("credential")
        || normalized.contains("privatekey")
        || normalized.contains("accesskey")
        || matches!(normalized.as_str(), "authorization" | "proxyauthorization" | "cookie" | "setcookie" | "bearer")
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars { return text.to_string(); }
    text.chars().take(max_chars).collect()
}

fn sanitize_value(value: &Value, depth: usize) -> Value {
    if depth > 48 { return Value::String("[truncated]".into()); }
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, item) in map {
                if sensitive_key(key) { continue; }
                out.insert(key.clone(), sanitize_value(item, depth + 1));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().take(5000).map(|item| sanitize_value(item, depth + 1)).collect()),
        Value::String(text) if text.len() > 1_000_000 => Value::String(format!("{}…[truncated]", truncate_chars(text, 250_000))),
        other => other.clone(),
    }
}

fn sanitize_state(state: &Value) -> Value { sanitize_value(state, 0) }

fn tail_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars { return text.to_string(); }
    let suffix: String = text.chars().skip(count - max_chars).collect();
    format!("…{suffix}")
}

fn compact_tex_files(files: &mut Vec<Value>) {
    files.truncate(200);
    for entry in files.iter_mut() {
        let Some(object) = entry.as_object_mut() else { continue; };
        if let Some(log) = object.get("log").and_then(Value::as_str) {
            let compact = tail_chars(log, 4096);
            object.insert("log".into(), Value::String(compact));
        }
        if let Some(problems) = object.get_mut("problems").and_then(Value::as_array_mut) { problems.truncate(50); }
    }
}

fn compact_heavy(state: &mut Value) {
    if let Some(files) = state.pointer_mut("/jobs/tex/files").and_then(Value::as_array_mut) { compact_tex_files(files); }
    if let Some(files) = state.pointer_mut("/tex/files").and_then(Value::as_array_mut) { compact_tex_files(files); }
    if let Some(images) = state.get_mut("images").and_then(Value::as_array_mut) { images.truncate(200); }
    if let Some(entries) = state.pointer_mut("/outline/byPath").and_then(Value::as_object_mut) {
        for list in entries.values_mut() {
            if let Some(items) = list.as_array_mut() { items.truncate(300); }
        }
    }
    if let Some(items) = state.pointer_mut("/documents/items").and_then(Value::as_array_mut) { items.truncate(200); }
}

fn shrink_value(value: &mut Value, string_limit: usize, array_limit: usize, depth: usize) {
    if depth > 24 { *value = Value::Null; return; }
    match value {
        Value::String(text) => {
            if text.chars().count() > string_limit {
                let cut = truncate_chars(text, string_limit);
                *text = format!("{cut}…");
            }
        }
        Value::Array(items) => {
            items.truncate(array_limit);
            for item in items.iter_mut() { shrink_value(item, string_limit, array_limit, depth + 1); }
        }
        Value::Object(map) => {
            for item in map.values_mut() { shrink_value(item, string_limit, array_limit, depth + 1); }
        }
        _ => {}
    }
}

fn serialized_len(value: &Value) -> usize { serde_json::to_vec(value).map(|bytes| bytes.len()).unwrap_or(usize::MAX) }

// 落盘用投影：脱敏 + 压缩大字段 + 超限时逐级收缩，最后兜底为最小信封，保证不超过大小上限。
fn runtime_state_for_disk(state: &Value) -> Value {
    let mut value = sanitize_state(state);
    compact_heavy(&mut value);
    if serialized_len(&value) <= MAX_RUNTIME_STATE_BYTES { return value; }
    for (string_limit, array_limit) in [(8192usize, 200usize), (2048, 100), (512, 50), (128, 20), (32, 8)] {
        shrink_value(&mut value, string_limit, array_limit, 0);
        if serialized_len(&value) <= MAX_RUNTIME_STATE_BYTES { return value; }
    }
    json!({
        "schemaVersion": state.get("schemaVersion").cloned().unwrap_or(json!(1)),
        "revision": state.get("revision").cloned().unwrap_or(json!(0)),
        "updatedAt": state.get("updatedAt").cloned().unwrap_or(json!(now_millis())),
        "truncated": true,
    })
}

fn write_runtime_state_file(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if bytes.len() > MAX_RUNTIME_STATE_BYTES { return Err(format!("运行态 JSON 超过大小上限（{} 字节）", bytes.len())); }
    crate::persistence::atomic_write(path, &bytes)
}

pub fn start(app: tauri::AppHandle) -> Result<McpState, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| format!("MCP 监听失败：{error}"))?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let info = McpInfo { url: format!("http://127.0.0.1:{port}/mcp"), token: random_token()?, name: SERVER_NAME.into(), port };
    let state_path = runtime_state_path(&app);
    reset_runtime_state_file(&state_path);
    let inner = Arc::new(Inner { info: info.clone(), app, state: Mutex::new(Value::Null), pending: Mutex::new(HashMap::new()), state_path });
    let background = inner.clone();
    std::thread::Builder::new().name("markflow-mcp".into()).spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let connection = background.clone();
                    std::thread::spawn(move || handle_connection(connection, stream));
                }
                Err(_) => break,
            }
        }
    }).map_err(|error| format!("MCP 线程启动失败：{error}"))?;
    Ok(McpState { inner })
}

#[tauri::command]
pub fn ai_mcp_info(state: tauri::State<'_, McpState>) -> Result<McpInfo, String> { Ok(state.info()) }

#[tauri::command]
pub fn ai_mcp_publish_state(state: tauri::State<'_, McpState>, value: Value) -> Result<(), String> {
    state.inner.set_state(value);
    Ok(())
}

#[tauri::command]
pub fn ai_mcp_action_result(state: tauri::State<'_, McpState>, request_id: String, ok: bool, result: Option<Value>, error: Option<String>) -> Result<(), String> {
    let found = state.inner.resolve_action(&request_id, ActionResult { ok, result, error });
    if found { Ok(()) } else { Err("动作请求已过期".into()) }
}

fn handle_connection(inner: Arc<Inner>, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 8192];
    let header_end;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(count) => {
                buffer.extend_from_slice(&chunk[..count]);
                if let Some(position) = find_header_end(&buffer) { header_end = position; break; }
                if buffer.len() > 64 * 1024 { return; }
            }
            Err(_) => return,
        }
    }
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_uppercase();
    let path = parts.next().unwrap_or_default().to_string();
    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') { headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string()); }
    }
    let content_length = headers.get("content-length").and_then(|value| value.parse::<usize>().ok()).unwrap_or(0);
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) { Ok(0) => break, Ok(count) => body.extend_from_slice(&chunk[..count]), Err(_) => break }
    }
    if method != "POST" {
        let _ = respond(&mut stream, 202, "text/plain", "");
        return;
    }
    if path != "/mcp" {
        let _ = respond(&mut stream, 404, "text/plain", "not found");
        return;
    }
    let authorization = headers.get("authorization").cloned().unwrap_or_default();
    if authorization != format!("Bearer {}", inner.info.token) {
        let _ = respond(&mut stream, 401, "application/json", &json!({ "error": "unauthorized" }).to_string());
        return;
    }
    let request: Value = match serde_json::from_slice(&body) { Ok(value) => value, Err(_) => { let _ = respond(&mut stream, 400, "application/json", &json!({ "error": "invalid json" }).to_string()); return; } };
    let response = dispatch(&inner, &request);
    match response {
        Some(payload) => { let _ = respond(&mut stream, 200, "application/json", &payload.to_string()); }
        None => { let _ = respond(&mut stream, 202, "text/plain", ""); }
    }
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn respond(stream: &mut TcpStream, status: u16, content_type: &str, body: &str) -> std::io::Result<()> {
    let reason = match status { 200 => "OK", 202 => "Accepted", 400 => "Bad Request", 401 => "Unauthorized", 404 => "Not Found", _ => "OK" };
    let response = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    stream.write_all(response.as_bytes())?;
    stream.flush()
}

fn dispatch(inner: &Arc<Inner>, request: &Value) -> Option<Value> {
    let method = request.get("method").and_then(Value::as_str).unwrap_or_default();
    let id = request.get("id").cloned();
    let empty = json!({});
    let params = request.get("params").unwrap_or(&empty);
    match method {
        "initialize" => Some(result(id, json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-11-25"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "markflow", "version": env!("CARGO_PKG_VERSION") }
        }))),
        "server/discover" => Some(result(id, json!({
            "protocolVersion": params.get("_meta").and_then(|meta| meta.get("io.modelcontextprotocol/protocolVersion")).and_then(Value::as_str).unwrap_or("2026-07-28"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "markflow", "version": env!("CARGO_PKG_VERSION") }
        }))),
        "notifications/initialized" | "notifications/cancelled" => None,
        "ping" => Some(result(id, json!({}))),
        "tools/list" => Some(result(id, json!({ "tools": tool_catalog() }))),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let outcome = call_tool(inner, name, &arguments);
            Some(match outcome {
                Ok(text) => result(id, json!({ "content": [{ "type": "text", "text": text }], "isError": false })),
                Err(error) => result(id, json!({ "content": [{ "type": "text", "text": error }], "isError": true })),
            })
        }
        _ => Some(json!({ "jsonrpc": "2.0", "id": id.unwrap_or(Value::Null), "error": { "code": -32601, "message": format!("Method not found: {method}") } })),
    }
}

fn result(id: Option<Value>, value: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id.unwrap_or(Value::Null), "result": value })
}

fn tool(name: &str, description: &str, schema: Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": schema })
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

fn tool_catalog() -> Value {
    json!([
        tool("get_app_state", "获取 MarkFlow 结构化运行态（唯一事实源）。默认返回紧凑摘要：workspace、active 文档详情（光标/选区/受限预览/按类型状态）、documents、ui、panels、jobs（TeX 编译状态）、ai、lastAction、permissions。sections 可指定要返回的节；detail=full 才返回完整运行态（含 settings/capabilities/outline/images）与完整日志。", object(json!({
            "sections": { "type": "array", "items": { "type": "string", "enum": ["workspace", "documents", "active", "ui", "panels", "jobs", "ai", "lastAction", "settings", "capabilities", "outline", "images", "permissions", "all"] }, "description": "可选；只返回指定节（元数据 schemaVersion/revision/updatedAt 始终返回）" },
            "detail": { "type": "string", "enum": ["summary", "full"], "description": "summary（默认）为紧凑摘要；full 返回完整状态（含 TeX 日志与问题全文）" }
        }), &[])),
        tool("list_files", "列出工作区用户文件与文件夹（默认已排除依赖/构建/应用数据目录）。", object(json!({
            "path": { "type": "string", "description": "相对工作区根目录的子路径，默认根目录" },
            "offset": { "type": "number", "minimum": 0, "description": "分页偏移，默认 0" },
            "limit": { "type": "number", "minimum": 1, "maximum": 2000, "description": "返回条数，默认 500" }
        }), &[])),
        tool("list_documents", "列出当前打开的所有文档及激活文档。", object(json!({}), &[])),
        tool("get_outline", "获取当前文档或指定文档的大纲。", object(json!({ "path": { "type": "string", "description": "可选文档路径；省略时返回当前激活文档大纲" } }), &[])),
        tool("list_images", "获取 TeX 图片管理信息：索引、引用命令、路径、是否存在。", object(json!({ "path": { "type": "string" } }), &[])),
        tool("get_panels", "获取各面板可见性状态。", object(json!({}), &[])),
        tool("get_ui_state", "获取动态 UI 状态：视图模式、渲染页、可用按钮、编译状态等。", object(json!({}), &[])),
        tool("get_settings", "获取非敏感设置（不包含 API Key/token）。", object(json!({}), &[])),
        tool("get_capabilities", "按文件类型获取 MarkFlow 的静态能力表（用于介绍功能与语法）。", object(json!({ "kind": { "type": "string", "description": "可选文件类型：markdown/tex/html/pdf/image/table/notebook/audio/video/code" } }), &[])),
        tool("get_compile_state", "获取所有已打开 TeX 文件的最新编译状态摘要。", object(json!({ "path": { "type": "string" } }), &[])),
        tool("get_compile_problems", "获取指定 TeX 文件的问题列表（分页）。", object(json!({
            "path": { "type": "string" }, "offset": { "type": "number" }, "limit": { "type": "number" }
        }), &["path"])),
        tool("get_compile_log", "获取指定 TeX 文件的编译日志（按行分页，避免一次返回过多内容）。", object(json!({
            "path": { "type": "string" }, "tail_lines": { "type": "number", "maximum": 2000 }, "offset": { "type": "number" }, "limit": { "type": "number", "maximum": 2000 }
        }), &["path"])),
        tool("open_document", "在应用中打开文档（不存在则创建/打开）。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("activate_document", "切换到已打开的文档。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("save_document", "保存当前或指定文档。", object(json!({ "path": { "type": "string" } }), &[])),
        tool("close_document", "关闭当前或指定文档。", object(json!({ "path": { "type": "string" } }), &[])),
        tool("set_panel", "显示/隐藏应用面板。", object(json!({ "panel": { "type": "string", "enum": ["files", "outline", "images", "ai", "tex_problems", "tex_log"] }, "visible": { "type": "boolean" } }), &["panel", "visible"])),
        tool("set_view_mode", "切换编辑/阅读模式。", object(json!({ "mode": { "type": "string", "enum": ["edit", "read"] } }), &["mode"])),
        tool("reveal_editor", "在编辑器中定位到文件的行/列。", object(json!({ "path": { "type": "string" }, "line": { "type": "number" }, "column": { "type": "number" } }), &["path", "line"])),
        tool("compile_tex", "编译指定 TeX 文件并返回结构化回执。长编译在短暂等待后先返回 jobId 与 running=true，之后用 get_app_state 查询 jobs.tex 进度与结果；编译日志实时同步到日志面板。", object(json!({ "path": { "type": "string" }, "engine": { "type": "string" }, "shell_escape": { "type": "boolean" } }), &["path"])),
        tool("clean_tex_artifacts", "清理指定 TeX 文件的编译产物。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("export_tex_artifacts", "导出指定 TeX 文件的最新编译产物。", object(json!({ "path": { "type": "string" }, "output_dir": { "type": "string" } }), &["path"])),
        tool("set_tex_engine", "设置 TeX 编译引擎（auto/xelatex/lualatex/pdflatex）。", object(json!({ "engine": { "type": "string", "enum": ["auto", "xelatex", "lualatex", "pdflatex"] } }), &["engine"])),
        tool("sync_tex", "SyncTeX 定位：源文件行到 PDF。", object(json!({ "path": { "type": "string" }, "line": { "type": "number" }, "column": { "type": "number" } }), &["path", "line"])),
        tool("create_file", "在工作区创建空文件。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("create_folder", "在工作区创建文件夹。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("rename_file", "重命名/移动工作区文件或文件夹。", object(json!({ "from": { "type": "string" }, "to": { "type": "string" } }), &["from", "to"])),
        tool("reveal_file", "在系统文件管理器中显示文件。", object(json!({ "path": { "type": "string" } }), &["path"])),
        tool("delete_file", "删除工作区文件或文件夹（危险动作）。", object(json!({ "path": { "type": "string" } }), &["path"])),
    ])
}

fn query_tool(name: &str) -> bool {
    matches!(name,
        "get_app_state" | "list_files" | "list_documents" | "get_outline" | "list_images" | "get_panels" | "get_ui_state" |
        "get_settings" | "get_capabilities" | "get_compile_state" | "get_compile_problems" | "get_compile_log")
}

fn dangerous_tool(name: &str) -> bool {
    matches!(name, "delete_file")
}

fn state_revision(state: &Value) -> u64 {
    state.get("revision").and_then(Value::as_u64).unwrap_or(0)
}

fn permission_mode(state: &Value) -> &str {
    state.get("permissionMode").and_then(Value::as_str)
        .or_else(|| state.get("permissions").and_then(|value| value.get("mode")).and_then(Value::as_str))
        .or_else(|| state.get("ai").and_then(|value| value.get("permission")).and_then(Value::as_str))
        .unwrap_or("read-only")
}

fn danger_confirm(state: &Value) -> &str {
    state.get("dangerConfirm").and_then(Value::as_str)
        .or_else(|| state.get("permissions").and_then(|value| value.get("dangerConfirm")).and_then(Value::as_str))
        .unwrap_or("workspace")
}

fn call_tool(inner: &Arc<Inner>, name: &str, arguments: &Value) -> Result<String, String> {
    let state = inner.state();
    if state.is_null() {
        return Err("应用状态尚未发布，请稍后再试".into());
    }
    if query_tool(name) {
        let value = match name {
            "get_app_state" => app_state_view(&state, arguments)?,
            "list_files" => list_files(&state, arguments)?,
            "list_documents" => legacy_documents(&state),
            "get_outline" => filter_outline(&state, arguments),
            "list_images" => filter_images(&state, arguments),
            "get_panels" => state.get("panels").cloned().unwrap_or_else(|| json!({})),
            "get_ui_state" => state.get("ui").cloned().unwrap_or_else(|| json!({})),
            "get_settings" => state.get("settings").cloned().unwrap_or(Value::Null),
            "get_capabilities" => capabilities(&state, arguments),
            "get_compile_state" => compile_state(&state, arguments),
            "get_compile_problems" => compile_problems(&state, arguments)?,
            "get_compile_log" => compile_log(&state, arguments)?,
            _ => Value::Null,
        };
        return Ok(serde_json::to_string_pretty(&value).unwrap_or_default());
    }
    let mode = permission_mode(&state);
    if mode == "read-only" {
        return Err(format!("当前 AI 权限为「仅可查看」，不能执行动作：{name}"));
    }
    let policy = danger_confirm(&state);
    let confirm = dangerous_tool(name) && match policy { "always" => true, "never" => false, _ => mode != "danger-full-access" };
    // 工作区内修改（workspace-write）时，MCP 动作直接调用主窗口 API，绕过 DSH 自身的沙箱；
    // 因此在这里对文件/编译路径做工作区约束，只有完全权限才允许操作工作区外路径。
    if mode != "danger-full-access" {
        constrain_action_paths(&state, name, arguments)?;
    }
    let before = state_revision(&state);
    let value = inner.request_action(name, arguments, confirm)?;
    // 前端承诺在返回动作结果前先发布最新快照；这里再给一个很短的等待窗口并补全回执字段。
    let latest = wait_for_newer_state(inner, before);
    let receipt = normalize_action_receipt(name, arguments, value, before, state_revision(&latest));
    Ok(serde_json::to_string_pretty(&receipt).unwrap_or_default())
}

fn wait_for_newer_state(inner: &Arc<Inner>, before: u64) -> Value {
    if before == 0 { return inner.state(); }
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        let current = inner.state();
        if state_revision(&current) > before || Instant::now() >= deadline { return current; }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn action_target(arguments: &Value) -> Option<String> {
    if let Some(path) = arguments.get("path").and_then(Value::as_str).filter(|value| !value.is_empty()) { return Some(path.to_string()); }
    if let (Some(from), Some(to)) = (arguments.get("from").and_then(Value::as_str), arguments.get("to").and_then(Value::as_str)) {
        return Some(format!("{from} -> {to}"));
    }
    None
}

fn default_effect(tool: &str) -> &'static str {
    match tool {
        "open_document" => "已打开文档",
        "activate_document" => "已切换激活文档",
        "save_document" => "已保存文档",
        "close_document" => "已关闭文档",
        "set_panel" => "已更新面板可见性",
        "set_view_mode" => "已切换编辑/阅读模式",
        "reveal_editor" => "已定位到编辑器位置",
        "compile_tex" => "TeX 编译已提交",
        "clean_tex_artifacts" => "已清理 TeX 预览产物",
        "export_tex_artifacts" => "已导出 TeX 产物",
        "set_tex_engine" => "已设置 TeX 编译引擎",
        "sync_tex" => "已执行 SyncTeX 定位",
        "create_file" => "已创建文件",
        "create_folder" => "已创建文件夹",
        "rename_file" => "已重命名/移动文件",
        "reveal_file" => "已在文件管理器中显示文件",
        "delete_file" => "已删除文件或文件夹",
        _ => "动作已完成",
    }
}

// 新版前端直接返回含 revision 的结构化回执；旧版前端只返回动作原始结果时，这里补全回执字段。
fn normalize_action_receipt(tool: &str, arguments: &Value, value: Value, before: u64, latest: u64) -> Value {
    let is_receipt = value.as_object().is_some_and(|object| object.contains_key("ok") && object.get("action").and_then(Value::as_str) == Some(tool));
    let mut receipt = if is_receipt { value } else {
        json!({
            "ok": true,
            "action": tool,
            "target": action_target(arguments),
            "effect": default_effect(tool),
            "result": value,
        })
    };
    if let Some(object) = receipt.as_object_mut() {
        object.entry("ok").or_insert(json!(true));
        object.entry("action").or_insert(json!(tool));
        object.entry("target").or_insert(json!(action_target(arguments)));
        object.entry("effect").or_insert(json!(default_effect(tool)));
        if !matches!(object.get("beforeRevision"), Some(Value::Number(_))) { object.insert("beforeRevision".into(), json!(before)); }
        if !matches!(object.get("afterRevision"), Some(Value::Number(_))) { object.insert("afterRevision".into(), json!(latest.max(before))); }
        if !matches!(object.get("at"), Some(Value::Number(_))) { object.insert("at".into(), json!(now_millis())); }
        if let Some(result) = object.get("result") {
            if result.is_null() { object.remove("result"); }
        }
    }
    receipt
}

const APP_STATE_SECTIONS: [&str; 13] = [
    "workspace", "documents", "active", "ui", "panels", "jobs", "ai", "lastAction",
    "settings", "capabilities", "outline", "images", "permissions",
];
const APP_STATE_SUMMARY_SECTIONS: [&str; 9] = [
    "workspace", "documents", "active", "ui", "panels", "jobs", "ai", "lastAction", "permissions",
];

fn documents_value(state: &Value) -> Value {
    match state.get("documents") {
        Some(Value::Array(items)) => Value::Array(items.clone()),
        Some(Value::Object(object)) => object.get("items").cloned().unwrap_or_else(|| json!([])),
        _ => json!([]),
    }
}

fn legacy_documents(state: &Value) -> Value {
    let items = documents_value(state);
    let list: Vec<Value> = items.as_array().map(|entries| entries.iter().map(|doc| json!({
        "id": doc.get("id").cloned().unwrap_or(Value::Null),
        "title": doc.get("title").cloned().unwrap_or(Value::Null),
        "path": doc.get("path").cloned().unwrap_or(Value::Null),
        "kind": doc.get("kind").cloned().unwrap_or(Value::Null),
        "dirty": doc.get("dirty").cloned().unwrap_or(json!(false)),
        "active": doc.get("active").cloned().unwrap_or(json!(false)),
        "readOnly": doc.get("readOnly").cloned().unwrap_or(json!(false)),
        "saveState": doc.get("saveState").cloned().unwrap_or(Value::Null),
    })).collect()).unwrap_or_default();
    Value::Array(list)
}

fn active_path(state: &Value) -> Option<&str> {
    state.get("active").and_then(|active| active.get("path")).and_then(Value::as_str)
        .or_else(|| state.get("activePath").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
}

fn workspace_root(state: &Value) -> Result<PathBuf, String> {
    state.get("workspace").and_then(|workspace| workspace.get("root")).and_then(Value::as_str)
        .or_else(|| state.get("workspaceRoot").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from).ok_or_else(|| "当前没有打开的工作区".into())
}

fn tex_files(state: &Value) -> Vec<Value> {
    state.get("jobs").and_then(|jobs| jobs.get("tex")).and_then(|tex| tex.get("files")).and_then(Value::as_array).cloned()
        .or_else(|| state.get("tex").and_then(|tex| tex.get("files")).and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

fn permissions_view(state: &Value) -> Value {
    json!({ "mode": permission_mode(state), "dangerConfirm": danger_confirm(state) })
}

fn full_section(state: &Value, section: &str) -> Option<Value> {
    match section {
        "workspace" => Some(state.get("workspace").cloned().unwrap_or_else(|| json!({ "root": workspace_root(state).ok().map(|path| path.to_string_lossy().into_owned()) }))),
        "documents" => {
            let items = documents_value(state);
            Some(json!({ "count": items.as_array().map(Vec::len).unwrap_or(0), "items": items }))
        }
        "active" => Some(state.get("active").cloned().unwrap_or(Value::Null)),
        "ui" => Some(state.get("ui").cloned().unwrap_or_else(|| json!({}))),
        "panels" => Some(state.get("panels").cloned().unwrap_or_else(|| json!({}))),
        "jobs" => Some(state.get("jobs").cloned().unwrap_or_else(|| json!({
            "tex": { "running": tex_files(state).iter().any(|entry| entry.get("running").and_then(Value::as_bool).unwrap_or(false)), "files": tex_files(state) }
        }))),
        "ai" => Some(state.get("ai").cloned().unwrap_or_else(|| json!({ "enabled": null, "permission": permission_mode(state) }))),
        "lastAction" => Some(state.get("lastAction").cloned().unwrap_or(Value::Null)),
        "settings" => Some(state.get("settings").cloned().unwrap_or(Value::Null)),
        "capabilities" => Some(state.get("capabilities").cloned().unwrap_or(Value::Null)),
        "outline" => Some(state.get("outline").cloned().unwrap_or(Value::Null)),
        "images" => Some(state.get("images").cloned().unwrap_or_else(|| json!([]))),
        "permissions" => Some(permissions_view(state)),
        _ => None,
    }
}

fn summary_tex_files(state: &Value) -> Vec<Value> {
    tex_files(state).iter().map(|entry| {
        let problems = entry.get("problems").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut errors = 0usize;
        let mut warnings = 0usize;
        for problem in &problems {
            match problem.get("severity").and_then(Value::as_str) {
                Some("error") => errors += 1,
                Some("warning") => warnings += 1,
                _ => {}
            }
        }
        let running = entry.get("running").and_then(Value::as_bool).unwrap_or(false);
        let success = entry.get("success").cloned().unwrap_or(Value::Null);
        let status = if running { "compiling" } else if success == json!(true) { "success" } else if success == json!(false) { "error" } else { "idle" };
        json!({
            "path": entry.get("path"),
            "engine": entry.get("engine"),
            "running": running,
            "success": success,
            "status": status,
            "problemCount": problems.len(),
            "errorCount": errors,
            "warningCount": warnings,
            "lastCompiledAt": entry.get("lastCompiledAt"),
            "outputDir": entry.get("outputDir"),
            "logChars": entry.get("log").and_then(Value::as_str).map(|log| log.chars().count()).unwrap_or(0),
        })
    }).collect()
}

fn summary_jobs(state: &Value) -> Value {
    let job = state.get("jobs").and_then(|jobs| jobs.get("tex"));
    let files = summary_tex_files(state);
    let running = job.and_then(|tex| tex.get("running")).and_then(Value::as_bool)
        .unwrap_or_else(|| tex_files(state).iter().any(|entry| entry.get("running").and_then(Value::as_bool).unwrap_or(false)));
    let active = job.and_then(|tex| tex.get("active")).cloned().unwrap_or_else(|| json!([]));
    json!({ "tex": { "running": running, "count": files.len(), "active": active, "files": files } })
}

fn summary_documents(state: &Value) -> Value {
    let items = documents_value(state);
    let list: Vec<Value> = items.as_array().map(|entries| entries.iter().map(|doc| json!({
        "id": doc.get("id").cloned().unwrap_or(Value::Null),
        "title": doc.get("title").cloned().unwrap_or(Value::Null),
        "path": doc.get("path").cloned().unwrap_or(Value::Null),
        "kind": doc.get("kind").cloned().unwrap_or(Value::Null),
        "active": doc.get("active").cloned().unwrap_or(json!(false)),
        "dirty": doc.get("dirty").cloned().unwrap_or(json!(false)),
        "saveState": doc.get("saveState").cloned().unwrap_or(Value::Null),
        "readOnly": doc.get("readOnly").cloned().unwrap_or(json!(false)),
        "readOnlyReason": doc.get("readOnlyReason").cloned().unwrap_or(Value::Null),
        "mode": doc.get("mode").cloned().unwrap_or(Value::Null),
        "encoding": doc.get("encoding").cloned().unwrap_or(Value::Null),
        "state": doc.get("state").cloned().unwrap_or(Value::Null),
    })).collect()).unwrap_or_default();
    json!({ "count": list.len(), "items": list })
}

fn summary_section(state: &Value, section: &str) -> Option<Value> {
    match section {
        "documents" => Some(summary_documents(state)),
        "jobs" => Some(summary_jobs(state)),
        other => full_section(state, other),
    }
}

// get_app_state：默认只返回紧凑摘要（不含日志、大纲全文、图片清单、设置等），
// sections 可指定节，detail=full 才返回完整运行态。
fn app_state_view(state: &Value, arguments: &Value) -> Result<Value, String> {
    let detail = arguments.get("detail").and_then(Value::as_str).unwrap_or("summary");
    if !matches!(detail, "summary" | "full") {
        return Err("detail 仅支持 summary 或 full".into());
    }
    let requested: Vec<&str> = if let Some(sections) = arguments.get("sections") {
        let Some(array) = sections.as_array() else { return Err("sections 必须是节名数组".into()); };
        let mut selected: Vec<&str> = Vec::new();
        for item in array {
            let Some(name) = item.as_str() else { return Err("sections 必须是节名数组".into()); };
            if name == "all" {
                for section in APP_STATE_SECTIONS { if !selected.contains(&section) { selected.push(section); } }
                continue;
            }
            let Some(canonical) = APP_STATE_SECTIONS.iter().find(|section| **section == name) else {
                return Err(format!("未知的 section：{name}；可选：{}", APP_STATE_SECTIONS.join(", ")));
            };
            if !selected.contains(canonical) { selected.push(canonical); }
        }
        selected
    } else if detail == "full" {
        APP_STATE_SECTIONS.to_vec()
    } else {
        APP_STATE_SUMMARY_SECTIONS.to_vec()
    };
    let mut out = serde_json::Map::new();
    out.insert("schemaVersion".into(), state.get("schemaVersion").cloned().unwrap_or(json!(1)));
    out.insert("revision".into(), state.get("revision").cloned().unwrap_or(json!(0)));
    out.insert("updatedAt".into(), state.get("updatedAt").cloned().unwrap_or(Value::Null));
    for section in requested {
        let value = if detail == "summary" { summary_section(state, section) } else { full_section(state, section) };
        if let Some(value) = value { out.insert(section.to_string(), value); }
    }
    if detail == "summary" {
        out.insert("hint".into(), json!("默认返回紧凑摘要；可用 sections 指定 workspace/documents/active/ui/panels/jobs/ai/lastAction/settings/capabilities/outline/images/permissions，detail=full 获取完整运行态。"));
    }
    Ok(Value::Object(out))
}

fn list_files(state: &Value, arguments: &Value) -> Result<Value, String> {
    let root = workspace_root(state)?;
    let base = arguments.get("path").and_then(Value::as_str).map(|relative| root.join(relative)).unwrap_or(root.clone());
    let canonical_root = std::fs::canonicalize(&root).map_err(|error| format!("工作区无效：{error}"))?;
    let canonical_base = std::fs::canonicalize(&base).map_err(|error| format!("目录无效：{error}"))?;
    if !canonical_base.starts_with(&canonical_root) { return Err("只能浏览工作区内的目录".into()); }
    let offset = arguments.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = arguments.get("limit").and_then(Value::as_u64).unwrap_or(500).clamp(1, 2000) as usize;
    let mut entries: Vec<Value> = Vec::new();
    collect_files(&canonical_root, &canonical_base, &mut entries, 0)?;
    entries.sort_by(|a, b| a.get("relative").and_then(Value::as_str).cmp(&b.get("relative").and_then(Value::as_str)));
    let total = entries.len();
    let page: Vec<Value> = entries.into_iter().skip(offset).take(limit).collect();
    Ok(json!({ "root": root.to_string_lossy(), "total": total, "offset": offset, "limit": limit, "entries": page }))
}

fn excluded_name(name: &str) -> bool {
    matches!(name, ".git" | "node_modules" | "target" | ".tmp" | "MarkFlowAI" | ".markflow" | "dist" | "out" | "LaTeXTemplate" | "texoutput")
}

fn collect_files(root: &std::path::Path, directory: &std::path::Path, out: &mut Vec<Value>, depth: usize) -> Result<(), String> {
    if depth > 32 { return Ok(()); }
    let entries = std::fs::read_dir(directory).map_err(|error| format!("无法读取目录：{error}"))?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || excluded_name(&name) { continue; }
        let path = entry.path();
        let metadata = match entry.metadata() { Ok(metadata) => metadata, Err(_) => continue };
        if is_hidden(&metadata) { continue; }
        let relative = path.strip_prefix(root).map(|value| value.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        out.push(json!({
            "relative": relative,
            "path": path.to_string_lossy(),
            "directory": metadata.is_dir(),
            "size": if metadata.is_file() { metadata.len() } else { 0 },
        }));
        if metadata.is_dir() { collect_files(root, &path, out, depth + 1)?; }
        if out.len() > 20000 { return Ok(()); }
    }
    Ok(())
}

fn is_hidden(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    { use std::os::windows::fs::MetadataExt; metadata.file_attributes() & 0x2 != 0 }
    #[cfg(not(windows))]
    { let _ = metadata; false }
}

fn filter_outline(state: &Value, arguments: &Value) -> Value {
    let Some(outline) = state.get("outline") else { return Value::Null; };
    // 显式 path 未找到时返回空大纲，而不是把整个应用所有文档的大纲都返回给 AI；
    // 省略 path 时返回当前激活文档的大纲（与工具说明一致）。
    let path = arguments.get("path").and_then(Value::as_str)
        .or_else(|| outline.get("activePath").and_then(Value::as_str));
    let Some(path) = path else { return json!([]) };
    outline.get("byPath").and_then(|value| value.get(path)).cloned().unwrap_or_else(|| json!([]))
}

fn filter_images(state: &Value, arguments: &Value) -> Value {
    let images = state.get("images").cloned().unwrap_or_else(|| json!([]));
    if let Some(path) = arguments.get("path").and_then(Value::as_str) {
        if let Some(list) = images.as_array() { return Value::Array(list.iter().filter(|entry| entry.get("document").and_then(Value::as_str) == Some(path)).cloned().collect()); }
    }
    images
}

// 解析“已存在前缀 + 尚不存在的尾部”：对已存在部分 canonicalize（消解符号链接/大小写），
// 非存在部分逐段拼回。路径含 `..` 且中间目录不存在时返回 None（按越界处理，宁严勿松）。
fn resolve_existing_prefix(path: &std::path::Path) -> Option<std::path::PathBuf> {
    if let Ok(resolved) = std::fs::canonicalize(path) {
        return Some(resolved);
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        let name = current.file_name()?.to_os_string();
        suffix.push(name);
        if !current.pop() {
            return None;
        }
        if let Ok(base) = std::fs::canonicalize(&current) {
            let mut resolved = base;
            for part in suffix.iter().rev() {
                resolved.push(part);
            }
            return Some(resolved);
        }
    }
}

// 判定一个（绝对或相对工作区的）路径是否落在工作区内。
fn workspace_contains(state: &Value, raw: &str) -> bool {
    let Ok(root) = workspace_root(state) else { return false; };
    let Ok(root) = std::fs::canonicalize(&root) else { return false; };
    let candidate = std::path::PathBuf::from(raw);
    let candidate = if candidate.is_absolute() { candidate } else { root.join(candidate) };
    resolve_existing_prefix(&candidate).is_some_and(|resolved| resolved.starts_with(&root))
}

// 对会读写/编译文件的动作校验路径参数；`save_document` 省略 path 时校验当前激活文档。
fn constrain_action_paths(state: &Value, name: &str, arguments: &Value) -> Result<(), String> {
    let fields: &[&str] = match name {
        "open_document" | "activate_document" | "reveal_editor" | "compile_tex" | "clean_tex_artifacts" | "sync_tex"
        | "create_file" | "create_folder" | "reveal_file" | "delete_file" | "save_document" => &["path"],
        "export_tex_artifacts" => &["path", "output_dir"],
        "rename_file" => &["from", "to"],
        _ => &[],
    };
    for field in fields {
        let raw = arguments.get(*field).and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty());
        let candidate = match raw {
            Some(value) => value,
            None if name == "save_document" && *field == "path" => {
                match active_path(state) {
                    Some(value) => value,
                    None => continue,
                }
            }
            None => continue,
        };
        if !workspace_contains(state, candidate) {
            return Err(format!("当前 AI 权限为「仅工作区内修改」，不能操作工作区外的路径：{candidate}"));
        }
    }
    Ok(())
}

fn capabilities(state: &Value, arguments: &Value) -> Value {
    let all = state.get("capabilities").cloned().unwrap_or(Value::Null);
    if let Some(kind) = arguments.get("kind").and_then(Value::as_str) { return all.get(kind).cloned().unwrap_or(Value::Null); }
    all
}

fn compile_entry(state: &Value, path: &str) -> Option<Value> {
    tex_files(state).into_iter().find(|entry| entry.get("path").and_then(Value::as_str) == Some(path))
}

fn summarize_compile_entry(entry: &Value) -> Value {
    let mut value = entry.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("log");
        if let Some(problems) = object.get_mut("problems").and_then(Value::as_array_mut) { problems.truncate(20); }
    }
    value
}

fn compile_state(state: &Value, arguments: &Value) -> Value {
    let summarize_entry = summarize_compile_entry;
    if let Some(path) = arguments.get("path").and_then(Value::as_str) {
        return compile_entry(state, path).map(|entry| summarize_entry(&entry)).unwrap_or(Value::Null);
    }
    let files = tex_files(state);
    let running = state.get("jobs").and_then(|jobs| jobs.get("tex")).and_then(|tex| tex.get("running")).and_then(Value::as_bool)
        .unwrap_or_else(|| files.iter().any(|entry| entry.get("running").and_then(Value::as_bool).unwrap_or(false)));
    json!({ "running": running, "files": files.iter().map(summarize_entry).collect::<Vec<_>>() })
}

fn require_path<'a>(arguments: &'a Value) -> Result<&'a str, String> {
    arguments.get("path").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or_else(|| "缺少 path 参数".into())
}

fn compile_problems(state: &Value, arguments: &Value) -> Result<Value, String> {
    let path = require_path(arguments)?;
    let entry = compile_entry(state, path).ok_or_else(|| format!("没有该 TeX 文件的编译状态：{path}"))?;
    let problems = entry.get("problems").and_then(Value::as_array).cloned().unwrap_or_default();
    let offset = arguments.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = arguments.get("limit").and_then(Value::as_u64).unwrap_or(200).clamp(1, 2000) as usize;
    let total = problems.len();
    Ok(json!({ "path": path, "total": total, "offset": offset, "limit": limit, "problems": problems.into_iter().skip(offset).take(limit).collect::<Vec<_>>() }))
}

fn compile_log(state: &Value, arguments: &Value) -> Result<Value, String> {
    let path = require_path(arguments)?;
    let entry = compile_entry(state, path).ok_or_else(|| format!("没有该 TeX 文件的编译状态：{path}"))?;
    let log = entry.get("log").and_then(Value::as_str).unwrap_or_default();
    let lines: Vec<&str> = log.lines().collect();
    let total = lines.len();
    let tail = arguments.get("tail_lines").and_then(Value::as_u64).map(|value| value as usize);
    let offset = arguments.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = arguments.get("limit").and_then(Value::as_u64).unwrap_or(500).clamp(1, 2000) as usize;
    let start = tail.map(|value| total.saturating_sub(value)).unwrap_or(offset);
    let text = lines.iter().skip(start).take(limit).copied().collect::<Vec<_>>().join("\n");
    Ok(json!({ "path": path, "totalLines": total, "offset": start, "limit": limit, "log": text }))
}

// 从任务/动作请求中提取字段的辅助函数，保持 MCP handler 只做协议转换。
#[allow(dead_code)]
fn string_arg(arguments: &Value, name: &str) -> Option<String> {
    arguments.get(name).and_then(Value::as_str).map(str::to_string)
}

#[allow(dead_code)]
fn bool_arg(arguments: &Value, name: &str) -> Option<bool> {
    arguments.get(name).and_then(Value::as_bool)
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct UnusedProbe { value: Option<String> }

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(tag: &str) -> std::path::PathBuf {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/rust-mcp-tests")
            .join(format!("{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn workspace_contains_rejects_escape_and_allows_new_nested_paths() {
        let root = temp_workspace("confine");
        let state = json!({ "workspaceRoot": root.to_string_lossy() });
        assert!(workspace_contains(&state, "a.txt"));
        assert!(workspace_contains(&state, "new-dir/new-file.md"));
        assert!(!workspace_contains(&state, "../outside.txt"));
        assert!(!workspace_contains(&state, "..\\..\\outside.txt"));
        let outside = root.parent().unwrap().join("elsewhere.txt");
        assert!(!workspace_contains(&state, &outside.to_string_lossy()));
        // 没有工作区时一律拒绝，不能因为缺少根目录而放行。
        assert!(!workspace_contains(&json!({}), "a.txt"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn workspace_write_actions_cannot_touch_paths_outside_workspace() {
        let root = temp_workspace("actions");
        let inside = root.join("doc.md");
        let outside = root.parent().unwrap().join("secret.txt");
        let state = json!({
            "workspaceRoot": root.to_string_lossy(),
            "activePath": inside.to_string_lossy(),
        });
        assert!(constrain_action_paths(&state, "create_file", &json!({ "path": "ok.txt" })).is_ok());
        assert!(constrain_action_paths(&state, "rename_file", &json!({ "from": "a.txt", "to": "b.txt" })).is_ok());
        assert!(constrain_action_paths(&state, "save_document", &json!({})).is_ok());
        assert!(constrain_action_paths(&state, "save_document", &json!({ "path": outside.to_string_lossy() })).is_err());
        assert!(constrain_action_paths(&state, "delete_file", &json!({ "path": outside.to_string_lossy() })).is_err());
        assert!(constrain_action_paths(&state, "rename_file", &json!({ "from": "a.txt", "to": outside.to_string_lossy() })).is_err());
        assert!(constrain_action_paths(&state, "export_tex_artifacts", &json!({ "path": "main.tex", "output_dir": outside.to_string_lossy() })).is_err());
        let outside_active = json!({ "workspaceRoot": root.to_string_lossy(), "activePath": outside.to_string_lossy() });
        assert!(constrain_action_paths(&outside_active, "save_document", &json!({})).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn outline_returns_active_document_or_empty_instead_of_every_document() {
        let state = json!({
            "outline": { "activePath": "D:\\ws\\a.md", "byPath": {
                "D:\\ws\\a.md": [{ "level": 1, "text": "A", "line": 1 }],
                "D:\\ws\\b.md": [{ "level": 1, "text": "B", "line": 1 }],
            } }
        });
        assert_eq!(filter_outline(&state, &json!({})), json!([{ "level": 1, "text": "A", "line": 1 }]));
        assert_eq!(filter_outline(&state, &json!({ "path": "D:\\ws\\b.md" })), json!([{ "level": 1, "text": "B", "line": 1 }]));
        assert_eq!(filter_outline(&state, &json!({ "path": "D:\\ws\\missing.md" })), json!([]));
        assert_eq!(filter_outline(&json!({}), &json!({})), Value::Null);
    }

    fn structured_state() -> Value {
        let active_document = json!({
            "id": "a", "title": "a.md", "path": "D:\\ws\\a.md", "kind": "markdown", "active": true,
            "dirty": true, "saveState": "pending", "readOnly": false, "readOnlyReason": null,
            "mode": "edit", "encoding": "utf-8",
            "cursor": { "line": 2, "column": 3, "offset": 5 },
            "selection": { "from": 0, "to": 3, "length": 3, "startLine": 1, "startColumn": 1, "endLine": 1, "endColumn": 4, "active": "source" },
            "preview": { "text": "first 200 chars only", "truncated": true, "totalChars": 9999 },
            "state": { "kind": "markdown" }
        });
        json!({
            "schemaVersion": 1, "revision": 7, "updatedAt": 123,
            "permissionMode": "workspace-write", "dangerConfirm": "workspace",
            "workspace": { "root": "D:\\ws" },
            "documents": { "count": 2, "items": [
                active_document.clone(),
                {
                    "id": "b", "title": "b.tex", "path": "D:\\ws\\b.tex", "kind": "tex", "active": false,
                    "dirty": false, "saveState": "saved", "readOnly": false, "mode": "edit", "encoding": "utf-8",
                    "preview": { "text": "SECOND-DOCUMENT-PREVIEW", "truncated": false, "totalChars": 24 },
                    "state": { "kind": "tex", "status": "success" }
                }
            ] },
            "active": active_document,
            "ui": { "sidebarVisible": true, "sidebarTab": "files", "view": "edit", "viewMode": "edit", "sourceVisible": true,
                    "activeKind": "markdown", "aiPanelOpen": false, "compileRunning": false, "theme": "light", "dialogs": ["settings-dialog"] },
            "panels": { "files": true, "outline": false, "images": false, "ai": false, "tex_problems": false, "tex_log": false },
            "jobs": { "tex": { "running": false, "count": 1, "active": [], "files": [{
                "path": "D:\\ws\\b.tex", "engine": "xelatex", "success": true,
                "problems": [{ "severity": "warning", "file": "b.tex", "line": 2, "message": "W" }, { "severity": "error", "file": "b.tex", "line": 3, "message": "E" }],
                "log": "LOG-CONTENT", "lastCompiledAt": 99, "outputDir": "D:\\ws\\out", "running": false
            }] } },
            "ai": { "enabled": true, "open": false, "state": "ready", "stateLabel": "就绪", "model": null, "permission": "workspace-write", "running": false },
            "settings": { "theme": "light", "ai_model": "v4.1-flash" },
            "capabilities": { "markdown": { "title": "Markdown" } },
            "outline": { "activePath": "D:\\ws\\a.md", "byPath": { "D:\\ws\\a.md": [{ "level": 1, "text": "OUTLINE-HEADING", "line": 1 }] } },
            "images": [{ "document": "D:\\ws\\b.tex", "index": 1, "name": "IMAGE-ENTRY" }],
            "lastAction": { "ok": true, "action": "save_document", "target": "D:\\ws\\a.md", "beforeRevision": 6, "afterRevision": 7, "effect": "已保存文档", "at": 123 }
        })
    }

    #[test]
    fn app_state_summary_is_compact_and_does_not_dump_raw_state() {
        let state = structured_state();
        let view = app_state_view(&state, &json!({})).unwrap();
        assert_eq!(view["schemaVersion"], 1);
        assert_eq!(view["revision"], 7);
        assert_eq!(view["updatedAt"], 123);
        let text = view.to_string();
        // 默认摘要不含编译日志、大纲正文、图片清单、其他文档预览、设置与能力表。
        assert!(!text.contains("LOG-CONTENT"), "摘要泄露了编译日志");
        assert!(!text.contains("OUTLINE-HEADING"), "摘要泄露了大纲内容");
        assert!(!text.contains("IMAGE-ENTRY"), "摘要泄露了图片清单");
        assert!(!text.contains("SECOND-DOCUMENT-PREVIEW"), "摘要泄露了非激活文档预览");
        assert!(view.get("settings").is_none());
        assert!(view.get("capabilities").is_none());
        assert!(view.get("outline").is_none());
        assert!(view.get("images").is_none());
        // 激活文档详情仍完整（光标/选区/受限预览/类型状态）。
        assert_eq!(view["active"]["cursor"]["line"], 2);
        assert_eq!(view["active"]["selection"]["to"], 3);
        assert_eq!(view["active"]["preview"]["text"], "first 200 chars only");
        assert_eq!(view["active"]["preview"]["truncated"], true);
        assert_eq!(view["active"]["state"]["kind"], "markdown");
        // 文档列表紧凑：不含 preview/selection/state 大字段之外的全文。
        assert!(view["documents"]["items"][0].get("preview").is_none());
        assert!(view["documents"]["items"][0].get("selection").is_none());
        assert_eq!(view["documents"]["items"][0]["encoding"], "utf-8");
        // jobs 摘要只给计数与状态，不给 log/problems 数组。
        let tex = &view["jobs"]["tex"];
        assert_eq!(tex["running"], false);
        assert_eq!(tex["files"][0]["errorCount"], 1);
        assert_eq!(tex["files"][0]["warningCount"], 1);
        assert_eq!(tex["files"][0]["logChars"], "LOG-CONTENT".chars().count());
        assert!(tex["files"][0].get("log").is_none());
        assert!(tex["files"][0].get("problems").is_none());
        assert_eq!(view["ui"]["sidebarTab"], "files");
        assert_eq!(view["ui"]["dialogs"][0], "settings-dialog");
        assert_eq!(view["ai"]["stateLabel"], "就绪");
        assert_eq!(view["permissions"]["mode"], "workspace-write");
        assert_eq!(view["lastAction"]["action"], "save_document");
    }

    #[test]
    fn app_state_sections_and_full_detail_are_filtered() {
        let state = structured_state();
        let selected = app_state_view(&state, &json!({ "sections": ["ui", "jobs"], "detail": "full" })).unwrap();
        assert!(selected.get("ui").is_some());
        assert!(selected.get("jobs").is_some());
        assert!(selected.get("documents").is_none());
        assert!(selected.get("active").is_none());
        assert!(selected.get("settings").is_none());
        assert_eq!(selected["jobs"]["tex"]["files"][0]["log"], "LOG-CONTENT");
        assert_eq!(selected["revision"], 7);

        let full = app_state_view(&state, &json!({ "detail": "full" })).unwrap();
        assert!(full.get("settings").is_some());
        assert!(full.get("capabilities").is_some());
        assert!(full.get("outline").is_some());
        assert!(full.get("images").is_some());
        assert_eq!(full["documents"]["items"].as_array().unwrap().len(), 2);
        assert_eq!(full["documents"]["items"][1]["preview"]["text"], "SECOND-DOCUMENT-PREVIEW");
        assert_eq!(full["jobs"]["tex"]["files"][0]["problems"].as_array().unwrap().len(), 2);
        assert!(full.get("hint").is_none());

        let meta_only = app_state_view(&state, &json!({ "sections": [] })).unwrap();
        assert!(meta_only.get("ui").is_none());
        assert_eq!(meta_only["revision"], 7);

        assert!(app_state_view(&state, &json!({ "sections": ["nope"] })).is_err());
        assert!(app_state_view(&state, &json!({ "sections": "ui" })).is_err());
        assert!(app_state_view(&state, &json!({ "detail": "everything" })).is_err());
    }

    #[test]
    fn sensitive_fields_are_redacted_and_disk_json_is_size_limited_and_atomic() {
        let mut state = structured_state();
        state["token"] = json!("LEAK-TOKEN");
        state["settings"]["api_key"] = json!("LEAK-API-KEY");
        state["ai"]["authorization"] = json!("Bearer LEAK-AUTH");
        state["ai"]["nested"] = json!({ "refresh_token": "LEAK-REFRESH", "safe": "kept" });
        state["ai"]["apiKey"] = json!("LEAK-CAMEL");
        state["jobs"]["tex"]["files"][0]["log"] = json!("x".repeat(200_000));
        state["jobs"]["tex"]["files"][0]["problems"] = Value::Array((0..500).map(|index| json!({ "severity": "warning", "message": format!("problem-{index}") })).collect());
        state["bulk"] = Value::Array((0..3000).map(|index| json!(format!("{index}-{}", "y".repeat(500)))).collect());

        let clean = sanitize_state(&state);
        let clean_text = clean.to_string();
        for secret in ["LEAK-TOKEN", "LEAK-API-KEY", "LEAK-AUTH", "LEAK-REFRESH", "LEAK-CAMEL"] {
            assert!(!clean_text.contains(secret), "脱敏后仍包含 {secret}");
        }
        assert_eq!(clean["ai"]["nested"]["safe"], "kept");

        let disk = runtime_state_for_disk(&state);
        let bytes = serde_json::to_vec(&disk).unwrap();
        assert!(bytes.len() <= MAX_RUNTIME_STATE_BYTES, "落盘 JSON 超过上限：{}", bytes.len());
        let disk_text = String::from_utf8_lossy(&bytes);
        assert!(!disk_text.contains("LEAK-"));
        let parsed: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["revision"], 7);
        assert_eq!(parsed["schemaVersion"], 1);
        assert!(disk["jobs"]["tex"]["files"][0]["log"].as_str().is_some_and(|log| log.chars().count() <= 4097));

        let root = temp_workspace("runtime-state");
        let path = root.join(RUNTIME_STATE_FILE);
        write_runtime_state_file(&path, &disk).unwrap();
        let first: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(first["revision"], 7);
        let mut next = disk.clone();
        next["revision"] = json!(8);
        write_runtime_state_file(&path, &next).unwrap();
        let second: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(second["revision"], 8);
        // 原子替换不留下 .pending 临时文件。
        let leftovers: Vec<_> = std::fs::read_dir(&root).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).filter(|name| name.ends_with(".pending")).collect();
        assert!(leftovers.is_empty(), "残留临时文件：{leftovers:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn action_receipts_are_structured_for_new_and_legacy_frontends() {
        let structured = normalize_action_receipt(
            "save_document",
            &json!({ "path": "a.md" }),
            json!({ "ok": true, "action": "save_document", "target": "a.md", "beforeRevision": 7, "afterRevision": 8,
                    "effect": "已保存文档", "result": { "saved": "a.md" }, "at": 11 }),
            7, 8,
        );
        assert_eq!(structured["ok"], true);
        assert_eq!(structured["action"], "save_document");
        assert_eq!(structured["target"], "a.md");
        assert_eq!(structured["beforeRevision"], 7);
        assert_eq!(structured["afterRevision"], 8);
        assert_eq!(structured["effect"], "已保存文档");
        assert_eq!(structured["result"]["saved"], "a.md");

        let legacy = normalize_action_receipt("save_document", &json!({ "path": "a.md" }), json!({ "saved": "a.md" }), 7, 9);
        assert_eq!(legacy["ok"], true);
        assert_eq!(legacy["action"], "save_document");
        assert_eq!(legacy["target"], "a.md");
        assert_eq!(legacy["beforeRevision"], 7);
        assert_eq!(legacy["afterRevision"], 9);
        assert_eq!(legacy["result"]["saved"], "a.md");
        assert!(legacy["effect"].as_str().is_some_and(|effect| !effect.is_empty()));
        assert!(legacy["at"].as_u64().is_some());

        // 新前端回执若 afterRevision 仍为 null（发布失败/尚未写入），由 Rust 以最新状态 revision 补齐。
        let missing = normalize_action_receipt(
            "open_document", &json!({ "path": "b.md" }),
            json!({ "ok": true, "action": "open_document", "target": "b.md", "beforeRevision": 7, "afterRevision": null, "effect": "已打开文档", "at": 1 }),
            7, 10,
        );
        assert_eq!(missing["afterRevision"], 10);

        let compile = normalize_action_receipt(
            "compile_tex", &json!({ "path": "b.tex" }),
            json!({ "ok": true, "action": "compile_tex", "target": "b.tex", "beforeRevision": 7, "afterRevision": 8,
                    "effect": "TeX 编译已开始", "jobId": "tex-1", "running": true, "at": 2 }),
            7, 8,
        );
        assert_eq!(compile["jobId"], "tex-1");
        assert_eq!(compile["running"], true);
    }

    #[test]
    fn bearer_token_uses_full_length_random_hex() {
        let first = random_token().unwrap();
        let second = random_token().unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(second.len(), 64);
        assert!(first.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
        assert_ne!(first, second);
        let mut seen = std::collections::HashSet::new();
        for _ in 0..32 { assert!(seen.insert(random_token().unwrap()), "token 出现重复"); }
        // 旧实现是时间+进程号固定拼接；新 token 不应再包含该固定尾部。
        assert!(!first.contains("9e3779b97f4a7c15"));
    }

    #[test]
    fn legacy_tools_read_structured_state_and_still_accept_old_state() {
        let state = structured_state();
        let docs = legacy_documents(&state);
        assert_eq!(docs[0]["title"], "a.md");
        assert_eq!(docs[0]["active"], true);
        assert_eq!(docs[1]["kind"], "tex");
        assert!(docs[0].get("preview").is_none());
        assert!(docs[0].get("encoding").is_none());

        let compile = compile_state(&state, &json!({}));
        assert_eq!(compile["running"], false);
        assert_eq!(compile["files"][0]["path"], "D:\\ws\\b.tex");
        assert!(compile["files"][0].get("log").is_none());
        assert_eq!(compile["files"][0]["problems"].as_array().unwrap().len(), 2);

        let problems = compile_problems(&state, &json!({ "path": "D:\\ws\\b.tex", "limit": 1 })).unwrap();
        assert_eq!(problems["total"], 2);
        assert_eq!(problems["problems"].as_array().unwrap().len(), 1);
        let log = compile_log(&state, &json!({ "path": "D:\\ws\\b.tex" })).unwrap();
        assert_eq!(log["log"], "LOG-CONTENT");

        let single = compile_state(&state, &json!({ "path": "D:\\ws\\b.tex" }));
        assert_eq!(single["engine"], "xelatex");
        assert_eq!(compile_state(&state, &json!({ "path": "missing.tex" })), Value::Null);

        // 第三轮之前的旧状态形状仍然可读。
        let legacy_state = json!({ "tex": { "files": [{ "path": "old.tex", "log": "old-log", "problems": [] }] } });
        let old = compile_state(&legacy_state, &json!({}));
        assert_eq!(old["files"][0]["path"], "old.tex");
        assert!(old["files"][0].get("log").is_none());
        assert_eq!(legacy_documents(&json!({ "documents": [{ "id": "x", "title": "x.md" }] }))[0]["id"], "x");
        assert_eq!(permission_mode(&state), "workspace-write");
        assert_eq!(permission_mode(&json!({ "permissionMode": "read-only" })), "read-only");
        assert_eq!(active_path(&state), Some("D:\\ws\\a.md"));
    }

    #[test]
    fn workspace_write_path_checks_work_with_structured_state() {
        let root = temp_workspace("structured-paths");
        let inside = root.join("doc.md");
        let outside = root.parent().unwrap().join("outside-secret.txt");
        let state = json!({
            "workspace": { "root": root.to_string_lossy() },
            "active": { "path": inside.to_string_lossy() },
            "activePath": null,
        });
        assert!(workspace_contains(&state, "a.txt"));
        assert!(!workspace_contains(&state, &outside.to_string_lossy()));
        assert!(constrain_action_paths(&state, "save_document", &json!({})).is_ok());
        assert!(constrain_action_paths(&state, "create_file", &json!({ "path": "new/file.md" })).is_ok());
        assert!(constrain_action_paths(&state, "save_document", &json!({ "path": outside.to_string_lossy() })).is_err());
        assert!(constrain_action_paths(&state, "rename_file", &json!({ "from": "a.txt", "to": outside.to_string_lossy() })).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
