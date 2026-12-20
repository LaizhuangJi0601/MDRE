// v0.3.2 期刊 LaTeX 模板：ZIP 导入、清单（manifest）解析、列表 / 详情 / 文件清单 / 删除。
// 模板根目录固定在 EXE 同级的 LaTeXTemplate；该目录不可写时回退到 app_data_dir。
// 导入流程：先校验 ZIP 全部条目（路径、后缀、大小、条目数），再解压到 <root>/.import-<nonce>
// 临时目录，校验通过后重命名为 <root>/<name>；覆盖时先备份旧目录，失败回滚。
// 命令由 main.rs 的 invoke_handler 统一注册；本文件只做文件系统操作，不碰窗口。
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use zip::ZipArchive;

const TEMPLATE_DIR: &str = "LaTeXTemplate";
const MANIFEST_FILE: &str = "manifest.json";
// 单文件 50 MB、整包解压 300 MB、条目 5000：远高于真实期刊模板，同时挡住普通 ZIP 炸弹。
const MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 300 * 1024 * 1024;
const MAX_ENTRIES: usize = 5000;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
// 期刊模板只应包含排版资源；脚本、可执行文件和 Office 文档一律拒绝。
const ALLOWED_EXTENSIONS: &[&str] = &[
    "tex", "cls", "sty", "rtx", "ltx", "bib", "bst", "bbx", "cbx", "cfg", "def", "clo", "fd", "png", "jpg",
    "jpeg", "eps", "svg", "pdf", "ttf", "otf", "md", "txt",
];
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Serialize)]
pub struct TemplateRoot {
    pub root: String,
    pub writable: bool,
    // 首选目录不可写时使用的备用目录；始终是 app_data_dir/LaTeXTemplate。
    pub fallback: String,
}

#[derive(Debug, Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInfo {
    pub name: String,
    pub entry: String,
    pub scope: String,
    pub publisher: String,
    pub description: String,
    pub source: String,
    pub license: String,
    pub version: String,
    pub base: String,
    pub files: usize,
    pub bytes: u64,
    pub manifest: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TemplateFile {
    pub name: String,
    pub relative_path: String,
    pub size: u64,
    pub kind: String,
}

// manifest.json 的字段全部可选：缺字段按空值处理，未知字段忽略，方便第三方模板直接使用。
#[derive(Default, Deserialize)]
#[serde(default)]
struct Manifest {
    name: String,
    entry: String,
    scope: String,
    publisher: String,
    description: String,
    source: String,
    license: String,
    version: String,
    base: String,
}

// ZIP 条目在解压前的元信息；两次遍历存档时用 index 定位条目，避免把整个文件读进内存。
struct EntryMeta {
    index: usize,
    relative: String,
    is_dir: bool,
    size: u64,
}

struct WalkedFile {
    relative: String,
    size: u64,
}

// 临时解压目录：无论成功失败，离开作用域时都删除；成功后目录已被 rename，删除是无操作。
struct Staging {
    path: PathBuf,
}

impl Staging {
    fn create(root: &Path) -> Result<Self, String> {
        let path = root.join(format!(".import-{}", nonce()));
        std::fs::create_dir(&path).map_err(|error| format!("无法创建临时导入目录：{error}"))?;
        Ok(Self { path })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    format!("{}-{nanos:x}{:x}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

// 模板目录选择：优先 EXE 同级目录（便携式，不占用户配置盘），不可写再回退 app_data_dir。
fn resolve_root(preferred: &Path, fallback: &Path) -> TemplateRoot {
    if ensure_writable(preferred) {
        return TemplateRoot { root: path_text(preferred), writable: true, fallback: path_text(fallback) };
    }
    if ensure_writable(fallback) {
        return TemplateRoot { root: path_text(fallback), writable: true, fallback: path_text(fallback) };
    }
    // 两处都不可写时仍返回备用路径，让导入 / 删除给出可读错误，而不是让命令直接失败。
    TemplateRoot { root: path_text(fallback), writable: false, fallback: path_text(fallback) }
}

fn ensure_writable(directory: &Path) -> bool {
    if std::fs::create_dir_all(directory).is_err() {
        return false;
    }
    // 目录存在不代表可写（程序目录常见只读），写入并删除探测文件才算通过。
    let probe = directory.join(format!(".write-probe-{}", nonce()));
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn executable_directory() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf))
}

fn app_template_root(app: &tauri::AppHandle) -> TemplateRoot {
    let fallback = app.path().app_data_dir().ok().map(|directory| directory.join(TEMPLATE_DIR));
    let preferred = executable_directory().map(|directory| directory.join(TEMPLATE_DIR));
    match (preferred, fallback) {
        (Some(preferred), Some(fallback)) => resolve_root(&preferred, &fallback),
        (Some(preferred), None) => {
            let writable = ensure_writable(&preferred);
            TemplateRoot { root: path_text(&preferred), writable, fallback: path_text(&preferred) }
        }
        (None, Some(fallback)) => {
            let writable = ensure_writable(&fallback);
            TemplateRoot { root: path_text(&fallback), writable, fallback: path_text(&fallback) }
        }
        (None, None) => TemplateRoot { root: TEMPLATE_DIR.to_string(), writable: false, fallback: TEMPLATE_DIR.to_string() },
    }
}

fn is_reserved_name(name: &str) -> bool {
    // Windows 保留设备名按扩展名前的部分判断，例如 CON.txt 同样不可用。
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
}

// 导入时决定目录名：去掉 Windows 非法字符与控制字符，去掉首尾空格和点。
// 不做其它改写（例如不把点换成空格），保证 GitHub Release 资产名在本地仍然可辨认。
fn sanitize_name(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|character| {
            !character.is_control()
                && !matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();
    let cleaned = cleaned.trim_matches(|character: char| character == '.' || character.is_whitespace());
    if cleaned.is_empty() {
        return Err("清洗后名称为空".into());
    }
    if cleaned == "." || cleaned == ".." {
        return Err("名称不能是 . 或 ..".into());
    }
    if is_reserved_name(cleaned) {
        return Err(format!("「{cleaned}」是 Windows 保留名称，不能使用"));
    }
    Ok(cleaned.to_string())
}

// 由前端传入的模板名必须是单个目录名；这里不做清洗，避免 ../ 或非法字符解析到其它目录。
fn validate_template_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("模板名称不能为空".into());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("模板名称不能是 . 或 ..".into());
    }
    if trimmed.starts_with('.') {
        return Err("模板名称不能以点开头".into());
    }
    if trimmed.chars().any(|character| character.is_control() || matches!(character, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
        return Err("模板名称包含非法字符".into());
    }
    if trimmed.ends_with(' ') || trimmed.ends_with('.') {
        return Err("模板名称不能以空格或点结尾".into());
    }
    if is_reserved_name(trimmed) {
        return Err(format!("「{trimmed}」是 Windows 保留名称"));
    }
    Ok(trimmed.to_string())
}

// 校验 ZIP 内条目路径：转义统一成 '/' 后逐段检查，拒绝绝对路径、..、非法字符与保留名。
// 不直接依赖 Path::components，因为它在 Windows 上会把反斜杠也当分隔符，行为不够明确。
fn relative_entry_path(raw: &str) -> Result<String, String> {
    let unified = raw.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(format!("ZIP 中包含绝对路径：{raw}"));
    }
    let trimmed = unified.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(format!("ZIP 中包含无效路径：{raw}"));
    }
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() {
            return Err(format!("ZIP 中包含空路径段：{raw}"));
        }
        if part == ".." {
            return Err(format!("ZIP 中包含向上跳转路径：{raw}"));
        }
        if part == "." {
            continue;
        }
        if part.chars().any(char::is_control) {
            return Err(format!("ZIP 中包含控制字符路径：{raw}"));
        }
        if part.chars().any(|character| matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*')) {
            return Err(format!("ZIP 中包含 Windows 不允许的字符：{raw}"));
        }
        if part.ends_with(' ') || part.ends_with('.') {
            return Err(format!("ZIP 中路径段不能以空格或点结尾：{raw}"));
        }
        if is_reserved_name(part) {
            return Err(format!("ZIP 中包含 Windows 保留名称：{raw}"));
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err(format!("ZIP 中包含无效路径：{raw}"));
    }
    Ok(parts.join("/"))
}

fn extension_of(relative: &str) -> String {
    let name = relative.rsplit('/').next().unwrap_or(relative);
    match name.rfind('.') {
        Some(index) if index > 0 => name[index + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

// 符号链接与设备文件在 ZIP 里只能通过 Unix mode 的高位体现；0（Windows 打出的包）按普通文件处理。
fn is_special_mode(mode: u32) -> bool {
    let kind = mode & 0o170000;
    !matches!(kind, 0 | 0o040000 | 0o100000)
}

fn allowed_extension_list() -> String {
    ALLOWED_EXTENSIONS.iter().map(|extension| format!(".{extension}")).collect::<Vec<_>>().join(" ")
}

fn inspect_entries(archive: &mut ZipArchive<std::fs::File>) -> Result<Vec<EntryMeta>, String> {
    let count = archive.len();
    if count > MAX_ENTRIES {
        return Err(format!("ZIP 条目过多（{count} 个，最多 {MAX_ENTRIES} 个）"));
    }
    let allowed = allowed_extension_list();
    let mut metas: Vec<EntryMeta> = Vec::with_capacity(count);
    // Windows 文件系统大小写不敏感：除完全同名外，仅大小写不同的条目也会互相覆盖，一并拒绝。
    let mut seen = std::collections::BTreeSet::new();
    for index in 0..count {
        let entry = archive.by_index(index).map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
        let raw = entry.name().to_string();
        let is_dir = entry.is_dir() || raw.ends_with('/');
        let relative = relative_entry_path(&raw)?;
        if let Some(mode) = entry.unix_mode() {
            if is_special_mode(mode) {
                return Err(format!("ZIP 中包含符号链接或特殊文件：{raw}"));
            }
        }
        if !is_dir {
            if relative != MANIFEST_FILE {
                let extension = extension_of(&relative);
                if extension.is_empty() || !ALLOWED_EXTENSIONS.contains(&extension.as_str()) {
                    return Err(format!("模板包含不允许的文件类型：{relative}。只允许 {allowed}"));
                }
            }
            if !seen.insert(relative.to_lowercase()) {
                return Err(format!("ZIP 中包含重复文件：{relative}"));
            }
        }
        metas.push(EntryMeta { index, relative, is_dir, size: entry.size() });
    }
    if metas.is_empty() {
        return Err("ZIP 文件是空的".into());
    }
    Ok(metas)
}

// 与 inspect_entries 分开是为便于单测直接构造超限元信息，不必真的生成超大 ZIP。
fn validate_entries(metas: &[EntryMeta]) -> Result<(), String> {
    if metas.len() > MAX_ENTRIES {
        return Err(format!("ZIP 条目过多（{} 个，最多 {MAX_ENTRIES} 个）", metas.len()));
    }
    let mut total = 0u64;
    for meta in metas {
        if meta.is_dir {
            continue;
        }
        if meta.size > MAX_FILE_BYTES {
            return Err(format!(
                "「{}」超过单文件上限（{} MB）",
                meta.relative,
                MAX_FILE_BYTES / 1024 / 1024
            ));
        }
        total = total.saturating_add(meta.size);
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "ZIP 解压后总大小超过上限（{} MB）",
                MAX_TOTAL_BYTES / 1024 / 1024
            ));
        }
    }
    Ok(())
}

// 逐块拷贝并在写入过程中再次计数：中央目录里的 size 可以伪造，真正的炸弹防护在解压时。
fn copy_limited(reader: &mut impl Read, writer: &mut impl Write, limit: u64) -> Result<u64, String> {
    let mut buffer = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let read = reader.read(&mut buffer).map_err(|error| format!("解压模板文件失败：{error}"))?;
        if read == 0 {
            return Ok(written);
        }
        written = written.saturating_add(read as u64);
        if written > limit {
            return Err(format!("解压数据超过单文件上限（{} MB），已中止导入", limit / 1024 / 1024));
        }
        writer.write_all(&buffer[..read]).map_err(|error| format!("写入模板文件失败：{error}"))?;
    }
}

fn extract_entries(archive: &mut ZipArchive<std::fs::File>, staging: &Path, metas: &[EntryMeta]) -> Result<(), String> {
    let mut total = 0u64;
    for meta in metas {
        let mut entry = archive.by_index(meta.index).map_err(|error| format!("读取 ZIP 条目失败：{error}"))?;
        let destination = meta.relative.split('/').fold(staging.to_path_buf(), |path, part| path.join(part));
        if meta.is_dir {
            std::fs::create_dir_all(&destination).map_err(|error| format!("创建模板目录失败：{error}"))?;
            continue;
        }
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(|error| format!("创建模板目录失败：{error}"))?;
        }
        let mut output = std::fs::File::create(&destination).map_err(|error| format!("创建模板文件失败：{error}"))?;
        let written = copy_limited(&mut entry, &mut output, MAX_FILE_BYTES)?;
        total = total.saturating_add(written);
        if total > MAX_TOTAL_BYTES {
            return Err(format!("ZIP 解压后总大小超过上限（{} MB），已中止导入", MAX_TOTAL_BYTES / 1024 / 1024));
        }
    }
    Ok(())
}

fn read_manifest(directory: &Path) -> Result<Manifest, String> {
    let path = directory.join(MANIFEST_FILE);
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(Manifest::default()),
    };
    if !metadata.is_file() {
        return Ok(Manifest::default());
    }
    if metadata.len() > MAX_MANIFEST_BYTES {
        return Err(format!("manifest.json 过大（上限 {} KB）", MAX_MANIFEST_BYTES / 1024));
    }
    let text = std::fs::read_to_string(&path).map_err(|error| format!("读取 manifest.json 失败：{error}"))?;
    let text = text.trim_start_matches('\u{feff}');
    serde_json::from_str(text).map_err(|error| format!("manifest.json 不是有效的模板清单：{error}"))
}

fn walk_files(root: &Path) -> Result<Vec<WalkedFile>, String> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let entries = std::fs::read_dir(&directory).map_err(|error| format!("读取模板目录失败：{error}"))?;
        for entry in entries {
            let entry = entry.map_err(|error| format!("读取模板目录失败：{error}"))?;
            let file_type = entry.file_type().map_err(|error| format!("读取模板文件类型失败：{error}"))?;
            let path = entry.path();
            if file_type.is_dir() {
                pending.push(path);
                continue;
            }
            // 符号链接与特殊文件不参与模板；正常导入流程里也已被拒绝。
            if !file_type.is_file() {
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .map(|path| path.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if relative.is_empty() {
                continue;
            }
            let size = entry.metadata().map(|metadata| metadata.len()).unwrap_or(0);
            files.push(WalkedFile { relative, size });
        }
    }
    files.sort_by(|left, right| {
        left.relative.to_lowercase().cmp(&right.relative.to_lowercase()).then_with(|| left.relative.cmp(&right.relative))
    });
    Ok(files)
}

fn zip_stem(zip_path: &Path) -> Result<String, String> {
    let file_name = zip_path.file_name().map(|name| name.to_string_lossy().into_owned()).ok_or("ZIP 路径缺少文件名")?;
    // 只去掉末尾的 .zip：其它点保留，避免把 nature.v1.2 这类版本号改写掉。
    let stem = if file_name.to_ascii_lowercase().ends_with(".zip") { &file_name[..file_name.len() - 4] } else { &file_name[..] };
    let trimmed = stem.trim();
    if trimmed.is_empty() {
        return Err("ZIP 文件名不能为空".into());
    }
    Ok(trimmed.to_string())
}

fn pick_name(zip_path: &Path, manifest: &Manifest) -> Result<String, String> {
    let manifest_name = manifest.name.trim();
    if !manifest_name.is_empty() {
        return sanitize_name(manifest_name).map_err(|error| format!("manifest.json 的 name 无效：{error}"));
    }
    sanitize_name(&zip_stem(zip_path)?).map_err(|error| format!("ZIP 文件名不能作为模板名称：{error}"))
}

// 入口优先级：manifest.entry（且文件存在）> main.tex > 唯一 .tex > 最大的 .tex > 第一个 .tex。
fn detect_entry(files: &[WalkedFile], manifest: &Manifest) -> Result<String, String> {
    let tex: Vec<&WalkedFile> = files.iter().filter(|file| extension_of(&file.relative) == "tex").collect();
    if tex.is_empty() {
        return Err("模板中没有 .tex 文件，无法确定入口".into());
    }
    let declared = manifest.entry.trim();
    if !declared.is_empty() {
        let declared = relative_entry_path(declared).map_err(|error| format!("manifest.json 的 entry 无效：{error}"))?;
        if let Some(found) = files.iter().find(|file| file.relative.eq_ignore_ascii_case(&declared)) {
            return Ok(found.relative.clone());
        }
    }
    // main.tex 优先：顶层优先，其次路径层数最少，再按名称排序保证结果稳定。
    let main = tex
        .iter()
        .filter(|file| file.relative.rsplit('/').next().is_some_and(|name| name.eq_ignore_ascii_case("main.tex")))
        .min_by_key(|file| (file.relative.matches('/').count(), file.relative.clone()));
    if let Some(found) = main {
        return Ok(found.relative.clone());
    }
    if tex.len() == 1 {
        return Ok(tex[0].relative.clone());
    }
    let mut candidates = tex;
    candidates.sort_by(|left, right| right.size.cmp(&left.size).then_with(|| left.relative.cmp(&right.relative)));
    candidates
        .first()
        .map(|file| file.relative.clone())
        .ok_or_else(|| "模板中没有 .tex 文件，无法确定入口".to_string())
}

fn build_info(name: &str, files: &[WalkedFile], manifest: &Manifest, entry: &str) -> TemplateInfo {
    let manifest_present = files.iter().any(|file| file.relative.eq_ignore_ascii_case(MANIFEST_FILE));
    let scope = if manifest.scope.trim().eq_ignore_ascii_case("journal-specific") { "journal-specific" } else { "generic" };
    TemplateInfo {
        name: name.to_string(),
        entry: entry.to_string(),
        scope: scope.to_string(),
        publisher: manifest.publisher.trim().to_string(),
        description: manifest.description.trim().to_string(),
        source: manifest.source.trim().to_string(),
        license: manifest.license.trim().to_string(),
        version: manifest.version.trim().to_string(),
        base: manifest.base.trim().to_string(),
        files: files.len(),
        bytes: files.iter().map(|file| file.size).sum(),
        manifest: manifest_present,
    }
}

fn template_info(root: &Path, name: &str) -> Result<TemplateInfo, String> {
    let name = validate_template_name(name)?;
    let directory = root.join(&name);
    let metadata = std::fs::metadata(&directory).map_err(|_| format!("模板不存在：{name}"))?;
    if !metadata.is_dir() {
        return Err(format!("模板不存在：{name}"));
    }
    // 手工复制进来的模板可能没有 manifest 或内容损坏；此时仍列出文件，元信息用空值。
    let manifest = read_manifest(&directory).unwrap_or_default();
    let files = walk_files(&directory)?;
    let entry = detect_entry(&files, &manifest).unwrap_or_default();
    Ok(build_info(&name, &files, &manifest, &entry))
}

fn list_templates(root: &Path) -> Vec<TemplateInfo> {
    let mut templates = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else { return templates };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else { continue };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        // 以点开头的是导入临时目录与覆盖备份，不是模板。
        if name.starts_with('.') || validate_template_name(&name).is_err() {
            continue;
        }
        if let Ok(info) = template_info(root, &name) {
            templates.push(info);
        }
    }
    templates.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()).then_with(|| left.name.cmp(&right.name)));
    templates
}

fn validate_zip_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("需要绝对 ZIP 路径".into());
    }
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or_default();
    if !extension.eq_ignore_ascii_case("zip") {
        return Err("模板导入只接受 .zip 文件".into());
    }
    if !path.is_file() {
        return Err("ZIP 文件不存在".into());
    }
    Ok(())
}

// 删除任意类型的旧目录 / 文件；不存在视为成功，用于覆盖后的备份清理与失败回滚。
fn remove_path(path: &Path) -> std::io::Result<()> {
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(_) => Ok(()),
    }
}

fn import_zip(root: &Path, zip_path: &Path, overwrite: bool) -> Result<TemplateInfo, String> {
    validate_zip_path(zip_path)?;
    std::fs::create_dir_all(root).map_err(|error| format!("无法创建模板目录：{error}"))?;
    let file = std::fs::File::open(zip_path).map_err(|error| format!("无法打开 ZIP 文件：{error}"))?;
    let mut archive = ZipArchive::new(file).map_err(|error| format!("ZIP 文件无法解析：{error}"))?;
    // 先完整校验再解压：拒绝时磁盘上不会留下任何模板内容。
    let metas = inspect_entries(&mut archive)?;
    validate_entries(&metas)?;
    let staging = Staging::create(root)?;
    extract_entries(&mut archive, &staging.path, &metas)?;
    let manifest = read_manifest(&staging.path)?;
    let name = pick_name(zip_path, &manifest)?;
    // 先算一次入口，确保解压后的模板可用；manifest 中声明了不存在的入口时回退自动识别。
    let staged_files = walk_files(&staging.path)?;
    detect_entry(&staged_files, &manifest)?;
    let target = root.join(&name);
    if target.exists() {
        if !overwrite {
            return Err(format!("EXISTS:{name}"));
        }
        let backup = root.join(format!(".backup-{}", nonce()));
        std::fs::rename(&target, &backup).map_err(|error| format!("无法替换同名模板（备份旧目录失败）：{error}"))?;
        if let Err(error) = std::fs::rename(&staging.path, &target) {
            // 回滚：旧目录必须放回原位，否则同名模板会凭空消失。
            let _ = std::fs::rename(&backup, &target);
            return Err(format!("无法替换同名模板：{error}"));
        }
        // 备份删除失败只留下以点开头的隐藏目录，不影响列表；下次导入同名模板会再建新备份。
        let _ = remove_path(&backup);
    } else {
        std::fs::rename(&staging.path, &target).map_err(|error| format!("无法保存模板：{error}"))?;
    }
    template_info(root, &name)
}

fn delete_template(root: &Path, name: &str) -> Result<(), String> {
    let name = validate_template_name(name)?;
    let target = root.join(&name);
    let metadata = std::fs::metadata(&target).map_err(|_| format!("模板不存在：{name}"))?;
    if !metadata.is_dir() {
        return Err(format!("模板不存在：{name}"));
    }
    std::fs::remove_dir_all(&target).map_err(|error| format!("删除模板失败：{error}"))
}

fn template_files(root: &Path, name: &str) -> Result<Vec<TemplateFile>, String> {
    let name = validate_template_name(name)?;
    let directory = root.join(&name);
    if !directory.is_dir() {
        return Err(format!("模板不存在：{name}"));
    }
    let files = walk_files(&directory)?;
    Ok(files
        .into_iter()
        .map(|file| TemplateFile {
            name: file.relative.rsplit('/').next().unwrap_or(&file.relative).to_string(),
            kind: classify(&file.relative).to_string(),
            relative_path: file.relative,
            size: file.size,
        })
        .collect())
}

// 文件种类用于前端展示图标：PDF/EPS/SVG 作为矢量图归入 image，样式与配置文件归入 other。
fn classify(relative: &str) -> &'static str {
    match extension_of(relative).as_str() {
        "tex" => "tex",
        "cls" => "cls",
        "bib" | "bst" | "bbx" | "cbx" => "bib",
        "png" | "jpg" | "jpeg" | "eps" | "svg" | "pdf" => "image",
        "ttf" | "otf" => "font",
        "md" | "txt" => "text",
        _ => "other",
    }
}

#[derive(serde::Serialize)]
pub struct TemplateSyncResult { pub imported: Vec<String>, pub failed: Vec<String> }

#[tauri::command(async)]
pub fn ai_template_sync(app: tauri::AppHandle, url: Option<String>, overwrite: bool) -> Result<TemplateSyncResult, String> {
    let root = app_template_root(&app);
    if !root.writable { return Err(format!("模板目录不可写：{}", root.root)); }
    let temp = crate::ai::ai_temp_root(&app)?;
    std::fs::create_dir_all(&temp).map_err(|error| format!("创建临时目录失败：{error}"))?;
    let zip_path = temp.join(format!("journal-template-sync-{}.zip", std::process::id()));
    let requested = url.unwrap_or_default();
    let candidates: Vec<String> = if requested.trim().is_empty() {
        vec!["https://github.com/LaizhuangJi0601/Journal-LaTeX-Template/archive/refs/heads/main.zip".into(), "https://github.com/LaizhuangJi0601/Journal-LaTeX-Template/archive/refs/heads/master.zip".into()]
    } else {
        let value = requested.trim().to_string();
        if !value.starts_with("https://github.com/") { return Err("只允许从 GitHub 同步模板。".into()); }
        vec![value]
    };
    let mut downloaded = false;
    let mut last_error = String::new();
    for candidate in candidates {
        let script = format!("$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '{}' -OutFile '{}' -UseBasicParsing", candidate, zip_path.to_string_lossy());
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script.as_str()])
            .creation_flags(0x0800_0000)
            .status();
        match status {
            Ok(code) if code.success() && zip_path.is_file() => { downloaded = true; break; }
            Ok(code) => last_error = format!("下载失败（退出码 {}）", code.code().unwrap_or(-1)),
            Err(error) => last_error = format!("无法启动 PowerShell 下载：{error}"),
        }
    }
    if !downloaded { let _ = std::fs::remove_file(&zip_path); return Err(format!("无法从 GitHub 下载期刊模板：{last_error}")); }
    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).map_err(|error| error.to_string())?)
        .map_err(|error| format!("GitHub 返回的不是有效 ZIP：{error}"))?;
    for index in 0..archive.len() {
        let mut entry = match archive.by_index(index) { Ok(entry) => entry, Err(error) => { failed.push(format!("读取条目 {index} 失败：{error}")); continue; } };
        let name = entry.name().to_string();
        if !name.to_ascii_lowercase().ends_with(".zip") { continue; }
        let base = Path::new(&name).file_name().and_then(|value| value.to_str()).unwrap_or("template.zip");
        let nested = temp.join(format!("template-sync-{}-{}.zip", std::process::id(), index));
        let mut output = match std::fs::File::create(&nested) { Ok(file) => file, Err(error) => { failed.push(format!("{base}：创建临时文件失败 {error}")); continue; } };
        if let Err(error) = std::io::copy(&mut entry, &mut output) { failed.push(format!("{base}：解压失败 {error}")); let _ = std::fs::remove_file(&nested); continue; }
        drop(output);
        match import_zip(Path::new(&root.root), &nested, overwrite) {
            Ok(info) => imported.push(info.name),
            Err(error) => failed.push(format!("{base}：{error}")),
        }
        let _ = std::fs::remove_file(&nested);
    }
    let _ = std::fs::remove_file(&zip_path);
    if imported.is_empty() {
        return Err(if failed.is_empty() { "下载包中没有找到期刊模板 ZIP。".into() } else { format!("没有模板导入成功：{}", failed.join("；")) });
    }
    Ok(TemplateSyncResult { imported, failed })
}

#[tauri::command]
pub fn ai_template_root(app: tauri::AppHandle) -> TemplateRoot {
    app_template_root(&app)
}

#[tauri::command]
pub fn ai_template_list(app: tauri::AppHandle) -> Vec<TemplateInfo> {
    let root = app_template_root(&app);
    list_templates(Path::new(&root.root))
}

#[tauri::command]
pub fn ai_template_import(app: tauri::AppHandle, zip_path: String, overwrite: bool) -> Result<TemplateInfo, String> {
    let root = app_template_root(&app);
    if !root.writable {
        return Err(format!("模板目录不可写：{}", root.root));
    }
    import_zip(Path::new(&root.root), Path::new(&zip_path), overwrite)
}

#[tauri::command]
pub fn ai_template_delete(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let root = app_template_root(&app);
    delete_template(Path::new(&root.root), &name)
}

#[tauri::command]
pub fn ai_template_files(app: tauri::AppHandle, name: String) -> Vec<TemplateFile> {
    let root = app_template_root(&app);
    template_files(Path::new(&root.root), &name).unwrap_or_default()
}

// 详情命令按契约不返回错误：模板不存在时返回空信息（files=0、manifest=false）供前端判断。
#[tauri::command]
pub fn ai_template_detail(app: tauri::AppHandle, name: String) -> TemplateInfo {
    let root = app_template_root(&app);
    template_info(Path::new(&root.root), &name).unwrap_or_else(|_| TemplateInfo {
        name: name.trim().to_string(),
        scope: "generic".to_string(),
        ..TemplateInfo::default()
    })
}

#[tauri::command]
pub fn ai_template_open_folder(app: tauri::AppHandle, name: Option<String>) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let root = app_template_root(&app);
    let root_path = PathBuf::from(&root.root);
    let directory = match name.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(name) => {
            let name = validate_template_name(name)?;
            let directory = root_path.join(&name);
            if !directory.is_dir() {
                return Err(format!("模板不存在：{name}"));
            }
            directory
        }
        None => root_path,
    };
    std::fs::create_dir_all(&directory).map_err(|error| format!("无法创建模板目录：{error}"))?;
    std::process::Command::new("explorer.exe")
        .arg(&directory)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("无法打开模板目录：{error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;
    use zip::ZipWriter;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mdre-template-{}-{tag}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("应能创建测试目录");
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // 用 ZipWriter 生成样本 ZIP；名称以 '/' 结尾表示目录条目。
    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = std::fs::File::create(path).expect("应能创建 ZIP 文件");
        let mut writer = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, data) in entries {
            if name.ends_with('/') {
                writer.add_directory(*name, options).expect("应能写入 ZIP 目录");
            } else {
                writer.start_file(*name, options).expect("应能写入 ZIP 条目");
                writer.write_all(data).expect("应能写入 ZIP 数据");
            }
        }
        writer.finish().expect("应能完成 ZIP");
    }

    fn plain_files(root: &Path) -> Vec<String> {
        std::fs::read_dir(root)
            .map(|entries| entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default()
    }

    #[test]
    fn import_with_manifest_reads_metadata_and_entry() {
        let temp = TempDir::new("manifest");
        let root = temp.0.join("LaTeXTemplate");
        let zip = temp.0.join("nature.zip");
        let manifest = r#"{"name":"Nature Template","entry":"main.tex","scope":"journal-specific","publisher":"Nature","description":"示例模板","source":"https://example.com","license":"CC-BY","version":"1.2","base":"article"}"#;
        let main_tex = b"\\documentclass{article}";
        let class_file = b"\\NeedsTeXFormat{LaTeX2e}";
        write_zip(
            &zip,
            &[
                ("manifest.json", manifest.as_bytes()),
                ("main.tex", main_tex),
                ("nature.cls", class_file),
                ("figures//", b""),
                ("figures/plot.png", b"PNG"),
            ],
        );
        let info = import_zip(&root, &zip, false).expect("应能导入");
        assert_eq!(info.name, "Nature Template");
        assert_eq!(info.entry, "main.tex");
        assert_eq!(info.scope, "journal-specific");
        assert_eq!(info.publisher, "Nature");
        assert_eq!(info.description, "示例模板");
        assert_eq!(info.version, "1.2");
        assert_eq!(info.base, "article");
        assert!(info.manifest);
        assert_eq!(info.files, 4);
        assert_eq!(info.bytes, (manifest.len() + main_tex.len() + class_file.len() + 3) as u64);
        let target = root.join("Nature Template");
        assert!(target.join("main.tex").is_file());
        assert!(target.join("figures/plot.png").is_file());
        // 导入成功后不能留下临时目录。
        assert_eq!(plain_files(&root), vec!["Nature Template".to_string()]);
    }

    #[test]
    fn import_without_manifest_detects_entry_by_priority() {
        let temp = TempDir::new("entry");
        let root = temp.0.join("LaTeXTemplate");
        // 最大 .tex 作为入口。
        let largest = temp.0.join("largest.zip");
        write_zip(&largest, &[("paper.tex", b"12345"), ("small.tex", b"1"), ("readme.md", b"#")]);
        let info = import_zip(&root, &largest, false).expect("应能导入");
        assert_eq!(info.name, "largest");
        assert_eq!(info.entry, "paper.tex");
        assert!(!info.manifest);
        assert_eq!(info.scope, "generic");
        // main.tex 优先于更大的其它 .tex。
        let main_zip = temp.0.join("with-main.zip");
        write_zip(&main_zip, &[("main.tex", b"1"), ("chapter.tex", b"123456789"), ("notes.txt", b"x")]);
        let info = import_zip(&root, &main_zip, false).expect("应能导入");
        assert_eq!(info.entry, "main.tex");
        // 唯一 .tex 直接作为入口。
        let unique = temp.0.join("unique.zip");
        write_zip(&unique, &[("thesis.tex", b"1"), ("refs.bib", b"@")]);
        let info = import_zip(&root, &unique, false).expect("应能导入");
        assert_eq!(info.entry, "thesis.tex");
        // manifest.entry 指向不存在的文件时回退自动识别。
        let stale = temp.0.join("stale.zip");
        write_zip(&stale, &[("manifest.json", br#"{"entry":"missing.tex"}"#), ("body.tex", b"1")]);
        let info = import_zip(&root, &stale, false).expect("应能导入");
        assert_eq!(info.entry, "body.tex");
    }

    #[test]
    fn import_rejects_unsupported_extension_and_missing_tex() {
        let temp = TempDir::new("reject-ext");
        let root = temp.0.join("LaTeXTemplate");
        let zip = temp.0.join("evil.zip");
        write_zip(&zip, &[("main.tex", b"1"), ("setup.exe", b"MZ")]);
        let error = import_zip(&root, &zip, false).unwrap_err();
        assert!(error.contains("setup.exe"), "{error}");
        assert!(error.contains("不允许"), "{error}");
        assert!(plain_files(&root).is_empty(), "校验失败不应留下任何目录");
        let script = temp.0.join("script.zip");
        write_zip(&script, &[("main.tex", b"1"), ("build.ps1", b"Write-Host")]);
        assert!(import_zip(&root, &script, false).is_err());
        let no_tex = temp.0.join("no-tex.zip");
        write_zip(&no_tex, &[("README.md", b"#")]);
        let error = import_zip(&root, &no_tex, false).unwrap_err();
        assert!(error.contains(".tex"), "{error}");
        let dotless = temp.0.join("dotless.zip");
        write_zip(&dotless, &[("main.tex", b"1"), ("LICENSE", b"MIT")]);
        assert!(import_zip(&root, &dotless, false).is_err());
    }

    #[test]
    fn import_rejects_path_traversal_and_absolute_paths() {
        let temp = TempDir::new("traversal");
        let root = temp.0.join("LaTeXTemplate");
        for (tag, name) in [("parent", "../evil.tex"), ("nested", "a/../../evil.tex"), ("absolute", "/evil.tex"), ("backslash", "..\\evil.tex")] {
            let zip = temp.0.join(format!("{tag}.zip"));
            write_zip(&zip, &[(name, b"evil"), ("main.tex", b"1")]);
            let error = import_zip(&root, &zip, false).unwrap_err();
            assert!(
                error.contains("绝对路径") || error.contains("向上跳转") || error.contains("空路径段"),
                "{tag}: {error}"
            );
            assert!(plain_files(&root).is_empty(), "{tag}: 拒绝后不应留下目录");
            assert!(!temp.0.join("evil.tex").exists());
        }
    }

    #[test]
    fn import_requires_overwrite_for_same_name() {
        let temp = TempDir::new("overwrite");
        let root = temp.0.join("LaTeXTemplate");
        let first = temp.0.join("a").join("same.zip");
        let second = temp.0.join("b").join("same.zip");
        std::fs::create_dir_all(first.parent().unwrap()).unwrap();
        std::fs::create_dir_all(second.parent().unwrap()).unwrap();
        write_zip(&first, &[("main.tex", b"version-1")]);
        write_zip(&second, &[("main.tex", b"version-2")]);
        let info = import_zip(&root, &first, false).expect("首次导入应成功");
        assert_eq!(info.name, "same");
        let error = import_zip(&root, &second, false).unwrap_err();
        assert!(error.starts_with("EXISTS:same"), "{error}");
        // 未覆盖时旧内容保留。
        assert_eq!(std::fs::read_to_string(root.join("same/main.tex")).unwrap(), "version-1");
        let info = import_zip(&root, &second, true).expect("覆盖导入应成功");
        assert_eq!(info.name, "same");
        assert_eq!(std::fs::read_to_string(root.join("same/main.tex")).unwrap(), "version-2");
        // 覆盖只应留下一个模板目录，备份目录被清理。
        assert_eq!(plain_files(&root), vec!["same".to_string()]);
    }

    #[test]
    fn list_detail_files_delete_work_together() {
        let temp = TempDir::new("manage");
        let root = temp.0.join("LaTeXTemplate");
        let alpha = temp.0.join("alpha.zip");
        let beta = temp.0.join("beta.zip");
        write_zip(&alpha, &[("main.tex", b"1"), ("alpha.cls", b"2"), ("refs.bib", b"3"), ("pic.svg", b"<svg/>"), ("font.ttf", b"f"), ("notes.md", b"n")]);
        write_zip(&beta, &[("paper.tex", b"1"), ("paper.sty", b"2")]);
        import_zip(&root, &alpha, false).unwrap();
        import_zip(&root, &beta, false).unwrap();
        // 手工创建以点开头的临时目录，列表必须跳过。
        std::fs::create_dir_all(root.join(".import-dead")).unwrap();
        let templates = list_templates(&root);
        assert_eq!(templates.iter().map(|info| info.name.as_str()).collect::<Vec<_>>(), vec!["alpha", "beta"]);
        let detail = template_info(&root, "beta").unwrap();
        assert_eq!(detail.entry, "paper.tex");
        assert_eq!(detail.files, 2);
        let files = template_files(&root, "alpha").unwrap();
        let kinds: Vec<&str> = files.iter().map(|file| file.kind.as_str()).collect();
        assert_eq!(kinds, vec!["cls", "font", "tex", "text", "image", "bib"]);
        assert!(files.iter().any(|file| file.relative_path == "pic.svg" && file.size == 6));
        delete_template(&root, "alpha").expect("应能删除");
        assert!(!root.join("alpha").exists());
        assert_eq!(list_templates(&root).len(), 1);
        let error = delete_template(&root, "alpha").unwrap_err();
        assert!(error.contains("不存在"), "{error}");
        // 名称必须是单层目录名，拒绝穿越。
        assert!(delete_template(&root, "../beta").is_err());
        assert!(delete_template(&root, ".import-dead").is_err());
        assert!(template_files(&root, "../beta").is_err());
        // 详情按契约返回空信息而不报错。
        let missing = template_info(&root, "missing").unwrap_err();
        assert!(missing.contains("不存在"), "{missing}");
    }

    #[test]
    fn sanitize_and_validate_names() {
        assert_eq!(sanitize_name("  a<b>c:d\"e/f\\g|h?i*j  ").unwrap(), "abcdefghij");
        assert_eq!(sanitize_name("  Nature  v1.2.  ").unwrap(), "Nature  v1.2");
        assert_eq!(sanitize_name("..hidden..").unwrap(), "hidden");
        assert!(sanitize_name("   ").is_err());
        assert!(sanitize_name("...").is_err());
        assert!(sanitize_name("CON").is_err());
        assert_eq!(validate_template_name("  alpha  ").unwrap(), "alpha");
        for name in ["", "  ", ".", "..", ".hidden", "a/b", "a\\b", "a:b", "a*b", "a?", "a\"b", "a<b", "a|b", "a\nb", "CON", "lpt9"] {
            assert!(validate_template_name(name).is_err(), "{name:?} 应被拒绝");
        }
        // 只去掉末尾 .zip，其它点保留。
        assert_eq!(zip_stem(Path::new("C:/tmp/nature.v1.2.zip")).unwrap(), "nature.v1.2");
        assert_eq!(zip_stem(Path::new("C:/tmp/Nature.Template.ZIP")).unwrap(), "Nature.Template");
    }

    #[test]
    fn validate_entries_enforces_limits() {
        let meta = |size: u64| EntryMeta { index: 0, relative: "a.tex".into(), is_dir: false, size };
        assert!(validate_entries(&[meta(10)]).is_ok());
        let error = validate_entries(&[meta(MAX_FILE_BYTES + 1)]).unwrap_err();
        assert!(error.contains("单文件上限"), "{error}");
        let many: Vec<EntryMeta> = (0..=MAX_ENTRIES)
            .map(|index| EntryMeta { index, relative: format!("{index}.tex"), is_dir: false, size: 1 })
            .collect();
        let error = validate_entries(&many).unwrap_err();
        assert!(error.contains("条目过多"), "{error}");
        // 6 个 50 MB 文件已接近总上限，再加一个就超限。
        let big: Vec<EntryMeta> = (0..7)
            .map(|index| EntryMeta { index, relative: format!("{index}.tex"), is_dir: false, size: MAX_FILE_BYTES })
            .collect();
        let error = validate_entries(&big).unwrap_err();
        assert!(error.contains("总大小超过上限"), "{error}");
        // 目录条目不计入字节数。
        let directories: Vec<EntryMeta> = (0..10)
            .map(|index| EntryMeta { index, relative: format!("dir{index}"), is_dir: true, size: u64::MAX })
            .collect();
        assert!(validate_entries(&directories).is_ok());
    }

    #[test]
    fn copy_limited_stops_zip_bomb() {
        let mut source = std::io::Cursor::new(vec![0u8; 32]);
        let mut sink = Vec::new();
        let written = copy_limited(&mut source, &mut sink, 1024).unwrap();
        assert_eq!(written, 32);
        let mut source = std::io::Cursor::new(vec![0u8; 32]);
        let mut sink = Vec::new();
        let error = copy_limited(&mut source, &mut sink, 16).unwrap_err();
        assert!(error.contains("单文件上限"), "{error}");
        assert!(sink.len() <= 16, "超限时写出的字节不得超过 limit");
    }

    #[test]
    fn special_unix_modes_are_rejected() {
        // zip 2.x 的 unix_permissions 会丢掉文件类型位，无法用 ZipWriter 造符号链接条目；
        // 这里直接验证 mode 判定逻辑，真实导入路径在 inspect_entries 中同样调用它。
        assert!(is_special_mode(0o120777), "符号链接");
        assert!(is_special_mode(0o020644), "字符设备");
        assert!(is_special_mode(0o060644), "块设备");
        assert!(is_special_mode(0o010644), "FIFO");
        assert!(is_special_mode(0o140644), "socket");
        assert!(!is_special_mode(0o100644), "普通文件");
        assert!(!is_special_mode(0o040755), "目录");
        assert!(!is_special_mode(0), "Windows 打包无 mode");
    }

    #[test]
    fn root_falls_back_when_preferred_is_not_writable() {
        let temp = TempDir::new("root");
        let preferred = temp.0.join("exe").join("LaTeXTemplate");
        let fallback = temp.0.join("appdata").join("LaTeXTemplate");
        let resolved = resolve_root(&preferred, &fallback);
        assert!(resolved.writable);
        assert_eq!(PathBuf::from(&resolved.root), preferred);
        assert_eq!(PathBuf::from(&resolved.fallback), fallback);
        assert!(preferred.is_dir());
        // 首选位置被同名文件占住时 create_dir_all 失败，应回退到备用目录。
        let blocked = temp.0.join("blocked");
        std::fs::write(&blocked, b"file").unwrap();
        let resolved = resolve_root(&blocked.join("LaTeXTemplate"), &fallback);
        assert!(resolved.writable);
        assert_eq!(PathBuf::from(&resolved.root), fallback);
        assert!(fallback.is_dir());
    }

    #[test]
    fn import_validates_zip_path_and_manifest() {
        let temp = TempDir::new("manifest-invalid");
        let root = temp.0.join("LaTeXTemplate");
        // 相对路径与错误后缀都拒绝。
        assert!(import_zip(&root, Path::new("relative.zip"), false).is_err());
        let wrong = temp.0.join("template.rar");
        std::fs::write(&wrong, b"x").unwrap();
        let error = import_zip(&root, &wrong, false).unwrap_err();
        assert!(error.contains(".zip"), "{error}");
        // manifest.json 内容损坏时给出可读中文错误，并清理临时目录。
        let broken = temp.0.join("broken.zip");
        write_zip(&broken, &[("manifest.json", b"{not json"), ("main.tex", b"1")]);
        let error = import_zip(&root, &broken, false).unwrap_err();
        assert!(error.contains("manifest.json"), "{error}");
        assert!(plain_files(&root).is_empty());
        // 入口声明为绝对路径时拒绝导入。
        let escape = temp.0.join("escape.zip");
        write_zip(&escape, &[("manifest.json", br#"{"entry":"../main.tex"}"#), ("main.tex", b"1")]);
        let error = import_zip(&root, &escape, false).unwrap_err();
        assert!(error.contains("entry"), "{error}");
    }
}
