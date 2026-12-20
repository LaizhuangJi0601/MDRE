// v0.3.2 AI 接入：dsh 安装位置 / 版本 / DSH_HOME / 凭据键 / 会话数诊断，并做一次 ACP v1 initialize 校验。
// 安全约束：凭据只统计「键是否存在」，绝不读取、打印或回传密钥值；日志与返回值里不出现密钥内容。
#![allow(dead_code)] // 命令由 main.rs 统一注册；注册前保持未使用不产生告警。
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::{
    collections::VecDeque,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows::core::PCWSTR;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ,
};

use crate::ai::acp::{acp_command, kill_process_tree, wait_for_exit, LineBuffer};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(20);
const SESSION_TIMEOUT: Duration = Duration::from_secs(15);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(3);
const DSH_INSTALL_RELATIVE: &str = r"resources\runtime\cli\bin\dsh.cmd";
const DEEPSEEK_KEY: &str = "DEEPSEEK_API_KEY";
const DEEPSEEK_BASE_URL: &str = "DEEPSEEK_BASE_URL";

#[derive(Clone, Debug, Serialize, Default)]
pub struct AiCredentials {
    pub env_key: bool,
    pub stored_key: bool,
    pub base_url: Option<String>,
    // 'env' | 'credentials.yaml' | 'env+credentials.yaml' | 'none'
    pub source: String,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct AiModelOption {
    pub group: String,
    pub group_name: String,
    pub value: String,
    pub name: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct AiSelectOption {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
}

// 契约字段全部保留；另外扩展 model_options / reasoning_options / current_model / current_reasoning，
// 让设置页可以直接渲染分组下拉框而不必再解析 ACP 原始 JSON。
#[derive(Clone, Debug, Serialize)]
pub struct AiDiagnostics {
    pub dsh_path: Option<String>,
    pub dsh_version: Option<String>,
    pub detected_by: String,
    pub dsh_home: Option<String>,
    pub dsh_home_source: String,
    pub desktop_install: Option<String>,
    pub acp_available: bool,
    pub acp_detail: String,
    pub protocol_version: Option<u64>,
    pub models: Vec<String>,
    pub model_options: Vec<AiModelOption>,
    pub reasoning_options: Vec<AiSelectOption>,
    pub current_model: Option<String>,
    pub current_reasoning: Option<String>,
    pub credentials: AiCredentials,
    pub sessions: Option<u64>,
    pub path_env: Option<String>,
    pub error: Option<String>,
    pub checked_at: String,
}

impl AiDiagnostics {
    fn blank() -> Self {
        Self {
            dsh_path: None,
            dsh_version: None,
            detected_by: "none".into(),
            dsh_home: None,
            dsh_home_source: "missing".into(),
            desktop_install: None,
            acp_available: false,
            acp_detail: "未检查".into(),
            protocol_version: None,
            models: Vec::new(),
            model_options: Vec::new(),
            reasoning_options: Vec::new(),
            current_model: None,
            current_reasoning: None,
            credentials: AiCredentials { source: "none".into(), ..AiCredentials::default() },
            sessions: None,
            path_env: None,
            error: None,
            checked_at: now_iso8601(),
        }
    }
}

// ai_probe_credentials 的返回；models 只在调用方额外传入 dsh_path 时才做一次 ACP 读取。
#[derive(Clone, Debug, Serialize, Default)]
pub struct AiProbeResult {
    pub env_key: bool,
    pub stored_key: bool,
    pub base_url: Option<String>,
    pub models: Vec<String>,
    pub sessions: Option<u64>,
    pub error: Option<String>,
}

#[derive(Default, Debug)]
struct ConfigSummary {
    models: Vec<String>,
    model_options: Vec<AiModelOption>,
    reasoning_options: Vec<AiSelectOption>,
    current_model: Option<String>,
    current_reasoning: Option<String>,
}

struct ProbeOutcome {
    available: bool,
    detail: String,
    protocol_version: Option<u64>,
    config: ConfigSummary,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HomeSource {
    Env,
    Default,
    Manual,
    Missing,
}

impl HomeSource {
    fn as_str(self) -> &'static str {
        match self {
            HomeSource::Env => "env",
            HomeSource::Default => "default",
            HomeSource::Manual => "manual",
            HomeSource::Missing => "missing",
        }
    }
}

#[derive(Debug)]
struct DetectedDsh {
    path: PathBuf,
    by: &'static str,
    path_dir: Option<PathBuf>,
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

// 统一裁剪到可读长度；换行替换成空格，避免污染单行展示。
fn truncate(text: &str, max: usize) -> String {
    let mut value = text.replace(['\r', '\n'], " ").trim().to_string();
    if value.chars().count() > max {
        value = value.chars().take(max).collect::<String>();
        value.push('…');
    }
    value
}

// ---------- 时间戳（不引入 chrono，手动把 Unix 秒转 UTC 日历时间） ----------

fn now_iso8601() -> String {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_secs()).unwrap_or(0);
    format_iso8601(seconds)
}

fn format_iso8601(seconds: u64) -> String {
    let days = (seconds / 86_400) as i64;
    let remainder = seconds % 86_400;
    let (hour, minute, second) = (remainder / 3600, (remainder % 3600) / 60, remainder % 60);
    // Howard Hinnant 的 civil_from_days 算法：把 1970-01-01 起的天数转成年月日。
    let shifted = days + 719_468;
    let era = if shifted >= 0 { shifted } else { shifted - 146_096 } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 { month_prime + 3 } else { month_prime - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

// ---------- 外部命令 ----------

struct Captured {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

fn read_all(mut pipe: impl Read) -> String {
    let mut bytes = Vec::new();
    let _ = pipe.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

// 所有外部进程：隐藏控制台、stdout/stderr 全接管、超时后结束进程树。
// 读线程分别读取 stdout/stderr，避免一侧写满管道导致另一侧 wait 卡死。
fn run_command(mut command: Command, timeout: Duration) -> Result<Captured, String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn().map_err(|error| format!("无法启动外部命令：{error}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (sender, receiver) = mpsc::channel::<Captured>();
    std::thread::spawn(move || {
        let stdout_thread = stdout.map(|pipe| std::thread::spawn(move || read_all(pipe)));
        let stderr_thread = stderr.map(|pipe| std::thread::spawn(move || read_all(pipe)));
        let code = child.wait().ok().and_then(|status| status.code());
        let stdout = stdout_thread.and_then(|handle| handle.join().ok()).unwrap_or_default();
        let stderr = stderr_thread.and_then(|handle| handle.join().ok()).unwrap_or_default();
        let _ = sender.send(Captured { code, stdout, stderr });
    });
    match receiver.recv_timeout(timeout) {
        Ok(captured) => Ok(captured),
        Err(_) => {
            kill_process_tree(pid);
            // 等读线程收尾，确保没有僵尸进程；收尾数据不再使用。
            let _ = receiver.recv_timeout(Duration::from_secs(5));
            Err(format!("外部命令执行超时（{} 秒）", timeout.as_secs()))
        }
    }
}

fn run_program(program: &str, args: &[&str], timeout: Duration) -> Result<Captured, String> {
    let mut command = Command::new(program);
    command.args(args);
    run_command(command, timeout)
}

fn parse_version_output(stdout: &str) -> Option<String> {
    let line = stdout.lines().map(str::trim).find(|line| !line.is_empty())?;
    let candidate = line.strip_prefix("dsh ").unwrap_or(line).trim();
    if candidate.is_empty() || candidate.len() > 64 {
        return None;
    }
    if !candidate.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '+' | '_')) {
        return None;
    }
    if !candidate.chars().any(|character| character.is_ascii_digit()) {
        return None;
    }
    Some(candidate.to_string())
}

fn run_version(path: &Path) -> Result<String, String> {
    let command = crate::ai::acp::version_command(&path.to_string_lossy());
    let captured = run_command(command, VERSION_TIMEOUT)?;
    let version = parse_version_output(&captured.stdout).ok_or_else(|| {
        let hint = if captured.stderr.trim().is_empty() { String::new() } else { format!("：{}", truncate(&captured.stderr, 300)) };
        format!("dsh --version 没有输出可读的版本号{hint}")
    })?;
    match captured.code {
        Some(0) => Ok(version),
        Some(code) => Err(format!("dsh --version 退出码 {code}（输出 {version}）")),
        None => Err("dsh --version 被强制结束，未取得退出码".into()),
    }
}

// ---------- 注册表与安装目录探测 ----------

fn uninstall_subkeys(hive: HKEY) -> Vec<String> {
    const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    let mut keys = Vec::new();
    let subkey = wide(UNINSTALL);
    unsafe {
        let mut handle = HKEY::default();
        if RegOpenKeyExW(hive, PCWSTR(subkey.as_ptr()), None, KEY_READ, &mut handle).is_err() {
            return keys;
        }
        let mut index = 0u32;
        loop {
            let mut name = [0u16; 256];
            let mut length = name.len() as u32;
            let status = RegEnumKeyExW(handle, index, Some(windows::core::PWSTR(name.as_mut_ptr())), &mut length, None, None, None, None);
            if status.is_err() {
                break;
            }
            index += 1;
            let sub = String::from_utf16_lossy(&name[..length as usize]);
            keys.push(format!("{UNINSTALL}\\{sub}"));
        }
        let _ = RegCloseKey(handle);
    }
    keys
}

fn registry_string(hive: HKEY, subkey: &str, value: &str) -> Option<String> {
    let subkey = wide(subkey);
    let value = wide(value);
    let mut buffer = [0u16; 512];
    let mut bytes = (buffer.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            hive,
            PCWSTR(subkey.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_SZ,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    if status.is_err() || bytes == 0 {
        return None;
    }
    let characters = (bytes as usize / 2).min(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..characters]).trim_end_matches('\0').to_string())
}

// 卸载信息里 DisplayName 含 "DeepSeek Harness" 的安装目录；InstallLocation 缺失时退回 DisplayIcon 的父目录。
fn registry_install_roots() -> Vec<String> {
    let mut roots = Vec::new();
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for subkey in uninstall_subkeys(hive) {
            let display = registry_string(hive, &subkey, "DisplayName").unwrap_or_default();
            if !display.to_lowercase().contains("deepseek harness") {
                continue;
            }
            let location = registry_string(hive, &subkey, "InstallLocation").unwrap_or_default();
            let location = location.trim().trim_matches('"').trim();
            if !location.is_empty() {
                roots.push(location.to_string());
                continue;
            }
            if let Some(icon) = registry_string(hive, &subkey, "DisplayIcon") {
                if let Some(root) = install_root_from_display_icon(&icon) {
                    roots.push(root.to_string_lossy().into_owned());
                }
            }
        }
    }
    roots
}

fn install_root_from_display_icon(icon: &str) -> Option<PathBuf> {
    let trimmed = icon.trim().trim_matches('"');
    let path_text = trimmed.split(',').next().unwrap_or(trimmed).trim().trim_matches('"');
    if path_text.is_empty() {
        return None;
    }
    PathBuf::from(path_text).parent().map(Path::to_path_buf)
}

fn push_unique(roots: &mut Vec<PathBuf>, candidate: PathBuf) {
    if candidate.as_os_str().is_empty() {
        return;
    }
    if roots.iter().any(|item| item.to_string_lossy().eq_ignore_ascii_case(&candidate.to_string_lossy())) {
        return;
    }
    roots.push(candidate);
}

// 纯函数便于测试：%LOCALAPPDATA% 与常见 Program Files 下的安装根。
fn desktop_candidate_roots(local_appdata: Option<&Path>, program_files: &[&Path]) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(base) = local_appdata {
        push_unique(&mut roots, base.join("Programs").join("DeepSeek Harness"));
        push_unique(&mut roots, base.join("DeepSeek Harness"));
    }
    for base in program_files {
        push_unique(&mut roots, base.join("DeepSeek Harness"));
    }
    roots
}

fn common_install_roots() -> Vec<PathBuf> {
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let mut bases = Vec::new();
    for variable in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(value) = std::env::var_os(variable) {
            bases.push(PathBuf::from(value));
        }
    }
    let base_refs: Vec<&Path> = bases.iter().map(PathBuf::as_path).collect();
    desktop_candidate_roots(local_appdata.as_deref(), &base_refs)
}

// v0.3.3：ACP 只接受 DSH Desktop 附带的 CLI；运行中的桌面版安装目录优先于 PATH，
// 避免迁移电脑上 PATH 里先找到 web 端 dsh 而误用错误实现。
fn desktop_process_roots() -> Vec<PathBuf> {
    let script = "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }";
    let Ok(captured) = run_program("powershell.exe", &["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], Duration::from_secs(5)) else {
        return Vec::new();
    };
    let mut roots = Vec::new();
    for line in captured.stdout.lines() {
        let exe = PathBuf::from(line.trim().trim_matches('"'));
        if exe.is_file() {
            if let Some(parent) = exe.parent() {
                push_unique(&mut roots, parent.to_path_buf());
            }
        }
    }
    roots
}

fn desktop_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for root in desktop_process_roots() {
        push_unique(&mut roots, root);
    }
    for location in registry_install_roots() {
        push_unique(&mut roots, PathBuf::from(location));
    }
    for root in common_install_roots() {
        push_unique(&mut roots, root);
    }
    roots
}

fn pick_desktop_install(roots: &[PathBuf]) -> Option<PathBuf> {
    roots.iter().find(|root| root.is_dir()).cloned().or_else(|| roots.first().cloned())
}

// 安装根下 dsh 的常见相对位置；按优先级排列，只返回存在的第一个。
fn dsh_candidates_in(root: &Path) -> Vec<PathBuf> {
    let cli = root.join("resources").join("runtime").join("cli").join("bin");
    vec![
        cli.join("dsh.cmd"),
        cli.join("dsh.exe"),
        root.join("bin").join("dsh.cmd"),
        root.join("bin").join("dsh.exe"),
        root.join("dsh.cmd"),
        root.join("dsh.exe"),
    ]
}

fn is_dsh_file(path: &Path) -> bool {
    path.is_file()
        && matches!(
            path.extension().and_then(|value| value.to_str()).map(|value| value.to_ascii_lowercase()).as_deref(),
            Some("cmd" | "exe" | "bat")
        )
}

// PATH 探测：先 where.exe（尊重 PATHEXT），失败后手写 PATH 扫描兜底。
fn find_in_path() -> Option<(PathBuf, PathBuf)> {
    if let Ok(captured) = run_program("where.exe", &["dsh"], Duration::from_secs(5)) {
        for line in captured.stdout.lines() {
            let candidate = PathBuf::from(line.trim());
            if is_dsh_file(&candidate) {
                let directory = candidate.parent().map(Path::to_path_buf).unwrap_or_default();
                return Some((candidate, directory));
            }
        }
    }
    let path = std::env::var_os("PATH")?;
    for entry in std::env::split_paths(&path) {
        for name in ["dsh.cmd", "dsh.exe", "dsh.bat"] {
            let candidate = entry.join(name);
            if is_dsh_file(&candidate) {
                return Some((candidate, entry));
            }
        }
    }
    None
}

fn detect_dsh_with_roots(manual: Option<&str>, roots: &[PathBuf]) -> Result<DetectedDsh, String> {
    if let Some(value) = manual.map(str::trim).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err(format!("指定的 dsh 路径必须是绝对路径：{value}"));
        }
        if !is_dsh_file(&path) {
            return Err(format!("指定的 dsh 文件不存在或不是 .cmd/.exe/.bat：{value}"));
        }
        return Ok(DetectedDsh { path, by: "manual", path_dir: None });
    }
    // 先检查 DSH Desktop 进程/注册表/常见安装目录；PATH 中的 web 端 dsh 不再参与自动检测。
    for root in roots {
        for candidate in dsh_candidates_in(root) {
            if is_dsh_file(&candidate) {
                return Ok(DetectedDsh { path: candidate, by: "desktop", path_dir: None });
            }
        }
    }
    // 某些桌面安装会把 CLI 放进 PATH；仅当路径确实位于桌面安装目录时才接受。
    if let Some((path, directory)) = find_in_path() {
        let desktop_like = roots.iter().any(|root| path.starts_with(root)) || path.components().any(|part| part.as_os_str().to_string_lossy().eq_ignore_ascii_case("DSHDesktop") || part.as_os_str().to_string_lossy().eq_ignore_ascii_case("DeepSeek Harness"));
        if desktop_like {
            return Ok(DetectedDsh { path, by: "desktop", path_dir: Some(directory) });
        }
    }
    Err("未找到 DSH Desktop 附带的 dsh。ACP 只支持桌面版 DSH；web 端 dsh 不会被采用。请安装 DSH Desktop，或在设置中手动选择桌面版的 dsh.cmd".into())
}

// ---------- DSH_HOME / 凭据 / 会话 ----------

fn resolve_home_from(manual: Option<&str>, env_value: Option<&str>, user_profile: Option<&str>, default_exists: bool) -> (Option<PathBuf>, HomeSource) {
    if let Some(value) = manual.map(str::trim).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            return (Some(path), HomeSource::Manual);
        }
    }
    if let Some(value) = env_value.map(str::trim).filter(|value| !value.is_empty()) {
        return (Some(PathBuf::from(value)), HomeSource::Env);
    }
    if default_exists {
        if let Some(home) = user_profile.map(str::trim).filter(|value| !value.is_empty()) {
            return (Some(PathBuf::from(home).join(".dsh")), HomeSource::Default);
        }
    }
    (None, HomeSource::Missing)
}

fn resolve_home(manual: Option<&str>) -> (Option<PathBuf>, HomeSource) {
    let env_value = std::env::var_os("DSH_HOME").map(|value| value.to_string_lossy().into_owned());
    let user_profile = std::env::var_os("USERPROFILE").map(|value| value.to_string_lossy().into_owned());
    let default_exists = user_profile
        .as_ref()
        .map(|profile| Path::new(profile).join(".dsh").is_dir())
        .unwrap_or(false);
    resolve_home_from(manual, env_value.as_deref(), user_profile.as_deref(), default_exists)
}

// 只在 YAML 的顶层 refs 段里找键名；不读取/保存任何值。支持块式与流式两种写法。
fn credential_key_present(content: &str, key: &str) -> bool {
    let mut in_refs = false;
    let mut refs_indent = 0usize;
    for raw in content.lines() {
        let line = raw.trim_end();
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.chars().take_while(|character| *character == ' ').count();
        if !in_refs {
            if let Some(rest) = trimmed.strip_prefix("refs:") {
                if rest.contains(key) {
                    return true;
                }
                in_refs = true;
                refs_indent = indent;
            }
            continue;
        }
        if indent <= refs_indent {
            in_refs = false;
            if let Some(rest) = trimmed.strip_prefix("refs:") {
                if rest.contains(key) {
                    return true;
                }
                in_refs = true;
                refs_indent = indent;
            }
            continue;
        }
        let name = trimmed.strip_prefix("- ").unwrap_or(trimmed).trim();
        let Some(colon) = name.find(':') else {
            continue;
        };
        let name = name[..colon].trim().trim_matches(|character| character == '\'' || character == '"');
        if name == key {
            return true;
        }
    }
    false
}

fn credentials_info(home: Option<&Path>) -> AiCredentials {
    // 环境变量只判断是否存在；不读取、不比较、不记录具体值。
    let env_key = std::env::var_os(DEEPSEEK_KEY).is_some();
    let base_url = std::env::var(DEEPSEEK_BASE_URL)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let stored_key = home
        .map(|home| home.join(".credentials.yaml"))
        .filter(|path| path.is_file())
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|content| credential_key_present(&content, DEEPSEEK_KEY))
        .unwrap_or(false);
    let source = match (env_key, stored_key) {
        (true, true) => "env+credentials.yaml",
        (true, false) => "env",
        (false, true) => "credentials.yaml",
        (false, false) => "none",
    };
    AiCredentials { env_key, stored_key, base_url, source: source.to_string() }
}

fn count_sessions(home: Option<&Path>) -> Option<u64> {
    let directory = home?.join("sessions");
    let entries = std::fs::read_dir(&directory).ok()?;
    Some(entries.filter(|entry| entry.is_ok()).count() as u64)
}

// ---------- ACP initialize 校验 ----------

struct ProbeProcess {
    child: Option<Child>,
}

impl ProbeProcess {
    fn terminate(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        kill_process_tree(child.id());
        let _ = wait_for_exit(&mut child, Duration::from_secs(3));
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for ProbeProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn probe_workspace() -> Option<PathBuf> {
    let base = std::env::temp_dir();
    if base.as_os_str().is_empty() {
        return None;
    }
    let directory = base.join("markflow-aw-acp-probe");
    std::fs::create_dir_all(&directory).ok()?;
    Some(directory)
}

fn send_request(stdin: &mut ChildStdin, value: &serde_json::Value) -> Result<(), String> {
    let mut line = value.to_string();
    line.push('\n');
    stdin.write_all(line.as_bytes()).map_err(|error| error.to_string())?;
    stdin.flush().map_err(|error| error.to_string())
}

// 等待指定 id 的响应；无 id 的 session/update 通知、其他响应一律跳过。
fn receive_response(receiver: &mpsc::Receiver<String>, id: u64, timeout: Duration) -> Result<serde_json::Value, String> {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("等待 ACP 响应超时（{} 秒）", timeout.as_secs()));
        }
        let line = receiver.recv_timeout(remaining).map_err(|_| format!("等待 ACP 响应超时（{} 秒）", timeout.as_secs()))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if value.get("id").and_then(serde_json::Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = value.get("error") {
            return Err(format!("ACP 返回错误：{}", truncate(&error.to_string(), 300)));
        }
        return Ok(value);
    }
}

fn stderr_snapshot(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    let guard = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.iter().rev().take(5).cloned().collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ")
}

fn probe_failure(tail: &Arc<Mutex<VecDeque<String>>>, detail: String) -> ProbeOutcome {
    let mut text = detail;
    let stderr = stderr_snapshot(tail);
    if !stderr.is_empty() {
        text.push_str("；stderr：");
        text.push_str(&truncate(&stderr, 400));
    }
    ProbeOutcome { available: false, detail: text, protocol_version: None, config: ConfigSummary::default() }
}

// session/new 会在 DSH_HOME/sessions/<工作区键>/<sessionId>/ 下生成临时会话。
// 诊断结束后按精确 sessionId 删除自己创建的那一个，避免污染用户的会话列表；
// 工作区目录只在为空时才删除，且 sessionId 只允许字母数字和连字符，防止路径穿越。
fn remove_probe_session(home: Option<&Path>, session_id: &str) {
    let Some(home) = home else {
        return;
    };
    if !is_safe_session_id(session_id) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(home.join("sessions")) else {
        return;
    };
    for entry in entries.flatten() {
        let directory = entry.path();
        if !directory.is_dir() {
            continue;
        }
        let candidate = directory.join(session_id);
        if candidate.is_dir() {
            if std::fs::remove_dir_all(&candidate).is_ok() {
                let _ = std::fs::remove_dir(&directory);
            }
        } else if directory.file_name().and_then(|name| name.to_str()) == Some(session_id) {
            // 兼容直接放在 sessions/<sessionId>/ 的布局。
            let _ = std::fs::remove_dir_all(&directory);
        }
    }
}

fn is_safe_session_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.chars().all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn probe_acp(dsh_path: &Path, home: &Path, agents_home: Option<&Path>) -> ProbeOutcome {
    let workspace = probe_workspace();
    let mut command = acp_command(&dsh_path.to_string_lossy());
    // 诊断只能在 MarkFlow 自己的 DSH 根里创建/关闭临时会话，绝不使用桌面端 DSH_HOME。
    // rc.3 还需要同时隔离 DSH_AGENTS_HOME，避免读取桌面端共享的用户级 AGENTS.md / skills。
    command.env("DSH_HOME", home);
    if let Some(agents_home) = agents_home {
        command.env("DSH_AGENTS_HOME", agents_home);
    }
    if let Some(workspace) = workspace.as_deref() {
        command.current_dir(workspace);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return ProbeOutcome { available: false, detail: format!("无法启动 ACP 服务：{error}"), protocol_version: None, config: ConfigSummary::default() },
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let mut process = ProbeProcess { child: Some(child) };
    let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));

    let Some(mut stdin) = stdin else {
        return probe_failure(&stderr_tail, "ACP 进程缺少标准输入管道".into());
    };
    let Some(stdout) = stdout else {
        return probe_failure(&stderr_tail, "ACP 进程缺少标准输出管道".into());
    };
    let (sender, receiver) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        let mut buffer = LineBuffer::new();
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(size) => {
                    for line in buffer.push(&chunk[..size]) {
                        if sender.send(line).is_err() {
                            return;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if let Some(line) = buffer.take_remainder() {
            let _ = sender.send(line);
        }
    });
    if let Some(stderr) = stderr {
        let tail = stderr_tail.clone();
        std::thread::spawn(move || {
            let mut reader = std::io::BufReader::new(stderr);
            let mut buffer = LineBuffer::new();
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(size) => {
                        for line in buffer.push(&chunk[..size]) {
                            let mut guard = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                            if guard.len() >= 20 {
                                guard.pop_front();
                            }
                            guard.push_back(line);
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    let initialize = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": 1, "clientCapabilities": {} },
    });
    if let Err(error) = send_request(&mut stdin, &initialize) {
        return probe_failure(&stderr_tail, format!("写入 ACP initialize 失败：{error}"));
    }
    let response = match receive_response(&receiver, 1, INITIALIZE_TIMEOUT) {
        Ok(response) => response,
        Err(error) => return probe_failure(&stderr_tail, error),
    };
    let protocol_version = response
        .get("result")
        .and_then(|result| result.get("protocolVersion"))
        .and_then(serde_json::Value::as_u64);
    let agent = response
        .get("result")
        .and_then(|result| result.get("agentInfo"))
        .map(|info| {
            let name = info.get("name").and_then(serde_json::Value::as_str).unwrap_or("dsh");
            let version = info.get("version").and_then(serde_json::Value::as_str).unwrap_or("");
            if version.is_empty() { name.to_string() } else { format!("{name} {version}") }
        })
        .unwrap_or_else(|| "dsh".to_string());
    match protocol_version {
        Some(1) => {}
        Some(other) => {
            process.terminate();
            return ProbeOutcome { available: false, detail: format!("ACP 协议版本不兼容：期望 1，实际 {other}"), protocol_version: Some(other), config: ConfigSummary::default() };
        }
        None => {
            process.terminate();
            return ProbeOutcome { available: false, detail: "ACP initialize 响应缺少 protocolVersion".into(), protocol_version: None, config: ConfigSummary::default() };
        }
    }

    let mut detail = format!("ACP v1 initialize 成功（协议版本 1，{agent}）");
    let mut config = ConfigSummary::default();
    let mut created_session = None::<String>;
    if let Some(workspace) = workspace.as_ref() {
        let cwd = workspace.to_string_lossy().into_owned();
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": { "cwd": cwd, "mcpServers": [] },
        });
        let result = send_request(&mut stdin, &request).and_then(|_| receive_response(&receiver, 2, SESSION_TIMEOUT));
        match result {
            Ok(response) => {
                let result = response.get("result").cloned().unwrap_or(serde_json::Value::Null);
                config = parse_config_options(&result);
                if let Some(session_id) = result.get("sessionId").and_then(serde_json::Value::as_str) {
                    let close = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "session/close",
                        "params": { "sessionId": session_id },
                    });
                    if send_request(&mut stdin, &close).is_ok() {
                        let _ = receive_response(&receiver, 3, CLOSE_TIMEOUT);
                    }
                    created_session = Some(session_id.to_string());
                }
            }
            Err(error) => detail.push_str(&format!("；模型列表读取失败：{error}")),
        }
    }
    process.terminate();
    // 删除本轮诊断创建的临时会话记录；只删精确 sessionId，不碰用户已有会话。
    if let Some(session_id) = created_session.as_deref() {
        remove_probe_session(Some(home), session_id);
    }
    // 只删除空目录；dsh 若在探测目录里留下文件则保留，避免误删。
    if let Some(workspace) = workspace {
        let _ = std::fs::remove_dir(workspace);
    }
    ProbeOutcome { available: true, detail, protocol_version: Some(1), config }
}

// ---------- 模型目录（DSH 0.3.0-rc.3） ----------
// rc.3 的 dsh-acp 用不透明值 JSON.stringify([provider, model]) 表示 model 配置项
// （见 @deepseek-ai/dsh-acp/src/model-control.ts 的 modelValue）。官方 API Key 路由
// deepseek-official 的内置目录是 deepseek-flash（显示名 DeepSeek-V4.1-Flash）与
// deepseek-v4-pro；账号路由 deepseek-account 提供同名的两个模型（见
// dsh-llm-deepseek/src/models.ts）。但随附的 acp-app 配置仍把会话默认值写成旧的
// deepseek-v4-flash，dsh-acp 会把这个 currentValue 注入选择列表。适配层因此：
// 1) 永远不把旧 deepseek-v4-flash 暴露到设置页/模型选择；2) 把旧值归一为 deepseek-flash；
// 3) 按用户选择只保留 DeepSeek Account 来源的新版模型；API/代理等其他来源不进入列表，
//    旧默认的 official/account 值在请求前统一映射到 Account。
const LEGACY_FLASH_MODEL_ID: &str = "deepseek-v4-flash";
const PROMOTED_FLASH_MODEL_ID: &str = "deepseek-flash";
const PROMOTED_PRO_MODEL_ID: &str = "deepseek-v4-pro";
const PROMOTED_MODEL_IDS: [&str; 2] = [PROMOTED_FLASH_MODEL_ID, PROMOTED_PRO_MODEL_ID];
const PROMOTED_PROVIDER: &str = "deepseek-account";

/// 拆分 ACP model 配置值（长度为 2 的 JSON 字符串数组）；形状不符返回 None，不做猜测。
fn parse_model_value(value: &str) -> Option<(String, String)> {
    let parsed: serde_json::Value = serde_json::from_str(value).ok()?;
    let items = parsed.as_array()?;
    if items.len() != 2 {
        return None;
    }
    let provider = items[0].as_str()?.trim();
    let model = items[1].as_str()?.trim();
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some((provider.to_string(), model.to_string()))
}

/// 旧 v4-flash 自动映射到 v4.1-flash（deepseek-flash）；其他 id 原样保留。
fn normalize_model_id(model: &str) -> &str {
    if model == LEGACY_FLASH_MODEL_ID { PROMOTED_FLASH_MODEL_ID } else { model }
}

/// 把任意可解析的 model 值归一为可请求的值：旧 v4-flash → deepseek-flash。
fn canonical_model_value(value: &str) -> Option<String> {
    let (provider, model) = parse_model_value(value)?;
    if provider != PROMOTED_PROVIDER && provider != "deepseek-official" {
        return None;
    }
    let model = normalize_model_id(&model);
    if !PROMOTED_MODEL_IDS.contains(&model) {
        return None;
    }
    serde_json::to_string(&[PROMOTED_PROVIDER.to_string(), model.to_string()]).ok()
}

// 解析 session/new 的 configOptions：model 是分组 select，reasoning_effort 是扁平 select。
fn parse_config_options(result: &serde_json::Value) -> ConfigSummary {
    let mut summary = ConfigSummary::default();
    let Some(options) = result.get("configOptions").and_then(serde_json::Value::as_array) else {
        return summary;
    };
    for option in options {
        match option.get("id").and_then(serde_json::Value::as_str).unwrap_or("") {
            "model" => {
                summary.current_model = option
                    .get("currentValue")
                    .and_then(serde_json::Value::as_str)
                    .and_then(canonical_model_value);
                summary.model_options = parse_model_options(option);
                let mut models: Vec<String> = Vec::new();
                for item in &summary.model_options {
                    if !item.name.is_empty() && !models.contains(&item.name) {
                        models.push(item.name.clone());
                    }
                }
                summary.models = models;
            }
            "reasoning_effort" => {
                summary.current_reasoning = option.get("currentValue").and_then(serde_json::Value::as_str).map(str::to_string);
                summary.reasoning_options = parse_select_options(option);
            }
            _ => {}
        }
    }
    summary
}

fn model_option(value: &serde_json::Value, group: &str, group_name: &str) -> AiModelOption {
    AiModelOption {
        group: group.to_string(),
        group_name: group_name.to_string(),
        value: value.get("value").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        name: value.get("name").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        description: value.get("description").and_then(serde_json::Value::as_str).map(str::to_string),
    }
}

// 只收下 rc.3 已核实的 provider/model；旧 v4-flash 即使被 DSH 当作 currentValue 注入也不收。
fn push_promoted_model(items: &mut Vec<AiModelOption>, candidate: AiModelOption) {
    let Some((provider, model)) = parse_model_value(&candidate.value) else { return; };
    if model == LEGACY_FLASH_MODEL_ID {
        return;
    }
    if provider != PROMOTED_PROVIDER || !PROMOTED_MODEL_IDS.contains(&model.as_str()) {
        return;
    }
    if !items.iter().any(|existing| existing.value == candidate.value) {
        items.push(candidate);
    }
}

fn parse_model_options(option: &serde_json::Value) -> Vec<AiModelOption> {
    let mut items = Vec::new();
    let Some(options) = option.get("options").and_then(serde_json::Value::as_array) else {
        return items;
    };
    for entry in options {
        if let Some(nested) = entry.get("options").and_then(serde_json::Value::as_array) {
            let group = entry.get("group").or_else(|| entry.get("id")).and_then(serde_json::Value::as_str).unwrap_or("");
            let group_name = entry.get("name").and_then(serde_json::Value::as_str).unwrap_or(group);
            for item in nested {
                push_promoted_model(&mut items, model_option(item, group, group_name));
            }
        } else {
            push_promoted_model(&mut items, model_option(entry, "", ""));
        }
    }
    items
}

fn select_option(value: &serde_json::Value) -> AiSelectOption {
    AiSelectOption {
        value: value.get("value").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        name: value.get("name").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
        description: value.get("description").and_then(serde_json::Value::as_str).map(str::to_string),
    }
}

fn parse_select_options(option: &serde_json::Value) -> Vec<AiSelectOption> {
    let mut items = Vec::new();
    let Some(options) = option.get("options").and_then(serde_json::Value::as_array) else {
        return items;
    };
    for entry in options {
        if let Some(nested) = entry.get("options").and_then(serde_json::Value::as_array) {
            for item in nested {
                items.push(select_option(item));
            }
        } else {
            items.push(select_option(entry));
        }
    }
    items
}

// ---------- 命令 ----------

// probe_home 必须是 MarkFlow 自己的隔离 DSH_HOME（None 时不执行 ACP 探测，避免误用桌面端目录）。
fn detect_impl(manual: Option<String>, probe_home: Option<&Path>, probe_agents_home: Option<&Path>) -> AiDiagnostics {
    let mut diagnostics = AiDiagnostics::blank();
    let manual = manual.as_deref().map(str::trim).filter(|value| !value.is_empty());
    if manual.is_some() {
        diagnostics.detected_by = "manual".into();
    }
    let roots = desktop_roots();
    diagnostics.desktop_install = pick_desktop_install(&roots).map(|path| path.to_string_lossy().into_owned());
    let (home, source) = resolve_home(None);
    diagnostics.dsh_home = home.as_ref().map(|path| path.to_string_lossy().into_owned());
    diagnostics.dsh_home_source = source.as_str().to_string();
    diagnostics.sessions = count_sessions(home.as_deref());
    diagnostics.credentials = credentials_info(home.as_deref());

    match detect_dsh_with_roots(manual, &roots) {
        Ok(found) => {
            diagnostics.dsh_path = Some(found.path.to_string_lossy().into_owned());
            diagnostics.detected_by = found.by.to_string();
            diagnostics.path_env = found.path_dir.as_ref().map(|path| path.to_string_lossy().into_owned());
            match run_version(&found.path) {
                Ok(version) => diagnostics.dsh_version = Some(version),
                Err(error) => diagnostics.error = Some(error),
            }
            if let Some(probe_home) = probe_home {
                let probe = probe_acp(&found.path, probe_home, probe_agents_home);
                diagnostics.acp_available = probe.available;
                diagnostics.acp_detail = probe.detail;
                diagnostics.protocol_version = probe.protocol_version;
                diagnostics.models = probe.config.models;
                diagnostics.model_options = probe.config.model_options;
                diagnostics.reasoning_options = probe.config.reasoning_options;
                diagnostics.current_model = probe.config.current_model;
                diagnostics.current_reasoning = probe.config.current_reasoning;
            } else {
                diagnostics.acp_detail = "未执行 ACP 校验：没有隔离的 MarkFlow DSH 目录".into();
            }
        }
        Err(error) => {
            diagnostics.acp_detail = "未执行 ACP 校验：未找到 dsh".into();
            diagnostics.error = Some(error);
        }
    }
    diagnostics
}

#[tauri::command]
pub async fn ai_detect(app: tauri::AppHandle, dsh_path: Option<String>) -> AiDiagnostics {
    // ACP 探测只在 MarkFlow 自己的两个数据根内进行，避免诊断时在桌面端 DSH_HOME 里创建/删除会话。
    let probe = crate::ai::home::markflow_home(&app, None)
        .and_then(|home| crate::ai::home::markflow_agents_home(&app).map(|agents| (home, agents)));
    let (probe_home, probe_agents_home) = match probe {
        Ok(paths) => paths,
        Err(error) => {
            let mut diagnostics = AiDiagnostics::blank();
            diagnostics.acp_detail = format!("无法准备 MarkFlow 的 dsh 数据目录：{error}");
            diagnostics.error = Some(diagnostics.acp_detail.clone());
            return diagnostics;
        }
    };
    // 版本探测与 ACP 握手都是阻塞 IO（最长约 35 秒），放到 blocking 线程，避免卡住 tauri 异步运行时。
    match tauri::async_runtime::spawn_blocking(move || detect_impl(dsh_path, Some(&probe_home), Some(&probe_agents_home))).await {
        Ok(diagnostics) => diagnostics,
        Err(error) => {
            let mut diagnostics = AiDiagnostics::blank();
            diagnostics.acp_detail = format!("dsh 诊断线程异常：{error}");
            diagnostics.error = Some(format!("dsh 诊断线程异常：{error}"));
            diagnostics
        }
    }
}

#[tauri::command]
pub fn ai_pick_dsh(window: tauri::WebviewWindow) -> Option<String> {
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH};
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> Option<String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            // Cargo.toml 未启用 Win32_UI_Shell_Common，SetFileTypes 不可用；这里保留“全部文件”对话框，
            // 由调用方（ai_acp_start）校验扩展名并给出可读错误。
            dialog.SetOptions(FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR | FOS_PATHMUSTEXIST).ok()?;
            let title = wide(&crate::i18n::text("选择 dsh 可执行文件"));
            dialog.SetTitle(PCWSTR(title.as_ptr())).ok()?;
            let owner = window.hwnd().ok().map(|handle| windows::Win32::Foundation::HWND(handle.0 as _));
            // 用户取消（HRESULT 0x800704C7）与 COM 失败都返回 None。
            if dialog.Show(owner).is_err() {
                return None;
            }
            let item = dialog.GetResult().ok()?;
            let path = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let value = path.to_string().ok();
            CoTaskMemFree(Some(path.0.cast()));
            value
        })();
        if initialized {
            CoUninitialize();
        }
        result
    }
}

#[tauri::command]
pub fn ai_open_config_dir(path: String) -> Result<String, String> {
    let target = PathBuf::from(path.trim());
    if !target.is_absolute() {
        return Err("配置目录必须是绝对路径".into());
    }
    if !target.is_dir() {
        return Err(format!("配置目录不存在：{}", target.display()));
    }
    Command::new("explorer.exe")
        .arg(&target)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("无法打开资源管理器：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn ai_probe_credentials(app: tauri::AppHandle, dsh_home: Option<String>, dsh_path: Option<String>) -> AiProbeResult {
    let (home, _source) = resolve_home(dsh_home.as_deref());
    let credentials = credentials_info(home.as_deref());
    let mut probe = AiProbeResult {
        env_key: credentials.env_key,
        stored_key: credentials.stored_key,
        base_url: credentials.base_url,
        models: Vec::new(),
        sessions: count_sessions(home.as_deref()),
        error: None,
    };
    // dsh_path 是契约之外的扩展可选参数：只有传了才做一次 ACP 读取模型列表，避免打开设置页就拉起 dsh。
    if let Some(path) = dsh_path.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let isolated = crate::ai::home::markflow_home(&app, None)
            .and_then(|home| crate::ai::home::markflow_agents_home(&app).map(|agents| (home, agents)));
        match isolated {
            Err(error) => probe.error = Some(format!("无法准备 MarkFlow 的 dsh 数据目录：{error}")),
            Ok((isolated_home, agents_home)) => match detect_dsh_with_roots(Some(path), &desktop_roots()) {
                Ok(found) => {
                    let outcome = probe_acp(&found.path, &isolated_home, Some(&agents_home));
                    if outcome.available {
                        probe.models = outcome.config.models;
                    } else {
                        probe.error = Some(outcome.detail);
                    }
                }
                Err(error) => probe.error = Some(error),
            },
        }
    }
    probe
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_tmp_dir(tag: &str) -> PathBuf {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join(".tmp")
            .join("rust-acp")
            .join(format!("dsh-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).expect("应能创建 .tmp/rust-acp 测试目录");
        directory
    }

    #[test]
    fn version_output_parsing_takes_first_readable_line() {
        assert_eq!(parse_version_output("0.2.2-rc.1\n").as_deref(), Some("0.2.2-rc.1"));
        assert_eq!(parse_version_output("\r\n  dsh 0.2.2-rc.1  \r\n").as_deref(), Some("0.2.2-rc.1"));
        assert_eq!(parse_version_output("1.2.3-beta+abc").as_deref(), Some("1.2.3-beta+abc"));
        for output in ["", "   ", "Error: 找不到命令", "dsh", "版本未知"] {
            assert!(parse_version_output(output).is_none(), "{output:?} 不应解析出版本");
        }
    }

    #[test]
    fn credential_keys_are_only_read_from_top_level_refs() {
        let yaml = "version: 1\nrefs:\n  DEEPSEEK_API_KEY: fake-value\n  QODER_PROXY_API_KEY: fake-2\nrecords:\n  demo:\n    DEEPSEEK_API_KEY: nested-value\n";
        assert!(credential_key_present(yaml, DEEPSEEK_KEY));
        assert!(credential_key_present(yaml, "QODER_PROXY_API_KEY"));
        // records 段里的同名嵌套键不算 refs。
        let nested_only = "version: 1\nrefs:\n  OTHER_KEY: x\nrecords:\n  demo:\n    DEEPSEEK_API_KEY: y\n";
        assert!(!credential_key_present(nested_only, DEEPSEEK_KEY));
        // 流式写法、引号键名。
        assert!(credential_key_present("refs: {DEEPSEEK_API_KEY: x, OTHER: y}\n", DEEPSEEK_KEY));
        assert!(credential_key_present("refs:\n  \"DEEPSEEK_API_KEY\": x\n", DEEPSEEK_KEY));
        assert!(!credential_key_present("version: 1\n", DEEPSEEK_KEY));
    }

    #[test]
    fn credentials_and_sessions_from_forged_home() {
        let root = project_tmp_dir("home");
        let home = root.join("DSHData 中文 空格");
        std::fs::create_dir_all(home.join("sessions")).unwrap();
        for index in 0..3 {
            std::fs::create_dir_all(home.join("sessions").join(format!("session-{index}"))).unwrap();
        }
        std::fs::write(
            home.join(".credentials.yaml"),
            "version: 1\nrefs:\n  DEEPSEEK_API_KEY: placeholder-not-a-real-key\n  QODER_PROXY_API_KEY: placeholder\nrecords:\n  demo:\n    kind: token\n",
        )
        .unwrap();
        let credentials = credentials_info(Some(&home));
        assert!(credentials.stored_key, "伪造的 refs 里应有 DEEPSEEK_API_KEY 键名");
        assert!(credentials.source.contains("credentials.yaml"), "{}", credentials.source);
        assert_eq!(count_sessions(Some(&home)), Some(3));
        // 目录不存在时返回 None 而不是报错。
        assert_eq!(count_sessions(Some(&root.join("missing"))), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn home_resolution_priority_is_manual_env_default() {
        let manual = resolve_home_from(Some(r"D:\ManualHome"), Some(r"D:\EnvHome"), Some(r"C:\Users\demo"), true);
        assert_eq!(manual.1, HomeSource::Manual);
        assert_eq!(manual.0, Some(PathBuf::from(r"D:\ManualHome")));
        let environment = resolve_home_from(None, Some(r"D:\EnvHome"), Some(r"C:\Users\demo"), true);
        assert_eq!(environment.1, HomeSource::Env);
        assert_eq!(environment.0, Some(PathBuf::from(r"D:\EnvHome")));
        let default = resolve_home_from(None, None, Some(r"C:\Users\demo"), true);
        assert_eq!(default.1, HomeSource::Default);
        assert_eq!(default.0, Some(PathBuf::from(r"C:\Users\demo").join(".dsh")));
        let missing = resolve_home_from(None, None, Some(r"C:\Users\demo"), false);
        assert_eq!(missing.1, HomeSource::Missing);
        // 相对路径的 manual 值忽略，继续按 env/default 解析（与 dsh 行为一致）。
        let relative = resolve_home_from(Some("relative-home"), Some(r"D:\EnvHome"), Some(r"C:\Users\demo"), true);
        assert_eq!(relative.1, HomeSource::Env);
    }

    #[test]
    fn install_candidates_are_built_without_hardcoding_drive() {
        let roots = desktop_candidate_roots(Some(Path::new(r"D:\Users\demo\AppData\Local")), &[Path::new(r"D:\Program Files")]);
        assert!(roots.contains(&PathBuf::from(r"D:\Users\demo\AppData\Local\Programs\DeepSeek Harness")));
        assert!(roots.contains(&PathBuf::from(r"D:\Users\demo\AppData\Local\DeepSeek Harness")));
        assert!(roots.contains(&PathBuf::from(r"D:\Program Files\DeepSeek Harness")));
        let candidates = dsh_candidates_in(Path::new(r"E:\DSHDesktop"));
        assert!(candidates.contains(&PathBuf::from(r"E:\DSHDesktop\resources\runtime\cli\bin\dsh.cmd")));
        assert!(candidates.contains(&PathBuf::from(r"E:\DSHDesktop\bin\dsh.cmd")));
        assert_eq!(install_root_from_display_icon(r#""D:\DSHDesktop\DeepSeek Harness.exe",0"#), Some(PathBuf::from(r"D:\DSHDesktop")));
    }

    #[test]
    fn config_options_are_parsed_for_model_and_reasoning() {
        // 取自 DSH 0.3.0-rc.3 真实 session/new 输出（见 .tmp 验证记录）：
        // acp-app 仍把 currentValue 写成旧 v4-flash 并注入目录；同时目录里还有官方
        // DeepSeek-V4.1-Flash / DeepSeek-V4-Pro 和账号路由的同名模型，以及额外 provider。
        let result = serde_json::json!({
            "sessionId": "demo-session",
            "configOptions": [
                {
                    "id": "model",
                    "name": "Model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
                    "options": [
                        { "group": "deepseek-official", "name": "DeepSeek API", "options": [
                            { "value": "[\"deepseek-official\",\"deepseek-v4-flash\"]", "name": "deepseek-v4-flash" },
                            { "value": "[\"deepseek-official\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash" },
                            { "value": "[\"deepseek-official\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro", "description": "stronger" }
                        ] },
                        { "group": "deepseek-account", "name": "DeepSeek Account", "options": [
                            { "value": "[\"deepseek-account\",\"deepseek-flash\"]", "name": "DeepSeek-V4.1-Flash" },
                            { "value": "[\"deepseek-account\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro" }
                        ] },
                        { "group": "qoder-proxy", "name": "Qoder Gateway", "options": [
                            { "value": "[\"qoder-proxy\",\"DeepSeek-Flash\"]", "name": "DeepSeek-Flash" },
                            { "value": "[\"qoder-proxy\",\"deepseek-v4-pro\"]", "name": "DeepSeek-V4-Pro" }
                        ] }
                    ]
                },
                {
                    "id": "reasoning_effort",
                    "name": "Reasoning effort",
                    "type": "select",
                    "currentValue": "high",
                    "options": [
                        { "value": "off", "name": "Off" },
                        { "value": "high", "name": "High" }
                    ]
                }
            ]
        });
        let summary = parse_config_options(&result);
        // 只保留 DeepSeek Account 的两个新版模型；旧 v4-flash、API 与其他 provider 全部过滤。
        assert_eq!(summary.models, vec!["DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"]);
        assert_eq!(summary.model_options.len(), 2);
        let values: Vec<&str> = summary.model_options.iter().map(|item| item.value.as_str()).collect();
        assert_eq!(values, vec![
            "[\"deepseek-account\",\"deepseek-flash\"]",
            "[\"deepseek-account\",\"deepseek-v4-pro\"]",
        ]);
        assert!(summary.model_options.iter().all(|item| !item.value.contains("v4-flash")));
        assert!(summary.model_options.iter().all(|item| !item.value.contains("qoder")));
        assert!(summary.model_options.iter().all(|item| item.group == "deepseek-account"));
        assert_eq!(summary.model_options[0].group_name, "DeepSeek Account");
        assert_eq!(summary.model_options[1].group_name, "DeepSeek Account");
        // 当前值来自旧 API 默认，必须映射为 DeepSeek Account 的 V4.1 Flash 才能请求。
        assert_eq!(summary.current_model.as_deref(), Some("[\"deepseek-account\",\"deepseek-flash\"]"));
        assert_eq!(summary.reasoning_options.len(), 2);
        assert_eq!(summary.current_reasoning.as_deref(), Some("high"));
        // 没有 configOptions 时返回空摘要而不是 panic。
        assert!(parse_config_options(&serde_json::json!({})).models.is_empty());
    }

    #[test]
    fn legacy_flash_is_normalized_to_v4_1_flash() {
        assert_eq!(
            canonical_model_value("[\"deepseek-official\",\"deepseek-v4-flash\"]").as_deref(),
            Some("[\"deepseek-account\",\"deepseek-flash\"]")
        );
        assert_eq!(
            canonical_model_value("[\"deepseek-account\",\"deepseek-v4-flash\"]").as_deref(),
            Some("[\"deepseek-account\",\"deepseek-flash\"]")
        );
        // 已是新值的原样返回；形状不符不猜测。
        assert_eq!(
            canonical_model_value("[\"deepseek-official\",\"deepseek-v4-pro\"]").as_deref(),
            Some("[\"deepseek-account\",\"deepseek-v4-pro\"]")
        );
        for value in ["deepseek-flash", "deepseek-official/deepseek-flash", "[\"deepseek-account\",\"other-model\"]", "[\"qoder-proxy\",\"deepseek-v4-pro\"]", "[]", "[\"a\"]", "{}", ""] {
            assert!(canonical_model_value(value).is_none(), "{value:?} 不应被猜测为 model 值");
        }
        // 只保留 DeepSeek Account 的两个新版模型；旧 v4-flash、API 与其他来源不进入选择。
        let mut items = Vec::new();
        push_promoted_model(&mut items, AiModelOption {
            group: "deepseek-official".into(), group_name: "DeepSeek API".into(),
            value: "[\"deepseek-official\",\"deepseek-v4-flash\"]".into(), name: "deepseek-v4-flash".into(), description: None,
        });
        assert!(items.is_empty(), "旧 v4-flash 不应被暴露");
        push_promoted_model(&mut items, AiModelOption {
            group: "custom".into(), group_name: "Custom".into(),
            value: "[\"custom\",\"deepseek-flash\"]".into(), name: "DeepSeek-V4.1-Flash".into(), description: None,
        });
        assert!(items.is_empty(), "非 DeepSeek 路由不进入选择");
        push_promoted_model(&mut items, AiModelOption {
            group: "deepseek-official".into(), group_name: "DeepSeek API".into(),
            value: "[\"deepseek-official\",\"deepseek-flash\"]".into(), name: "DeepSeek-V4.1-Flash".into(), description: None,
        });
        assert!(items.is_empty(), "DeepSeek API 来源不再进入选择");
        push_promoted_model(&mut items, AiModelOption {
            group: "deepseek-account".into(), group_name: "DeepSeek Account".into(),
            value: "[\"deepseek-account\",\"deepseek-flash\"]".into(), name: "DeepSeek-V4.1-Flash".into(), description: None,
        });
        push_promoted_model(&mut items, AiModelOption {
            group: "deepseek-account".into(), group_name: "DeepSeek Account".into(),
            value: "[\"deepseek-account\",\"deepseek-flash\"]".into(), name: "DeepSeek-V4.1-Flash".into(), description: None,
        });
        assert_eq!(items.len(), 1, "同一 value 只保留一次");
    }

    #[test]
    fn iso_timestamp_is_utc() {
        assert_eq!(format_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(format_iso8601(1_709_164_800), "2024-02-29T00:00:00Z");
        assert!(now_iso8601().ends_with('Z'));
    }

    #[test]
    fn probe_session_cleanup_only_removes_created_session() {
        let root = project_tmp_dir("cleanup");
        let home = root.join("DSHData");
        let workspace = home.join("sessions").join("--D-ProbeWorkspace--");
        std::fs::create_dir_all(workspace.join("created-session-1")).unwrap();
        std::fs::create_dir_all(workspace.join("user-session")).unwrap();
        std::fs::write(workspace.join("created-session-1").join("session.v4.jsonl"), b"{}").unwrap();
        std::fs::write(workspace.join("user-session").join("session.v4.jsonl"), b"{}").unwrap();
        remove_probe_session(Some(&home), "created-session-1");
        assert!(!workspace.join("created-session-1").exists());
        assert!(workspace.join("user-session").is_dir(), "用户已有会话必须保留");
        // 危险 id 不允许参与路径拼接，也不会误删任何目录。
        for id in ["", "..", "../x", "a/b", r"a\b", "a b"] {
            assert!(!is_safe_session_id(id), "{id:?} 不应视为安全 sessionId");
            remove_probe_session(Some(&home), id);
        }
        assert!(workspace.join("user-session").is_dir());
        // 只有被创建会话独占的工作区目录，在清空后才删除。
        std::fs::create_dir_all(home.join("sessions").join("--only-probe--").join("created-2")).unwrap();
        remove_probe_session(Some(&home), "created-2");
        assert!(!home.join("sessions").join("--only-probe--").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn manual_detection_rejects_bad_paths() {
        assert!(detect_dsh_with_roots(Some("relative\\dsh.cmd"), &[]).is_err());
        assert!(detect_dsh_with_roots(Some(r"D:\不存在\dsh.cmd"), &[]).is_err());
        // PATH 里若正好有桌面安装目录下的 dsh，会被接受（by="desktop"）；否则应给出未找到的提示。
        match detect_dsh_with_roots(None, &[]) {
            Err(error) => assert!(error.contains("未找到 dsh"), "{error}"),
            Ok(found) => assert_eq!(found.by, "desktop", "只允许接受桌面安装目录里的 PATH dsh"),
        }
    }

    // 真实环境集成测试：默认跳过，设置 MDRE_TEST_DSH=1 后才跑（依赖本机 dsh 安装）。
    #[test]
    fn real_dsh_diagnosis_when_enabled() {
        if std::env::var("MDRE_TEST_DSH").ok().as_deref() != Some("1") {
            eprintln!("跳过真实 dsh 集成测试：设置 MDRE_TEST_DSH=1 启用");
            return;
        }
        let temp = project_tmp_dir("real");
        std::env::set_var("TEMP", &temp);
        std::env::set_var("TMP", &temp);
        let (home, _source) = resolve_home(None);
        let sessions_before = count_sessions(home.as_deref());
        // 与正式命令一致：ACP 探测只在临时隔离根里进行（仅复制托管凭据），不碰真实桌面端 DSH_HOME。
        let probe_home = temp.join("dsh-home");
        let probe_agents = temp.join("dsh-agents-home");
        std::fs::create_dir_all(&probe_home).unwrap();
        std::fs::create_dir_all(&probe_agents).unwrap();
        if let Some(home) = home.as_deref() {
            let credentials = home.join(".credentials.yaml");
            if credentials.is_file() {
                let _ = std::fs::copy(&credentials, probe_home.join(".credentials.yaml"));
            }
        }
        let diagnostics = detect_impl(None, Some(&probe_home), Some(&probe_agents));
        eprintln!(
            "dsh_path={:?}\nversion={:?}\nhome={:?} source={}\ndesktop={:?}\nacp={} detail={}\nmodels={:?}\nsessions={:?}",
            diagnostics.dsh_path, diagnostics.dsh_version, diagnostics.dsh_home, diagnostics.dsh_home_source,
            diagnostics.desktop_install, diagnostics.acp_available, diagnostics.acp_detail,
            diagnostics.models, diagnostics.sessions
        );
        assert!(diagnostics.error.is_none(), "诊断错误：{:?}", diagnostics.error);
        assert!(diagnostics.dsh_path.is_some(), "应自动找到 dsh");
        assert_eq!(diagnostics.dsh_version.as_deref(), Some("0.3.0-rc.3"));
        assert!(diagnostics.dsh_home.is_some());
        assert!(diagnostics.sessions.is_some());
        assert!(diagnostics.acp_available, "ACP 应可用：{}", diagnostics.acp_detail);
        assert_eq!(diagnostics.protocol_version, Some(1));
        assert!(!diagnostics.models.is_empty(), "应读取到模型列表");
        assert!(diagnostics.model_options.iter().all(|item| !item.value.contains("v4-flash")), "旧 v4-flash 不应暴露");
        assert!(diagnostics.model_options.iter().all(|item| item.group == "deepseek-account"), "只使用 DeepSeek Account 来源");
        assert!(std::path::Path::new(diagnostics.dsh_path.as_deref().unwrap()).is_file());
        // 诊断创建的临时会话会在结束前清理，不应改变用户的会话数量。
        assert_eq!(count_sessions(home.as_deref()), sessions_before, "诊断不应在 DSH_HOME/sessions 留下会话");
        let _ = std::fs::remove_dir_all(&temp);
    }
}
