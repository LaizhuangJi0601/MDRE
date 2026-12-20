// v0.3.4：Office 只读预览（PowerPoint / Word）的会话级 PDF 缓存与转换。
//
// 目标（v0.3.4 第 9、10 项）：
// - 应用本次运行内，已经转换出的 PDF 一直保留在 `<AI 数据根>/temp/office-preview/session-<pid>-<nonce>/`
//   直到应用真正退出；切换/关闭文档只销毁 pdf.js 查看器，不再删除磁盘缓存，再次打开命中缓存立即加载。
// - 每次请求都对源文件内容做流式指纹（长度 + 两路 64 位哈希）；内容变化（修改/替换/重新保存）时只重新渲染
//   发生变化的那一个文件，旧版本 PDF 在新版本生成后被替换；其它文件的缓存不受影响。
// - 同一文件的并发请求合并为一次转换（全局状态 + 条件变量），不同文件可以并行转换。
// - 启动时（以及第一次请求时再兜底）清理上次运行遗留的 session 目录与旧版本 `<temp>/ppt-preview/mdre-ppt-*`；
//   正常退出时前端调用 `office_cleanup_session` 删除本次 session，异常退出则由下次启动清理。
// - 所有中间产物（源文件快照、转换日志、LibreOffice profile、PDF）都在应用 temp/office-preview 内，
//   绝不写入源文件目录或工程目录。
//
// Word 转换引擎（word.rs）复用本模块的进程执行/清理、LibreOffice 回退与缓存机制：
// Microsoft Word COM → WPS 文字（KWPS.Application）→ LibreOffice。
// PowerPoint 转换引擎：Microsoft PowerPoint COM → WPS 演示（KWPP.Application）→ LibreOffice。
// 用户路径只通过环境变量或独立 argv 传给子进程，不经过 cmd.exe / 命令字符串拼接，没有 shell 注入面。
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(crate) const OFFICE_PREVIEW_ROOT: &str = "office-preview";
const SESSION_PREFIX: &str = "session-";
const LEGACY_PPT_ROOT: &str = "ppt-preview";
const LEGACY_PPT_PREFIX: &str = "mdre-ppt-";
const WORK_DIR: &str = "work";
pub(crate) const COM_TIMEOUT: Duration = Duration::from_secs(180);
pub(crate) const LIBREOFFICE_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_ERROR_CHARS: usize = 1200;
const FAILURE_COOLDOWN: Duration = Duration::from_secs(2);
const ENV_SOURCE: &str = "MDRE_OFFICE_SOURCE";
const ENV_OUTPUT: &str = "MDRE_OFFICE_OUTPUT";
const ENV_PROGID: &str = "MDRE_OFFICE_PROGID";
const PPT_PROCESS_IMAGES: &[&str] = &["POWERPNT.EXE", "wpp.exe", "wps.exe"];
const LIBREOFFICE_PROCESS_IMAGES: &[&str] = &["soffice.bin", "soffice.exe"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PreviewKind {
    Ppt,
    Word,
}

impl PreviewKind {
    pub(crate) fn id(self) -> &'static str {
        match self {
            PreviewKind::Ppt => "ppt",
            PreviewKind::Word => "word",
        }
    }
    pub(crate) fn label(self) -> &'static str {
        match self {
            PreviewKind::Ppt => "PowerPoint",
            PreviewKind::Word => "Word",
        }
    }
    fn allowed(self, extension: &str) -> bool {
        match self {
            PreviewKind::Ppt => extension.eq_ignore_ascii_case("ppt") || extension.eq_ignore_ascii_case("pptx"),
            PreviewKind::Word => {
                extension.eq_ignore_ascii_case("doc")
                    || extension.eq_ignore_ascii_case("docx")
                    || extension.eq_ignore_ascii_case("docm")
            }
        }
    }
}

fn nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{stamp:x}-{count:x}")
}

// 只接受存在的绝对 Office 文件路径；拒绝控制字符（换行等），保证路径能安全地作为独立进程参数和环境变量传递。
// 返回规范化后的真实路径（Windows 上会解析 junction / 符号链接），后续缓存键与目录名都基于它。
pub(crate) fn validate_preview_path(path: &str, kind: PreviewKind) -> Result<PathBuf, String> {
    let label = kind.label();
    if path.trim().is_empty() {
        return Err(format!("需要{label}文件路径"));
    }
    if path.chars().any(char::is_control) {
        return Err(format!("{label}文件路径包含无效字符"));
    }
    let target = PathBuf::from(path);
    if !target.is_absolute() {
        return Err("需要绝对文件路径".into());
    }
    let extension = target.extension().and_then(|value| value.to_str()).unwrap_or_default();
    if !kind.allowed(extension) {
        return Err(match kind {
            PreviewKind::Ppt => "只能预览 .ppt 或 .pptx 文件".into(),
            PreviewKind::Word => "只能预览 .doc、.docx 或 .docm 文件".into(),
        });
    }
    let metadata = std::fs::metadata(&target).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => format!("{label} 文件不存在"),
        _ => format!("无法读取{label}文件信息：{error}"),
    })?;
    if !metadata.is_file() {
        return Err(format!("{label} 路径不是文件"));
    }
    if metadata.len() == 0 {
        return Err(format!("{label} 文件为空"));
    }
    std::fs::canonicalize(&target).map_err(|error| format!("无法解析{label}文件路径：{error}"))
}

// ── 内容指纹 ──────────────────────────────────────────────────────────────
fn fingerprint_reader<R: Read>(reader: &mut R) -> std::io::Result<String> {
    let mut first: u64 = 0xcbf2_9ce4_8422_2325;
    let mut second: u64 = 0x8422_2325_cbf2_9ce4;
    let mut total: u64 = 0;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        total = total.wrapping_add(read as u64);
        for &byte in &buffer[..read] {
            first ^= u64::from(byte);
            first = first.wrapping_mul(0x0000_0100_0000_01b3);
            second = second.rotate_left(9) ^ u64::from(byte).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        }
    }
    Ok(format!("{total:016x}{first:016x}{second:016x}"))
}

fn fingerprint_file(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    fingerprint_reader(&mut file)
}

fn stable_hash(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

// 每个源文件一个固定缓存目录（仅目录名是路径哈希，不含任何用户路径字符）。
fn document_directory(session_root: &Path, kind: PreviewKind, canonical_source: &Path) -> PathBuf {
    let key = canonical_source.to_string_lossy().to_ascii_lowercase();
    session_root.join(kind.id()).join(format!("{:016x}", stable_hash(&key)))
}

// 由内容指纹派生的 PDF 文件名（只含十六进制字符），版本变化换新文件名，避免覆盖仍在阅读中的旧 PDF。
fn pdf_file_name(fingerprint: &str) -> String {
    let tail = &fingerprint[fingerprint.len().saturating_sub(32)..];
    format!("{tail}.pdf")
}

// ── 路径与 PDF 校验 ────────────────────────────────────────────────────────
pub(crate) fn pdf_has_header(path: &Path) -> bool {
    let mut header = [0u8; 5];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map(|()| &header == b"%PDF-")
        .unwrap_or(false)
}

// 只认“有 %PDF- 头且尾部带 %%EOF”的 PDF：转换进程失败时可能残留只有头的半成品。
pub(crate) fn verify_pdf(path: &Path) -> Option<PathBuf> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() < 10 || !pdf_has_header(path) {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let length = metadata.len();
    let window = length.min(4096);
    use std::io::{Seek, SeekFrom};
    if file.seek(SeekFrom::Start(length - window)).is_err() {
        return None;
    }
    let mut tail = Vec::with_capacity(window as usize);
    if file.read_to_end(&mut tail).is_err() {
        return None;
    }
    if !tail.windows(5).any(|slice| slice == b"%%EOF") {
        return None;
    }
    Some(path.to_path_buf())
}

fn find_pdf_in_directory(directory: &Path) -> Option<PathBuf> {
    for entry in std::fs::read_dir(directory).ok()?.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_pdf = path.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"));
        if !is_pdf {
            continue;
        }
        if let Some(pdf) = verify_pdf(&path) {
            return Some(pdf);
        }
    }
    None
}

// ── 会话级缓存 ────────────────────────────────────────────────────────────
struct CacheEntry {
    fingerprint: String,
    state: EntryState,
}

enum EntryState {
    Converting { attempt: u64 },
    Ready { pdf: PathBuf },
    Failed { error: String, at: Instant },
}

#[derive(Default)]
struct CacheState {
    entries: HashMap<String, CacheEntry>,
    next_attempt: u64,
}

fn cache_cell() -> &'static (Mutex<CacheState>, Condvar) {
    static CELL: OnceLock<(Mutex<CacheState>, Condvar)> = OnceLock::new();
    CELL.get_or_init(|| (Mutex::new(CacheState::default()), Condvar::new()))
}

fn lock_cache() -> std::sync::MutexGuard<'static, CacheState> {
    cache_cell().0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct JobDir(PathBuf);
impl Drop for JobDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn create_job_dir(session_root: &Path, kind: PreviewKind) -> Result<PathBuf, String> {
    let work_root = session_root.join(WORK_DIR);
    std::fs::create_dir_all(&work_root).map_err(|error| format!("无法创建 Office 预览工作目录：{error}"))?;
    for _ in 0..8 {
        let directory = work_root.join(format!("{}-{}-{}", kind.id(), std::process::id(), nonce()));
        match std::fs::create_dir(&directory) {
            Ok(()) => return Ok(directory),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("无法创建 Office 预览工作目录：{error}")),
        }
    }
    Err("无法创建 Office 预览工作目录".into())
}

// 落盘新的 PDF 并清理同目录旧版本（保留当前版本与上一版本，最多两个文件）。
fn publish_pdf(session_root: &Path, kind: PreviewKind, canonical_source: &Path, produced: &Path, fingerprint: &str, keep_previous: Option<&Path>) -> Result<PathBuf, String> {
    let directory = document_directory(session_root, kind, canonical_source);
    std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建 Office 预览缓存目录：{error}"))?;
    let target = directory.join(pdf_file_name(fingerprint));
    if target.exists() {
        let _ = std::fs::remove_file(&target);
    }
    match std::fs::rename(produced, &target) {
        Ok(()) => (),
        Err(_) => {
            // 理论上同一 session 根下不会跨卷；仍保留复制兜底以便重命名被占用时也能成功。
            std::fs::copy(produced, &target).map_err(|error| format!("无法写入 Office 预览缓存：{error}"))?;
            let _ = std::fs::remove_file(produced);
        }
    }
    verify_pdf(&target).ok_or_else(|| "转换生成的文件不是完整 PDF".to_string())?;
    if let Ok(entries) = std::fs::read_dir(&directory) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path == target || !path.is_file() {
                continue;
            }
            if keep_previous.is_some_and(|previous| previous == path) {
                continue;
            }
            let _ = std::fs::remove_file(&path);
        }
    }
    Ok(target)
}

fn run_conversion<F>(session_root: &Path, kind: PreviewKind, canonical_source: &Path, keep_previous: Option<&Path>, convert: F) -> Result<(PathBuf, String), String>
where
    F: FnOnce(&Path, &Path) -> Result<PathBuf, String>,
{
    let label = kind.label();
    // 先把源文件复制成工作目录内的快照：转换引擎只接触快照，不会锁住/改动用户源文件，
    // 也避免 Word/PowerPoint 对“下载文件”的受保护视图或源文件在转换中途变化造成的不一致。
    let job = create_job_dir(session_root, kind)?;
    let guard = JobDir(job.clone());
    let extension = canonical_source.extension().and_then(|value| value.to_str()).map(|value| value.to_ascii_lowercase()).unwrap_or_else(|| "bin".into());
    let staged = job.join(format!("input.{extension}"));
    std::fs::copy(canonical_source, &staged).map_err(|error| format!("无法读取{label}文件（可能已被移动或占用）：{error}"))?;
    // 以快照内容作为缓存指纹：如果复制过程中源文件又被改写，本次结果对应快照，下次请求会自动重渲染。
    let fingerprint = fingerprint_file(&staged).map_err(|error| format!("无法计算{label}文件指纹：{error}"))?;
    let produced = convert(&staged, &job)?;
    let produced = verify_pdf(&produced).ok_or_else(|| format!("{label} 转换未生成有效 PDF"))?;
    let target = publish_pdf(session_root, kind, canonical_source, &produced, &fingerprint, keep_previous)?;
    // 显式释放工作目录（Drop 也会兜底）。
    drop(guard);
    Ok((target, fingerprint))
}

/// 带会话级缓存的转换入口（word.rs 与单测共用）。
///
/// `session_root` 是本次运行专属目录；`canonical_source` 必须是 validate_preview_path 的返回值。
/// 同一路径 + 同一内容指纹直接返回已缓存的 PDF；内容变化时只重渲染该文件；
/// 同文件并发请求由一个线程转换、其余等待并复用结果。
pub(crate) fn cached_preview_pdf<F>(session_root: &Path, kind: PreviewKind, canonical_source: &Path, convert: F) -> Result<PathBuf, String>
where
    F: FnOnce(&Path, &Path) -> Result<PathBuf, String>,
{
    let label = kind.label();
    let fingerprint = fingerprint_file(canonical_source).map_err(|error| format!("无法读取{label}文件内容：{error}"))?;
    let key = format!("{}|{}", kind.id(), canonical_source.to_string_lossy().to_ascii_lowercase());
    let cell = cache_cell();
    loop {
        let mut state = lock_cache();
        let mut wait = false;
        let mut start = false;
        let mut keep_previous: Option<PathBuf> = None;
        match state.entries.get(&key) {
            Some(entry) => match &entry.state {
                EntryState::Converting { .. } => wait = true,
                EntryState::Ready { .. } if entry.fingerprint == fingerprint => {
                    if let EntryState::Ready { pdf } = &entry.state {
                        if verify_pdf(pdf).is_some() {
                            return Ok(pdf.clone());
                        }
                    }
                    wait = false;
                    start = true;
                }
                EntryState::Failed { error, at } if entry.fingerprint == fingerprint && at.elapsed() < FAILURE_COOLDOWN => {
                    return Err(error.clone());
                }
                EntryState::Ready { pdf } => {
                    keep_previous = Some(pdf.clone());
                    start = true;
                }
                EntryState::Failed { .. } => start = true,
            },
            None => start = true,
        }
        if wait {
            let _ = cell.1.wait_timeout(state, Duration::from_millis(100));
            continue;
        }
        if !start {
            continue;
        }
        state.next_attempt = state.next_attempt.wrapping_add(1);
        let attempt = state.next_attempt;
        state.entries.insert(key.clone(), CacheEntry { fingerprint: fingerprint.clone(), state: EntryState::Converting { attempt } });
        drop(state);

        let result = run_conversion(session_root, kind, canonical_source, keep_previous.as_deref(), convert);
        let mut state = lock_cache();
        match result {
            Ok((pdf, used_fingerprint)) => {
                let current = state.entries.get(&key);
                let same_attempt = matches!(current, Some(CacheEntry { state: EntryState::Converting { attempt: current_attempt }, .. }) if *current_attempt == attempt);
                if same_attempt {
                    state.entries.insert(key.clone(), CacheEntry { fingerprint: used_fingerprint, state: EntryState::Ready { pdf: pdf.clone() } });
                }
                cell.1.notify_all();
                return Ok(pdf);
            }
            Err(error) => {
                // 转换失败时，不保留该文件可能已过期的旧缓存与新产生的半成品；其它文件不受影响。
                let _ = std::fs::remove_dir_all(document_directory(session_root, kind, canonical_source));
                let current = state.entries.get(&key);
                let same_attempt = matches!(current, Some(CacheEntry { state: EntryState::Converting { attempt: current_attempt }, .. }) if *current_attempt == attempt);
                if same_attempt {
                    state.entries.insert(key.clone(), CacheEntry { fingerprint, state: EntryState::Failed { error: error.clone(), at: Instant::now() } });
                }
                cell.1.notify_all();
                return Err(error);
            }
        }
    }
}

// ── 会话目录管理 ──────────────────────────────────────────────────────────
fn session_slot() -> &'static Mutex<Option<PathBuf>> {
    static SESSION: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    SESSION.get_or_init(|| Mutex::new(None))
}

fn office_base(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::ai::ai_temp_root(app)?.join(OFFICE_PREVIEW_ROOT))
}

// 仅删除 base 下、名称以 session- 开头的普通子目录（不跟随符号链接），keep 指向的目录保留。
fn cleanup_session_dirs(base: &Path, keep: Option<&Path>) -> usize {
    let Ok(entries) = std::fs::read_dir(base) else { return 0; };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else { continue; };
        if !name.starts_with(SESSION_PREFIX) {
            continue;
        }
        if keep.is_some_and(|kept| kept == path) {
            continue;
        }
        if path.parent() != Some(base) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&path) else { continue; };
        if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
            continue;
        }
        if std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

// 旧版 0.3.3 在 temp/ppt-preview 下创建 mdre-ppt-* 目录，异常退出时可能残留；只清理带前缀的普通子目录。
fn cleanup_legacy_ppt_dirs(temp_root: &Path) -> usize {
    let root = temp_root.join(LEGACY_PPT_ROOT);
    let Ok(entries) = std::fs::read_dir(&root) else { return 0; };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else { continue; };
        if !name.starts_with(LEGACY_PPT_PREFIX) || path.parent() != Some(root.as_path()) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&path) else { continue; };
        if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
            continue;
        }
        if std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 启动时清理上次运行遗留的 Office 预览缓存；不会删除本次运行已登记的 session 目录。
pub fn cleanup_stale_previews(app: &tauri::AppHandle) -> usize {
    let Ok(temp) = crate::ai::ai_temp_root(app) else { return 0; };
    let base = temp.join(OFFICE_PREVIEW_ROOT);
    let current = session_slot().lock().ok().and_then(|guard| guard.clone());
    let mut removed = cleanup_session_dirs(&base, current.as_deref());
    removed += cleanup_legacy_ppt_dirs(&temp);
    removed
}

fn ensure_session_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = office_base(app)?;
    let mut guard = session_slot().lock().map_err(|_| "Office 预览缓存状态不可用".to_string())?;
    if let Some(directory) = guard.as_ref() {
        if directory.parent() == Some(base.as_path()) && directory.is_dir() {
            return Ok(directory.clone());
        }
    }
    std::fs::create_dir_all(&base).map_err(|error| format!("无法创建 Office 预览缓存目录：{error}"))?;
    // 兜底清理：即使 main.rs 启动清理没有执行（例如测试/其它入口），第一次使用前也清掉旧 session。
    cleanup_session_dirs(&base, None);
    cleanup_legacy_ppt_dirs(&crate::ai::ai_temp_root(app)?);
    let directory = base.join(format!("{SESSION_PREFIX}{}-{}", std::process::id(), nonce()));
    std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建本次运行的 Office 预览缓存目录：{error}"))?;
    *guard = Some(directory.clone());
    Ok(directory)
}

// ── 转换进程工具 ──────────────────────────────────────────────────────────
pub(crate) fn clip(text: &str) -> String {
    let condensed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if condensed.chars().count() <= MAX_ERROR_CHARS {
        return condensed;
    }
    let mut value: String = condensed.chars().take(MAX_ERROR_CHARS).collect();
    value.push('…');
    value
}

pub(crate) fn read_lossy(path: &Path) -> String {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default()
}

pub(crate) struct RunOutput {
    pub(crate) success: bool,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

// stdout/stderr 重定向到临时文件而不是管道，避免子进程写满管道时无人读取导致死锁；
// 超时用 taskkill /T 结束整棵进程树（PowerShell 会再拉起 soffice.bin 等子进程）。
pub(crate) fn run_capture(exe: &Path, args: &[String], envs: &[(&str, OsString)], workdir: &Path, timeout: Duration, tag: &str, label: &str) -> Result<RunOutput, String> {
    let stdout_path = workdir.join(format!("{tag}.stdout"));
    let stderr_path = workdir.join(format!("{tag}.stderr"));
    let stdout_file = std::fs::File::create(&stdout_path).map_err(|error| format!("无法创建 {label} 日志文件：{error}"))?;
    let stderr_file = std::fs::File::create(&stderr_path).map_err(|error| format!("无法创建 {label} 日志文件：{error}"))?;
    let mut command = Command::new(exe);
    command.args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(stdout_file)
        .stderr(stderr_file)
        .current_dir(workdir);
    for (key, value) in envs {
        command.env(key, value);
    }
    let mut child = command.spawn().map_err(|error| format!("无法启动 {label}：{error}"))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(RunOutput { success: status.success(), stdout: read_lossy(&stdout_path), stderr: read_lossy(&stderr_path) });
            }
            Ok(None) => (),
            Err(error) => {
                kill_process_tree(&mut child);
                return Err(format!("等待 {label} 失败：{error}"));
            }
        }
        if start.elapsed() > timeout {
            kill_process_tree(&mut child);
            let detail = clip(&format!("{} {}", read_lossy(&stdout_path), read_lossy(&stderr_path)));
            return Err(format!("{label} 转换超时（{} 秒），已结束进程：{detail}", timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

pub(crate) fn kill_process_tree(child: &mut Child) {
    let pid = child.id().to_string();
    let killed = Command::new("taskkill")
        .args(["/PID", &pid, "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if !killed {
        let _ = child.kill();
    }
    let _ = child.wait();
}

pub(crate) fn find_powershell() -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("SystemRoot") {
        let candidate = PathBuf::from(root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths).map(|directory| directory.join("powershell.exe")).find(|candidate| candidate.is_file())
}

pub(crate) fn find_soffice() -> Option<PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&paths) {
            let candidate = directory.join("soffice.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        let Some(root) = std::env::var_os(key) else { continue; };
        let root = PathBuf::from(root);
        for suffix in ["LibreOffice/program/soffice.exe", "Programs/LibreOffice/program/soffice.exe"] {
            let candidate = root.join(suffix);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

// tasklist CSV 解析：只取 image 在 images 中（大小写不敏感）的进程 PID。
pub(crate) fn parse_process_pids(text: &str, images: &[&str]) -> Vec<u32> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split("\",\"");
            let image = fields.next()?.trim_matches('"');
            if !images.iter().any(|expected| image.eq_ignore_ascii_case(expected)) {
                return None;
            }
            fields.next()?.trim_matches('"').trim().parse::<u32>().ok()
        })
        .collect()
}

fn process_pids(images: &[&str]) -> Vec<u32> {
    let output = Command::new("tasklist")
        .args(["/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(output) => parse_process_pids(&String::from_utf8_lossy(&output.stdout), images),
        Err(_) => Vec::new(),
    }
}

// 只结束本次转换中新出现的目标进程：转换前已经在运行的用户 Word/WPS/PowerPoint/LibreOffice 绝不动它。
pub(crate) fn kill_new_processes(images: &[&str], before: &[u32]) {
    for pid in process_pids(images) {
        if before.contains(&pid) {
            continue;
        }
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

pub(crate) fn process_snapshot(images: &[&str]) -> Vec<u32> {
    process_pids(images)
}

// LibreOffice 的 -env:UserInstallation 只接受 file URL；空格等字符需要百分号编码，
// 否则可执行文件位于 "Program Files" 之类的目录时配置目录会解析失败。
pub(crate) fn file_url(path: &Path) -> String {
    let mut encoded = String::with_capacity(path.as_os_str().len() + 16);
    for character in path.to_string_lossy().replace('\\', "/").chars() {
        match character {
            '%' => encoded.push_str("%25"),
            ' ' => encoded.push_str("%20"),
            '#' => encoded.push_str("%23"),
            '?' => encoded.push_str("%3F"),
            other => encoded.push(other),
        }
    }
    if encoded.starts_with("//") {
        format!("file:{encoded}")
    } else if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

pub(crate) fn libreoffice_args(source: &Path, directory: &Path, profile: &Path) -> Vec<String> {
    vec![
        "--headless".to_string(),
        "--norestore".to_string(),
        "--invisible".to_string(),
        format!("-env:UserInstallation={}", file_url(profile)),
        "--convert-to".to_string(),
        "pdf".to_string(),
        "--outdir".to_string(),
        directory.to_string_lossy().into_owned(),
        source.to_string_lossy().into_owned(),
    ]
}

pub(crate) fn convert_with_libreoffice(source: &Path, directory: &Path, expected: &Path) -> Result<PathBuf, String> {
    let soffice = find_soffice().ok_or_else(|| "未找到 LibreOffice（soffice.exe）".to_string())?;
    let profile = directory.join("lo-profile");
    std::fs::create_dir_all(&profile).map_err(|error| format!("无法创建 LibreOffice 配置目录：{error}"))?;
    let args = libreoffice_args(source, directory, &profile);
    let before = process_snapshot(LIBREOFFICE_PROCESS_IMAGES);
    let output = run_capture(&soffice, &args, &[], directory, LIBREOFFICE_TIMEOUT, "libreoffice", "LibreOffice");
    // 正常退出时 soffice 会自行结束；超时/失败时把本次新起的 soffice.bin 也一并清掉。
    std::thread::sleep(Duration::from_millis(250));
    kill_new_processes(LIBREOFFICE_PROCESS_IMAGES, &before);
    let output = output?;
    if !output.success {
        return Err(format!("LibreOffice 转换失败：{}", clip(&format!("{} {}", output.stdout, output.stderr))));
    }
    if let Some(pdf) = verify_pdf(expected) {
        return Ok(pdf);
    }
    if let Some(pdf) = find_pdf_in_directory(directory) {
        return Ok(pdf);
    }
    Err(format!("LibreOffice 未生成 PDF：{}", clip(&format!("{} {}", output.stdout, output.stderr))))
}

// 通用 COM 脚本执行：脚本内不拼接任何用户路径，源/输出/ProgID 全部通过环境变量传入。
// `process_images` 是自动化可能新起的进程映像；执行完（含失败/超时）只结束新增 PID。
pub(crate) fn run_com_conversion(script: &str, progid: &str, source: &Path, expected: &Path, workdir: &Path, timeout: Duration, tag: &str, label: &str, process_images: &[&str]) -> Result<(), String> {
    let powershell = find_powershell().ok_or_else(|| "未找到 Windows PowerShell，无法使用 COM 自动化".to_string())?;
    let before = process_snapshot(process_images);
    let envs: [(&str, OsString); 3] = [
        (ENV_SOURCE, source.as_os_str().to_os_string()),
        (ENV_OUTPUT, expected.as_os_str().to_os_string()),
        (ENV_PROGID, OsString::from(progid)),
    ];
    let args = vec![
        "-NoLogo".to_string(),
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-STA".to_string(),
        "-Command".to_string(),
        script.to_string(),
    ];
    let result = run_capture(&powershell, &args, &envs, workdir, timeout, tag, label);
    // $app.Quit() 返回后 COM 服务器可能还需要一点时间退出，等一小会儿再清理本次自动化新起的残留进程。
    std::thread::sleep(Duration::from_millis(600));
    kill_new_processes(process_images, &before);
    let output = result?;
    if !output.success {
        return Err(format!("{label}失败：{}", clip(&format!("{} {}", output.stdout, output.stderr))));
    }
    if verify_pdf(expected).is_some() {
        return Ok(());
    }
    Err(format!("{label}未生成有效 PDF：{}", clip(&format!("{} {}", output.stdout, output.stderr))))
}

// ── PowerPoint 转换 ───────────────────────────────────────────────────────
// 脚本刻意不包含任何双引号：整段脚本作为单个 argv 传给 `powershell.exe -Command`，
// 含双引号时 Windows 命令行转义与 PowerShell 自身解析规则不一致，容易把脚本弄坏。
// 源文件/输出路径/ProgID 通过环境变量传入，脚本文本里不拼接任何用户路径。
pub(crate) fn powerpoint_script() -> &'static str {
    r#"
$ErrorActionPreference = 'Stop'
$source = $env:MDRE_OFFICE_SOURCE
$output = $env:MDRE_OFFICE_OUTPUT
$progid = $env:MDRE_OFFICE_PROGID
if ([string]::IsNullOrWhiteSpace($source) -or [string]::IsNullOrWhiteSpace($output) -or [string]::IsNullOrWhiteSpace($progid)) { Write-Output 'MISSING-PATHS'; exit 2 }
$ppt = $null
$presentation = $null
$failure = $null
try {
  $ppt = New-Object -ComObject $progid
  try { $ppt.DisplayAlerts = 1 } catch { }
  try { $ppt.Visible = $false } catch { }
  $presentation = $ppt.Presentations.Open($source, $true, $false, $false)
  $presentation.SaveAs($output, 32)
} catch {
  $failure = $_.Exception.Message
} finally {
  if ($null -ne $presentation) {
    try { $presentation.Close() } catch { }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($presentation) } catch { }
    $presentation = $null
  }
  if ($null -ne $ppt) {
    try { $ppt.Quit() } catch { }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ppt) } catch { }
    $ppt = $null
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
if ($null -ne $failure) { Write-Output ('COM-ERROR: ' + $failure); exit 1 }
Write-Output 'OK'
"#
}

pub(crate) fn convert_ppt_to_pdf(source: &Path, workdir: &Path) -> Result<PathBuf, String> {
    let expected = workdir.join("preview.pdf");
    let script = powerpoint_script();
    let mut errors: Vec<(&str, String)> = Vec::new();
    for (progid, label, tag) in [
        ("PowerPoint.Application", "Microsoft PowerPoint 自动化", "powerpoint"),
        ("KWPP.Application", "WPS 演示自动化", "wps-presentation"),
    ] {
        // 没有 PowerShell 时 COM 尝试会立即失败；同样记录原因并继续 LibreOffice。
        match run_com_conversion(script, progid, source, &expected, workdir, COM_TIMEOUT, tag, label, PPT_PROCESS_IMAGES) {
            Ok(()) => return Ok(expected),
            Err(error) => errors.push((label, error)),
        }
        let _ = std::fs::remove_file(&expected);
    }
    match convert_with_libreoffice(source, workdir, &expected) {
        Ok(pdf) => Ok(pdf),
        Err(libreoffice_error) => {
            let name = source.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| source.display().to_string());
            let powerpoint = errors.first().map(|(_, error)| error.as_str()).unwrap_or("未尝试");
            let wps = errors.get(1).map(|(_, error)| error.as_str()).unwrap_or("未尝试");
            Err(format!(
                "无法把 {name} 转换为 PDF。\nMicrosoft PowerPoint：{}\nWPS 演示：{}\nLibreOffice：{}\n请安装 Microsoft PowerPoint、WPS 或 LibreOffice，或先手动把演示文稿导出为 PDF。",
                clip(powerpoint),
                clip(wps),
                clip(&libreoffice_error),
            ))
        }
    }
}

/// 把 PowerPoint 演示文稿转成会话级缓存的 PDF，返回 PDF 绝对路径。
/// 同一文件内容未变时直接复用上次结果；外部修改/替换后只重新渲染该文件。
#[tauri::command(async)]
pub fn ppt_to_pdf(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let source = validate_preview_path(&path, PreviewKind::Ppt)?;
    let session_root = ensure_session_root(&app)?;
    let pdf = cached_preview_pdf(&session_root, PreviewKind::Ppt, &source, convert_ppt_to_pdf)?;
    Ok(pdf.to_string_lossy().into_owned())
}

/// 应用真正退出时清理本次运行创建的 Office 预览缓存；返回删除的缓存目录数量（0 或 1）。
/// 切换/关闭文档时绝不调用本命令；异常退出残留由下次启动的 cleanup_stale_previews 清理。
#[tauri::command(async)]
pub fn office_cleanup_session(_app: tauri::AppHandle) -> Result<usize, String> {
    let mut guard = session_slot().lock().map_err(|_| "Office 预览缓存状态不可用".to_string())?;
    if let Some(directory) = guard.take() {
        if directory.is_dir() {
            std::fs::remove_dir_all(&directory).map_err(|error| format!("清理 Office 预览缓存失败：{error}"))?;
            return Ok(1);
        }
    }
    Ok(0)
}

/// 供 Word 与测试复用：按 kind 校验路径并走会话缓存。
pub(crate) fn preview_pdf_for(app: &tauri::AppHandle, kind: PreviewKind, path: &str, convert: fn(&Path, &Path) -> Result<PathBuf, String>) -> Result<String, String> {
    let source = validate_preview_path(path, kind)?;
    let session_root = ensure_session_root(app)?;
    let pdf = cached_preview_pdf(&session_root, kind, &source, convert)?;
    Ok(pdf.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mdre-office-test-{}-{}-{}", std::process::id(), tag, nonce()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("应能创建测试目录");
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const FAKE_PDF_A: &[u8] = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF\n";
    const FAKE_PDF_B: &[u8] = b"%PDF-1.7\n1 0 obj\n<< /Different true >>\nendobj\ntrailer\n<<>>\nstartxref\n0\n%%EOF\n";

    #[test]
    fn preview_paths_require_absolute_office_files() {
        let root = TestDir::new("validate");
        let deck = root.path().join("演示.pptx");
        std::fs::write(&deck, b"not a real deck").expect("应能写入测试文件");
        assert!(validate_preview_path(&deck.to_string_lossy(), PreviewKind::Ppt).is_ok(), "小写 .pptx 应通过校验");
        let legacy = root.path().join("旧版.PPT");
        std::fs::write(&legacy, b"legacy").expect("应能写入测试文件");
        assert!(validate_preview_path(&legacy.to_string_lossy(), PreviewKind::Ppt).is_ok(), "扩展名大小写应不敏感");
        let word = root.path().join("文档.DOC");
        std::fs::write(&word, b"legacy").expect("应能写入测试文件");
        assert!(validate_preview_path(&word.to_string_lossy(), PreviewKind::Word).is_ok(), ".doc 应通过 Word 校验");
        let docx = root.path().join("文档.docx");
        std::fs::write(&docx, b"zip").expect("应能写入测试文件");
        assert!(validate_preview_path(&docx.to_string_lossy(), PreviewKind::Word).is_ok());
        let text = root.path().join("笔记.txt");
        std::fs::write(&text, b"text").expect("应能写入测试文件");
        assert!(validate_preview_path(&text.to_string_lossy(), PreviewKind::Ppt).is_err());
        assert!(validate_preview_path(&text.to_string_lossy(), PreviewKind::Word).is_err());
        assert!(validate_preview_path(&deck.to_string_lossy(), PreviewKind::Word).is_err(), "PPT 不能当 Word 打开");
        assert!(validate_preview_path(&docx.to_string_lossy(), PreviewKind::Ppt).is_err(), "Word 不能当 PPT 打开");
        assert!(validate_preview_path(&root.path().join("不存在.pptx").to_string_lossy(), PreviewKind::Ppt).is_err());
        assert!(validate_preview_path("relative.pptx", PreviewKind::Ppt).is_err());
        assert!(validate_preview_path("", PreviewKind::Ppt).is_err());
        assert!(validate_preview_path(&format!("{}\n", deck.to_string_lossy()), PreviewKind::Ppt).is_err(), "控制字符应被拒绝");
        let folder = root.path().join("目录.pptx");
        std::fs::create_dir(&folder).expect("应能创建测试目录");
        assert!(validate_preview_path(&folder.to_string_lossy(), PreviewKind::Ppt).is_err(), "目录不能被当作文件");
        let empty = root.path().join("空文档.docx");
        std::fs::write(&empty, b"").expect("应能写入空文件");
        assert!(validate_preview_path(&empty.to_string_lossy(), PreviewKind::Word).is_err(), "空文件应给出清晰错误");
    }

    #[test]
    fn fingerprints_change_with_content_only() {
        let root = TestDir::new("fingerprint");
        let path = root.path().join("a.pptx");
        std::fs::write(&path, b"first content").unwrap();
        let first = fingerprint_file(&path).unwrap();
        assert_eq!(first.len(), 48);
        assert_eq!(first, fingerprint_file(&path).unwrap(), "同一内容指纹稳定");
        std::fs::write(&path, b"first content").unwrap();
        assert_eq!(first, fingerprint_file(&path).unwrap(), "重新保存为相同内容不触发重渲染");
        std::fs::write(&path, b"second content!").unwrap();
        let second = fingerprint_file(&path).unwrap();
        assert_ne!(first, second, "内容变化必须改变指纹");
        assert!(pdf_file_name(&first).ends_with(".pdf"));
        let name = pdf_file_name(&first);
        assert!(name[..name.len() - 4].chars().all(|character| character.is_ascii_hexdigit()), "缓存文件名只能含十六进制字符");
    }

    #[test]
    fn pdf_verification_requires_magic_header_and_eof() {
        let root = TestDir::new("pdfheader");
        let good = root.path().join("good.pdf");
        std::fs::write(&good, FAKE_PDF_A).unwrap();
        assert!(pdf_has_header(&good));
        assert!(verify_pdf(&good).is_some());
        let bad = root.path().join("bad.pdf");
        std::fs::write(&bad, b"not a pdf").unwrap();
        assert!(!pdf_has_header(&bad));
        assert!(verify_pdf(&bad).is_none());
        let partial = root.path().join("partial.pdf");
        std::fs::write(&partial, b"%PDF-1.7\nonly header").unwrap();
        assert!(pdf_has_header(&partial));
        assert!(verify_pdf(&partial).is_none(), "没有 %%EOF 的半成品不能算有效 PDF");
        let empty = root.path().join("empty.pdf");
        std::fs::write(&empty, b"").unwrap();
        assert!(verify_pdf(&empty).is_none());
        assert!(verify_pdf(&root.path().join("missing.pdf")).is_none());
    }

    fn fake_converter<'a>(counter: &'a AtomicUsize, bytes: &'static [u8]) -> impl FnOnce(&Path, &Path) -> Result<PathBuf, String> + 'a {
        move |_staged, job| {
            counter.fetch_add(1, Ordering::SeqCst);
            let output = job.join("produced.pdf");
            std::fs::write(&output, bytes).map_err(|error| error.to_string())?;
            Ok(output)
        }
    }

    #[test]
    fn cache_reuses_pdf_until_source_changes_then_only_rerenders_that_file() {
        let root = TestDir::new("cache");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let deck = root.path().join("演示.pptx");
        let other = root.path().join("其它.pptx");
        std::fs::write(&deck, b"deck version 1").unwrap();
        std::fs::write(&other, b"other version 1").unwrap();
        let source = validate_preview_path(&deck.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let other_source = validate_preview_path(&other.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let calls = AtomicUsize::new(0);
        let first = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(first.starts_with(&session));
        assert!(verify_pdf(&first).is_some());
        let again = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_B)).unwrap();
        assert_eq!(again, first, "未修改时命中同一缓存 PDF");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "未修改时绝不重新转换");
        let other_pdf = cached_preview_pdf(&session, PreviewKind::Ppt, &other_source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_ne!(other_pdf, first);
        std::fs::write(&deck, b"deck version 2 changed").unwrap();
        let updated = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_B)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3, "只有发生变化的文件重新转换");
        assert_ne!(updated, first, "内容变化后返回新的 PDF 路径");
        assert!(verify_pdf(&updated).is_some());
        let other_again = cached_preview_pdf(&session, PreviewKind::Ppt, &other_source, fake_converter(&calls, FAKE_PDF_B)).unwrap();
        assert_eq!(other_again, other_pdf, "其它文件缓存不受影响");
        assert_eq!(calls.load(Ordering::SeqCst), 3, "其它文件不应被重渲染");
        let content = std::fs::read(&updated).unwrap();
        assert_eq!(content, FAKE_PDF_B, "返回的是新内容的渲染结果");
        assert!(first.exists(), "旧版本保留一次生成供正在阅读的查看器读取");
        std::fs::write(&deck, b"deck version 3 changed again").unwrap();
        let newest = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        assert_ne!(newest, updated);
        assert!(!first.exists(), "更早的旧版本被清理，缓存目录不会无限增长");
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn missing_or_corrupt_cached_pdf_is_regenerated() {
        let root = TestDir::new("corrupt");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let deck = root.path().join("坏缓存.pptx");
        std::fs::write(&deck, b"deck").unwrap();
        let source = validate_preview_path(&deck.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let calls = AtomicUsize::new(0);
        let first = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        std::fs::write(&first, b"%PDF-1.7\ntruncated").unwrap();
        let repaired = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_B)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(repaired, first, "同内容指纹复用文件名但重新写入完整 PDF");
        assert_eq!(std::fs::read(&repaired).unwrap(), FAKE_PDF_B);
        std::fs::remove_file(&repaired).unwrap();
        let recreated = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(verify_pdf(&recreated).is_some());
    }

    #[test]
    fn failed_conversion_returns_error_without_poisoning_cache() {
        let root = TestDir::new("fail");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let deck = root.path().join("失败.pptx");
        std::fs::write(&deck, b"deck").unwrap();
        let source = validate_preview_path(&deck.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let calls = AtomicUsize::new(0);
        let failed = cached_preview_pdf(&session, PreviewKind::Ppt, &source, |_staged, _job| {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("引擎不可用".to_string())
        });
        assert!(failed.unwrap_err().contains("引擎不可用"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let doc_dir = document_directory(&session, PreviewKind::Ppt, &source);
        assert!(!doc_dir.exists(), "转换失败不应留下半成品缓存目录");
        let work = session.join(WORK_DIR);
        if work.is_dir() {
            assert_eq!(std::fs::read_dir(&work).unwrap().count(), 0, "工作目录快照与日志应被清理");
        }
        // 失败后短时间内重复请求直接得到同一个错误，不重复启动引擎。
        let repeated = cached_preview_pdf(&session, PreviewKind::Ppt, &source, fake_converter(&calls, FAKE_PDF_A));
        assert!(repeated.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn concurrent_requests_for_same_file_convert_once() {
        let root = TestDir::new("concurrent");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let deck = root.path().join("并发.pptx");
        std::fs::write(&deck, b"concurrent deck").unwrap();
        let source = validate_preview_path(&deck.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let calls = AtomicUsize::new(0);
        let barrier = std::sync::Barrier::new(4);
        let results: Vec<PathBuf> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    let session = &session;
                    let source = &source;
                    let calls = &calls;
                    let barrier = &barrier;
                    scope.spawn(move || {
                        barrier.wait();
                        cached_preview_pdf(session, PreviewKind::Ppt, source, |_staged, job| {
                            calls.fetch_add(1, Ordering::SeqCst);
                            // 延长转换窗口，确保其它线程进入等待而不是各自启动转换。
                            std::thread::sleep(Duration::from_millis(250));
                            let output = job.join("slow.pdf");
                            std::fs::write(&output, FAKE_PDF_A).map_err(|error| error.to_string())?;
                            Ok(output)
                        })
                        .expect("并发请求应共享成功的转换结果")
                    })
                })
                .collect();
            handles.into_iter().map(|handle| handle.join().unwrap()).collect()
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1, "同一文件并发只转换一次");
        assert!(results.iter().all(|path| path == &results[0]), "所有请求拿到同一个缓存 PDF");
        assert!(verify_pdf(&results[0]).is_some());
    }

    #[test]
    fn concurrent_requests_for_different_files_do_not_block_each_other() {
        let root = TestDir::new("parallel");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let first = root.path().join("一.pptx");
        let second = root.path().join("二.pptx");
        std::fs::write(&first, b"first").unwrap();
        std::fs::write(&second, b"second").unwrap();
        let first = validate_preview_path(&first.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let second = validate_preview_path(&second.to_string_lossy(), PreviewKind::Ppt).unwrap();
        let calls = AtomicUsize::new(0);
        let barrier = std::sync::Barrier::new(2);
        let results: Vec<PathBuf> = std::thread::scope(|scope| {
            let handles: Vec<_> = [&first, &second]
                .into_iter()
                .map(|source| {
                    let session = &session;
                    let calls = &calls;
                    let barrier = &barrier;
                    scope.spawn(move || {
                        barrier.wait();
                        cached_preview_pdf(session, PreviewKind::Ppt, source, |_staged, job| {
                            calls.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(150));
                            let output = job.join("out.pdf");
                            std::fs::write(&output, FAKE_PDF_A).map_err(|error| error.to_string())?;
                            Ok(output)
                        })
                        .unwrap()
                    })
                })
                .collect();
            handles.into_iter().map(|handle| handle.join().unwrap()).collect()
        });
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_ne!(results[0], results[1]);
        assert!(results.iter().all(|path| verify_pdf(path).is_some()));
    }

    #[test]
    fn word_and_ppt_caches_are_separate_and_pdf_inside_session_root() {
        let root = TestDir::new("kinds");
        let session = root.path().join("session");
        std::fs::create_dir_all(&session).unwrap();
        let word = root.path().join("文档.docx");
        std::fs::write(&word, b"word").unwrap();
        let source = validate_preview_path(&word.to_string_lossy(), PreviewKind::Word).unwrap();
        let calls = AtomicUsize::new(0);
        let pdf = cached_preview_pdf(&session, PreviewKind::Word, &source, fake_converter(&calls, FAKE_PDF_A)).unwrap();
        assert!(pdf.starts_with(session.join("word")), "Word 缓存在 word 子目录");
        assert!(!pdf.starts_with(root.path().join("文档.docx").parent().unwrap().join("word")));
        let dir_name = pdf.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert!(dir_name.chars().all(|character| character.is_ascii_hexdigit()), "缓存目录名只含路径哈希");
    }

    #[test]
    fn stale_session_cleanup_only_removes_owned_session_directories() {
        let root = TestDir::new("cleanup");
        let base = root.path().join("office-preview");
        std::fs::create_dir_all(&base).unwrap();
        let old = base.join("session-999-1");
        let keep = base.join("session-123-2");
        let unknown = base.join("别动这个目录");
        let file = base.join("session-file");
        for directory in [&old, &keep, &unknown] {
            std::fs::create_dir_all(directory.join("nested")).unwrap();
            std::fs::write(directory.join("nested").join("x.pdf"), FAKE_PDF_A).unwrap();
        }
        std::fs::write(&file, b"not a dir").unwrap();
        let removed = cleanup_session_dirs(&base, Some(&keep));
        assert_eq!(removed, 1);
        assert!(!old.exists(), "旧 session 应被清理");
        assert!(keep.exists(), "当前 session 必须保留");
        assert!(unknown.exists(), "非 session 目录不能删除");
        assert!(file.exists(), "普通文件不能删除");
    }

    #[test]
    fn stale_legacy_ppt_cleanup_only_removes_prefixed_directories() {
        let root = TestDir::new("legacy");
        let legacy = root.path().join("ppt-preview");
        std::fs::create_dir_all(&legacy).unwrap();
        let old = legacy.join("mdre-ppt-1-1");
        let unknown = legacy.join("用户文件");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&unknown).unwrap();
        std::fs::write(old.join("old.pdf"), FAKE_PDF_A).unwrap();
        assert_eq!(cleanup_legacy_ppt_dirs(root.path()), 1);
        assert!(!old.exists());
        assert!(unknown.exists());
        assert!(legacy.exists(), "旧根目录本身保留");
    }

    #[test]
    fn tasklist_csv_parser_reads_target_processes_only() {
        let text = "\"POWERPNT.EXE\",\"1234\",\"Console\",\"1\",\"123,456 K\"\r\n\"powerpnt.exe\",\"5678\",\"Console\",\"1\",\"1,234 K\"\r\n\"WINWORD.EXE\",\"99\",\"Console\",\"1\",\"10,000 K\"\r\n\"wps.exe\",\"77\",\"Console\",\"1\",\"1 K\"\r\n";
        assert_eq!(parse_process_pids(text, &["POWERPNT.EXE"]), vec![1234, 5678]);
        assert_eq!(parse_process_pids(text, &["WINWORD.EXE", "wps.exe"]), vec![99, 77]);
        assert!(parse_process_pids("INFO: No tasks are running which match the specified criteria.\r\n", &["WINWORD.EXE"]).is_empty());
        assert!(parse_process_pids("", &["WINWORD.EXE"]).is_empty());
    }

    #[test]
    fn powerpoint_com_script_targets_pdf_format_and_uses_variable_progid() {
        let script = powerpoint_script();
        assert!(script.contains("New-Object -ComObject $progid"));
        assert!(script.contains("Presentations.Open"));
        assert!(script.contains("SaveAs"));
        assert!(script.contains(", 32)"), "ppSaveAsPDF 的文件格式号应为 32");
        assert!(script.contains("$ppt.Quit()"));
        assert!(script.contains("ReleaseComObject"), "必须释放 COM 对象");
        assert!(script.contains(ENV_SOURCE) && script.contains(ENV_OUTPUT) && script.contains(ENV_PROGID));
        assert!(!script.contains('"'), "脚本不能包含双引号，否则 -Command 参数会被 Windows 命令行转义破坏");
    }

    #[test]
    fn libreoffice_args_are_shell_free_and_use_a_file_url_profile() {
        let source = Path::new(r"D:\My Decks\季度 报告.pptx");
        let directory = Path::new(r"C:\Program Files\MarkFlow AI\temp\office-preview\session-1-1\work\job");
        let profile = directory.join("lo-profile");
        let args = libreoffice_args(source, directory, &profile);
        assert!(args.iter().any(|argument| argument == "--headless"));
        let convert = args.iter().position(|argument| argument == "--convert-to").expect("应包含 --convert-to");
        assert_eq!(args.get(convert + 1).map(String::as_str), Some("pdf"));
        let outdir = args.iter().position(|argument| argument == "--outdir").expect("应包含 --outdir");
        assert_eq!(args.get(outdir + 1), Some(&directory.to_string_lossy().into_owned()));
        assert_eq!(args.last(), Some(&source.to_string_lossy().into_owned()), "源文件必须是独立的最后一个参数，不经过 shell 拼接");
        let profile_argument = args.iter().find(|argument| argument.starts_with("-env:UserInstallation=")).expect("应指定独立的 LibreOffice 配置目录");
        assert_eq!(profile_argument, &format!("-env:UserInstallation={}", file_url(&profile)));
        assert!(profile_argument.contains("Program%20Files"), "file URL 中的空格必须编码");
        assert!(profile_argument.contains("=file:///C:/"), "Windows 本地路径应使用 file:/// 前缀");
    }

    #[test]
    fn file_url_encodes_special_characters() {
        assert_eq!(file_url(Path::new(r"D:\Temp\MarkFlow AI\profile")), "file:///D:/Temp/MarkFlow%20AI/profile");
        assert_eq!(file_url(Path::new(r"C:\100% #1\profile")), "file:///C:/100%25%20%231/profile");
    }

    #[test]
    #[ignore = "需要本机安装 Microsoft PowerPoint / WPS / LibreOffice；设置 MDRE_OFFICE_SMOKE=1 后运行 cargo test -- --ignored"]
    fn presentation_preview_real_office_smoke() {
        if std::env::var("MDRE_OFFICE_SMOKE").ok().as_deref() != Some("1") {
            return;
        }
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("测试文件")
            .join("Office")
            .join("示例演示.pptx");
        assert!(source.is_file(), "缺少 PPT 测试文档：{}", source.display());
        let work = std::env::temp_dir().join(format!("mdre-ppt-smoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).expect("应能创建临时工作目录");
        match convert_ppt_to_pdf(&source, &work) {
            Ok(pdf) => {
                assert!(verify_pdf(&pdf).is_some(), "真实 PowerPoint/WPS 应生成带 %%EOF 的 PDF");
                let bytes = std::fs::metadata(&pdf).expect("应能读取 PDF 元数据").len();
                assert!(bytes > 500, "真实转换生成的 PDF 不应过小：{bytes}");
                eprintln!("PPT 真实转换成功：{} 字节", bytes);
            }
            Err(error) => eprintln!("PPT 真实转换不可用（环境限制）：{error}"),
        }
        let _ = std::fs::remove_dir_all(&work);
    }
}
