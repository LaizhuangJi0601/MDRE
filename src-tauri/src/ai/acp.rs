// v0.3.2 AI 接入：ACP v1（stdio）客户端与 dsh --profile acp 进程管理。
// 前端通过 ai_acp_start / ai_acp_send / ai_acp_stop / ai_acp_status 驱动一个常驻 dsh 子进程：
// stdout 按行回传 ai://acp-message（每行原始 JSON-RPC），stderr 回传 ai://acp-stderr，
// 状态变化回传 ai://acp-state。同一时刻只允许一个 ACP 进程，stop 时结束整棵进程树。
#![allow(dead_code)] // 命令由 main.rs 统一注册；注册前保持未使用不产生告警。
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::{
    collections::VecDeque,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, ChildStderr, Command, Stdio},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tauri::Emitter;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
// stderr 只保留最近 1000 行，避免长会话无限占用内存。
const MAX_STDERR_LINES: usize = 1000;
// 单行（含无换行的残留）上限；超过视为坏数据丢弃，避免恶意/异常输出撑爆内存。
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;
// taskkill 之后等待进程树退出的时间；超时再补一刀 child.kill。
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

pub const EVENT_MESSAGE: &str = "ai://acp-message";
pub const EVENT_STATE: &str = "ai://acp-state";
pub const EVENT_STDERR: &str = "ai://acp-stderr";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AcpPhase {
    #[default]
    Stopped,
    Starting,
    Running,
    Error,
}

// 契约字段：state 'stopped'|'starting'|'running'|'error'、pid、detail。
// AcpPhase 用 serde 小写序列化，前端直接收到状态字符串。
#[derive(Clone, Debug, Serialize, Default)]
pub struct AcpStatus {
    pub state: AcpPhase,
    pub pid: Option<u32>,
    pub detail: Option<String>,
}

impl AcpStatus {
    fn describe(state: AcpPhase, pid: Option<u32>, detail: impl Into<String>) -> Self {
        Self { state, pid, detail: Some(detail.into()) }
    }
}

// 只保留构造进程所需的句柄；stdin/child 分离存放，stop 时先关 stdin 再结束进程树。
#[derive(Default)]
struct AcpInner {
    status: AcpStatus,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    child: Option<Child>,
    stderr: VecDeque<String>,
    // 每次启动/停止递增；旧读线程据此放弃写状态，避免「旧进程退出」覆盖新进程状态。
    generation: u64,
}

// main.rs 通过 .manage(ai::acp::AcpState::default()) 注册；未注册时命令会拿不到 State。
// 用 Arc 便于读线程共享，commands 只克隆内层 Arc，不克隆 AcpState 本身。
#[derive(Default)]
pub struct AcpState {
    inner: Arc<Mutex<AcpInner>>,
    lifecycle: Arc<Mutex<()>>,
}

// 应用退出时兜底清理：读线程可能还持有 inner 的 Arc，所以清理放在顶层 AcpState::drop。
impl Drop for AcpState {
    fn drop(&mut self) {
        let mut inner = lock(&self.inner);
        inner.generation = inner.generation.wrapping_add(1);
        inner.stdin.take();
        if let Some(mut child) = inner.child.take() {
            let pid = child.id();
            kill_process_tree(pid);
            if wait_for_exit(&mut child, STOP_TIMEOUT).is_none() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        inner.status = AcpStatus::describe(AcpPhase::Stopped, None, "应用退出，已结束 ACP 进程");
    }
}

fn lock(inner: &Arc<Mutex<AcpInner>>) -> MutexGuard<'_, AcpInner> {
    // 读线程或命令线程 panic 后会中毒，但状态数据仍然可用，继续取回内部值。
    inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lifecycle(state: &AcpState) -> MutexGuard<'_, ()> {
    state.lifecycle.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// 拆下行分帧，供单元测试与 dsh 诊断复用。
#[derive(Default)]
pub(crate) struct LineBuffer {
    pending: Vec<u8>,
}

impl LineBuffer {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    // 只按字节找 \n，最后整体做 UTF-8 解码：多字节字符被拆到两个 chunk 时也不会乱码。
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(chunk);
        let mut lines = Vec::new();
        let mut start = 0usize;
        for index in 0..self.pending.len() {
            if self.pending[index] == b'\n' {
                let mut end = index;
                if end > start && self.pending[end - 1] == b'\r' {
                    end -= 1;
                }
                lines.push(String::from_utf8_lossy(&self.pending[start..end]).into_owned());
                start = index + 1;
            }
        }
        if start > 0 {
            self.pending.drain(..start);
        }
        if self.pending.len() > MAX_LINE_BYTES {
            self.pending.clear();
        }
        lines
    }

    // 进程退出时最后一行可能没有 \n；按 UTF-8 宽松解码后返回。
    pub(crate) fn take_remainder(&mut self) -> Option<String> {
        if self.pending.is_empty() {
            return None;
        }
        let mut bytes = std::mem::take(&mut self.pending);
        if bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }
}

// 前端传入一行 JSON（不含换行）；这里统一追加一个 \n，并拒绝空行/多行输入。
pub(crate) fn frame_line(line: &str) -> Result<Vec<u8>, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err("ACP 输入为空".into());
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("ACP 输入只允许单行 JSON".into());
    }
    if trimmed.len() > MAX_LINE_BYTES {
        return Err("ACP 输入超过 8 MB 上限".into());
    }
    let mut bytes = trimmed.as_bytes().to_vec();
    bytes.push(b'\n');
    Ok(bytes)
}

// Windows 下 .cmd/.bat 不能直接 CreateProcess，统一经 cmd.exe；raw_arg 原样传递，
// 避免 Rust 对参数二次转义破坏 cmd /S /C 的引号语义。路径本身按 Windows 规则不能含双引号。
pub(crate) fn acp_cmd_arguments(dsh_path: &str) -> String {
    format!("/D /S /C \"\"{dsh_path}\" --profile acp\"")
}

fn version_cmd_arguments(dsh_path: &str) -> String {
    format!("/D /S /C \"\"{dsh_path}\" --version\"")
}

// 供 dsh.rs 的 ACP initialize 校验复用：stdio 全部设为管道，隐藏控制台窗口。
pub(crate) fn acp_command(dsh_path: &str) -> Command {
    let mut command = Command::new("cmd.exe");
    command.raw_arg(acp_cmd_arguments(dsh_path));
    command.creation_flags(CREATE_NO_WINDOW);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

pub(crate) fn version_command(dsh_path: &str) -> Command {
    let mut command = Command::new("cmd.exe");
    command.raw_arg(version_cmd_arguments(dsh_path));
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

// 结束后代与自身：只 kill cmd.exe 会留下真正的 dsh 子进程，所以统一用 taskkill /T /F。
pub(crate) fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    let mut command = Command::new("taskkill.exe");
    command.arg("/PID").arg(pid.to_string()).arg("/T").arg("/F");
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    command.creation_flags(CREATE_NO_WINDOW);
    if let Ok(mut child) = command.spawn() {
        if wait_for_exit(&mut child, Duration::from_secs(3)).is_none() {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

pub(crate) fn wait_for_exit(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {}
            Err(_) => return None,
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn validate_dsh_path(value: &str) -> Result<PathBuf, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("未选择 dsh 可执行文件".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("dsh 路径必须是绝对路径：{trimmed}"));
    }
    if !path.is_file() {
        return Err(format!("找不到 dsh 可执行文件：{trimmed}"));
    }
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "cmd" | "bat" | "exe") {
        return Err(format!("dsh 必须是 .cmd/.bat/.exe 文件：{trimmed}"));
    }
    Ok(path)
}

fn validate_workspace(value: &str) -> Result<PathBuf, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("未指定 ACP 工作区目录".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("ACP 工作区必须是绝对路径：{trimmed}"));
    }
    if !path.is_dir() {
        return Err(format!("ACP 工作区目录不存在：{trimmed}"));
    }
    Ok(path)
}

fn emit_status(app: &tauri::AppHandle, status: &AcpStatus) {
    let _ = app.emit_to("main", EVENT_STATE, status);
}

fn emit_message(app: &tauri::AppHandle, line: &str) {
    let _ = app.emit_to("main", EVENT_MESSAGE, serde_json::json!({ "json": line }));
}

fn emit_stderr(app: &tauri::AppHandle, line: &str) {
    let _ = app.emit_to("main", EVENT_STDERR, serde_json::json!({ "line": line }));
}

fn push_stderr(inner: &Arc<Mutex<AcpInner>>, line: &str) {
    let mut guard = lock(inner);
    if guard.stderr.len() >= MAX_STDERR_LINES {
        guard.stderr.pop_front();
    }
    guard.stderr.push_back(line.to_string());
}

fn fail(app: &tauri::AppHandle, inner: &Arc<Mutex<AcpInner>>, detail: String) -> AcpStatus {
    let status = AcpStatus::describe(AcpPhase::Error, None, detail);
    {
        let mut guard = lock(inner);
        guard.status = status.clone();
    }
    emit_status(app, &status);
    status
}

// 取走当前进程（如果有）并让旧读线程失效；调用方在锁外负责 reap。
fn detach_process(guard: &mut AcpInner) -> Option<Child> {
    guard.generation = guard.generation.wrapping_add(1);
    guard.stdin.take();
    guard.stderr.clear();
    guard.child.take()
}

fn reap(mut child: Child) {
    let pid = child.id();
    kill_process_tree(pid);
    if wait_for_exit(&mut child, STOP_TIMEOUT).is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn stop_impl(inner: &Arc<Mutex<AcpInner>>) -> AcpStatus {
    let detached = {
        let mut guard = lock(inner);
        let child = detach_process(&mut guard);
        let status = AcpStatus::describe(AcpPhase::Stopped, None, "已停止");
        guard.status = status.clone();
        (child, status)
    };
    if let Some(child) = detached.0 {
        reap(child);
    }
    detached.1
}

fn spawn_stdout_reader(app: tauri::AppHandle, inner: Arc<Mutex<AcpInner>>, generation: u64, stdout: ChildStdout) {
    let _ = std::thread::Builder::new().name("acp-stdout".into()).spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        let mut buffer = LineBuffer::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(size) => {
                    for line in buffer.push(&chunk[..size]) {
                        emit_message(&app, &line);
                    }
                }
                Err(_) => break,
            }
        }
        if let Some(line) = buffer.take_remainder() {
            emit_message(&app, &line);
        }
        finish_stdout(&app, &inner, generation);
    });
}

fn spawn_stderr_reader(app: tauri::AppHandle, inner: Arc<Mutex<AcpInner>>, generation: u64, stderr: ChildStderr) {
    let _ = std::thread::Builder::new().name("acp-stderr".into()).spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut buffer = LineBuffer::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(size) => {
                    for line in buffer.push(&chunk[..size]) {
                        if lock(&inner).generation != generation {
                            return;
                        }
                        push_stderr(&inner, &line);
                        emit_stderr(&app, &line);
                    }
                }
                Err(_) => break,
            }
        }
        if let Some(line) = buffer.take_remainder() {
            if lock(&inner).generation == generation {
                push_stderr(&inner, &line);
                emit_stderr(&app, &line);
            }
        }
    });
}

enum ExitOutcome {
    Code(i32),
    Unknown,
    StillRunning,
}

// stdout 读到 EOF 说明 dsh 子进程（几乎）已退出：这里负责回收句柄并把状态改成 stopped/error。
// 旧进程（generation 不匹配）直接返回，避免覆盖新进程状态。
fn finish_stdout(app: &tauri::AppHandle, inner: &Arc<Mutex<AcpInner>>, generation: u64) {
    let mut outcome = ExitOutcome::StillRunning;
    for _ in 0..60 {
        let mut guard = lock(inner);
        if guard.generation != generation {
            return;
        }
        let Some(child) = guard.child.as_mut() else {
            return;
        };
        match child.try_wait() {
            Ok(Some(status)) => {
                outcome = ExitOutcome::Code(status.code().unwrap_or(-1));
                guard.child = None;
                break;
            }
            Ok(None) => {}
            Err(_) => {
                outcome = ExitOutcome::Unknown;
                break;
            }
        }
        drop(guard);
        std::thread::sleep(Duration::from_millis(50));
    }

    let status = match outcome {
        ExitOutcome::Code(0) => AcpStatus::describe(AcpPhase::Stopped, None, "ACP 进程已退出"),
        ExitOutcome::Code(code) => AcpStatus::describe(AcpPhase::Error, None, format!("ACP 进程异常退出（退出码 {code}）")),
        ExitOutcome::Unknown => AcpStatus::describe(AcpPhase::Error, None, "ACP 进程退出状态不可读，已清理进程树"),
        ExitOutcome::StillRunning => AcpStatus::describe(AcpPhase::Error, None, "ACP 输出已关闭但进程仍在运行，已清理进程树"),
    };

    // 锁外做可能阻塞的清理，避免前端 status/send 被阻塞。
    {
        let mut guard = lock(inner);
        if guard.generation != generation {
            return;
        }
        guard.stdin.take();
        let pid = guard.status.pid;
        let leftover = guard.child.take();
        drop(guard);
        if !matches!(outcome, ExitOutcome::Code(_)) {
            if let Some(mut child) = leftover {
                let pid = child.id();
                kill_process_tree(pid);
                if wait_for_exit(&mut child, STOP_TIMEOUT).is_none() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            } else if let Some(pid) = pid {
                kill_process_tree(pid);
            }
        }
    }

    let mut guard = lock(inner);
    if guard.generation != generation {
        return;
    }
    guard.status = status.clone();
    drop(guard);
    emit_status(app, &status);
}

fn start_impl(
    app: &tauri::AppHandle,
    state: &AcpState,
    dsh_path: &str,
    workspace: &str,
    permission_mode: Option<&str>,
) -> AcpStatus {
    // 生命周期锁：start/stop 串行，避免并发 start 留下两个进程。
    let _guard = lifecycle(state);
    let inner = state.inner.clone();

    // 契约要求 start 前先停旧进程；先停再校验，保证失败时不会留下「旧进程仍在跑、状态却是 error」。
    let previous = {
        let mut guard = lock(&inner);
        detach_process(&mut guard)
    };
    if let Some(child) = previous {
        reap(child);
    }

    let dsh = match validate_dsh_path(dsh_path) {
        Ok(path) => path,
        Err(error) => return fail(app, &inner, error),
    };
    let workspace = match validate_workspace(workspace) {
        Ok(path) => path,
        Err(error) => return fail(app, &inner, error),
    };
    // 隔离由 Rust 侧强制保证：ACP 进程只能使用 MarkFlow 自己的 DSH_HOME 与 DSH_AGENTS_HOME，
    // 不接受前端传入的桌面端目录，也不回退到进程环境里的 DSH_HOME（否则会读写桌面端会话/记忆）。
    let dsh_home = match crate::ai::home::markflow_home(app, None) {
        Ok(path) => path,
        Err(error) => return fail(app, &inner, format!("无法准备 MarkFlow 的 dsh 数据目录：{error}")),
    };
    let dsh_agents_home = match crate::ai::home::markflow_agents_home(app) {
        Ok(path) => path,
        Err(error) => return fail(app, &inner, format!("无法准备 MarkFlow 的 dsh 记忆目录：{error}")),
    };

    {
        let mut guard = lock(&inner);
        guard.status = AcpStatus::describe(AcpPhase::Starting, None, "正在启动 ACP 进程");
    }
    emit_status(app, &AcpStatus::describe(AcpPhase::Starting, None, "正在启动 ACP 进程"));

    let mut command = acp_command(&dsh.to_string_lossy());
    apply_isolated_home_env(&mut command, &dsh_home, &dsh_agents_home);
    let permission_mode = permission_mode.map(str::trim).filter(|mode| !mode.is_empty()).unwrap_or("workspace-write");
    if !["read-only", "workspace-write", "danger-full-access"].contains(&permission_mode) {
        return fail(app, &inner, format!("无效的 AI 权限模式：{permission_mode}"));
    }
    command.env("DSH_PERMISSION_MODE", permission_mode);
    command.current_dir(&workspace);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return fail(app, &inner, format!("无法启动 ACP 进程：{error}")),
    };
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let generation = {
        let mut guard = lock(&inner);
        guard.generation = guard.generation.wrapping_add(1);
        guard.generation
    };
    let status = AcpStatus::describe(AcpPhase::Running, Some(pid), format!("ACP 进程运行中（PID {pid}）"));
    {
        let mut guard = lock(&inner);
        guard.stdin = stdin.map(|stdin| Arc::new(Mutex::new(stdin)));
        guard.child = Some(child);
        guard.stderr.clear();
        guard.status = status.clone();
    }
    if let Some(stdout) = stdout {
        spawn_stdout_reader(app.clone(), inner.clone(), generation, stdout);
    }
    if let Some(stderr) = stderr {
        spawn_stderr_reader(app.clone(), inner.clone(), generation, stderr);
    }
    emit_status(app, &status);
    status
}

// rc.3 起用户级记忆/技能从独立的 DSH_AGENTS_HOME 读取；两个根都必须指向 MarkFlow 自己的目录。
fn apply_isolated_home_env(command: &mut Command, dsh_home: &Path, dsh_agents_home: &Path) {
    command.env("DSH_HOME", dsh_home);
    command.env("DSH_AGENTS_HOME", dsh_agents_home);
}

// 启动 dsh --profile acp。重复调用会先结束旧进程树；参数无效时返回 error 状态并广播事件。
// 结束旧进程最多要等几秒，用 async 属性让它跑在 tauri 异步运行时线程上，不阻塞主线程。
#[tauri::command(async)]
pub fn ai_acp_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AcpState>,
    dsh_path: String,
    workspace: String,
    permission_mode: Option<String>,
) -> AcpStatus {
    start_impl(&app, &state, &dsh_path, &workspace, permission_mode.as_deref())
}

// 发送一行 JSON-RPC（不含换行）。写管道后立即 flush，避免 dsh 端迟迟收不到请求。
// 管道写满时可能短暂阻塞，因此放到异步运行时线程，不阻塞主线程。
#[tauri::command(async)]
pub fn ai_acp_send(app: tauri::AppHandle, state: tauri::State<'_, AcpState>, line: String) -> Result<(), String> {
    let payload = frame_line(&line)?;
    crate::ai::log_line(&app, "info", &format!("acp send bytes={} method={}", payload.len(), serde_json::from_str::<serde_json::Value>(&line).ok().and_then(|value| value.get("method").and_then(|m| m.as_str()).map(str::to_string)).unwrap_or_default()));
    // 只短暂持有进程状态锁来克隆 stdin；写入阻塞时不再占住 inner 锁，
    // 因此 stop/status 仍能拿到锁并结束卡住的 dsh，不会拖死整个窗口。
    let stdin = {
        let guard = lock(&state.inner);
        if guard.status.state != AcpPhase::Running {
            return Err(format!("ACP 进程未运行（{}）", phase_text(guard.status.state)));
        }
        guard.stdin.as_ref().cloned().ok_or("ACP 进程缺少标准输入管道")?
    };
    let mut pipe = stdin.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    pipe.write_all(&payload).map_err(|error| format!("写入 ACP 输入失败：{error}"))?;
    pipe.flush().map_err(|error| format!("刷新 ACP 输入失败：{error}"))?;
    Ok(())
}

// 结束整个进程树并等待回收；返回最终状态，前端可忽略返回值。同样避免阻塞主线程。
#[tauri::command(async)]
pub fn ai_acp_stop(app: tauri::AppHandle, state: tauri::State<'_, AcpState>) -> AcpStatus {
    let _guard = lifecycle(&state);
    crate::ai::log_line(&app, "warn", "acp stop requested");
    let status = stop_impl(&state.inner);
    crate::ai::log_line(&app, "info", &format!("acp stop done state={:?}", status.state));
    emit_status(&app, &status);
    status
}

#[tauri::command]
pub fn ai_acp_status(state: tauri::State<'_, AcpState>) -> AcpStatus {
    let guard = lock(&state.inner);
    guard.status.clone()
}

fn phase_text(phase: AcpPhase) -> &'static str {
    match phase {
        AcpPhase::Stopped => "stopped",
        AcpPhase::Starting => "starting",
        AcpPhase::Running => "running",
        AcpPhase::Error => "error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_line_keeps_single_line_and_appends_newline() {
        assert_eq!(frame_line("{\"jsonrpc\":\"2.0\"}").unwrap(), b"{\"jsonrpc\":\"2.0\"}\n");
        // 前端可能顺手带了空白/换行；统一裁掉后只补一个换行符。
        assert_eq!(frame_line("  {\"a\":1}\r\n").unwrap(), b"{\"a\":1}\n");
        assert_eq!(frame_line("中文 JSON").unwrap(), "中文 JSON\n".as_bytes());
    }

    #[test]
    fn frame_line_rejects_empty_and_multiline() {
        for line in ["", "   ", "\r\n", "{\"a\":1}\n{\"b\":2}", "a\rb"] {
            assert!(frame_line(line).is_err(), "{line:?} 应被拒绝");
        }
    }

    #[test]
    fn line_buffer_handles_utf8_split_across_chunks() {
        let mut buffer = LineBuffer::new();
        let text = "{\"text\":\"中文内容\"}\n";
        let split = text.find('中').unwrap() + 1; // 落在「中」的 3 字节中间
        assert!(buffer.push(&text.as_bytes()[..split]).is_empty());
        let lines = buffer.push(&text.as_bytes()[split..]);
        assert_eq!(lines, vec!["{\"text\":\"中文内容\"}".to_string()]);
    }

    #[test]
    fn line_buffer_handles_crlf_blank_lines_and_remainder() {
        let mut buffer = LineBuffer::new();
        assert_eq!(buffer.push(b"a\r\n\r\nb"), vec!["a".to_string(), String::new()]);
        assert_eq!(buffer.take_remainder(), Some("b".to_string()));
        assert_eq!(buffer.take_remainder(), None);
    }

    #[test]
    fn cmd_arguments_quote_paths_with_spaces() {
        let arguments = acp_cmd_arguments(r"C:\Program Files\DSH\dsh.cmd");
        assert_eq!(arguments, "/D /S /C \"\"C:\\Program Files\\DSH\\dsh.cmd\" --profile acp\"");
        assert!(arguments.contains("\"\"C:\\Program Files\\DSH\\dsh.cmd\" --profile acp\""));
        let version = version_cmd_arguments(r"D:\工具\DSH\dsh.cmd");
        assert!(version.contains(r#""D:\工具\DSH\dsh.cmd" --version"#));
    }

    #[test]
    fn status_serializes_to_contract_strings() {
        let stopped = serde_json::to_value(AcpStatus::default()).unwrap();
        assert_eq!(stopped["state"], "stopped");
        assert!(stopped["pid"].is_null());
        assert!(stopped["detail"].is_null());
        for (phase, expected) in [
            (AcpPhase::Starting, "starting"),
            (AcpPhase::Running, "running"),
            (AcpPhase::Error, "error"),
        ] {
            let value = serde_json::to_value(AcpStatus::describe(phase, Some(7), "x")).unwrap();
            assert_eq!(value["state"], expected);
            assert_eq!(value["pid"].as_u64(), Some(7));
            assert_eq!(value["detail"], "x");
        }
    }

    #[test]
    fn stderr_ring_buffer_keeps_newest_lines() {
        let inner = Arc::new(Mutex::new(AcpInner::default()));
        for index in 0..(MAX_STDERR_LINES + 5) {
            push_stderr(&inner, &format!("line-{index}"));
        }
        let guard = inner.lock().unwrap();
        assert_eq!(guard.stderr.len(), MAX_STDERR_LINES);
        assert_eq!(guard.stderr.front().map(String::as_str), Some("line-5"));
        assert_eq!(guard.stderr.back().map(String::as_str), Some("line-1004"));
    }

    #[test]
    fn paths_are_validated_before_launch() {
        // 不存在的绝对路径与相对路径都应给出可读错误，而不是尝试启动进程。
        assert!(validate_dsh_path("").is_err());
        assert!(validate_dsh_path("dsh.cmd").is_err());
        assert!(validate_dsh_path(r"D:\不存在\dsh.cmd").is_err());
        assert!(validate_workspace("relative").is_err());
    }

    #[test]
    fn acp_process_gets_isolated_dsh_and_agents_home() {
        let mut command = acp_command(r"D:\DSH\dsh.cmd");
        apply_isolated_home_env(&mut command, Path::new(r"D:\MF\dsh-home"), Path::new(r"D:\MF\dsh-agents-home"));
        let envs: Vec<(String, Option<String>)> = command
            .get_envs()
            .map(|(name, value)| (name.to_string_lossy().into_owned(), value.map(|item| item.to_string_lossy().into_owned())))
            .collect();
        assert!(envs.contains(&("DSH_HOME".into(), Some(r"D:\MF\dsh-home".into()))), "{envs:?}");
        assert!(envs.contains(&("DSH_AGENTS_HOME".into(), Some(r"D:\MF\dsh-agents-home".into()))), "{envs:?}");
    }
}
