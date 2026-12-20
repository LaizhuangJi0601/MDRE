// v0.3.2：AI 任务的文件快照、差异对比与回滚。
// 快照保存到 <app_data_dir>/ai/snapshots/<taskId>/：manifest.json 记录原路径与副本位置，
// files/ 下是原始字节副本；任务结束由前端选择 discard（接受结果）或 rollback（撤销改动）。
// 安全约束：taskId 只允许 [A-Za-z0-9_-]{1,64}；只操作快照根与显式额外路径之内，
// 跳过符号链接、隐藏/系统目录与 .git/node_modules/target/.tmp，防止借路径穿越读写根外文件。
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::persistence::atomic_write;

const DEFAULT_MAX_FILES: usize = 10000;
const DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
// 只读文件头判断二进制；文本预览最多 2 MB，超出标记 truncated 交给前端提示。
const BINARY_SAMPLE: usize = 8 * 1024;
const TEXT_LIMIT: u64 = 2 * 1024 * 1024;
// 跳过原因与回滚结果列表都可能很长，限制条数避免一次 IPC 返回几十 MB。
const SKIPPED_LIMIT: usize = 200;
const SKIPPED_PATH_LIMIT: usize = 20_000;
const RESULT_LIMIT: usize = 500;
const EXCLUDED_DIRS: [&str; 12] = [".git", "node_modules", "target", ".tmp", "MarkFlowAI", "webview2", "output", ".markflow", "LaTeXTemplate", "texoutput", "dist", "out"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct SnapshotEntry {
    // 原始绝对路径（显示用）；root 内条目的相对路径另存 relative_path。
    absolute_path: String,
    relative_path: String,
    extra: bool,
    directory: bool,
    existed: bool,
    size: u64,
    binary: bool,
    // 副本相对快照目录的路径，固定形如 files/00001.bin，永不使用用户路径拼接。
    blob: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotManifest {
    schema: u8,
    task_id: String,
    root: String,
    extras: Vec<String>,
    created_at: u64,
    files: usize,
    bytes: u64,
    // 人类可读的跳过原因（前端提示）；完整路径另存 skipped_paths，供 diff/rollback 区分“新增”与“超限未记录”。
    skipped: Vec<String>,
    skipped_paths: Vec<String>,
    // 捕获是否完整：文件过多/目录不可读时为 false，此时无法可靠判定新增文件。
    complete: bool,
    entries: Vec<SnapshotEntry>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    pub task_id: String,
    pub root: String,
    pub created_at: u64,
    pub files: usize,
    pub bytes: u64,
    pub skipped: Vec<String>,
    pub complete: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSummary {
    pub task_id: String,
    pub root: String,
    pub created_at: u64,
    pub files: usize,
    pub bytes: u64,
}

#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum DiffStatus {
    Added,
    Modified,
    Deleted,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub status: DiffStatus,
    pub binary: bool,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub old_size: u64,
    pub new_size: u64,
    // 文本超过 2 MB 只返回前 2 MB，前端据此提示“仅显示部分内容”。
    pub truncated: bool,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RollbackResult {
    pub restored: Vec<String>,
    pub removed: Vec<String>,
    pub failed: Vec<String>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_millis() as u64).unwrap_or(0)
}

// canonicalize 在 Windows 上返回 \\?\ 前缀，写进清单/返回前端前去掉，避免界面出现奇怪前缀。
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") { return PathBuf::from(format!(r"\\{rest}")); }
    if let Some(rest) = text.strip_prefix(r"\\?\") { return PathBuf::from(rest); }
    path.to_path_buf()
}

// Windows 路径大小写不敏感，用统一小写比较，避免同一文件出现“新增 + 删除”两条 diff。
fn path_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}

fn validate_task_id(task_id: &str) -> Result<(), String> {
    let valid = !task_id.is_empty() && task_id.len() <= 64
        && task_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if valid { Ok(()) } else { Err("任务 ID 只能包含字母、数字、下划线和连字符（最多 64 个字符）".into()) }
}

// AI 数据统一放在 MarkFlowAI 根目录的 snapshots 子目录（测试可用 MDRE_DATA_DIR 隔离）。
fn snapshots_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::ai::ai_dir(app, "snapshots")
}

#[cfg(windows)]
fn reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_REPARSE_POINT：符号链接与目录联接都可能指向根目录之外，一律不跟随。
    metadata.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn reparse_point(_metadata: &fs::Metadata) -> bool { false }

fn link_or_reparse(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || reparse_point(metadata)
}

#[cfg(windows)]
fn hidden_or_system(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_HIDDEN(0x2) / FILE_ATTRIBUTE_SYSTEM(0x4)：隐藏或系统目录不纳入快照。
    metadata.file_attributes() & 0x6 != 0
}
#[cfg(not(windows))]
fn hidden_or_system(_metadata: &fs::Metadata) -> bool { false }

// 读文件头判定二进制：含 NUL 或非 UTF-8 即为二进制。末尾被截断的多字节字符不算二进制。
fn binary_sample(sample: &[u8]) -> bool {
    if sample.contains(&0) { return true; }
    match std::str::from_utf8(sample) {
        Ok(_) => false,
        Err(error) => error.error_len().is_some(),
    }
}

fn binary_file(path: &Path) -> Result<bool, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut sample = [0u8; BINARY_SAMPLE];
    let mut filled = 0;
    while filled < BINARY_SAMPLE {
        match file.read(&mut sample[filled..]) {
            Ok(0) => break,
            Ok(count) => filled += count,
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(binary_sample(&sample[..filled]))
}

fn read_limited(path: &Path, limit: u64) -> Result<(Vec<u8>, bool), String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::with_capacity(metadata.len().min(limit) as usize);
    fs::File::open(path).map_err(|error| error.to_string())?.take(limit).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    Ok((bytes, metadata.len() > limit))
}

// 文本预览：二进制或读取失败时不返回文本，避免把乱码/敏感二进制内容交给前端。
fn preview(path: &Path, size: u64, binary: bool) -> (Option<String>, bool) {
    if binary { return (None, false); }
    match read_limited(path, TEXT_LIMIT) {
        Ok((bytes, truncated)) => (Some(String::from_utf8_lossy(&bytes).into_owned()), truncated || size > TEXT_LIMIT),
        Err(_) => (None, false),
    }
}

fn same_content(path: &Path, blob: &Path) -> bool {
    let (Ok(left), Ok(right)) = (fs::metadata(path), fs::metadata(blob)) else { return false; };
    if left.len() != right.len() { return false; }
    let (Ok(mut left), Ok(mut right)) = (fs::File::open(path), fs::File::open(blob)) else { return false; };
    let mut left_buffer = [0u8; 64 * 1024];
    let mut right_buffer = [0u8; 64 * 1024];
    loop {
        let left_read = read_full(&mut left, &mut left_buffer);
        let right_read = read_full(&mut right, &mut right_buffer);
        let (Ok(left_count), Ok(right_count)) = (left_read, right_read) else { return false; };
        if left_count != right_count || left_buffer[..left_count] != right_buffer[..right_count] { return false; }
        if left_count == 0 { return true; }
    }
}

fn read_full(file: &mut fs::File, buffer: &mut [u8]) -> Result<usize, String> {
    let mut filled = 0;
    while filled < buffer.len() {
        match file.read(&mut buffer[filled..]) {
            Ok(0) => break,
            Ok(count) => filled += count,
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(filled)
}

// 解析出用于越界检查的真实路径：不存在的尾部逐级拼回，已存在的祖先目录走 canonicalize 解析符号链接。
fn resolve_target(path: &Path) -> PathBuf {
    let mut cursor = path.to_path_buf();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(canonical) = fs::canonicalize(&cursor) {
            let mut resolved = canonical;
            for part in missing.iter().rev() { resolved.push(part); }
            return resolved;
        }
        let Some(name) = cursor.file_name() else { return path.to_path_buf(); };
        missing.push(name.to_os_string());
        match cursor.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => cursor = parent.to_path_buf(),
            _ => return path.to_path_buf(),
        }
    }
}

fn allowed_target(allowed: &[PathBuf], target: &Path) -> bool {
    let resolved = resolve_target(target);
    allowed.iter().any(|root| resolved.starts_with(root))
}

fn same_key(left: &Path, right: &Path) -> bool { path_key(left) == path_key(right) }

fn push_result(list: &mut Vec<String>, path: &Path) {
    if list.len() < RESULT_LIMIT {
        list.push(plain_path(path).to_string_lossy().into_owned());
    } else if list.len() == RESULT_LIMIT {
        list.push("其余条目未逐条列出".into());
    }
}

// 当前磁盘扫描要排除整个快照存储根：若工作区恰好包含 app_data/ai/snapshots，
// 不能把其他任务的快照或本次快照自身当成“任务新增文件”统计或删除。
fn excluded_roots(base: &Path, snapshot_dir: &Path) -> Vec<PathBuf> {
    let base_plain = plain_path(&fs::canonicalize(base).unwrap_or_else(|_| base.to_path_buf()));
    let mut roots = vec![base_plain.clone()];
    let snapshot_plain = plain_path(&fs::canonicalize(snapshot_dir).unwrap_or_else(|_| snapshot_dir.to_path_buf()));
    if !snapshot_plain.starts_with(&base_plain) { roots.push(snapshot_plain); }
    roots
}

// 遍历当前磁盘（跳过排除目录与符号链接），收集普通文件与目录，供 diff 新增判定与回滚清理使用。
fn scan_tree(directory: &Path, excluded: &[PathBuf], files: &mut Vec<PathBuf>, dirs: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(directory) else { return; };
    let mut children = entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect::<Vec<_>>();
    children.sort();
    for path in children {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else { continue; };
        let Ok(metadata) = fs::symlink_metadata(&path) else { continue; };
        if metadata.is_dir() {
            // 目录联接/目录符号链接可能递归到根之外，目录一律跳过；普通文件不因云同步重解析点而漏抓。
            if link_or_reparse(&metadata) || EXCLUDED_DIRS.contains(&name) || hidden_or_system(&metadata) || excluded.iter().any(|root| path.starts_with(root)) { continue; }
            dirs.push(path.clone());
            scan_tree(&path, excluded, files, dirs);
        } else if metadata.is_file() {
            files.push(path);
        }
    }
}

fn current_tree(root: &Path, extras: &[PathBuf], excluded: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    scan_tree(root, excluded, &mut files, &mut dirs);
    for extra in extras {
        match fs::symlink_metadata(extra) {
            Ok(metadata) if link_or_reparse(&metadata) => (),
            Ok(metadata) if metadata.is_dir() => scan_tree(extra, excluded, &mut files, &mut dirs),
            Ok(metadata) if metadata.is_file() => files.push(extra.clone()),
            _ => (),
        }
    }
    (files, dirs)
}

struct Capture<'a> {
    snapshot_dir: &'a Path,
    base: &'a Path,
    max_files: usize,
    max_bytes: u64,
    files: usize,
    bytes: u64,
    blob_index: usize,
    entries: Vec<SnapshotEntry>,
    skipped: Vec<String>,
    skipped_paths: Vec<String>,
    skipped_overflow: usize,
    complete: bool,
    seen: HashSet<String>,
}

impl Capture<'_> {
    fn new<'a>(snapshot_dir: &'a Path, base: &'a Path, max_files: usize, max_bytes: u64) -> Capture<'a> {
        Capture {
            snapshot_dir, base, max_files, max_bytes, files: 0, bytes: 0, blob_index: 0,
            entries: Vec::new(), skipped: Vec::new(), skipped_paths: Vec::new(), skipped_overflow: 0,
            complete: true, seen: HashSet::new(),
        }
    }

    fn skip(&mut self, path: Option<&Path>, detail: String) {
        if self.skipped.len() < SKIPPED_LIMIT { self.skipped.push(detail); } else { self.skipped_overflow += 1; }
        if let Some(path) = path {
            if self.skipped_paths.len() < SKIPPED_PATH_LIMIT {
                self.skipped_paths.push(plain_path(path).to_string_lossy().into_owned());
            } else {
                // 记不下完整跳过的路径就无法在回滚时区分“新增”与“原本存在”，按不完整处理。
                self.complete = false;
            }
        }
    }

    fn record_dir(&mut self, path: &Path, relative: Option<&str>, extra: bool) {
        let absolute = plain_path(path);
        if !self.seen.insert(path_key(&absolute)) { return; }
        self.entries.push(SnapshotEntry {
            absolute_path: absolute.to_string_lossy().into_owned(),
            relative_path: relative.unwrap_or("").to_string(),
            extra, directory: true, existed: true, size: 0, binary: false, blob: String::new(),
        });
    }

    fn record_file(&mut self, path: &Path, relative: Option<&str>, extra: bool) {
        let absolute = plain_path(path);
        if !self.seen.insert(path_key(&absolute)) { return; }
        let label = relative.map(|value| value.to_string()).unwrap_or_else(|| absolute.to_string_lossy().into_owned());
        let size = match fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => metadata.len(),
            _ => { self.skip(Some(path), format!("{label}（不是普通文件，跳过）")); return; }
        };
        if self.files >= self.max_files {
            self.skip(Some(path), format!("{label}（超过 {} 个文件上限，跳过）", self.max_files));
            return;
        }
        if self.bytes.saturating_add(size) > self.max_bytes {
            self.skip(Some(path), format!("{label}（超过 {} MB 总大小上限，跳过）", self.max_bytes / (1024 * 1024)));
            return;
        }
        let binary = match binary_file(path) {
            Ok(value) => value,
            Err(error) => { self.skip(Some(path), format!("{label}（读取失败：{error}）")); return; }
        };
        let blob = format!("files/{:05}.bin", self.blob_index);
        if let Err(error) = fs::copy(path, self.snapshot_dir.join(&blob)) {
            self.skip(Some(path), format!("{label}（副本写入失败：{error}）"));
            return;
        }
        let copied = fs::metadata(self.snapshot_dir.join(&blob)).map(|metadata| metadata.len()).unwrap_or(size);
        self.blob_index += 1;
        self.files += 1;
        self.bytes = self.bytes.saturating_add(copied);
        self.entries.push(SnapshotEntry {
            absolute_path: absolute.to_string_lossy().into_owned(),
            relative_path: relative.unwrap_or("").to_string(),
            extra, directory: false, existed: true, size: copied, binary, blob,
        });
    }

    fn walk(&mut self, directory: &Path, prefix: Option<&str>, extra: bool) {
        let mut children = match fs::read_dir(directory) {
            Ok(entries) => entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect::<Vec<_>>(),
            Err(error) => {
                // 目录读不了就无法判断其中文件是否被任务新增，回滚时不删新增文件更安全。
                self.complete = false;
                self.skip(None, format!("{}（目录读取失败：{error}）", plain_path(directory).to_string_lossy()));
                return;
            }
        };
        children.sort();
        for path in children {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else { continue; };
            let Ok(metadata) = fs::symlink_metadata(&path) else { continue; };
            let relative = prefix.map(|prefix| if prefix.is_empty() { name.to_string() } else { format!("{prefix}/{name}") });
            if metadata.is_dir() {
                if link_or_reparse(&metadata) || EXCLUDED_DIRS.contains(&name) || hidden_or_system(&metadata) || plain_path(&path).starts_with(self.base) { continue; }
                self.record_dir(&path, relative.as_deref(), extra);
                self.walk(&path, relative.as_deref(), extra);
            } else if metadata.is_file() {
                self.record_file(&path, relative.as_deref(), extra);
            }
        }
    }
}

fn load_manifest(base: &Path, task_id: &str) -> Result<(PathBuf, SnapshotManifest), String> {
    validate_task_id(task_id)?;
    let directory = base.join(task_id);
    let bytes = fs::read(directory.join("manifest.json")).map_err(|_| "没有找到该任务的快照".to_string())?;
    let manifest: SnapshotManifest = serde_json::from_slice(&bytes).map_err(|error| format!("快照清单损坏：{error}"))?;
    if manifest.schema != 1 || manifest.task_id != task_id { return Err("快照清单与任务不匹配".into()); }
    // 清单由本应用写入；这里仍校验路径为绝对路径，避免损坏/被改写的清单把回滚带到相对路径。
    if !Path::new(&manifest.root).is_absolute() || manifest.extras.iter().any(|extra| !Path::new(extra).is_absolute()) {
        return Err("快照清单中的路径无效".into());
    }
    Ok((directory, manifest))
}

// root 内条目以相对路径为准重建目标路径；任何绝对路径/上跳组件都视为越界并拒绝。
fn entry_target(root: &Path, entry: &SnapshotEntry) -> Option<PathBuf> {
    if entry.extra { return Some(PathBuf::from(&entry.absolute_path)); }
    let relative = Path::new(&entry.relative_path);
    if relative.as_os_str().is_empty() || relative.is_absolute()
        || relative.components().any(|component| !matches!(component, Component::Normal(_))) {
        return None;
    }
    Some(root.join(relative))
}

fn blob_path(snapshot_dir: &Path, blob: &str) -> Option<PathBuf> {
    let relative = Path::new(blob);
    let mut components = relative.components();
    let first = components.next()?;
    let second = components.next()?;
    if components.next().is_some() || !matches!(first, Component::Normal(name) if name == "files") {
        return None;
    }
    let Component::Normal(name) = second else { return None; };
    let name = name.to_str()?;
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') { return None; }
    Some(snapshot_dir.join("files").join(name))
}

fn remove_path(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink() || (!metadata.is_dir() && reparse_point(&metadata)) {
        // 只删除链接本身，绝不递归删除链接指向的内容。
        fs::remove_file(path).map_err(|error| error.to_string())
    } else if metadata.is_dir() {
        if reparse_point(&metadata) { fs::remove_dir(path).map_err(|error| error.to_string()) }
        else { fs::remove_dir_all(path).map_err(|error| error.to_string()) }
    } else {
        fs::remove_file(path).map_err(|error| error.to_string())
    }
}

fn restore_entry(allowed: &[PathBuf], snapshot_dir: &Path, root: &Path, entry: &SnapshotEntry, result: &mut RollbackResult) {
    let Some(target) = entry_target(root, entry) else {
        result.failed.push(entry.absolute_path.clone());
        return;
    };
    let label = plain_path(&target).to_string_lossy().into_owned();
    if !allowed_target(allowed, &target) {
        result.failed.push(format!("{label}（路径越界，未操作）"));
        return;
    }
    if entry.directory {
        match fs::symlink_metadata(&target) {
            Ok(metadata) if link_or_reparse(&metadata) => {
                result.failed.push(format!("{label}（目标位置是符号链接/目录联接，未操作）"));
                return;
            }
            Ok(metadata) if metadata.is_dir() => return,
            Ok(_) => {
                result.failed.push(format!("{label}（目录位置被文件占用）"));
                return;
            }
            Err(_) => (),
        }
        if let Err(error) = fs::create_dir_all(&target) { result.failed.push(format!("{label}（创建目录失败：{error}）")); }
        return;
    }
    let Some(blob) = blob_path(snapshot_dir, &entry.blob) else {
        result.failed.push(format!("{label}（快照副本路径无效）"));
        return;
    };
    if !blob.is_file() {
        result.failed.push(format!("{label}（快照副本缺失）"));
        return;
    }
    match fs::symlink_metadata(&target) {
        // 不跟随符号链接/目录联接写文件，否则可能写进根目录之外。
        Ok(metadata) if link_or_reparse(&metadata) => {
            result.failed.push(format!("{label}（目标位置是符号链接/目录联接，未操作）"));
            return;
        }
        Ok(metadata) if metadata.is_file() && same_content(&target, &blob) => return,
        Ok(metadata) if !metadata.is_file() => {
            result.failed.push(format!("{label}（目标位置不是普通文件）"));
            return;
        }
        _ => (),
    }
    let Some(parent) = target.parent() else {
        result.failed.push(format!("{label}（目标路径无效）"));
        return;
    };
    if let Err(error) = fs::create_dir_all(parent) {
        result.failed.push(format!("{label}（创建父目录失败：{error}）"));
        return;
    }
    // 创建父目录后再校验一次，防止路径中的符号链接把写入带出允许范围。
    if !allowed_target(allowed, &target) {
        result.failed.push(format!("{label}（路径越界，未操作）"));
        return;
    }
    match fs::copy(&blob, &target) {
        Ok(_) => push_result(&mut result.restored, &target),
        Err(error) => result.failed.push(format!("{label}（恢复失败：{error}）")),
    }
}

// ---------- 可单测的核心逻辑（root 为快照存储根，便于临时目录测试） ----------

pub(crate) fn create_snapshot(
    base: &Path, task_id: &str, root: &Path, extras: &[String], max_files: Option<usize>, max_bytes: Option<u64>,
) -> Result<SnapshotInfo, String> {
    validate_task_id(task_id)?;
    if !root.is_absolute() { return Err("快照根目录必须是绝对路径".into()); }
    for extra in extras {
        if !Path::new(extra).is_absolute() { return Err(format!("额外路径必须是绝对路径：{extra}")); }
    }
    // 先确保存储根存在再 canonicalize，这样清单里记录的前缀与磁盘遍历结果使用同一种规范形式。
    fs::create_dir_all(base).map_err(|error| format!("无法创建快照目录：{error}"))?;
    let base_plain = plain_path(&fs::canonicalize(base).map_err(|error| format!("快照目录不可用：{error}"))?);
    let root_canonical = plain_path(&fs::canonicalize(root).map_err(|error| format!("快照根目录不可用：{error}"))?);
    if !fs::metadata(&root_canonical).map(|metadata| metadata.is_dir()).unwrap_or(false) {
        return Err("快照根目录不是目录".into());
    }
    if root_canonical.starts_with(&base_plain) { return Err("快照根目录不能位于快照存储目录内".into()); }
    let snapshot_dir = base.join(task_id);
    // 同一任务重试时重建快照，避免旧清单与本次文件混淆。
    if snapshot_dir.exists() { fs::remove_dir_all(&snapshot_dir).map_err(|error| format!("无法重建旧快照：{error}"))?; }
    fs::create_dir_all(snapshot_dir.join("files")).map_err(|error| format!("无法创建快照目录：{error}"))?;
    let mut capture = Capture::new(&snapshot_dir, &base_plain,
        max_files.filter(|value| *value > 0).unwrap_or(DEFAULT_MAX_FILES),
        max_bytes.filter(|value| *value > 0).unwrap_or(DEFAULT_MAX_BYTES));
    capture.walk(&root_canonical, Some(""), false);

    let mut extra_display = Vec::new();
    for extra in extras {
        let path = PathBuf::from(extra);
        let plain = plain_path(&fs::canonicalize(&path).unwrap_or_else(|_| path.clone()));
        if plain.starts_with(&base_plain) {
            capture.skip(Some(&path), format!("{}（位于快照存储目录内，跳过）", plain.display()));
            continue;
        }
        if capture.seen.contains(&path_key(&plain)) { continue; }
        match fs::symlink_metadata(&path) {
            Ok(metadata) if link_or_reparse(&metadata) => {
                capture.skip(Some(&path), format!("{}（符号链接/目录联接跳过）", path.display()));
            }
            Ok(metadata) if metadata.is_dir() => {
                extra_display.push(plain.to_string_lossy().into_owned());
                capture.record_dir(&plain, None, true);
                capture.walk(&plain, None, true);
            }
            Ok(metadata) if metadata.is_file() => {
                extra_display.push(plain.to_string_lossy().into_owned());
                capture.record_file(&plain, None, true);
            }
            Ok(_) => capture.skip(Some(&path), format!("{}（不是普通文件或目录，跳过）", path.display())),
            Err(_) => {
                // 快照时不存在：回滚时若该路径出现（例如任务输出目录）则整体删除。
                extra_display.push(plain.to_string_lossy().into_owned());
                if capture.seen.insert(path_key(&plain)) {
                    capture.entries.push(SnapshotEntry {
                        absolute_path: plain.to_string_lossy().into_owned(),
                        relative_path: String::new(), extra: true, directory: false, existed: false,
                        size: 0, binary: false, blob: String::new(),
                    });
                }
            }
        }
    }

    let Capture { mut entries, files, bytes, mut skipped, skipped_paths, complete, skipped_overflow, .. } = capture;
    if skipped_overflow > 0 { skipped.push(format!("另有 {skipped_overflow} 个条目未列出")); }
    entries.sort_by(|left, right| (left.extra, &left.absolute_path).cmp(&(right.extra, &right.absolute_path)));
    let created_at = now_ms();
    let root_text = root_canonical.to_string_lossy().into_owned();
    let manifest = SnapshotManifest {
        schema: 1, task_id: task_id.to_string(), root: root_text.clone(), extras: extra_display,
        created_at, files, bytes, skipped: skipped.clone(), skipped_paths, complete, entries,
    };
    atomic_write(&snapshot_dir.join("manifest.json"), &serde_json::to_vec(&manifest).map_err(|error| error.to_string())?)?;
    Ok(SnapshotInfo { task_id: task_id.to_string(), root: root_text, created_at, files, bytes, skipped, complete })
}

pub(crate) fn diff_snapshot(base: &Path, task_id: &str) -> Result<Vec<FileDiff>, String> {
    let (snapshot_dir, manifest) = load_manifest(base, task_id)?;
    let root = PathBuf::from(&manifest.root);
    let manifest_files: HashMap<String, &SnapshotEntry> = manifest.entries.iter()
        .filter(|entry| entry.existed && !entry.directory)
        .map(|entry| (path_key(Path::new(&entry.absolute_path)), entry))
        .collect();
    let protected: HashSet<String> = manifest.skipped_paths.iter().map(|path| path_key(Path::new(path))).collect();
    let mut diffs = Vec::new();

    for entry in manifest.entries.iter().filter(|entry| entry.existed && !entry.directory) {
        let Some(target) = entry_target(&root, entry) else { continue; };
        let Some(blob) = blob_path(&snapshot_dir, &entry.blob) else { continue; };
        if !blob.is_file() { continue; }
        let label = plain_path(&target).to_string_lossy().into_owned();
        let metadata = fs::symlink_metadata(&target).ok();
        let regular = metadata.as_ref().map(|metadata| metadata.is_file()).unwrap_or(false);
        if !regular {
            let (old_text, truncated) = preview(&blob, entry.size, entry.binary);
            diffs.push(FileDiff {
                path: label, status: DiffStatus::Deleted, binary: entry.binary,
                old_text, new_text: None, old_size: entry.size, new_size: 0, truncated,
            });
            continue;
        }
        if same_content(&target, &blob) { continue; }
        let new_size = metadata.as_ref().map(|metadata| metadata.len()).unwrap_or(0);
        let binary = entry.binary || binary_file(&target).unwrap_or(false);
        let (old_text, old_truncated) = preview(&blob, entry.size, binary);
        let (new_text, new_truncated) = preview(&target, new_size, binary);
        diffs.push(FileDiff {
            path: label, status: DiffStatus::Modified, binary,
            old_text, new_text, old_size: entry.size, new_size, truncated: old_truncated || new_truncated,
        });
    }

    // 新增文件只在捕获完整时判定；否则无法区分“任务新增”与“超限未记录”，宁可不报。
    if manifest.complete {
        let extras = manifest.extras.iter().map(PathBuf::from).collect::<Vec<_>>();
        let (files, _) = current_tree(&root, &extras, &excluded_roots(base, &snapshot_dir));
        let mut seen = HashSet::new();
        for path in files {
            let plain = plain_path(&path);
            let key = path_key(&plain);
            if manifest_files.contains_key(&key) || protected.contains(&key) || !seen.insert(key) { continue; }
            let Ok(metadata) = fs::metadata(&plain) else { continue; };
            if !metadata.is_file() { continue; }
            let binary = binary_file(&plain).unwrap_or(false);
            let (new_text, truncated) = preview(&plain, metadata.len(), binary);
            diffs.push(FileDiff {
                path: plain.to_string_lossy().into_owned(), status: DiffStatus::Added, binary,
                old_text: None, new_text, old_size: 0, new_size: metadata.len(), truncated,
            });
        }
    }

    diffs.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(diffs)
}

pub(crate) fn rollback_snapshot(base: &Path, task_id: &str) -> Result<RollbackResult, String> {
    let (snapshot_dir, manifest) = load_manifest(base, task_id)?;
    let root = PathBuf::from(&manifest.root);
    let extras = manifest.extras.iter().map(PathBuf::from).collect::<Vec<_>>();
    // 允许范围：快照根目录与清单里显式记录的额外路径。根目录可能被任务删除，按最近存在祖先解析。
    let mut allowed = vec![resolve_target(&root)];
    for extra in &extras { allowed.push(resolve_target(extra)); }
    let manifest_files: HashSet<String> = manifest.entries.iter()
        .filter(|entry| entry.existed && !entry.directory)
        .map(|entry| path_key(Path::new(&entry.absolute_path)))
        .collect();
    let manifest_dirs: HashSet<String> = manifest.entries.iter()
        .filter(|entry| entry.existed && entry.directory)
        .map(|entry| path_key(Path::new(&entry.absolute_path)))
        .collect();
    let protected: HashSet<String> = manifest.skipped_paths.iter().map(|path| path_key(Path::new(path))).collect();
    let missing_extras: Vec<&SnapshotEntry> = manifest.entries.iter().filter(|entry| entry.extra && !entry.existed).collect();
    let mut result = RollbackResult::default();
    let (current_files, current_dirs) = current_tree(&root, &extras, &excluded_roots(base, &snapshot_dir));

    // 1. 先删任务新增的文件：若快照里的文件位置后来被同名文件占用，也能恢复到快照状态。
    if manifest.complete {
        let mut seen = HashSet::new();
        for path in current_files {
            let plain = plain_path(&path);
            let key = path_key(&plain);
            if manifest_files.contains(&key) || protected.contains(&key) || !seen.insert(key) { continue; }
            // 不存在于快照、也不是“原本不存在”的额外目录根：任务新增的文件。
            let mut skip = false;
            for missing in &missing_extras {
                if let Some(target) = entry_target(&root, missing) {
                    if same_key(&target, &plain) || plain.starts_with(&target) { skip = true; break; }
                }
            }
            if skip { continue; }
            if !allowed_target(&allowed, &plain) {
                result.failed.push(format!("{}（路径越界，未删除）", plain.to_string_lossy()));
                continue;
            }
            match fs::remove_file(&plain) {
                Ok(()) => push_result(&mut result.removed, &plain),
                Err(error) => result.failed.push(format!("{}（删除新增文件失败：{error}）", plain.to_string_lossy())),
            }
        }
    }

    // 2. 恢复被修改或删除的文件（含快照时已存在的额外路径），必要时重建目录结构。
    for entry in manifest.entries.iter().filter(|entry| entry.existed) {
        restore_entry(&allowed, &snapshot_dir, &root, entry, &mut result);
    }

    // 3. 快照时不存在的额外路径现在出现了：整体删除（例如任务输出目录）。
    for missing in &missing_extras {
        let Some(target) = entry_target(&root, missing) else { continue; };
        if fs::symlink_metadata(&target).is_err() { continue; }
        let listed = extras.iter().any(|extra| same_key(extra, &target));
        if !listed || !allowed_target(&allowed, &target) {
            result.failed.push(format!("{}（路径越界，未删除）", plain_path(&target).to_string_lossy()));
            continue;
        }
        match remove_path(&target) {
            Ok(()) => push_result(&mut result.removed, &target),
            Err(error) => result.failed.push(format!("{}（删除失败：{error}）", plain_path(&target).to_string_lossy())),
        }
    }

    // 4. 修剪任务新增的空目录（自底向上），目录改动本身不进入 diff。
    if manifest.complete {
        let mut created_dirs = current_dirs.into_iter()
            .filter(|path| !manifest_dirs.contains(&path_key(path)))
            .collect::<Vec<_>>();
        created_dirs.sort_by_key(|path| std::cmp::Reverse(path.components().count()));
        for directory in created_dirs { let _ = fs::remove_dir(&directory); }
    }

    Ok(result)
}

pub(crate) fn discard_snapshot(base: &Path, task_id: &str) -> Result<(), String> {
    validate_task_id(task_id)?;
    let directory = base.join(task_id);
    if directory.exists() { fs::remove_dir_all(&directory).map_err(|error| format!("删除快照失败：{error}"))?; }
    Ok(())
}

pub(crate) fn list_snapshots(base: &Path) -> Result<Vec<SnapshotSummary>, String> {
    let mut summaries = Vec::new();
    let Ok(entries) = fs::read_dir(base) else { return Ok(summaries); };
    for entry in entries.flatten() {
        let directory = entry.path();
        if !directory.is_dir() { continue; }
        let Some(task_id) = directory.file_name().and_then(|name| name.to_str()) else { continue; };
        if validate_task_id(task_id).is_err() { continue; }
        // 清单损坏的残留目录直接忽略，不让列表命令整体失败。
        let Ok(bytes) = fs::read(directory.join("manifest.json")) else { continue; };
        let Ok(manifest) = serde_json::from_slice::<SnapshotManifest>(&bytes) else { continue; };
        if manifest.schema != 1 || manifest.task_id != task_id { continue; }
        summaries.push(SnapshotSummary {
            task_id: manifest.task_id, root: manifest.root, created_at: manifest.created_at,
            files: manifest.files, bytes: manifest.bytes,
        });
    }
    summaries.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(summaries)
}

// ---------- IPC 命令（由 main.rs 集成时注册） ----------

#[tauri::command(async)]
pub fn ai_snapshot_create(
    app: tauri::AppHandle, task_id: String, root: String,
    extra_paths: Option<Vec<String>>, max_files: Option<usize>, max_bytes: Option<u64>,
) -> Result<SnapshotInfo, String> {
    crate::ai::log_line(&app, "info", &format!("snapshot create start task={task_id} root={root}"));
    let started = Instant::now();
    let result = create_snapshot(&snapshots_root(&app)?, &task_id, Path::new(&root), &extra_paths.unwrap_or_default(), max_files, max_bytes);
    match &result {
        Ok(info) => crate::ai::log_line(&app, "info", &format!("snapshot create done task={task_id} files={} bytes={} skipped={} complete={} ms={}", info.files, info.bytes, info.skipped.len(), info.complete, started.elapsed().as_millis())),
        Err(error) => crate::ai::log_line(&app, "error", &format!("snapshot create failed task={task_id} error={error} ms={}", started.elapsed().as_millis())),
    }
    result
}

#[tauri::command(async)]
pub fn ai_snapshot_diff(app: tauri::AppHandle, task_id: String) -> Result<Vec<FileDiff>, String> {
    diff_snapshot(&snapshots_root(&app)?, &task_id)
}

#[tauri::command(async)]
pub fn ai_snapshot_rollback(app: tauri::AppHandle, task_id: String) -> Result<RollbackResult, String> {
    rollback_snapshot(&snapshots_root(&app)?, &task_id)
}

#[tauri::command]
pub fn ai_snapshot_discard(app: tauri::AppHandle, task_id: String) -> Result<(), String> {
    discard_snapshot(&snapshots_root(&app)?, &task_id)
}

#[tauri::command]
pub fn ai_snapshot_list(app: tauri::AppHandle) -> Result<Vec<SnapshotSummary>, String> {
    list_snapshots(&snapshots_root(&app)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    // 单测只写项目 .tmp/rust-snapshot，避免污染用户数据目录或写 C 盘。
    struct Workspace(PathBuf);
    impl Drop for Workspace {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }
    fn workspace(tag: &str) -> Workspace {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/rust-snapshot")
            .join(format!("snapshot-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("应能创建测试目录");
        Workspace(root)
    }

    #[test]
    fn create_diff_rollback_cycle() {
        let ws = workspace("cycle");
        let project = ws.0.join("project");
        fs::create_dir_all(project.join("章节")).unwrap();
        fs::write(project.join("main.tex"), "第一版正文\n").unwrap();
        fs::write(project.join("章节/一.md"), "旧内容").unwrap();
        fs::write(project.join("image.png"), [0u8, 1, 2, 3]).unwrap();
        let base = ws.0.join("store");

        let info = create_snapshot(&base, "task-1", &project, &[], None, None).unwrap();
        assert_eq!(info.files, 3);
        assert!(info.skipped.is_empty());
        assert!(info.complete);
        assert!(base.join("task-1/manifest.json").is_file());

        fs::write(project.join("main.tex"), "第二版正文，改长了\n").unwrap();
        fs::remove_file(project.join("章节/一.md")).unwrap();
        fs::write(project.join("image.png"), [0u8, 9, 9]).unwrap();
        fs::write(project.join("新增.md"), "新增文件").unwrap();
        fs::create_dir_all(project.join("新目录")).unwrap();
        fs::write(project.join("新目录/child.txt"), "子文件").unwrap();

        let diffs = diff_snapshot(&base, "task-1").unwrap();
        let status = |suffix: &str| diffs.iter().find(|diff| diff.path.ends_with(suffix)).map(|diff| &diff.status);
        assert_eq!(status("main.tex"), Some(&DiffStatus::Modified));
        assert_eq!(status("一.md"), Some(&DiffStatus::Deleted));
        assert_eq!(status("新增.md"), Some(&DiffStatus::Added));
        assert_eq!(status("child.txt"), Some(&DiffStatus::Added));
        let image = diffs.iter().find(|diff| diff.path.ends_with("image.png")).unwrap();
        assert!(image.binary && image.old_text.is_none() && image.new_text.is_none());
        let text = diffs.iter().find(|diff| diff.path.ends_with("main.tex")).unwrap();
        assert_eq!(text.old_text.as_deref(), Some("第一版正文\n"));
        assert_eq!(text.new_text.as_deref(), Some("第二版正文，改长了\n"));

        let result = rollback_snapshot(&base, "task-1").unwrap();
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(fs::read_to_string(project.join("main.tex")).unwrap(), "第一版正文\n");
        assert_eq!(fs::read_to_string(project.join("章节/一.md")).unwrap(), "旧内容");
        assert_eq!(fs::read(project.join("image.png")).unwrap(), vec![0, 1, 2, 3]);
        assert!(!project.join("新增.md").exists());
        assert!(!project.join("新目录").exists());
        assert!(result.restored.iter().any(|path| path.ends_with("main.tex")));
        assert!(result.removed.iter().any(|path| path.ends_with("新增.md")));
    }

    #[test]
    fn task_id_and_manifest_escape_are_rejected() {
        let ws = workspace("escape");
        let project = ws.0.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("inside.txt"), "inside").unwrap();
        let base = ws.0.join("store");
        for id in ["", ".", "..", "a/b", "a\\b", "任务", "a".repeat(65).as_str()] {
            assert!(create_snapshot(&base, id, &project, &[], None, None).is_err(), "任务 ID 应被拒绝：{id}");
            assert!(diff_snapshot(&base, id).is_err());
        }
        assert!(create_snapshot(&base, "task-ok", &project, &["relative/out".to_string()], None, None).is_err());

        create_snapshot(&base, "task-escape", &project, &[], None, None).unwrap();
        // 篡改清单：加入一条指向根目录之外的记录，回滚不得操作该文件。
        let snapshot_dir = base.join("task-escape");
        let mut manifest: SnapshotManifest = serde_json::from_slice(&fs::read(snapshot_dir.join("manifest.json")).unwrap()).unwrap();
        let outside = ws.0.join("outside.txt");
        fs::write(&outside, "outside").unwrap();
        let blob = manifest.entries.iter().find(|entry| !entry.directory).unwrap().blob.clone();
        manifest.entries.push(SnapshotEntry {
            absolute_path: outside.to_string_lossy().into_owned(), relative_path: "../outside.txt".into(),
            extra: false, directory: false, existed: true, size: 7, binary: false, blob,
        });
        atomic_write(&snapshot_dir.join("manifest.json"), &serde_json::to_vec(&manifest).unwrap()).unwrap();
        let result = rollback_snapshot(&base, "task-escape").unwrap();
        assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
        assert!(result.failed.iter().any(|path| path.ends_with("outside.txt")), "{:?}", result.failed);
        assert_eq!(fs::read_to_string(project.join("inside.txt")).unwrap(), "inside");
    }

    #[test]
    fn limits_skip_instead_of_failing_and_excluded_dirs_are_ignored() {
        let ws = workspace("limits");
        let project = ws.0.join("project");
        fs::create_dir_all(project.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(project.join(".git")).unwrap();
        fs::write(project.join("node_modules/pkg/index.js"), "module").unwrap();
        fs::write(project.join(".git/config"), "git").unwrap();
        for name in ["a.txt", "b.txt", "c.txt"] { fs::write(project.join(name), "0123456789").unwrap(); }
        let base = ws.0.join("store");

        let info = create_snapshot(&base, "limited", &project, &[], Some(2), None).unwrap();
        assert_eq!(info.files, 2);
        assert!(!info.skipped.is_empty());
        assert!(info.complete);
        // 超限跳过的文件不能被误报为新增，回滚也不能删除它。
        let diffs = diff_snapshot(&base, "limited").unwrap();
        assert!(diffs.iter().all(|diff| diff.status != DiffStatus::Added), "{diffs:?}");
        let result = rollback_snapshot(&base, "limited").unwrap();
        assert!(result.removed.is_empty(), "{:?}", result.removed);
        assert!(project.join("c.txt").exists());
        // 排除目录完全不参与快照与回滚。
        fs::write(project.join("node_modules/pkg/new.js"), "new").unwrap();
        let diffs = diff_snapshot(&base, "limited").unwrap();
        assert!(diffs.iter().all(|diff| !diff.path.contains("node_modules")));
        let total = create_snapshot(&base, "bytes-limited", &project, &[], None, Some(1)).unwrap();
        assert!(total.files < 3);
        assert!(total.skipped.iter().any(|reason| reason.contains("大小上限")));
    }

    #[test]
    fn binary_and_truncation_rules() {
        let ws = workspace("binary");
        let project = ws.0.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("binary.dat"), [b'a', 0, b'b']).unwrap();
        fs::write(project.join("gbk.txt"), [0xD6, 0xD0, 0xCE, 0xC4]).unwrap();
        let large = "行".repeat(TEXT_LIMIT as usize / 3 + 1024);
        fs::write(project.join("large.txt"), &large).unwrap();
        let base = ws.0.join("store");
        let info = create_snapshot(&base, "binary-task", &project, &[], None, None).unwrap();
        assert_eq!(info.files, 3);

        fs::write(project.join("binary.dat"), [b'x', 0, b'y']).unwrap();
        fs::write(project.join("large.txt"), format!("{large}尾巴")).unwrap();
        let diffs = diff_snapshot(&base, "binary-task").unwrap();
        let binary = diffs.iter().find(|diff| diff.path.ends_with("binary.dat")).unwrap();
        assert!(binary.binary && binary.old_text.is_none() && binary.new_text.is_none());
        assert!(!binary.truncated);
        let large_diff = diffs.iter().find(|diff| diff.path.ends_with("large.txt")).unwrap();
        assert!(!large_diff.binary && large_diff.truncated);
        assert!(large_diff.old_text.as_ref().unwrap().len() <= TEXT_LIMIT as usize + 4);
        // GBK 文件被判定为二进制，内容未变时不出现在 diff 中。
        assert!(diffs.iter().all(|diff| !diff.path.ends_with("gbk.txt")));
    }

    #[test]
    fn extra_output_directory_is_removed_on_rollback() {
        let ws = workspace("extra");
        let project = ws.0.join("project");
        let output = ws.0.join("output");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("main.tex"), "正文").unwrap();
        let base = ws.0.join("store");
        let extras = vec![output.to_string_lossy().into_owned()];

        // 快照时输出目录不存在：任务结束后整体删除。
        create_snapshot(&base, "extra-task", &project, &extras, None, None).unwrap();
        fs::create_dir_all(&output).unwrap();
        fs::write(output.join("论文.pdf"), b"%PDF-1.7").unwrap();
        let diffs = diff_snapshot(&base, "extra-task").unwrap();
        assert!(diffs.iter().any(|diff| diff.status == DiffStatus::Added && diff.path.ends_with("论文.pdf")));
        let result = rollback_snapshot(&base, "extra-task").unwrap();
        assert!(!output.exists());
        assert!(result.removed.iter().any(|path| path.ends_with("output")));

        // 已存在的额外目录：新增文件删除、修改文件恢复。
        fs::create_dir_all(&output).unwrap();
        fs::write(output.join("keep.txt"), "原始").unwrap();
        create_snapshot(&base, "extra-task-2", &project, &extras, None, None).unwrap();
        fs::write(output.join("keep.txt"), "改动").unwrap();
        fs::write(output.join("new.txt"), "新增").unwrap();
        let result = rollback_snapshot(&base, "extra-task-2").unwrap();
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(fs::read_to_string(output.join("keep.txt")).unwrap(), "原始");
        assert!(!output.join("new.txt").exists());
    }

    #[test]
    fn snapshot_storage_inside_root_is_never_touched() {
        let ws = workspace("inside");
        let project = ws.0.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("main.md"), "正文").unwrap();
        // 快照存储目录放在被快照的根目录之内：极端但合法，不能让快照自身被 diff/回滚当成任务新增。
        let base = project.join(".store");
        create_snapshot(&base, "inside-task", &project, &[], None, None).unwrap();
        assert!(diff_snapshot(&base, "inside-task").unwrap().is_empty());
        fs::write(project.join("main.md"), "改动").unwrap();
        fs::write(project.join("新增.md"), "新增").unwrap();
        let result = rollback_snapshot(&base, "inside-task").unwrap();
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(fs::read_to_string(project.join("main.md")).unwrap(), "正文");
        assert!(!project.join("新增.md").exists());
        assert!(base.join("inside-task/manifest.json").is_file());
    }

    #[test]
    fn discard_and_list_snapshots() {
        let ws = workspace("list");
        let project = ws.0.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("a.md"), "a").unwrap();
        fs::write(project.join("b.md"), "b").unwrap();
        let base = ws.0.join("store");
        create_snapshot(&base, "first", &project, &[], None, None).unwrap();
        create_snapshot(&base, "second", &project, &[], None, None).unwrap();

        let mut list = list_snapshots(&base).unwrap();
        list.sort_by(|left, right| left.task_id.cmp(&right.task_id));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].task_id, "first");
        assert_eq!(list[0].files, 2);
        assert!(list[0].bytes > 0 && list[0].created_at > 0);

        // 损坏或非法目录名的残留不影响列表。
        fs::create_dir_all(base.join("junk")).unwrap();
        fs::write(base.join("junk/manifest.json"), b"not json").unwrap();
        assert_eq!(list_snapshots(&base).unwrap().len(), 2);

        discard_snapshot(&base, "first").unwrap();
        assert!(!base.join("first").exists());
        assert_eq!(list_snapshots(&base).unwrap().len(), 1);
        // 丢弃不存在的快照是幂等的。
        discard_snapshot(&base, "first").unwrap();
    }
}
