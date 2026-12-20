// 0.3.1：调用本机完整 TeX Live / MiKTeX 工具链编译 .tex。
// 优先使用 latexmk（自动处理多遍、bibtex/biber、makeindex），没有 latexmk 时回退为直接引擎多遍。
// 只使用本机已安装的引擎/工具（不随包分发、不经 shell 拼接命令），支持用户指定输出目录与 magic 注释。
use serde::Serialize;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETECT_TIMEOUT: Duration = Duration::from_secs(10);
const LATEXMK_TIMEOUT: Duration = Duration::from_secs(300);
const COMPILE_TIMEOUT: Duration = Duration::from_secs(120);
const TOOL_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PASSES: usize = 3;
const LOG_LINES: usize = 260;
const LOG_BYTES: usize = 160 * 1024;
const ENGINES: [&str; 3] = ["xelatex", "lualatex", "pdflatex"];
const TOOL_NAMES: [&str; 4] = ["latexmk", "bibtex", "biber", "makeindex"];
// clean_tex_artifacts 只删除这些非必要产物，.pdf 与 .log 始终保留。
const ARTIFACT_EXTENSIONS: [&str; 17] = [
    "aux", "bbl", "blg", "fls", "fdb_latexmk", "xdv", "out", "toc", "lof", "lot", "nav", "snm", "vrb", "idx",
    "ilg", "ind", "bcf",
];
const ARTIFACT_SUFFIXES: [&str; 2] = ["run.xml", "synctex.gz"];

#[derive(Serialize)]
pub struct TexToolchain {
    pub engine: String,
    pub path: String,
    pub version: String,
    pub latexmk: Option<String>,
    pub texlive_root: Option<String>,
    pub tools: Vec<String>,
}

#[derive(Serialize)]
pub struct TexCompileResult {
    pub success: bool,
    pub pdf_path: Option<String>,
    pub output_dir: String,
    // 0.3.1：预览编译产物目录（= output_dir，单独返回便于前端清理/导出）。
    pub artifact_dir: String,
    pub log: String,
    pub engine: String,
    pub duration_ms: u64,
}

// 预览目录里的普通产物条目；字段保持 snake_case（无 serde rename）。
#[derive(Serialize)]
pub struct ArtifactEntry {
    pub name: String,
    pub size: u64,
}

fn nonce() -> String {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos().to_string()).unwrap_or_default()
}

fn read_lossy(path: &Path) -> String {
    std::fs::read(path).map(|bytes| decode_output(&bytes)).unwrap_or_default()
}

const GBK_CODEPAGE: u32 = 936;

// TeX 引擎输出 UTF-8，而中文 Windows 上的 latexmk（Perl）会输出系统代码页（CP936）。
// 逐行先按 UTF-8 解码，失败再按 GBK 解码，避免日志里的中文路径变成乱码。
fn decode_output(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len());
    for line in bytes.split_inclusive(|byte| *byte == b'\n') {
        match std::str::from_utf8(line) {
            Ok(value) => text.push_str(value),
            Err(_) => text.push_str(&gbk_decode_lossy(line)),
        }
    }
    text
}

fn gbk_decode_lossy(bytes: &[u8]) -> String {
    use windows::Win32::Globalization::{MultiByteToWideChar, MB_ERR_INVALID_CHARS};
    let mut buffer = vec![0u16; bytes.len() + 1];
    let written = unsafe { MultiByteToWideChar(GBK_CODEPAGE, MB_ERR_INVALID_CHARS, bytes, Some(&mut buffer)) };
    if written > 0 {
        String::from_utf16_lossy(&buffer[..written as usize])
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

// 临时 stdout/stderr 文件目录；退出作用域自动删除（与 word.rs 的外部进程写法一致）。
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}
fn temporary() -> Result<Temporary, String> {
    let path = std::env::temp_dir().join(format!("mdre-tex-{}-{}", std::process::id(), nonce()));
    std::fs::create_dir(&path).map_err(|error| format!("无法创建临时目录：{error}"))?;
    Ok(Temporary(path))
}

struct RunOutput { success: bool, stdout: String, stderr: String }
enum RunError {
    Spawn(String),
    Wait(String),
    Timeout { seconds: u64, stdout: String, stderr: String },
}
impl RunError {
    fn message(&self) -> String {
        match self {
            RunError::Spawn(error) => format!("无法启动 TeX 程序：{error}"),
            RunError::Wait(error) => format!("等待 TeX 程序失败：{error}"),
            RunError::Timeout { seconds, .. } => format!("TeX 程序超时（{seconds} 秒）"),
        }
    }
}

// TeX 的 stdout/stderr 可能很大，重定向到临时文件而不是管道，避免不读取管道导致死锁。
fn run_capture(exe: &Path, args: &[String], cwd: Option<&Path>, timeout: Duration) -> Result<RunOutput, RunError> {
    let temporary = temporary().map_err(RunError::Spawn)?;
    let stdout_path = temporary.0.join("stdout");
    let stderr_path = temporary.0.join("stderr");
    let stdout_file = std::fs::File::create(&stdout_path).map_err(|error| RunError::Spawn(error.to_string()))?;
    let stderr_file = std::fs::File::create(&stderr_path).map_err(|error| RunError::Spawn(error.to_string()))?;
    let mut command = Command::new(exe);
    command.args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(stdout_file)
        .stderr(stderr_file);
    if let Some(cwd) = cwd { command.current_dir(cwd); }
    let mut child = command.spawn().map_err(|error| RunError::Spawn(error.to_string()))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(RunOutput { success: status.success(), stdout: read_lossy(&stdout_path), stderr: read_lossy(&stderr_path) });
            }
            Ok(None) => (),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RunError::Wait(error.to_string()));
            }
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunError::Timeout { seconds: timeout.as_secs(), stdout: read_lossy(&stdout_path), stderr: read_lossy(&stderr_path) });
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct RunText { success: bool, timed_out: bool, text: String }

// 跑一个步骤并把 stdout/stderr 追加进汇总日志；超时算“编译失败”而不是致命错误。
fn run_append(
    exe: &Path, args: &[String], cwd: Option<&Path>, timeout: Duration, title: &str, log: &mut String,
) -> Result<RunText, String> {
    log.push_str(&format!("===== {title} =====\n"));
    let (text, success, timed_out) = match run_capture(exe, args, cwd, timeout) {
        Ok(output) => {
            let mut text = output.stdout;
            if !output.stderr.trim().is_empty() {
                if !text.is_empty() && !text.ends_with('\n') { text.push('\n'); }
                text.push_str(&output.stderr);
            }
            (text, output.success, false)
        }
        Err(RunError::Timeout { seconds, stdout, stderr }) => {
            let mut text = stdout;
            if !stderr.trim().is_empty() {
                if !text.is_empty() && !text.ends_with('\n') { text.push('\n'); }
                text.push_str(&stderr);
            }
            log.push_str(&text);
            if !text.ends_with('\n') && !text.is_empty() { log.push('\n'); }
            log.push_str(&format!("[MarkFlow AW] {title} 超时（{seconds} 秒），已停止。\n"));
            return Ok(RunText { success: false, timed_out: true, text });
        }
        Err(error) => return Err(error.message()),
    };
    log.push_str(&text);
    if !text.ends_with('\n') && !text.is_empty() { log.push('\n'); }
    log.push_str(&format!("[MarkFlow AW] {title} 结束：{}\n", if success { "成功" } else { "失败" }));
    Ok(RunText { success, timed_out, text })
}

// --version 的第一行即版本号；个别发行版把版本写到 stderr，调用方会再兜底一次。
fn version_line(text: &str) -> String {
    text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().chars().take(200).collect()
}

// C:\texlive、D:\texlive、E:\texlive 下年份目录\bin\windows\<tool>.exe，新年份优先。
fn texlive_candidates(root: &Path, tool: &str) -> Vec<PathBuf> {
    let mut years: Vec<PathBuf> = match std::fs::read_dir(root) {
        Ok(entries) => entries.flatten().filter(|entry| entry.path().is_dir()).map(|entry| entry.path()).collect(),
        Err(_) => Vec::new(),
    };
    years.sort_by(|left, right| right.file_name().cmp(&left.file_name()));
    years.into_iter().map(|year| year.join("bin").join("windows").join(format!("{tool}.exe"))).collect()
}

fn miktex_candidates(tool: &str) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        roots.push(PathBuf::from(program_files).join("MiKTeX").join("miktex").join("bin").join("x64"));
    } else {
        roots.push(PathBuf::from(r"C:\Program Files\MiKTeX\miktex\bin\x64"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        roots.push(PathBuf::from(local).join("Programs").join("MiKTeX").join("miktex").join("bin").join("x64"));
    }
    roots.into_iter().map(|root| root.join(format!("{tool}.exe"))).collect()
}

fn unique_candidates(candidates: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::BTreeSet::new();
    let mut result = Vec::new();
    for path in candidates {
        if seen.insert(path.to_string_lossy().to_ascii_lowercase()) { result.push(path); }
    }
    result
}

fn candidates_for(tool: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|directory| directory.join(format!("{tool}.exe"))));
    }
    for root in ["C:\\texlive", "D:\\texlive"] {
        candidates.extend(texlive_candidates(Path::new(root), tool));
    }
    candidates.extend(miktex_candidates(tool));
    unique_candidates(candidates)
}

// 已知 TeX Live/MiKTeX 目录的快速查找，避免 PATH 中网络盘导致 SyncTeX/TeXcount 首次调用过慢。
fn find_texlive_tool(tool: &str) -> Option<PathBuf> {
    for root in ["C:\\texlive", "D:\\texlive"] {
        if let Some(path) = texlive_candidates(Path::new(root), tool).into_iter().find(|path| path.is_file()) { return Some(path); }
    }
    miktex_candidates(tool).into_iter().find(|path| path.is_file()).or_else(|| find_tool(tool))
}

fn find_tool(tool: &str) -> Option<PathBuf> {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<std::collections::BTreeMap<String, Option<PathBuf>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()));
    if let Ok(guard) = cache.lock() { if let Some(value) = guard.get(tool) { return value.clone(); } }
    let found = candidates_for(tool).into_iter().find(|path| path.is_file());
    if let Ok(mut guard) = cache.lock() { guard.insert(tool.to_string(), found.clone()); }
    found
}

// 从引擎路径推导 TeX Live 根：D:\texlive\2026\bin\windows\xelatex.exe → D:\texlive\2026。
fn texlive_root(engine_path: &Path) -> Option<String> {
    let windows = engine_path.parent()?;
    if !windows.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("windows")) { return None; }
    let bin = windows.parent()?;
    if !bin.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin")) { return None; }
    Some(bin.parent()?.to_string_lossy().into_owned())
}

struct Engine { name: String, path: String, version: String }

// 按引擎优先级探测；版本命令能正常输出第一行才算可用。
fn detect_engine() -> Result<Engine, String> {
    let mut failures = Vec::new();
    for engine in ENGINES {
        for path in candidates_for(engine) {
            if !path.is_file() { continue; }
            let args = vec!["--version".to_string()];
            match run_capture(&path, &args, None, DETECT_TIMEOUT) {
                Ok(output) if output.success => {
                    let version = {
                        let stdout = version_line(&output.stdout);
                        if stdout.is_empty() { version_line(&output.stderr) } else { stdout }
                    };
                    if version.is_empty() {
                        failures.push(format!("{} 未返回版本号", path.display()));
                        continue;
                    }
                    return Ok(Engine { name: engine.to_string(), path: path.to_string_lossy().into_owned(), version });
                }
                Ok(_) => failures.push(format!("{} 返回了失败状态", path.display())),
                Err(error) => failures.push(format!("{}：{}", path.display(), error.message())),
            }
        }
    }
    let detail = if failures.is_empty() { String::new() } else { format!("（{}）", failures.join("；")) };
    Err(format!(
        "未找到可用的 TeX 编译器（xelatex/lualatex/pdflatex）。请安装 TeX Live 或 MiKTeX，或把其 bin 目录加入 PATH。\
         已检查 PATH、C:\\texlive、D:\\texlive、E:\\texlive 的年份目录以及 MiKTeX 的 miktex\\bin\\x64。{detail}"
    ))
}

fn detect() -> Result<TexToolchain, String> {
    let engine = detect_engine()?;
    let latexmk = find_tool("latexmk").map(|path| path.to_string_lossy().into_owned());
    let tools = TOOL_NAMES.iter().filter(|tool| find_tool(tool).is_some()).map(|tool| (*tool).to_string()).collect();
    let texlive_root = texlive_root(Path::new(&engine.path));
    Ok(TexToolchain { engine: engine.name, path: engine.path, version: engine.version, latexmk, texlive_root, tools })
}

fn tex_source(path: &str) -> Result<PathBuf, String> {
    let source = PathBuf::from(path);
    if !source.is_absolute() { return Err("需要绝对 .tex 文件路径".into()); }
    match source.extension().and_then(|extension| extension.to_str()) {
        Some(extension) if extension.eq_ignore_ascii_case("tex") => (),
        _ => return Err("需要绝对 .tex 文件路径".into()),
    }
    Ok(source)
}

// FNV-1a 稳定哈希：同一路径每次编译都落到同一个输出目录，便于清理与复用。
fn stable_key(text: &str) -> String {
    let value = text.as_bytes().iter().fold(0xcbf29ce484222325u64, |value, byte| (value ^ u64::from(*byte)).wrapping_mul(0x100000001b3));
    format!("{value:016x}")
}

// stdout + stderr 合并后只保留末尾约 260 行 / 160 KiB，避免前端一次塞入超大日志。
fn tail_log(stdout: &str, stderr: &str) -> String {
    let mut combined = String::new();
    combined.push_str(stdout);
    if !stderr.trim().is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') { combined.push('\n'); }
        combined.push_str(stderr);
    }
    let lines: Vec<&str> = combined.lines().collect();
    let tail = if lines.len() > LOG_LINES { &lines[lines.len() - LOG_LINES..] } else { &lines[..] };
    let mut text = tail.join("\n");
    if text.len() > LOG_BYTES {
        let mut cut = text.len() - LOG_BYTES;
        while !text.is_char_boundary(cut) { cut += 1; }
        text = text[cut..].to_string();
    }
    text
}

// `% !TEX program = xelatex` / `% !TEX root = ../main.tex`，大小写与空白宽松。
#[derive(Default)]
struct Magic { program: Option<String>, root: Option<String> }

fn normalize_engine(value: &str) -> Option<String> {
    // 允许 "xelatex -shell-escape"、完整路径或带引号的写法，只取第一个词与文件名。
    let token = value.trim().trim_matches(|character| character == '"' || character == '\'')
        .split_whitespace().next()?.to_ascii_lowercase();
    let token = token.rsplit(|character| character == '\\' || character == '/').next().unwrap_or(&token).to_string();
    let token = token.strip_suffix(".exe").unwrap_or(&token).to_string();
    match token.as_str() {
        "xelatex" => Some("xelatex".into()),
        "lualatex" => Some("lualatex".into()),
        "pdflatex" => Some("pdflatex".into()),
        _ => None,
    }
}

fn parse_magic(text: &str) -> Magic {
    let mut magic = Magic::default();
    for line in text.lines().take(100) {
        // 去掉 BOM 与行首空白后，只接受 `%` 注释行。
        let line = line.trim_start_matches('\u{feff}').trim_start();
        let Some(comment) = line.strip_prefix('%') else { continue; };
        let comment = comment.trim_start();
        let Some(comment) = comment.strip_prefix('!') else { continue; };
        let comment = comment.trim_start();
        // `!TEX <key> = <value>`；用 get 判断避免非 ASCII 字符切断字节边界。
        if !comment.get(..3).is_some_and(|prefix| prefix.eq_ignore_ascii_case("tex")) { continue; }
        let rest = comment[3..].trim_start();
        let Some((key, value)) = rest.split_once('=') else { continue; };
        let value = value.trim().trim_matches(|character| character == '"' || character == '\'');
        if value.is_empty() { continue; }
        match key.trim().to_ascii_lowercase().as_str() {
            "program" => { if let Some(engine) = normalize_engine(value) { magic.program = Some(engine); } }
            "root" => magic.root = Some(value.to_string()),
            _ => (),
        }
    }
    magic
}

fn read_magic(path: &Path) -> Magic {
    let mut bytes = Vec::new();
    if let Ok(file) = std::fs::File::open(path) {
        // magic 注释只会出现在文件开头，最多读 32 KiB，避免把大文件整个读入。
        let _ = file.take(32 * 1024).read_to_end(&mut bytes);
    }
    // 源文件可能是 GBK 编码，沿用与日志相同的逐行解码，保证 magic 里的中文路径正确。
    parse_magic(&decode_output(&bytes))
}

// 纯词法规范化：去掉 `.` 与可消解的 `..`，不访问磁盘（避免 canonicalize 产生 \\?\ 前缀）。
fn normalize_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                if matches!(result.components().next_back(), Some(Component::Normal(_))) { result.pop(); }
                else { result.push(component.as_os_str()); }
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}

// `% !TEX root` 相对当前文件解析，省略扩展名时补 .tex；指定的主文件不存在时报可读错误。
fn resolve_root(source: &Path, magic_root: Option<&str>) -> Result<PathBuf, String> {
    let Some(value) = magic_root.map(str::trim).filter(|value| !value.is_empty()) else { return Ok(source.to_path_buf()); };
    let mut path = PathBuf::from(value.trim_matches(|character| character == '"' || character == '\''));
    if path.is_relative() {
        path = source.parent().ok_or("TeX 源文件所在目录无效")?.join(path);
    }
    if path.extension().is_none() { path.set_extension("tex"); }
    let path = normalize_path(&path);
    if !path.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| extension.eq_ignore_ascii_case("tex")) {
        return Err(format!("`% !TEX root` 不是 .tex 文件：{}", path.display()));
    }
    if !path.is_file() {
        return Err(format!("`% !TEX root` 指定的主文件不存在：{}", path.display()));
    }
    Ok(path)
}

// 从 `\documentclass[可选参数]{类文件}` 中取出类文件路径；内置类（article 等）返回 None。
fn document_class_path(text: &str) -> Option<String> {
    let start = text.find("\\documentclass")? + "\\documentclass".len();
    let rest = &text[start..];
    let mut index = 0usize;
    let bytes = rest.as_bytes();
    while index < bytes.len() && bytes[index].is_ascii_whitespace() { index += 1; }
    if index < bytes.len() && bytes[index] == b'[' {
        let mut depth = 0usize;
        while index < bytes.len() {
            match bytes[index] { b'[' => depth += 1, b']' => { depth -= 1; if depth == 0 { index += 1; break; } }, _ => () }
            index += 1;
        }
    }
    while index < bytes.len() && bytes[index].is_ascii_whitespace() { index += 1; }
    if index >= bytes.len() || bytes[index] != b'{' { return None; }
    let end = rest[index + 1..].find('}')? + index + 1;
    let value = rest[index + 1..end].trim();
    if value.is_empty() || value.contains('\\') || !value.contains('/') && !value.contains('\\') && !value.to_ascii_lowercase().ends_with(".cls") { return None; }
    Some(value.to_string())
}

fn first_graphic_path(text: &str) -> Option<String> {
    let start = text.find("\\includegraphics")? + "\\includegraphics".len();
    let rest = &text[start..];
    let mut index = 0usize;
    let bytes = rest.as_bytes();
    while index < bytes.len() && bytes[index].is_ascii_whitespace() { index += 1; }
    if index < bytes.len() && bytes[index] == b'[' {
        let mut depth = 0usize;
        while index < bytes.len() {
            match bytes[index] { b'[' => depth += 1, b']' => { depth -= 1; if depth == 0 { index += 1; break; } }, _ => () }
            index += 1;
        }
    }
    while index < bytes.len() && bytes[index].is_ascii_whitespace() { index += 1; }
    if index >= bytes.len() || bytes[index] != b'{' { return None; }
    let end = rest[index + 1..].find('}')? + index + 1;
    let value = rest[index + 1..end].trim();
    if value.is_empty() || value.contains('\\') { None } else { Some(value.to_string()) }
}

fn with_class_extension(value: &str) -> String {
    if value.to_ascii_lowercase().ends_with(".cls") { value.to_string() } else { format!("{value}.cls") }
}

// 有些论文把模板与 figures 放在源文件的上层目录，并从那里编译。
// 若 documentclass 的类文件或第一个图片能在某个祖先目录找到，就把该目录作为编译工作目录。
fn resolve_workdir(root: &Path) -> PathBuf {
    let fallback = root.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let head = std::fs::read(root).map(|bytes| String::from_utf8_lossy(&bytes[..bytes.len().min(64 * 1024)]).into_owned()).unwrap_or_default();
    let class = document_class_path(&head).map(|value| with_class_extension(&value));
    let graphic = first_graphic_path(&head);
    let mut directory = root.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    for _ in 0..8 {
        if let Some(class) = &class {
            if directory.join(class).is_file() { return directory; }
        }
        if let Some(graphic) = &graphic {
            if directory.join(graphic).is_file() { return directory; }
        }
        let Some(parent) = directory.parent() else { break; };
        directory = parent.to_path_buf();
    }
    fallback
}

// 引擎优先级：显式非 auto > magic 注释 > 探测到的默认引擎。
fn select_engine(explicit: Option<&str>, magic: Option<&str>, detected: &str) -> Result<String, String> {
    if let Some(value) = explicit.map(str::trim).filter(|value| !value.is_empty()) {
        if !value.eq_ignore_ascii_case("auto") {
            return normalize_engine(value)
                .ok_or_else(|| format!("不支持的 TeX 引擎：{value}（可选 auto/xelatex/lualatex/pdflatex）"));
        }
    }
    if let Some(engine) = magic { return Ok(engine.to_string()); }
    Ok(detected.to_string())
}

fn engine_path(toolchain: &TexToolchain, engine: &str) -> Result<PathBuf, String> {
    if toolchain.engine.eq_ignore_ascii_case(engine) { return Ok(PathBuf::from(&toolchain.path)); }
    find_tool(engine).ok_or_else(|| format!("未找到 {engine} 可执行文件，请确认 TeX Live 或 MiKTeX 安装完整。"))
}

fn canonical_key(path: &Path) -> String {
    // 规范化路径并统一小写，Windows 下同一文件的不同大小写写法复用同一个输出目录。
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf()).to_string_lossy().to_ascii_lowercase()
}

fn resolve_output_dir(app_data: &Path, requested: Option<&str>, root: &Path) -> Result<PathBuf, String> {
    if let Some(value) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        let directory = PathBuf::from(value);
        if !directory.is_absolute() { return Err("输出目录必须是绝对路径".into()); }
        std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建输出目录：{error}"))?;
        if !directory.is_dir() { return Err("输出目录不是文件夹".into()); }
        // v0.3.2：编译产物绝不能写到 .tex 所在目录，避免污染源码；命中时回退到应用 temp。
        let source_dir = root.parent().ok_or("TeX 源文件缺少父目录")?;
        let same = std::fs::canonicalize(&directory).ok().zip(std::fs::canonicalize(source_dir).ok()).is_some_and(|(a, b)| a == b);
        if same {
            let fallback = app_data.join("tex-build").join(stable_key(&canonical_key(root)));
            std::fs::create_dir_all(&fallback).map_err(|error| format!("无法创建 TeX 输出目录：{error}"))?;
            return Ok(fallback);
        }
        Ok(directory)
    } else {
        let directory = app_data.join("tex-build").join(stable_key(&canonical_key(root)));
        std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建 TeX 输出目录：{error}"))?;
        Ok(directory)
    }
}

// 预览编译固定目录：app_data_dir()/tex-preview/<root 规范化路径哈希>，同一文件始终复用，支持 latexmk 增量。
fn preview_directory(app_data: &Path, root: &Path) -> PathBuf {
    app_data.join("tex-preview").join(stable_key(&canonical_key(root)))
}

fn preview_root(app_data: &Path) -> PathBuf {
    app_data.join("tex-preview")
}

// 只认真正的 PDF（编译失败时目录里可能残留旧 PDF 或空文件）。
fn pdf_has_header(path: &Path) -> bool {
    let mut header = [0u8; 5];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map(|()| &header == b"%PDF-")
        .unwrap_or(false)
}

// 本进程会话登记过的预览目录（lexically 规范化后的路径）；cleanup_tex_previews 不删除这些目录，
// 避免清理命令晚于打开文件时误删正在使用的预览。
static ACTIVE_PREVIEWS: Mutex<Option<std::collections::BTreeSet<String>>> = Mutex::new(None);

fn preview_key(directory: &Path) -> String {
    normalize_path(directory).to_string_lossy().to_ascii_lowercase()
}

fn register_preview(directory: &Path) {
    if let Ok(mut active) = ACTIVE_PREVIEWS.lock() {
        active.get_or_insert_with(std::collections::BTreeSet::new).insert(preview_key(directory));
    }
}

fn active_preview_keys() -> std::collections::BTreeSet<String> {
    ACTIVE_PREVIEWS.lock().map(|active| active.clone().unwrap_or_default()).unwrap_or_default()
}

// 删除 tex-preview 下本会话未登记的旧目录；返回删除数量。非目录文件与登记目录不动。
fn cleanup_previews(preview: &Path, keep: &std::collections::BTreeSet<String>) -> usize {
    let Ok(entries) = std::fs::read_dir(preview) else { return 0; };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() { continue; }
        if keep.contains(&preview_key(&path)) { continue; }
        if std::fs::remove_dir_all(&path).is_ok() { removed += 1; }
    }
    removed
}

// 预览目录信息（不编译）：固定哈希目录、PDF 是否存在且为有效 PDF。
#[derive(Serialize)]
pub struct TexPreviewInfo {
    pub artifact_dir: String,
    pub pdf_path: Option<String>,
    pub exists: bool,
}

fn preview_info(app_data: &Path, path: &str) -> Result<TexPreviewInfo, String> {
    let source = tex_source(path)?;
    if !source.is_file() { return Err("TeX 源文件不存在".into()); }
    let magic = read_magic(&source);
    let root = resolve_root(&source, magic.root.as_deref())?;
    let directory = preview_directory(app_data, &root);
    register_preview(&directory);
    let stem = root.file_stem().ok_or("TeX 文件名无效")?.to_string_lossy().into_owned();
    let pdf = directory.join(format!("{stem}.pdf"));
    let exists = pdf_has_header(&pdf);
    Ok(TexPreviewInfo {
        artifact_dir: directory.to_string_lossy().into_owned(),
        pdf_path: exists.then(|| pdf.to_string_lossy().into_owned()),
        exists,
    })
}

// latexmk 负责多遍与参考文献/索引；退出成功且生成 PDF 才算成功。
fn run_latexmk(latexmk: &Path, engine: &str, shell_escape: bool, root: &Path, workdir: &Path, directory: &Path, log: &mut String) -> Result<bool, String> {
    let flag = match engine {
        "xelatex" => "-xelatex",
        "lualatex" => "-lualatex",
        _ => "-pdf",
    };
    let mut args = vec![
        flag.to_string(),
        "-interaction=nonstopmode".to_string(),
        "-halt-on-error".to_string(),
        "-file-line-error".to_string(),
        "-synctex=1".to_string(),
        format!("-outdir={}", directory.to_string_lossy()),
    ];
    if shell_escape { args.push("-shell-escape".to_string()); }
    args.push(root.to_string_lossy().into_owned());
    let run = run_append(latexmk, &args, Some(workdir), LATEXMK_TIMEOUT, &format!("latexmk {flag}"), log)?;
    Ok(run.success)
}

// 第一遍生成 .aux/.bcf 后运行 bibtex/biber/makeindex；返回值表示是否真正运行了外部工具。
fn run_external_tools(source_text: &str, stem: &str, directory: &Path, log: &mut String) -> Result<bool, String> {
    let mut ran = false;
    if source_text.contains("\\bibliography") {
        match find_tool("bibtex") {
            Some(tool) => {
                let run = run_append(&tool, &[stem.to_string()], Some(directory), TOOL_TIMEOUT, "bibtex", log)?;
                log.push_str(if run.success { "[MarkFlow AW] bibtex 完成。\n" } else { "[MarkFlow AW] bibtex 返回失败，参考文献可能不完整。\n" });
                ran = true;
            }
            None => log.push_str("[MarkFlow AW] 源文件使用 \\bibliography，但未找到 bibtex。\n"),
        }
    } else if source_text.contains("\\addbibresource") {
        match find_tool("biber") {
            Some(tool) => {
                let run = run_append(&tool, &[stem.to_string()], Some(directory), TOOL_TIMEOUT, "biber", log)?;
                log.push_str(if run.success { "[MarkFlow AW] biber 完成。\n" } else { "[MarkFlow AW] biber 返回失败，参考文献可能不完整。\n" });
                ran = true;
            }
            None => log.push_str("[MarkFlow AW] 源文件使用 \\addbibresource，但未找到 biber。\n"),
        }
    }
    if source_text.contains("\\makeindex") {
        match find_tool("makeindex") {
            Some(tool) => {
                let index = format!("{stem}.idx");
                let run = run_append(&tool, &[index], Some(directory), TOOL_TIMEOUT, "makeindex", log)?;
                log.push_str(if run.success { "[MarkFlow AW] makeindex 完成。\n" } else { "[MarkFlow AW] makeindex 返回失败，索引可能不完整。\n" });
                ran = true;
            }
            None => log.push_str("[MarkFlow AW] 源文件使用 \\makeindex，但未找到 makeindex。\n"),
        }
    }
    Ok(ran)
}

// 日志里出现这些提示时再跑一遍；最多 3 遍。
fn needs_rerun(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    ["rerun to get", "please rerun", "undefined references", "undefined citation", "may have changed", "rerun latex"]
        .iter().any(|marker| lower.contains(marker))
}

// 无 latexmk 时的回退：直接引擎多遍 + bibtex/biber/makeindex。
fn run_manual(
    engine: &str, engine_path: &Path, shell_escape: bool, root: &Path, workdir: &Path, directory: &Path, log: &mut String,
) -> Result<bool, String> {
    let source_text = std::fs::read(root).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default();
    let stem = root.file_stem().ok_or("TeX 文件名无效")?.to_string_lossy().into_owned();
    let mut args = vec![
        "-interaction=nonstopmode".to_string(),
        "-halt-on-error".to_string(),
        "-file-line-error".to_string(),
        "-synctex=1".to_string(),
        "-output-directory".to_string(),
        directory.to_string_lossy().into_owned(),
    ];
    if shell_escape { args.push("-shell-escape".to_string()); }
    args.push(root.to_string_lossy().into_owned());
    let mut external_ran = false;
    let mut success = false;
    for pass in 1..=MAX_PASSES {
        let run = run_append(engine_path, &args, Some(workdir), COMPILE_TIMEOUT, &format!("{engine} 第 {pass} 遍"), log)?;
        success = run.success;
        if run.timed_out { return Ok(false); }
        if pass == 1 { external_ran = run_external_tools(&source_text, &stem, directory, log)?; }
        if !success { break; }
        // 已运行 bibtex/biber/makeindex 时，至少再跑两遍，让交叉引用稳定。
        let rerun = needs_rerun(&run.text) || (external_ran && pass < MAX_PASSES);
        if !rerun { break; }
    }
    Ok(success)
}

// 编译前置解析结果：root 主文件、工作目录、引擎与工具链。
struct CompileContext {
    root: PathBuf,
    workdir: PathBuf,
    engine_name: String,
    engine_path: PathBuf,
    toolchain: TexToolchain,
}

// 抽出不依赖 AppHandle 的编译准备，便于单元测试（ignored）与命令复用。
fn prepare_compile(path: &str, engine: Option<&str>) -> Result<CompileContext, String> {
    let source = tex_source(path)?;
    let parent = source.parent().ok_or("TeX 文件所在目录无效")?;
    if !parent.is_dir() { return Err("TeX 文件所在目录不存在".into()); }
    if !source.is_file() { return Err("TeX 源文件不存在".into()); }
    let source_magic = read_magic(&source);
    let root = resolve_root(&source, source_magic.root.as_deref())?;
    // 主文件自己的 magic 优先级更高，其次才用当前文件里的 program。
    let magic_program = if root != source { read_magic(&root).program.or(source_magic.program) } else { source_magic.program };
    let toolchain = detect()?;
    let engine_name = select_engine(engine, magic_program.as_deref(), &toolchain.engine)?;
    let engine_path = engine_path(&toolchain, &engine_name)?;
    let workdir = resolve_workdir(&root);
    Ok(CompileContext { root, workdir, engine_name, engine_path, toolchain })
}

// keep_existing=true 用于预览目录：保留已有产物让 latexmk 增量编译；false 时先删旧 PDF 防误判。
fn compile_with_directory(
    context: &CompileContext, directory: &Path, shell_escape: Option<bool>, keep_existing: bool,
) -> Result<TexCompileResult, String> {
    let root = &context.root;
    std::fs::create_dir_all(directory).map_err(|error| format!("无法创建 TeX 输出目录：{error}"))?;
    let stem = root.file_stem().ok_or("TeX 文件名无效")?.to_string_lossy().into_owned();
    let pdf = directory.join(format!("{stem}.pdf"));
    if !keep_existing { let _ = std::fs::remove_file(&pdf); }
    let shell_escape = shell_escape.unwrap_or(false);
    let start = Instant::now();
    let mut log = String::new();
    log.push_str(&format!("[MarkFlow AW] 源文件：{}\n", root.display()));
    log.push_str(&format!("[MarkFlow AW] 工作目录：{}\n", context.workdir.display()));
    log.push_str(&format!("[MarkFlow AW] 引擎：{}（{}）\n", context.engine_name, context.engine_path.display()));
    log.push_str(&format!("[MarkFlow AW] 输出目录：{}\n", directory.display()));
    if keep_existing { log.push_str("[MarkFlow AW] 预览编译：保留已有产物用于增量编译。\n"); }
    if shell_escape { log.push_str("[MarkFlow AW] 已启用 shell-escape\n"); }
    let success = match &context.toolchain.latexmk {
        Some(latexmk) => {
            log.push_str("[MarkFlow AW] 使用 latexmk 自动处理多遍、参考文献与索引。\n");
            run_latexmk(Path::new(latexmk), &context.engine_name, shell_escape, root, &context.workdir, directory, &mut log)?
        }
        None => {
            log.push_str("[MarkFlow AW] 未找到 latexmk，回退为直接引擎多遍（最多 3 遍）。\n");
            run_manual(&context.engine_name, &context.engine_path, shell_escape, root, &context.workdir, directory, &mut log)?
        }
    };
    let duration_ms = start.elapsed().as_millis() as u64;
    let mut log = tail_log(&log, "");
    let directory_text = directory.to_string_lossy().into_owned();
    // 成功要求：命令退出成功、PDF 存在且文件头是 %PDF-。
    let valid = success && pdf.is_file() && pdf_has_header(&pdf);
    if !valid {
        let note = if success { "编译命令返回成功，但 PDF 缺失或不是有效 PDF。" } else { "TeX 编译失败。" };
        log = format!("{note}\n{log}");
    }
    Ok(TexCompileResult {
        success: valid,
        pdf_path: valid.then(|| pdf.to_string_lossy().into_owned()),
        output_dir: directory_text.clone(),
        artifact_dir: directory_text,
        log,
        engine: context.engine_name.clone(),
        duration_ms,
    })
}

fn compile_to(
    app_data: &Path, path: &str, output_dir: Option<&str>, engine: Option<&str>, shell_escape: Option<bool>,
) -> Result<TexCompileResult, String> {
    let context = prepare_compile(path, engine)?;
    let directory = resolve_output_dir(app_data, output_dir, &context.root)?;
    compile_with_directory(&context, &directory, shell_escape, false)
}

// 预览编译：固定 tex-preview/<哈希> 目录并保留已有产物，支持 latexmk 增量。
fn compile_preview_to(
    app_data: &Path, path: &str, engine: Option<&str>, shell_escape: Option<bool>,
) -> Result<TexCompileResult, String> {
    let context = prepare_compile(path, engine)?;
    let directory = preview_directory(app_data, &context.root);
    // 先登记再编译，cleanup_tex_previews 不会删到本会话正在使用的目录。
    register_preview(&directory);
    compile_with_directory(&context, &directory, shell_escape, true)
}

#[tauri::command]
pub fn detect_tex() -> Result<TexToolchain, String> {
    detect()
}

// 追加流式 TeX 编译支持：轮询临时 stdout/stderr 文件，按行调用回调，避免管道死锁。
fn read_new_lines(file: &Path, offset: &mut u64, partial: &mut String, emit: &mut dyn FnMut(&str)) {
    use std::io::{Seek, SeekFrom};
    let Ok(mut handle) = std::fs::File::open(file) else { return; };
    if handle.seek(SeekFrom::Start(*offset)).is_err() { return; }
    let mut bytes = Vec::new();
    if handle.read_to_end(&mut bytes).is_err() { return; }
    if bytes.is_empty() { return; }
    *offset += bytes.len() as u64;
    partial.push_str(&String::from_utf8_lossy(&bytes));
    while let Some(index) = partial.find('\n') {
        let line = partial[..index].trim_end_matches('\r').to_string();
        *partial = partial[index + 1..].to_string();
        emit(&line);
    }
}

fn run_capture_stream(
    exe: &Path, args: &[String], cwd: Option<&Path>, timeout: Duration, emit: &mut dyn FnMut(&str),
) -> Result<RunOutput, RunError> {
    let temporary = temporary().map_err(RunError::Spawn)?;
    let stdout_path = temporary.0.join("stdout");
    let stderr_path = temporary.0.join("stderr");
    let stdout_file = std::fs::File::create(&stdout_path).map_err(|error| RunError::Spawn(error.to_string()))?;
    let stderr_file = std::fs::File::create(&stderr_path).map_err(|error| RunError::Spawn(error.to_string()))?;
    let mut command = Command::new(exe);
    command.args(args).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(stdout_file).stderr(stderr_file);
    if let Some(cwd) = cwd { command.current_dir(cwd); }
    let mut child = command.spawn().map_err(|error| RunError::Spawn(error.to_string()))?;
    let start = Instant::now();
    let mut stdout_offset = 0u64; let mut stderr_offset = 0u64;
    let mut stdout_partial = String::new(); let mut stderr_partial = String::new();
    loop {
        read_new_lines(&stdout_path, &mut stdout_offset, &mut stdout_partial, emit);
        read_new_lines(&stderr_path, &mut stderr_offset, &mut stderr_partial, emit);
        match child.try_wait() {
            Ok(Some(status)) => {
                read_new_lines(&stdout_path, &mut stdout_offset, &mut stdout_partial, emit);
                read_new_lines(&stderr_path, &mut stderr_offset, &mut stderr_partial, emit);
                if !stdout_partial.trim().is_empty() { emit(stdout_partial.trim_end()); stdout_partial.clear(); }
                if !stderr_partial.trim().is_empty() { emit(stderr_partial.trim_end()); stderr_partial.clear(); }
                return Ok(RunOutput { success: status.success(), stdout: read_lossy(&stdout_path), stderr: read_lossy(&stderr_path) });
            }
            Ok(None) => (),
            Err(error) => { let _ = child.kill(); let _ = child.wait(); return Err(RunError::Wait(error.to_string())); }
        }
        if start.elapsed() > timeout {
            let _ = child.kill(); let _ = child.wait();
            return Err(RunError::Timeout { seconds: timeout.as_secs(), stdout: read_lossy(&stdout_path), stderr: read_lossy(&stderr_path) });
        }
        std::thread::sleep(Duration::from_millis(60));
    }
}

fn run_append_stream(
    exe: &Path, args: &[String], cwd: Option<&Path>, timeout: Duration, title: &str, log: &mut String, emit: &mut dyn FnMut(&str),
) -> Result<RunText, String> {
    let header = format!("===== {title} =====");
    log.push_str(&header); log.push('\n'); emit(&header);
    let mut lines: Vec<String> = Vec::new();
    let result = run_capture_stream(exe, args, cwd, timeout, &mut |line: &str| {
        emit(line);
        lines.push(line.to_string());
    });
    for line in &lines { log.push_str(line); log.push('\n'); }
    match result {
        Ok(output) => Ok(RunText { success: output.success, timed_out: false, text: lines.join("\n") }),
        Err(RunError::Timeout { seconds, .. }) => {
            let text = format!("[MarkFlow AW] 编译超时（{seconds} 秒）");
            log.push_str(&text); log.push('\n'); emit(&text);
            Ok(RunText { success: false, timed_out: true, text })
        }
        Err(error) => Err(error.message()),
    }
}

fn compile_with_directory_stream(
    context: &CompileContext, directory: &Path, shell_escape: Option<bool>, keep_existing: bool, emit: &mut dyn FnMut(&str),
) -> Result<TexCompileResult, String> {
    let root = &context.root;
    std::fs::create_dir_all(directory).map_err(|error| format!("无法创建 TeX 输出目录：{error}"))?;
    let stem = root.file_stem().ok_or("TeX 文件名无效")?.to_string_lossy().into_owned();
    let pdf = directory.join(format!("{stem}.pdf"));
    if !keep_existing { let _ = std::fs::remove_file(&pdf); }
    let shell_escape = shell_escape.unwrap_or(false);
    let start = Instant::now();
    let mut log = String::new();
    let headers = [
        format!("[MarkFlow AW] 源文件：{}", root.display()),
        format!("[MarkFlow AW] 工作目录：{}", context.workdir.display()),
        format!("[MarkFlow AW] 引擎：{}（{}）", context.engine_name, context.engine_path.display()),
        format!("[MarkFlow AW] 输出目录：{}", directory.display()),
    ];
    for header in headers { log.push_str(&header); log.push('\n'); emit(&header); }
    if keep_existing { let line = "[MarkFlow AW] 预览编译：保留已有产物用于增量编译。"; log.push_str(line); log.push('\n'); emit(line); }
    if shell_escape { let line = "[MarkFlow AW] 已启用 shell-escape"; log.push_str(line); log.push('\n'); emit(line); }
    let success = match &context.toolchain.latexmk {
        Some(latexmk) => {
            let line = "[MarkFlow AW] 使用 latexmk 自动处理多遍、参考文献与索引。";
            log.push_str(line); log.push('\n'); emit(line);
            let flag = match context.engine_name.as_str() { "lualatex" => "-lualatex", _ => "-xelatex" };
            let mut args = vec![flag.to_string(), "-interaction=nonstopmode".to_string(), "-halt-on-error".to_string(), "-file-line-error".to_string(), "-synctex=1".to_string(), format!("-outdir={}", directory.to_string_lossy())];
            if shell_escape { args.push("-shell-escape".to_string()); }
            args.push(root.to_string_lossy().into_owned());
            run_append_stream(Path::new(latexmk), &args, Some(&context.workdir), LATEXMK_TIMEOUT, &format!("latexmk {flag}"), &mut log, emit)?.success
        }
        None => {
            let line = "[MarkFlow AW] 未找到 latexmk，回退为直接引擎多遍（最多 3 遍）。";
            log.push_str(line); log.push('\n'); emit(line);
            run_manual(&context.engine_name, &context.engine_path, shell_escape, root, &context.workdir, directory, &mut log)?
        }
    };
    let duration_ms = start.elapsed().as_millis() as u64;
    let log = tail_log(&log, "");
    let directory_text = directory.to_string_lossy().into_owned();
    let valid = success && pdf.is_file() && pdf_has_header(&pdf);
    if !valid {
        let note = if success { "编译命令返回成功，但 PDF 缺失或不是有效 PDF。" } else { "TeX 编译失败。" };
        emit(note);
    }
    Ok(TexCompileResult { success: valid, pdf_path: valid.then(|| pdf.to_string_lossy().into_owned()), output_dir: directory_text.clone(), artifact_dir: directory_text, log, engine: context.engine_name.clone(), duration_ms })
}

// 流式编译命令：通过 tex://compile-log 事件逐行推送，同时返回最终结果。
#[tauri::command]
pub async fn compile_tex_stream(
    app: tauri::AppHandle, job_id: String, path: String, output_dir: Option<String>, engine: Option<String>, shell_escape: Option<bool>, preview: Option<bool>,
) -> Result<TexCompileResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let context = prepare_compile(&path, engine.as_deref())?;
        let temp = crate::ai::ai_temp_root(&app)?;
        let directory = if preview.unwrap_or(false) {
            let directory = preview_directory(&temp, &context.root);
            register_preview(&directory);
            directory
        } else {
            resolve_output_dir(&temp, output_dir.as_deref(), &context.root)?
        };
        let mut sequence = 0u64;
        let doc_path = context.root.to_string_lossy().into_owned();
        let app_handle = app.clone();
        let job = job_id.clone();
        let mut emit = move |line: &str| {
            sequence += 1;
            let _ = app_handle.emit_to("main", "tex://compile-log", serde_json::json!({ "jobId": job, "path": doc_path, "seq": sequence, "line": line }));
        };
        let result = compile_with_directory_stream(&context, &directory, shell_escape, preview.unwrap_or(false), &mut emit)?;
        let _ = app.emit_to("main", "tex://compile-end", serde_json::json!({ "jobId": job_id, "path": context.root.to_string_lossy(), "success": result.success, "pdfPath": result.pdf_path, "log": result.log }));
        Ok::<TexCompileResult, String>(result)
    }).await.map_err(|error| format!("TeX 流式编译任务异常：{error}"))?
}

// 编译可能持续数分钟，放到阻塞线程池执行，不占用 IPC/UI 线程。
#[tauri::command]
pub async fn compile_tex(
    app: tauri::AppHandle, path: String, output_dir: Option<String>, engine: Option<String>, shell_escape: Option<bool>,
) -> Result<TexCompileResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app_data = crate::ai::ai_temp_root(&app)?;
        compile_to(&app_data, &path, output_dir.as_deref(), engine.as_deref(), shell_escape)
    })
    .await
    .map_err(|error| format!("TeX 编译任务异常：{error}"))?
}

// 预览编译：固定 app_data_dir()/tex-preview/<哈希> 输出，保留已有产物支持 latexmk 增量。
// 由 main.rs 统一注册命令；未注册时用 allow(dead_code) 保持 cargo check 干净。
#[allow(dead_code)]
#[tauri::command]
pub async fn compile_tex_preview(
    app: tauri::AppHandle, path: String, engine: Option<String>, shell_escape: Option<bool>,
) -> Result<TexCompileResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app_data = crate::ai::ai_temp_root(&app)?;
        compile_preview_to(&app_data, &path, engine.as_deref(), shell_escape)
    })
    .await
    .map_err(|error| format!("TeX 预览编译任务异常：{error}"))?
}

// ---------- SyncTeX / TeXcount ----------
#[derive(serde::Serialize)]
pub struct SynctexPoint { pub page: u32, pub x: f32, pub y: f32 }

#[derive(serde::Serialize)]
pub struct SynctexLocation { pub file: String, pub line: u32, pub column: u32 }

#[derive(serde::Serialize)]
pub struct TexWordCount {
    pub words: u32,
    pub headers: u32,
    pub captions: u32,
    pub math_inline: u32,
    pub math_display: u32,
    pub raw: String,
}

#[tauri::command]
pub fn synctex_forward(tex_path: String, pdf_path: String, line: u32, column: u32) -> Result<SynctexPoint, String> {
    let tool = find_texlive_tool("synctex").ok_or("未找到 synctex，请确认 TeX Live 安装完整。")?;
    let output = std::process::Command::new(tool)
        .creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null())
        .args(["view", "-i", &format!("{}:{}:{}", line.max(1), column.max(1), tex_path), "-o", &pdf_path])
        .output().map_err(|error| format!("运行 synctex 失败：{error}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut page = 0u32; let mut x = 0f32; let mut y = 0f32;
    for line in text.lines() {
        let t = line.trim();
        if let Some(value) = t.strip_prefix("Page:") { page = value.trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("x:") { x = value.trim().parse().unwrap_or(0.0); }
        else if let Some(value) = t.strip_prefix("y:") { y = value.trim().parse().unwrap_or(0.0); }
        else if let Some(value) = t.strip_prefix("h:") { if x == 0.0 { x = value.trim().parse().unwrap_or(0.0); } }
        else if let Some(value) = t.strip_prefix("v:") { if y == 0.0 { y = value.trim().parse().unwrap_or(0.0); } }
    }
    if page == 0 { return Err("SyncTeX 未返回页面位置。".into()); }
    Ok(SynctexPoint { page, x, y })
}

#[tauri::command]
pub fn synctex_edit(pdf_path: String, page: u32, x: f32, y: f32) -> Result<SynctexLocation, String> {
    let tool = find_texlive_tool("synctex").ok_or("未找到 synctex，请确认 TeX Live 安装完整。")?;
    let output = std::process::Command::new(tool)
        .creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null())
        .args(["edit", "-o", &format!("{}:{}:{}:{}", page.max(1), x, y, pdf_path)])
        .output().map_err(|error| format!("运行 synctex 失败：{error}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut file = String::new(); let mut line = 0u32; let mut column = 0u32;
    for entry in text.lines() {
        let t = entry.trim();
        if let Some(value) = t.strip_prefix("Input:") { file = value.trim().to_string(); }
        else if let Some(value) = t.strip_prefix("Line:") { line = value.trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("Column:") { column = value.trim().parse().unwrap_or(0); }
    }
    if file.is_empty() || line == 0 { return Err("SyncTeX 未返回源码位置。".into()); }
    Ok(SynctexLocation { file, line, column })
}

#[tauri::command]
pub fn tex_word_count(path: String) -> Result<TexWordCount, String> {
    let tool = find_texlive_tool("texcount").ok_or("未找到 texcount，可安装 TeX Live 后重试。")?;
    let output = std::process::Command::new(tool)
        .creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null())
        .args(["-sum", "-merge", &path])
        .output().map_err(|error| format!("运行 texcount 失败：{error}"))?;
    let raw = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.status.success() && raw.trim().is_empty() {
        return Err(format!("texcount 返回失败：{}", String::from_utf8_lossy(&output.stderr)));
    }
    let mut count = TexWordCount { words: 0, headers: 0, captions: 0, math_inline: 0, math_display: 0, raw };
    for entry in count.raw.lines() {
        let t = entry.trim();
        if let Some(value) = t.strip_prefix("Words in text:") { count.words = value.trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("Words in headers:") { count.headers = value.trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("Words outside text") { count.captions = value.split(':').nth(1).unwrap_or("0").trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("Number of math inlines:") { count.math_inline = value.trim().parse().unwrap_or(0); }
        else if let Some(value) = t.strip_prefix("Number of math displayed:") { count.math_display = value.trim().parse().unwrap_or(0); }
    }
    if count.words == 0 && count.headers == 0 && count.captions == 0 {
        if let Ok(total) = count.raw.trim().parse::<u32>() { count.words = total; }
    }
    Ok(count)
}

// ---------- 默认导出目录 ----------
// 取盘符：D:\... → 'D'；UNC/相对路径返回 None。
fn drive_letter(path: &Path) -> Option<char> {
    use std::path::{Component, Prefix};
    match path.components().next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some((letter as char).to_ascii_uppercase()),
            _ => None,
        },
        _ => None,
    }
}

// 默认导出目录候选（优先级）：非 C 盘 exe 目录\texoutput → 存在的非 C 盘 <盘>:\MDRE\texoutput → 应用数据目录\texoutput。
fn export_dir_candidates(exe_dir: &Path, app_data: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if drive_letter(exe_dir).is_some_and(|letter| letter != 'C') {
        candidates.push(exe_dir.join("texoutput"));
    }
    for letter in b'D'..=b'Z' {
        let root = PathBuf::from(format!("{}:\\", letter as char));
        if root.is_dir() { candidates.push(root.join("MarkFlowAW").join("texoutput")); }
    }
    candidates.push(app_data.join("texoutput"));
    candidates
}

// 逐个尝试创建候选目录，返回第一个可写的。
fn pick_export_dir(candidates: &[PathBuf]) -> Result<PathBuf, String> {
    let mut last_error = String::new();
    for candidate in candidates {
        match std::fs::create_dir_all(candidate) {
            Ok(()) if candidate.is_dir() => return Ok(candidate.clone()),
            Ok(()) => last_error = format!("{} 不是文件夹", candidate.display()),
            Err(error) => last_error = format!("{}：{error}", candidate.display()),
        }
    }
    Err(if last_error.is_empty() { "找不到可写的 TeX 导出目录".into() } else { format!("找不到可写的 TeX 导出目录（{last_error}）") })
}

#[allow(dead_code)]
#[tauri::command]
pub fn tex_export_dir(app: tauri::AppHandle, requested: Option<String>) -> Result<String, String> {
    if let Some(value) = requested.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let directory = PathBuf::from(value);
        if !directory.is_absolute() { return Err("导出目录必须是绝对路径".into()); }
        std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建导出目录：{error}"))?;
        if !directory.is_dir() { return Err("导出目录不是文件夹".into()); }
        return Ok(directory.to_string_lossy().into_owned());
    }
    let app_data = crate::ai::ai_root(&app)?;
    let exe = std::env::current_exe().map_err(|error| format!("无法确定程序路径：{error}"))?;
    let exe_dir = exe.parent().ok_or("程序目录无效")?;
    pick_export_dir(&export_dir_candidates(exe_dir, &app_data)).map(|directory| directory.to_string_lossy().into_owned())
}

// ---------- 预览产物列表 / 导出 / 删除 ----------
// 只允许操作 app_data_dir()/tex-preview 前缀下的目录（先 canonicalize 再比较，防 .. 与符号链接穿越）。
fn checked_preview_directory(preview: &Path, artifact_dir: &str) -> Result<PathBuf, String> {
    let requested = PathBuf::from(artifact_dir);
    if !requested.is_absolute() { return Err("预览目录必须是绝对路径".into()); }
    let root = std::fs::canonicalize(preview).map_err(|_| "TeX 预览目录不存在".to_string())?;
    let target = std::fs::canonicalize(&requested).map_err(|_| "预览目录不存在或无效".to_string())?;
    if target == root || !target.starts_with(&root) { return Err("只允许操作 TeX 预览目录".into()); }
    Ok(target)
}

fn list_artifacts(directory: &Path) -> Result<Vec<ArtifactEntry>, String> {
    use std::os::windows::fs::MetadataExt;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(directory).map_err(|error| format!("无法读取预览目录：{error}"))? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        // 跳过隐藏文件（点开头或 Windows 隐藏属性）与目录。
        if name.starts_with('.') { continue; }
        let metadata = entry.metadata().map_err(|error| error.to_string())?;
        if !metadata.is_file() || metadata.file_attributes() & 0x2 != 0 { continue; }
        entries.push(ArtifactEntry { name, size: metadata.len() });
    }
    entries.sort_by(|left, right| left.name.to_ascii_lowercase().cmp(&right.name.to_ascii_lowercase()).then_with(|| left.name.cmp(&right.name)));
    Ok(entries)
}

#[allow(dead_code)]
#[tauri::command]
pub fn list_tex_artifacts(app: tauri::AppHandle, artifact_dir: String) -> Result<Vec<ArtifactEntry>, String> {
    let app_data = crate::ai::ai_temp_root(&app)?;
    let directory = checked_preview_directory(&preview_root(&app_data), &artifact_dir)?;
    if !directory.is_dir() { return Err("预览目录不是文件夹".into()); }
    list_artifacts(&directory)
}

// 产物名必须是纯文件名（不允许路径分隔符/冒号/控制字符），防止导出时穿越目录。
fn valid_artifact_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".."
        && !name.chars().any(|character| matches!(character, '/' | '\\' | ':') || character < ' ')
}

fn export_artifacts(artifact_dir: &Path, output_dir: &Path, names: &[String]) -> Result<Vec<String>, String> {
    if !output_dir.is_absolute() { return Err("导出目录必须是绝对路径".into()); }
    std::fs::create_dir_all(output_dir).map_err(|error| format!("无法创建导出目录：{error}"))?;
    if !output_dir.is_dir() { return Err("导出目录不是文件夹".into()); }
    let mut copied: Vec<String> = Vec::new();
    for name in names {
        if !valid_artifact_name(name) { return Err(format!("非法的产物名称：{name}")); }
        if copied.contains(name) { continue; }
        let source = artifact_dir.join(name);
        if !source.is_file() { return Err(format!("预览产物不存在：{name}")); }
        let target = output_dir.join(name);
        let same_file = std::fs::canonicalize(&target).map(|path| path == source).unwrap_or(false);
        if !same_file {
            std::fs::copy(&source, &target).map_err(|error| format!("导出 {name} 失败：{error}"))?;
        }
        copied.push(name.clone());
    }
    Ok(copied)
}

#[allow(dead_code)]
#[tauri::command]
pub fn export_tex_artifacts(app: tauri::AppHandle, artifact_dir: String, output_dir: String, names: Vec<String>) -> Result<Vec<String>, String> {
    let app_data = crate::ai::ai_temp_root(&app)?;
    let directory = checked_preview_directory(&preview_root(&app_data), &artifact_dir)?;
    export_artifacts(&directory, Path::new(&output_dir), &names)
}

fn discard_preview_directory(preview: &Path, artifact_dir: &str) -> Result<(), String> {
    let requested = PathBuf::from(artifact_dir);
    if !requested.is_absolute() { return Err("预览目录必须是绝对路径".into()); }
    // 目录不存在视为已清理成功（关闭文件时可能已被删过）。
    if !requested.exists() { return Ok(()); }
    let root = std::fs::canonicalize(preview).map_err(|_| "TeX 预览目录不存在".to_string())?;
    let target = std::fs::canonicalize(&requested).map_err(|_| "预览目录无效".to_string())?;
    if target == root || !target.starts_with(&root) { return Err("只允许删除 TeX 预览目录".into()); }
    if !target.is_dir() { return Err("预览路径不是文件夹".into()); }
    std::fs::remove_dir_all(&target).map_err(|error| format!("删除预览目录失败：{error}"))
}

#[allow(dead_code)]
#[tauri::command]
pub fn discard_tex_artifacts(app: tauri::AppHandle, artifact_dir: String) -> Result<(), String> {
    let app_data = crate::ai::ai_temp_root(&app)?;
    discard_preview_directory(&preview_root(&app_data), &artifact_dir)
}

// 计算某文件固定的预览目录与 PDF 是否存在，不触发编译（打开文件时先看缓存）。
#[allow(dead_code)]
#[tauri::command]
pub fn tex_preview_info(app: tauri::AppHandle, path: String) -> Result<TexPreviewInfo, String> {
    let app_data = crate::ai::ai_temp_root(&app)?;
    preview_info(&app_data, &path)
}

// 启动早期调用：删除 app_data_dir()/tex-preview 下本会话未登记的旧目录，返回删除数量。
// 本会话正在使用的目录在 compile_tex_preview / tex_preview_info 中登记，不会被删除。
#[allow(dead_code)]
#[tauri::command]
pub fn cleanup_tex_previews(app: tauri::AppHandle) -> usize {
    let Ok(app_data) = crate::ai::ai_temp_root(&app) else { return 0; };
    let keep = active_preview_keys();
    cleanup_previews(&preview_root(&app_data), &keep)
}

// ---------- 文档信息（大纲导航 / 图片管理，只读） ----------
#[derive(Serialize)]
pub struct TexDocInfo {
    pub headings: Vec<TexHeading>,
    pub images: Vec<TexImage>,
    pub workdir: String,
}

#[derive(Serialize)]
pub struct TexHeading {
    pub level: u8,
    pub text: String,
    pub line: usize,
}

#[derive(Serialize)]
pub struct TexImage {
    pub raw: String,
    pub resolved: String,
    pub exists: bool,
}

// 标题命令与层级（长命令在前，避免误匹配到更短命令前缀）。
const HEADING_COMMANDS: [(&str, u8); 4] = [("subsubsection", 3), ("subsection", 2), ("section", 1), ("paragraph", 4)];

// 去掉行内 TeX 注释：未转义的 % 之后忽略。
fn strip_tex_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut backslashes = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        match *byte {
            b'\\' => backslashes += 1,
            b'%' if backslashes % 2 == 0 => return &line[..index],
            _ => backslashes = 0,
        }
    }
    line
}

// 从命令后方解析：跳过 * 与 [可选参数]，取下一个 {..} 的内容（支持嵌套花括号）。
fn braced_argument(text: &str) -> Option<String> {
    let mut rest = text.trim_start();
    if let Some(stripped) = rest.strip_prefix('*') { rest = stripped.trim_start(); }
    if rest.starts_with('[') {
        let mut depth = 0i32;
        let mut end = None;
        for (index, character) in rest.char_indices() {
            match character {
                '[' => depth += 1,
                ']' => { depth -= 1; if depth == 0 { end = Some(index + 1); break; } }
                _ => (),
            }
        }
        rest = rest.get(end?..)?.trim_start();
    }
    let mut depth = 0i32;
    let mut start = None;
    for (index, character) in rest.char_indices() {
        match character {
            '{' if depth == 0 && start.is_none() => { depth = 1; start = Some(index + 1); }
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return start.and_then(|start| rest.get(start..index).map(str::to_string));
                }
            }
            _ => (),
        }
    }
    None
}

// 标题文本去 TeX 命令/花括号，保留可读文字；常见符号命令转成文字。
fn plain_heading_text(raw: &str) -> String {
    let mut output = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            '\\' => {
                let mut name = String::new();
                while let Some(next) = chars.peek() {
                    if next.is_ascii_alphabetic() { name.push(*next); chars.next(); } else { break; }
                }
                match name.as_str() {
                    "LaTeX" => output.push_str("LaTeX"),
                    "TeX" => output.push_str("TeX"),
                    "LaTeXe" => output.push_str("LaTeX2e"),
                    "ldots" | "dots" => output.push('…'),
                    "" => {
                        // 转义字符：\& \% \$ \# \_ \{ \} 保留；\\ 与间距命令换成空格。
                        if let Some(next) = chars.next() {
                            match next {
                                '\\' | ',' | ';' | ':' | '!' | '-' | ' ' => output.push(' '),
                                other => output.push(other),
                            }
                        }
                    }
                    _ => (),
                }
                while matches!(chars.peek(), Some(' ')) { chars.next(); }
            }
            '{' | '}' | '$' => (),
            '~' => output.push(' '),
            other => output.push(other),
        }
    }
    output.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn heading_in_line(line: &str) -> Option<(u8, String)> {
    let line = strip_tex_comment(line);
    for (command, level) in HEADING_COMMANDS {
        let pattern = format!("\\{command}");
        let Some(start) = line.find(&pattern) else { continue; };
        let rest = &line[start + pattern.len()..];
        // `\sectionnot` 这类更长的命令名不算标题。
        if rest.as_bytes().first().is_some_and(|byte| byte.is_ascii_alphabetic()) { continue; }
        let Some(raw) = braced_argument(rest) else { continue; };
        let text = plain_heading_text(&raw);
        if !text.is_empty() { return Some((level, text)); }
    }
    None
}

fn parse_headings(text: &str) -> Vec<TexHeading> {
    let mut headings = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if let Some((level, text)) = heading_in_line(line) {
            headings.push(TexHeading { level, text, line: index + 1 });
        }
    }
    headings
}

// 收集 \includegraphics[可选参数]{路径} 的原始路径参数；先按行去注释再整体扫描。
fn collect_graphics(text: &str) -> Vec<String> {
    let cleaned: String = text.lines().map(strip_tex_comment).collect::<Vec<_>>().join("\n");
    let pattern = "\\includegraphics";
    let mut images = Vec::new();
    let mut cursor = 0usize;
    while let Some(offset) = cleaned[cursor..].find(pattern) {
        let start = cursor + offset + pattern.len();
        // `\includegraphicsfoo` 这类更长的命令名不算图片引用。
        if cleaned.as_bytes().get(start).is_some_and(|byte| byte.is_ascii_alphabetic()) { cursor = start; continue; }
        if let Some(raw) = braced_argument(&cleaned[start..]) {
            let raw = raw.trim().to_string();
            if !raw.is_empty() { images.push(raw); }
        }
        cursor = start.max(cursor + pattern.len());
    }
    images
}

// 相对图片路径按工作目录解析为绝对路径，并标记文件是否存在。
fn resolve_images(raws: &[String], workdir: &Path) -> Vec<TexImage> {
    raws.iter().map(|raw| {
        let path = PathBuf::from(raw.trim());
        let resolved = if path.is_absolute() { normalize_path(&path) } else { normalize_path(&workdir.join(path)) };
        let exists = resolved.is_file();
        TexImage { raw: raw.clone(), resolved: resolved.to_string_lossy().into_owned(), exists }
    }).collect()
}

fn document_info(root: &Path) -> Result<TexDocInfo, String> {
    // 大纲/图片只取主文件前 512 KiB，足够覆盖导言区与常见章节；不写入任何文件。
    let mut bytes = Vec::new();
    if let Ok(file) = std::fs::File::open(root) {
        let _ = file.take(512 * 1024).read_to_end(&mut bytes);
    }
    let text = decode_output(&bytes);
    let workdir = resolve_workdir(root);
    let images = resolve_images(&collect_graphics(&text), &workdir);
    Ok(TexDocInfo { headings: parse_headings(&text), images, workdir: workdir.to_string_lossy().into_owned() })
}

fn document_info_for(path: &str) -> Result<TexDocInfo, String> {
    let source = tex_source(path)?;
    if !source.is_file() { return Err("TeX 源文件不存在".into()); }
    // `% !TEX root` 存在时解析到主文件，否则读当前文件。
    let magic = read_magic(&source);
    let root = resolve_root(&source, magic.root.as_deref())?;
    document_info(&root)
}

// 只读命令：返回大纲标题与图片引用；由 main.rs 统一注册。
#[allow(dead_code)]
#[tauri::command]
pub fn tex_document_info(_app: tauri::AppHandle, path: String) -> Result<TexDocInfo, String> {
    document_info_for(&path)
}

// 清理该源文件对应的非必要产物；保留 .pdf 与 .log，不删除目录里的其他文件。
// 由 main.rs 统一注册命令；未注册时用 allow(dead_code) 保持 cargo check 干净。
#[allow(dead_code)]
#[tauri::command]
pub fn clean_tex_artifacts(path: String, output_dir: String) -> Result<Vec<String>, String> {
    let source = tex_source(&path)?;
    let directory = PathBuf::from(&output_dir);
    if !directory.is_absolute() { return Err("输出目录必须是绝对路径".into()); }
    if !directory.is_dir() { return Err("输出目录不存在".into()); }
    let stem = source.file_stem().ok_or("TeX 文件名无效")?.to_string_lossy().into_owned();
    let mut names = Vec::new();
    for extension in ARTIFACT_EXTENSIONS { names.push(format!("{stem}.{extension}")); }
    for suffix in ARTIFACT_SUFFIXES { names.push(format!("{stem}.{suffix}")); }
    let mut removed = Vec::new();
    for name in names {
        let target = directory.join(&name);
        if !target.is_file() { continue; }
        match std::fs::remove_file(&target) {
            Ok(()) => removed.push(name),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(format!("删除 {name} 失败：{error}")),
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> Temporary {
        let path = std::env::temp_dir().join(format!("mdre-tex-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("应能创建测试目录");
        Temporary(path)
    }

    #[test]
    fn stable_key_is_stable_and_distinct() {
        assert_eq!(stable_key("d:\\project\\a.tex"), stable_key("d:\\project\\a.tex"));
        assert_ne!(stable_key("d:\\project\\a.tex"), stable_key("d:\\project\\b.tex"));
        assert_eq!(stable_key("d:\\project\\a.tex").len(), 16);
        assert!(stable_key("d:\\project\\a.tex").chars().all(|character| character.is_ascii_hexdigit()));
    }

    #[test]
    fn tex_path_requires_absolute_extension() {
        assert!(tex_source(r"D:\docs\论文.TEX").is_ok());
        assert!(tex_source(r"D:\docs\论文.tex").is_ok());
        assert!(tex_source(r"docs\论文.tex").is_err());
        assert!(tex_source(r"D:\docs\论文.md").is_err());
        assert!(tex_source(r"D:\docs\论文").is_err());
        assert!(tex_source("").is_err());
    }

    #[test]
    fn version_line_takes_first_non_empty_line() {
        assert_eq!(version_line("XeTeX 3.141592653-2.6-0.999998 (TeX Live 2026)\nkpathsea version 6.4.2"), "XeTeX 3.141592653-2.6-0.999998 (TeX Live 2026)");
        assert_eq!(version_line("\r\n\r\n  pdfTeX 1.40.29\r\n"), "pdfTeX 1.40.29");
        assert_eq!(version_line(""), "");
        assert!(version_line(&"x".repeat(400)).chars().count() == 200, "版本行应截断到 200 字符");
    }

    #[test]
    fn output_decoding_handles_utf8_and_gbk() {
        assert_eq!(decode_output("用户输出 目录/main.tex\n".as_bytes()), "用户输出 目录/main.tex\n");
        // 中文 Windows 上 latexmk 用 GBK 输出：D3C3BBA7 = "用户"。
        let gbk = [0xD3, 0xC3, 0xBB, 0xA7, b'/', b'm', b'a', b'i', b'n', b'.', b't', b'e', b'x', b'\n'];
        assert_eq!(decode_output(&gbk), "用户/main.tex\n");
        let mut mixed = Vec::new();
        mixed.extend_from_slice("第一行\n".as_bytes());
        mixed.extend_from_slice(&[0xB5, 0xDA, 0xB6, 0xFE, 0xD0, 0xD0, b'\n']);
        assert_eq!(decode_output(&mixed), "第一行\n第二行\n");
        assert_eq!(decode_output(b""), "");
    }

    #[test]
    fn path_normalization_removes_dot_segments() {
        assert_eq!(normalize_path(Path::new(r"D:\a\chapters\..\main.tex")), PathBuf::from(r"D:\a\main.tex"));
        assert_eq!(normalize_path(Path::new(r"D:\a\.\main.tex")), PathBuf::from(r"D:\a\main.tex"));
        assert_eq!(normalize_path(Path::new(r"D:\..\main.tex")), PathBuf::from(r"D:\..\main.tex"));
    }

    #[test]
    fn log_keeps_only_tail_lines() {
        let stdout: String = (0..LOG_LINES + 50).map(|index| format!("line-{index}\n")).collect();
        let tail = tail_log(&stdout, "");
        let lines: Vec<&str> = tail.lines().collect();
        assert_eq!(lines.len(), LOG_LINES);
        assert_eq!(lines[0], "line-50");
        assert_eq!(lines[LOG_LINES - 1], format!("line-{}", LOG_LINES + 49));
        assert_eq!(tail_log("out\n", "err"), "out\nerr");
        assert_eq!(tail_log("", ""), "");
        let long = format!("{}{}", "前".repeat(LOG_BYTES), "尾");
        let cut = tail_log("", &long);
        assert!(cut.len() <= LOG_BYTES + 3);
        assert!(cut.ends_with('尾'));
    }

    #[test]
    fn texlive_candidates_prefer_newer_years() {
        let root = temp_root("texlive");
        for year in ["2024", "2026", "2025"] {
            std::fs::create_dir_all(root.0.join(year).join("bin").join("windows")).unwrap();
        }
        let candidates = texlive_candidates(&root.0, "xelatex");
        assert_eq!(candidates.len(), 3);
        assert!(candidates[0].ends_with(r"2026\bin\windows\xelatex.exe"));
        assert!(candidates[1].to_string_lossy().contains("2025"));
        assert!(candidates[2].to_string_lossy().contains("2024"));
        assert!(texlive_candidates(&root.0.join("missing"), "xelatex").is_empty());
    }

    #[test]
    fn texlive_root_is_derived_from_engine_path() {
        assert_eq!(texlive_root(Path::new(r"D:\texlive\2026\bin\windows\xelatex.exe")).as_deref(), Some(r"D:\texlive\2026"));
        assert!(texlive_root(Path::new(r"C:\Program Files\MiKTeX\miktex\bin\x64\xelatex.exe")).is_none());
        assert!(texlive_root(Path::new(r"D:\texlive\2026\xelatex.exe")).is_none());
    }

    #[test]
    fn tool_candidates_handle_missing_tools() {
        // 不存在的工具名在任何 PATH/TeX Live 目录都不会命中。
        assert!(find_tool("mdre-nonexistent-tex-tool").is_none());
        assert!(candidates_for("mdre-nonexistent-tex-tool").iter().all(|path| path.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("mdre-nonexistent-tex-tool.exe"))));
        // 工具探测列表只包含约定的四个工具名。
        assert_eq!(TOOL_NAMES, ["latexmk", "bibtex", "biber", "makeindex"]);
    }

    #[test]
    fn magic_comments_parse_program_and_root() {
        let magic = parse_magic("% !TEX program = xelatex\n% !TEX root = ../main.tex\n\\documentclass{article}\n");
        assert_eq!(magic.program.as_deref(), Some("xelatex"));
        assert_eq!(magic.root.as_deref(), Some("../main.tex"));
        // 大小写、无空格、引号、行首 BOM 都兼容。
        let magic = parse_magic("\u{feff}  %!TEX PROGRAM=\"LuaLaTeX\"\n%!tex root = 'main'\n");
        assert_eq!(magic.program.as_deref(), Some("lualatex"));
        assert_eq!(magic.root.as_deref(), Some("main"));
        // 普通注释、错误 key 都忽略；第 100 行之后的 magic 不再读取。
        let mut text = "% 普通注释\n% !TEX program = pdflatex\n".to_string();
        text.push_str(&"% filler\n".repeat(120));
        let magic = parse_magic(&text);
        assert_eq!(magic.program.as_deref(), Some("pdflatex"));
        assert!(magic.root.is_none());
        let mut late = "% filler\n".repeat(120);
        late.push_str("% !TEX program = pdflatex\n");
        assert!(parse_magic(&late).program.is_none(), "超过 100 行的 magic 应忽略");
        assert_eq!(normalize_engine("xelatex -shell-escape").as_deref(), Some("xelatex"));
        assert_eq!(normalize_engine(r"D:\texlive\2026\bin\windows\XELATEX.EXE").as_deref(), Some("xelatex"));
        assert!(normalize_engine("latex").is_none());
    }

    #[test]
    fn engine_priority_explicit_then_magic_then_default() {
        assert_eq!(select_engine(Some("lualatex"), Some("pdflatex"), "xelatex").unwrap(), "lualatex");
        assert_eq!(select_engine(Some("auto"), Some("pdflatex"), "xelatex").unwrap(), "pdflatex");
        assert_eq!(select_engine(Some("AUTO"), None, "xelatex").unwrap(), "xelatex");
        assert_eq!(select_engine(None, Some("pdflatex"), "xelatex").unwrap(), "pdflatex");
        assert_eq!(select_engine(None, None, "xelatex").unwrap(), "xelatex");
        assert_eq!(select_engine(Some("xelatex"), Some("pdflatex"), "pdflatex").unwrap(), "xelatex");
        assert!(select_engine(Some("latex"), None, "xelatex").is_err());
    }

    #[test]
    fn magic_root_resolves_relative_and_requires_existing_file() {
        let root = temp_root("magic-root");
        let main = root.0.join("main.tex");
        std::fs::write(&main, "\\documentclass{article}").unwrap();
        let chapter = root.0.join("chapters").join("one.tex");
        std::fs::create_dir_all(chapter.parent().unwrap()).unwrap();
        std::fs::write(&chapter, "% !TEX root = ../main\n").unwrap();
        assert_eq!(resolve_root(&chapter, Some("../main")).unwrap(), main);
        assert_eq!(resolve_root(&chapter, Some(&main.to_string_lossy())).unwrap(), main);
        assert_eq!(resolve_root(&chapter, None).unwrap(), chapter);
        assert!(resolve_root(&chapter, Some("../missing")).is_err());
        assert!(resolve_root(&chapter, Some("../main.md")).is_err());
    }

    #[test]
    fn output_directory_validation_and_default() {
        let root = temp_root("outdir");
        let app_data = root.0.join("appdata");
        let source = root.0.join("main.tex");
        std::fs::write(&source, "x").unwrap();
        let fallback = resolve_output_dir(&app_data, None, &source).unwrap();
        assert!(fallback.is_dir());
        assert!(fallback.starts_with(app_data.join("tex-build")));
        assert_eq!(fallback.file_name().unwrap().to_string_lossy().len(), 16);
        // 相对路径拒绝；绝对路径不存在时创建。
        assert!(resolve_output_dir(&app_data, Some("relative/dir"), &source).is_err());
        let custom = root.0.join("用户输出 目录");
        let resolved = resolve_output_dir(&app_data, Some(&custom.to_string_lossy()), &source).unwrap();
        assert_eq!(resolved, custom);
        assert!(custom.is_dir());
        // 空字符串等同未提供。
        assert!(resolve_output_dir(&app_data, Some("   "), &source).unwrap().starts_with(app_data.join("tex-build")));
    }

    #[test]
    fn clean_artifacts_keeps_pdf_and_log_only_for_stem() {
        let root = temp_root("clean");
        let directory = root.0.join("build");
        std::fs::create_dir_all(&directory).unwrap();
        let source = root.0.join("main.tex");
        std::fs::write(&source, "x").unwrap();
        let artifacts = [
            "main.aux", "main.bbl", "main.blg", "main.fls", "main.fdb_latexmk", "main.xdv", "main.out", "main.toc",
            "main.lof", "main.lot", "main.nav", "main.snm", "main.vrb", "main.idx", "main.ilg", "main.ind", "main.bcf",
            "main.run.xml", "main.synctex.gz",
        ];
        for name in artifacts { std::fs::write(directory.join(name), b"x").unwrap(); }
        for name in ["main.pdf", "main.log", "other.aux", "other.log", "notes.txt"] {
            std::fs::write(directory.join(name), b"x").unwrap();
        }
        let mut removed = clean_tex_artifacts(source.to_string_lossy().into_owned(), directory.to_string_lossy().into_owned()).unwrap();
        removed.sort();
        let mut expected: Vec<String> = artifacts.iter().map(|name| (*name).to_string()).collect();
        expected.sort();
        assert_eq!(removed, expected);
        assert!(directory.join("main.pdf").is_file(), "PDF 必须保留");
        assert!(directory.join("main.log").is_file(), "日志必须保留");
        assert!(directory.join("other.aux").is_file(), "其他文件不能删除");
        assert!(directory.join("notes.txt").is_file());
        // 再次清理返回空列表，且不存在的目录/相对目录报错。
        assert!(clean_tex_artifacts(source.to_string_lossy().into_owned(), directory.to_string_lossy().into_owned()).unwrap().is_empty());
        assert!(clean_tex_artifacts(source.to_string_lossy().into_owned(), root.0.join("missing").to_string_lossy().into_owned()).is_err());
        assert!(clean_tex_artifacts(source.to_string_lossy().into_owned(), "relative".into()).is_err());
    }

    #[test]
    fn rerun_detection_matches_common_tex_messages() {
        assert!(needs_rerun("LaTeX Warning: Rerun to get cross-references right."));
        assert!(needs_rerun("LaTeX Warning: There were undefined references."));
        assert!(needs_rerun("Label(s) may have changed."));
        assert!(needs_rerun("Package biblatex Warning: Please rerun LaTeX."));
        assert!(!needs_rerun("Output written on main.pdf (1 page)."));
    }

    #[test]
    fn pdf_header_validation() {
        let root = temp_root("pdf");
        let pdf = root.0.join("a.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n...").unwrap();
        assert!(pdf_has_header(&pdf));
        std::fs::write(&pdf, b"<html>not a pdf</html>").unwrap();
        assert!(!pdf_has_header(&pdf));
        assert!(!pdf_has_header(&root.0.join("missing.pdf")));
    }

    #[test]
    fn preview_directory_is_stable_and_under_tex_preview() {
        let root = temp_root("preview-dir");
        let app_data = root.0.join("appdata");
        let source = root.0.join("main.tex");
        std::fs::write(&source, "x").unwrap();
        let first = preview_directory(&app_data, &source);
        assert_eq!(first, preview_directory(&app_data, &source));
        assert!(first.starts_with(app_data.join("tex-preview")));
        assert_eq!(first.file_name().unwrap().to_string_lossy().len(), 16);
        let other = root.0.join("other.tex");
        std::fs::write(&other, "x").unwrap();
        assert_ne!(first, preview_directory(&app_data, &other));
    }

    #[test]
    fn export_directory_candidates_follow_drive_policy() {
        assert_eq!(drive_letter(Path::new(r"D:\MarkFlowAW\MarkFlowAW.exe")), Some('D'));
        assert_eq!(drive_letter(Path::new(r"c:\MarkFlowAW\MarkFlowAW.exe")), Some('C'));
        assert_eq!(drive_letter(Path::new(r"relative\MarkFlowAW.exe")), None);
        assert_eq!(drive_letter(Path::new(r"\\server\share\MarkFlowAW.exe")), None);

        let app_data = PathBuf::from(r"D:\Users\test\AppData\Roaming\local.mdre.prototype");
        // exe 在非 C 盘时优先 exe 同目录 texoutput，appdata 永远是最后兜底。
        let on_d = export_dir_candidates(Path::new(r"D:\Portable\MarkFlowAW"), &app_data);
        assert_eq!(on_d.first().unwrap(), &PathBuf::from(r"D:\Portable\MarkFlowAW\texoutput"));
        assert_eq!(on_d.last().unwrap(), &app_data.join("texoutput"));
        // exe 在 C 盘时不使用 exe 目录，只找非 C 盘。
        let on_c = export_dir_candidates(Path::new(r"C:\Program Files\MarkFlowAW"), &app_data);
        assert!(!on_c.iter().any(|path| path.starts_with(r"C:\Program Files\MarkFlowAW")));
        assert_eq!(on_c.last().unwrap(), &app_data.join("texoutput"));

        // 选择逻辑：跳过不可创建（父路径是文件）的候选，落到下一个可写候选。
        let root = temp_root("export-dir");
        let blocker = root.0.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        let writable = root.0.join("out");
        let picked = pick_export_dir(&[blocker.join("texoutput"), writable.clone()]).unwrap();
        assert_eq!(picked, writable);
        assert!(writable.is_dir());
        assert!(pick_export_dir(&[]).is_err());
    }

    #[test]
    fn preview_artifact_list_export_and_discard_are_guarded() {
        let root = temp_root("preview-security");
        let app_data = root.0.join("appdata");
        let preview = preview_root(&app_data);
        let artifact = preview.join("abc123");
        std::fs::create_dir_all(&artifact).unwrap();
        std::fs::write(artifact.join("main.pdf"), b"%PDF-1.7").unwrap();
        std::fs::write(artifact.join("main.log"), b"log").unwrap();
        std::fs::write(artifact.join(".hidden"), b"x").unwrap();
        std::fs::create_dir_all(artifact.join("sub")).unwrap();
        let outside = root.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();

        // list：只列普通文件、跳过隐藏与目录，按名称排序。
        let checked = checked_preview_directory(&preview, &artifact.to_string_lossy()).unwrap();
        let listed = list_artifacts(&checked).unwrap();
        assert_eq!(listed.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(), vec!["main.log", "main.pdf"]);
        assert_eq!(listed[1].size, 8);
        // 越界、预览根目录本身、相对路径全部拒绝。
        assert!(checked_preview_directory(&preview, &outside.to_string_lossy()).is_err());
        assert!(checked_preview_directory(&preview, &preview.to_string_lossy()).is_err());
        assert!(checked_preview_directory(&preview, "relative").is_err());

        // export：只导出选中文件、去重、同名覆盖；非法名称/不存在/目录都报错。
        let output = root.0.join("export");
        let copied = export_artifacts(&artifact, &output, &["main.pdf".to_string(), "main.log".to_string(), "main.pdf".to_string()]).unwrap();
        assert_eq!(copied, vec!["main.pdf", "main.log"]);
        assert!(output.join("main.pdf").is_file() && output.join("main.log").is_file());
        std::fs::write(output.join("main.log"), b"old").unwrap();
        export_artifacts(&artifact, &output, &["main.log".to_string()]).unwrap();
        assert_eq!(std::fs::read(output.join("main.log")).unwrap(), b"log");
        assert!(export_artifacts(&artifact, &output, &["../evil".to_string()]).is_err());
        assert!(export_artifacts(&artifact, &output, &["missing.pdf".to_string()]).is_err());
        assert!(export_artifacts(&artifact, &output, &["sub".to_string()]).is_err());

        // discard：越界与预览根目录拒绝；正常删除；目录不存在视为成功。
        assert!(discard_preview_directory(&preview, &outside.to_string_lossy()).is_err());
        assert!(discard_preview_directory(&preview, &preview.to_string_lossy()).is_err());
        discard_preview_directory(&preview, &artifact.to_string_lossy()).unwrap();
        assert!(!artifact.exists());
        discard_preview_directory(&preview, &artifact.to_string_lossy()).unwrap();
    }

    #[test]
    fn headings_parse_levels_stars_and_optional_arguments() {
        let text = "\\documentclass{article}\n\
                    % \\section{注释}\n\
                    \\section{第一章}\n\
                    \\section*{带星}\n\
                    \\subsection[短标题]{长\\textbf{标题}}\n\
                    \\subsubsection{\\emph{三级}}\n\
                    \\paragraph{段落标题}\n\
                    \\section{含 \\LaTeX{} 标题}\n";
        let headings = parse_headings(text);
        let summary: Vec<(u8, &str, usize)> = headings.iter().map(|heading| (heading.level, heading.text.as_str(), heading.line)).collect();
        assert_eq!(summary, vec![
            (1, "第一章", 3),
            (1, "带星", 4),
            (2, "长标题", 5),
            (3, "三级", 6),
            (4, "段落标题", 7),
            (1, "含 LaTeX 标题", 8),
        ]);
        assert!(parse_headings("% \\section{注释}\n普通正文\n").is_empty());
        // 未闭合花括号或非标题命令不产生条目。
        assert!(parse_headings("\\section{未闭合\n\\sectionnot{不是标题}\n").is_empty());
    }

    #[test]
    fn graphics_parse_and_resolve_relative_to_workdir() {
        let root = temp_root("graphics");
        std::fs::create_dir_all(root.0.join("figs")).unwrap();
        std::fs::write(root.0.join("figs").join("a.png"), b"x").unwrap();
        let text = "\\documentclass{article}\n\
                    \\includegraphics[width=0.5\\textwidth]{figs/a.png}\n\
                    % \\includegraphics{commented.png}\n\
                    \\includegraphics*{figs/missing.png}\n\
                    \\includegraphicsfoo{not-graphics.png}\n\
                    \\includegraphics{figs/中文 图片.jpg}\n";
        let raws = collect_graphics(text);
        assert_eq!(raws, vec!["figs/a.png".to_string(), "figs/missing.png".to_string(), "figs/中文 图片.jpg".to_string()]);
        let images = resolve_images(&raws, &root.0);
        assert!(images[0].exists);
        assert!(Path::new(&images[0].resolved).is_file());
        assert!(images[0].resolved.ends_with(r"figs\a.png"));
        assert!(!images[1].exists);
        assert!(!images[2].exists);
    }

    #[test]
    fn document_info_uses_root_and_ancestor_workdir() {
        let root = temp_root("docinfo");
        let paper = root.0.join("paper");
        let chapters = paper.join("chapters");
        std::fs::create_dir_all(paper.join("figures")).unwrap();
        std::fs::create_dir_all(&chapters).unwrap();
        std::fs::write(paper.join("myclass.cls"), "").unwrap();
        std::fs::write(paper.join("figures").join("cover.png"), b"x").unwrap();
        std::fs::write(
            paper.join("main.tex"),
            "\\documentclass{myclass}\n\\begin{document}\n\\section{绪论}\n\\includegraphics{figures/cover.png}\n\\end{document}\n",
        ).unwrap();
        std::fs::write(chapters.join("one.tex"), "% !TEX root = ../main.tex\n\\section{章节}\n").unwrap();
        let info = document_info_for(&chapters.join("one.tex").to_string_lossy()).unwrap();
        assert_eq!(info.workdir, paper.to_string_lossy().into_owned());
        // 通过 magic root 读取主文件：标题来自 main.tex，行号从 1 开始。
        assert_eq!(info.headings.len(), 1);
        assert_eq!((info.headings[0].level, info.headings[0].text.as_str(), info.headings[0].line), (1, "绪论", 3));
        // 图片按探测到的工作目录（class 文件所在祖先目录）解析。
        assert_eq!(info.images.len(), 1);
        assert_eq!(info.images[0].raw, "figures/cover.png");
        assert!(info.images[0].exists);
        assert!(Path::new(&info.images[0].resolved).is_file());
        // 只读：不修改源文件。
        let before = std::fs::metadata(paper.join("main.tex")).unwrap().modified().unwrap();
        let _ = document_info_for(&chapters.join("one.tex").to_string_lossy()).unwrap();
        assert_eq!(before, std::fs::metadata(paper.join("main.tex")).unwrap().modified().unwrap());
    }

    #[test]
    fn preview_info_reports_fixed_directory_and_valid_pdf() {
        let root = temp_root("preview-info");
        let app_data = root.0.join("appdata");
        let source = root.0.join("main.tex");
        std::fs::write(&source, "\\documentclass{article}").unwrap();
        let source_text = source.to_string_lossy().into_owned();
        let info = preview_info(&app_data, &source_text).unwrap();
        assert!(Path::new(&info.artifact_dir).starts_with(app_data.join("tex-preview")));
        assert!(!info.exists && info.pdf_path.is_none());
        // 放入有效 PDF 后信息更新（只读缓存，不编译）。
        std::fs::create_dir_all(&info.artifact_dir).unwrap();
        let pdf = Path::new(&info.artifact_dir).join("main.pdf");
        std::fs::write(&pdf, b"%PDF-1.7 fake").unwrap();
        let info = preview_info(&app_data, &source_text).unwrap();
        let pdf_text = pdf.to_string_lossy().into_owned();
        assert!(info.exists);
        assert_eq!(info.pdf_path.as_deref(), Some(pdf_text.as_str()));
        // 非 PDF 文件不算存在。
        std::fs::write(&pdf, b"not a pdf").unwrap();
        assert!(!preview_info(&app_data, &source_text).unwrap().exists);
        assert!(preview_info(&app_data, "relative.tex").is_err());
        assert!(preview_info(&app_data, &root.0.join("missing.tex").to_string_lossy()).is_err());
    }

    #[test]
    fn cleanup_removes_only_unregistered_preview_directories() {
        let root = temp_root("preview-cleanup");
        let preview = preview_root(&root.0.join("appdata"));
        let old = preview.join("old-session");
        let active = preview.join("active-session");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&active).unwrap();
        std::fs::write(old.join("a.pdf"), b"x").unwrap();
        std::fs::write(active.join("b.pdf"), b"x").unwrap();
        std::fs::write(preview.join("note.txt"), b"keep").unwrap();
        let mut keep = std::collections::BTreeSet::new();
        keep.insert(preview_key(&active));
        assert_eq!(cleanup_previews(&preview, &keep), 1);
        assert!(!old.exists(), "未登记的旧预览目录应删除");
        assert!(active.exists(), "本会话登记目录必须保留");
        assert!(preview.join("note.txt").is_file(), "非目录文件不能删除");
        assert_eq!(cleanup_previews(&preview.join("missing"), &keep), 0);
    }

    // 手工实机验证（cargo test live_latexmk -- --ignored --nocapture）：
    // 覆盖 latexmk、bibtex、交叉引用、% !TEX root、用户输出目录与产物清理。
    #[test]
    #[ignore = "需要本机安装带 latexmk/bibtex 的 TeX Live，手工运行验证真实编译"]
    fn live_latexmk_compiles_references_and_bibliography() {
        let toolchain = detect().expect("本机应探测到 TeX 编译器");
        println!(
            "toolchain => engine={} path={} version={} latexmk={:?} texlive_root={:?} tools={:?}",
            toolchain.engine, toolchain.path, toolchain.version, toolchain.latexmk, toolchain.texlive_root, toolchain.tools,
        );
        assert!(toolchain.latexmk.is_some(), "本机应找到 latexmk");
        let root = temp_root("live-bib");
        let build = root.0.join("用户输出 目录");
        std::fs::write(root.0.join("refs.bib"), "@book{knuth1984, author={Donald Knuth}, title={The TeXbook}, year={1984}, publisher={Addison-Wesley}}\n").unwrap();
        std::fs::write(
            root.0.join("main.tex"),
            "\\documentclass{article}\n\\begin{document}\nSee \\cite{knuth1984} and section \\ref{sec:one}.\n\
             \\section{One}\\label{sec:one}\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n",
        ).unwrap();
        std::fs::create_dir_all(root.0.join("chapters")).unwrap();
        std::fs::write(
            root.0.join("chapters").join("one.tex"),
            "% !TEX root = ../main.tex\n% !TEX program = xelatex\n\\section{From chapter}\n",
        ).unwrap();
        let app_data = root.0.join("appdata");
        let chapter = root.0.join("chapters").join("one.tex").to_string_lossy().into_owned();
        let build_text = build.to_string_lossy().into_owned();
        let result = compile_to(&app_data, &chapter, Some(&build_text), None, Some(false))
            .expect("编译调用应返回结果而非错误");
        println!("success={} engine={} duration_ms={} output_dir={} pdf={:?}", result.success, result.engine, result.duration_ms, result.output_dir, result.pdf_path);
        let log_tail: String = result.log.chars().rev().take(3000).collect::<Vec<_>>().into_iter().rev().collect();
        println!("log tail:\n{log_tail}");
        assert!(result.success, "本机应编译成功");
        assert!(result.pdf_path.as_deref().is_some_and(|path| Path::new(path).is_file()), "应生成 PDF");
        assert!(result.pdf_path.as_deref().is_some_and(|path| path.ends_with("main.pdf")), "应通过 % !TEX root 编译主文件");
        assert!(build.join("main.bbl").is_file(), "latexmk 应运行 bibtex 生成 .bbl");
        assert!(std::fs::read_to_string(build.join("main.bbl")).is_ok_and(|text| text.contains("knuth1984")), "参考文献应包含被引条目");
        let main = root.0.join("main.tex").to_string_lossy().into_owned();
        let removed = clean_tex_artifacts(main, build_text).unwrap();
        println!("clean removed: {removed:?}");
        assert!(build.join("main.pdf").is_file() && build.join("main.log").is_file(), "清理后保留 PDF 与日志");
        assert!(!build.join("main.aux").is_file(), "aux 等产物应删除");

        // 预览：固定 tex-preview 目录、二次编译增量复用、产物列表/导出/删除。
        let preview_first = compile_preview_to(&app_data, &chapter, None, Some(false)).expect("预览编译应返回结果");
        println!("preview1 success={} artifact_dir={} duration_ms={}", preview_first.success, preview_first.artifact_dir, preview_first.duration_ms);
        assert!(preview_first.success, "预览编译应成功");
        assert_eq!(preview_first.artifact_dir, preview_first.output_dir);
        let preview_second = compile_preview_to(&app_data, &chapter, None, Some(false)).expect("第二次预览编译应返回结果");
        println!("preview2 success={} artifact_dir={} duration_ms={}", preview_second.success, preview_second.artifact_dir, preview_second.duration_ms);
        assert!(preview_second.success, "增量预览编译应成功");
        assert_eq!(preview_first.artifact_dir, preview_second.artifact_dir, "增量编译应复用同一预览目录");
        let preview_dir = PathBuf::from(&preview_first.artifact_dir);
        assert!(preview_dir.starts_with(preview_root(&app_data)));
        let listed = list_artifacts(&preview_dir).unwrap();
        println!("preview artifacts: {:?}", listed.iter().map(|entry| (&entry.name, entry.size)).collect::<Vec<_>>());
        assert!(listed.iter().any(|entry| entry.name.ends_with(".pdf")));
        assert!(listed.iter().any(|entry| entry.name.ends_with(".log")));
        let export = root.0.join("导出 目录");
        let copied = export_artifacts(&preview_dir, &export, &["main.pdf".to_string(), "main.log".to_string()]).unwrap();
        println!("exported: {copied:?}");
        assert_eq!(copied, vec!["main.pdf", "main.log"]);
        assert!(export.join("main.pdf").is_file() && export.join("main.log").is_file());
        let info = document_info_for(&chapter).expect("文档信息应可读取");
        println!("document info headings={:?} workdir={}", info.headings.iter().map(|heading| (heading.level, heading.text.as_str())).collect::<Vec<_>>(), info.workdir);
        assert!(info.headings.iter().any(|heading| heading.text == "One"));
        discard_preview_directory(&preview_root(&app_data), &preview_first.artifact_dir).unwrap();
        assert!(!preview_dir.exists(), "关闭文件后预览目录应删除");
    }
}
