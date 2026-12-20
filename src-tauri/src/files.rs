use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::core::PCWSTR;
use windows::Win32::Globalization::{MultiByteToWideChar, WideCharToMultiByte, MB_ERR_INVALID_CHARS};
use windows::Win32::UI::Controls::Dialogs::{
    GetOpenFileNameW, GetSaveFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
};

const GBK_CODEPAGE: u32 = 936;
const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];
const RECENT_LIMIT: usize = 5;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile { path: String, text: String, encoding: String, bom: bool, newline: String, fingerprint: String, bytes: u64 }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWrite { path: String, text: String, encoding: String, bom: bool, expected_fingerprint: Option<String>, #[serde(default)] overwrite: bool }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenText { path: String, fingerprint: String, bytes: u64 }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFailure { kind: String, message: String, disk_fingerprint: Option<String>, exists: bool }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopiedResource { relative_path: String, absolute_path: String, bytes: u64 }
#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct LastSession {
    folder: Option<String>,
    files: Vec<String>,
    active_file: Option<String>,
    sidebar_visible: bool,
    sidebar_tab: String,
}
impl Default for LastSession {
    fn default() -> Self { Self { folder: None, files: Vec::new(), active_file: None, sidebar_visible: true, sidebar_tab: "outline".into() } }
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    pub language: String,
    reading_align: String,
    motion: String,
    pandoc_path: String,
    word_reference: String,
    render_width: u32,
    reading_positions: std::collections::BTreeMap<String, serde_json::Value>,
    theme: String,
    code_theme: String,
    #[serde(alias = "defaultMode")]
    default_mode: String,
    #[serde(default = "default_show_source", alias = "showSource")]
    show_source: bool,
    #[serde(default = "default_split")]
    split: f64,
    #[serde(default = "default_split")]
    split_tex: f64,
    #[serde(default = "default_split")]
    split_html: f64,
    paper_enabled: bool,
    // v0.2.7：A4 缩放是全局显示设置（25%–250%，默认 100%），跨文档与重启保持。
    #[serde(default = "default_paper_zoom")]
    paper_zoom: f64,
    paper_layout: String,
    paper_align: String,
    image_layout: String,
    #[serde(default = "default_sidebar_width")]
    sidebar_width: f64,
    #[serde(default = "default_file_list_ratio")]
    file_list_ratio: f64,
    outline_collapsed: bool,
    #[serde(default, alias = "fontBody")]
    font_body: String,
    #[serde(default, alias = "fontMono")]
    font_mono: String,
    #[serde(default = "default_font_size", alias = "fontSize")]
    font_size: f64,
    font_unit: String,
    sidebar_visible: bool,
    toolbar_visible: bool,
    last_view: Option<serde_json::Value>,
    #[serde(default = "default_line_height", alias = "lineHeight")]
    line_height: f64,
    #[serde(default)]
    recent: Vec<String>,
    recent_folders: Vec<String>,
    last_session: Option<LastSession>,
    #[serde(default = "default_backup_count", alias = "backupCount")]
    backup_count: u32,
    // v0.3.0：界面缩放（80–200，步进 10）与最近一次检查更新的时间戳（毫秒）。
    #[serde(default = "default_ui_scale")]
    ui_scale: u32,
    #[serde(default)]
    last_update_check: u64,
    // 0.3.1：TeX 编译输出目录（空表示应用数据目录）、默认引擎与 shell-escape 开关。
    #[serde(default)]
    tex_output_dir: String,
    #[serde(default = "default_tex_engine")]
    tex_engine: String,
    #[serde(default)]
    tex_shell_escape: bool,
    #[serde(default)]
    aux_views: std::collections::BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    shortcuts: std::collections::BTreeMap<String, String>,
    // v0.3.2：AI 助手（调用本机 dsh CLI；不随包分发 dsh，也不修改 dsh 配置）。
    #[serde(default)]
    ai_enabled: bool,
    #[serde(default)]
    ai_dsh_path: String,
    #[serde(default)]
    ai_dsh_home: String,
    #[serde(default = "default_ai_permission_mode")]
    ai_permission_mode: String,
    #[serde(default = "default_ai_approval")]
    ai_approval: String,
    #[serde(default)]
    ai_model: String,
    #[serde(default)]
    ai_reasoning: String,
    #[serde(default)]
    ai_panel_visible: bool,
    #[serde(default = "default_ai_panel_width")]
    ai_panel_width: f64,
    #[serde(default = "default_ai_auto_compile")]
    ai_auto_compile: bool,
    #[serde(default = "default_ai_keep_tex_panels")]
    ai_keep_tex_panels: bool,
    #[serde(default = "default_ai_mcp_enabled")]
    ai_mcp_enabled: bool,
    #[serde(default = "default_ai_confirm_danger")]
    ai_confirm_danger: String,
    #[serde(default)]
    ai_template_dir: String,
    #[serde(default)]
    ai_last_template: String,
}
fn default_tex_engine() -> String { "auto".into() }
fn default_ai_permission_mode() -> String { "workspace-write".into() }
fn default_ai_approval() -> String { "ask".into() }
fn default_ai_panel_width() -> f64 { 480.0 }
fn default_ai_auto_compile() -> bool { true }
fn default_ai_keep_tex_panels() -> bool { true }
fn default_ai_mcp_enabled() -> bool { true }
fn default_ai_confirm_danger() -> String { "workspace".into() }
fn default_ui_scale() -> u32 { 100 }
fn default_sidebar_width() -> f64 { 216.0 }
fn default_file_list_ratio() -> f64 { 60.0 }
fn default_split() -> f64 { 50.0 }
fn default_paper_zoom() -> f64 { 1.0 }
// v0.2.7：A4 缩放的合法区间与前端 validators.paper_zoom 一致（25%–250%）。
fn valid_paper_zoom(value: f64) -> bool { (0.25..=2.5).contains(&value) }
fn default_show_source() -> bool { true }
fn default_font_size() -> f64 { 15.0 }
fn default_line_height() -> f64 { 1.85 }
fn default_backup_count() -> u32 { 0 }
impl Default for Settings {
    fn default() -> Self {
        Settings {
            language: "zh-CN".into(), reading_align: "justify".into(), motion: "system".into(), pandoc_path: String::new(), word_reference: String::new(), render_width: 80, reading_positions: std::collections::BTreeMap::new(),
            theme: "system".into(), code_theme: "light".into(), default_mode: "edit".into(), show_source: default_show_source(), split: default_split(), split_tex: default_split(), split_html: default_split(),
            paper_enabled: false, paper_zoom: default_paper_zoom(), paper_layout: "continuous".into(), paper_align: "justify".into(), image_layout: "fit".into(), sidebar_width: default_sidebar_width(), file_list_ratio: default_file_list_ratio(), outline_collapsed: false,
            font_body: String::new(), font_mono: String::new(), font_size: default_font_size(), font_unit: "px".into(), sidebar_visible: true, toolbar_visible: true, last_view: None, line_height: default_line_height(),
            recent: Vec::new(), recent_folders: Vec::new(), last_session: None, backup_count: default_backup_count(), ui_scale: default_ui_scale(), last_update_check: 0, aux_views: std::collections::BTreeMap::new(),
            tex_output_dir: String::new(), tex_engine: default_tex_engine(), tex_shell_escape: false,
            shortcuts: std::collections::BTreeMap::new(),
            ai_enabled: false, ai_dsh_path: String::new(), ai_dsh_home: String::new(), ai_permission_mode: default_ai_permission_mode(), ai_approval: default_ai_approval(),
            ai_model: String::new(), ai_reasoning: String::new(), ai_panel_visible: false, ai_panel_width: default_ai_panel_width(), ai_auto_compile: default_ai_auto_compile(), ai_keep_tex_panels: default_ai_keep_tex_panels(), ai_mcp_enabled: default_ai_mcp_enabled(), ai_confirm_danger: default_ai_confirm_danger(),
            ai_template_dir: String::new(), ai_last_template: String::new(),
        }
    }
}

pub fn fingerprint_bytes(bytes: &[u8]) -> String {
    let value = bytes.iter().fold(0xcbf29ce484222325u64, |value, byte| (value ^ u64::from(*byte)).wrapping_mul(0x100000001b3));
    format!("{value:016x}")
}
pub fn newline_of(text: &str) -> String {
    if text.contains("\r\n") { "\r\n".into() } else if text.contains('\r') { "\r".into() } else { "\n".into() }
}
fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }
fn gbk_decode(bytes: &[u8]) -> Result<String, String> {
    let mut buffer = vec![0u16; bytes.len() + 1];
    let written = unsafe { MultiByteToWideChar(GBK_CODEPAGE, MB_ERR_INVALID_CHARS, bytes, Some(&mut buffer)) };
    if written <= 0 { return Err("无法按 GBK 解码该文件".into()); }
    String::from_utf16(&buffer[..written as usize]).map_err(|_| "GBK 解码结果不是合法 UTF-16".to_string())
}
fn gbk_encode(text: &str) -> Result<Vec<u8>, String> {
    let source: Vec<u16> = text.encode_utf16().collect();
    let mut used_default = windows::core::BOOL(0);
    let mut buffer = vec![0u8; source.len() * 2 + 1];
    let written = unsafe { WideCharToMultiByte(GBK_CODEPAGE, 0, &source, Some(&mut buffer), None, Some(&mut used_default)) };
    if written <= 0 { return Err("无法按 GBK 编码当前内容".into()); }
    if used_default.as_bool() { return Err("当前内容包含 GBK 无法表示的字符，请先转换 UTF-8 或另存为".into()); }
    buffer.truncate(written as usize);
    Ok(buffer)
}
// E-6：UTF-8（含 BOM）优先；否则尝试 GBK；两者都不成立时明确报错，不用替换字符继续编辑。
// BOM 字符保留在文本里，与编辑器/模型对首行 BOM 的处理一致。
fn decode(bytes: &[u8]) -> Result<(String, String, bool), String> {
    if bytes.starts_with(&UTF8_BOM) {
        return String::from_utf8(bytes.to_vec()).map(|text| (text, "utf-8".into(), true)).map_err(|_| "UTF-8 BOM 文件解码失败".into());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        if bytes.len() % 2 != 0 { return Err("UTF-16LE 文件末尾存在不完整码元".into()); }
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        let mut text = vec![0xFEFFu16];
        text.extend(units);
        return String::from_utf16(&text).map(|text| (text, "utf-16le".into(), true)).map_err(|_| "UTF-16LE 文件解码失败".into());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        if bytes.len() % 2 != 0 { return Err("UTF-16BE 文件末尾存在不完整码元".into()); }
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]])).collect();
        let mut text = vec![0xFEFFu16];
        text.extend(units);
        return String::from_utf16(&text).map(|text| (text, "utf-16be".into(), true)).map_err(|_| "UTF-16BE 文件解码失败".into());
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok((text.to_string(), "utf-8".into(), false)),
        Err(_) => gbk_decode(bytes).map(|text| (text, "gbk".into(), false)),
    }
}
// BOM 字符属于源码文本本身（解码时保留），因此按文本原样编码，不额外追加。
fn encode(text: &str, encoding: &str, _bom: bool) -> Result<Vec<u8>, String> {
    match encoding {
        "utf-8" => Ok(text.as_bytes().to_vec()),
        "utf-16le" => Ok(text.encode_utf16().flat_map(u16::to_le_bytes).collect()),
        "utf-16be" => Ok(text.encode_utf16().flat_map(u16::to_be_bytes).collect()),
        "gbk" => gbk_encode(text),
        other => Err(format!("暂不支持按 {other} 保存")),
    }
}
fn disk_state(path: &Path) -> Result<(Option<String>, bool), String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok((Some(fingerprint_bytes(&bytes)), true)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok((None, false)),
        Err(error) => Err(error.to_string()),
    }
}
// E-6/E-7：读文件返回编码、BOM、换行与磁盘指纹，供保存前冲突比对。
#[tauri::command]
pub fn read_text_file(path: String) -> Result<TextFile, String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() { return Err("需要绝对文件路径".into()); }
    let bytes = std::fs::read(&target).map_err(|error| error.to_string())?;
    if bytes.len() > 32 * 1024 * 1024 { return Err("文件超过 32 MB，未打开".into()); }
    let (text, encoding, bom) = decode(&bytes)?;
    Ok(TextFile {
        path: target.to_string_lossy().into_owned(), newline: newline_of(&text), fingerprint: fingerprint_bytes(&bytes),
        bytes: bytes.len() as u64, text, encoding, bom,
    })
}
// E.1：保存前比对磁盘指纹，冲突不覆盖；同目录临时文件刷新后原子替换。
#[tauri::command]
pub fn write_text_file(state: tauri::State<crate::persistence::Storage>, request: TextWrite) -> Result<WrittenText, WriteFailure> {
    let _serial = state.0.lock().map_err(|error| WriteFailure { kind: "io".into(), message: error.to_string(), disk_fingerprint: None, exists: false })?;
    let target = PathBuf::from(&request.path);
    if !target.is_absolute() { return Err(WriteFailure { kind: "io".into(), message: "需要绝对文件路径".into(), disk_fingerprint: None, exists: false }); }
    let (disk, exists) = disk_state(&target).map_err(|message| WriteFailure { kind: "io".into(), message, disk_fingerprint: None, exists: false })?;
    if let Some(expected) = &request.expected_fingerprint {
        match &disk {
            Some(current) if current == expected => (),
            Some(current) => return Err(WriteFailure { kind: "conflict".into(), message: "文件已被其他程序修改，未覆盖".into(), disk_fingerprint: Some(current.clone()), exists }),
            None => return Err(WriteFailure { kind: "conflict".into(), message: "文件已被移走或删除，未新建覆盖".into(), disk_fingerprint: None, exists: false }),
        }
    } else if exists && !request.overwrite {
        return Err(WriteFailure { kind: "conflict".into(), message: "目标文件已存在，未覆盖".into(), disk_fingerprint: disk, exists });
    }
    let bytes = encode(&request.text, &request.encoding, request.bom).map_err(|message| WriteFailure { kind: "encoding".into(), message, disk_fingerprint: disk.clone(), exists })?;
    crate::persistence::atomic_write(&target, &bytes).map_err(|message| WriteFailure { kind: "io".into(), message, disk_fingerprint: disk, exists })?;
    Ok(WrittenText { path: target.to_string_lossy().into_owned(), fingerprint: fingerprint_bytes(&bytes), bytes: bytes.len() as u64 })
}
// E-8：正式保存前轮转 `.bak` 副本；0 表示关闭备份。任何一步失败都向上报错，不静默跳过。
#[tauri::command]
pub fn rotate_backup(path: String, copies: u32) -> Result<Option<String>, String> {
    if copies == 0 { return Ok(None); }
    let target = PathBuf::from(&path);
    if !target.is_absolute() { return Err("需要绝对文件路径".into()); }
    if !target.exists() { return Ok(None); }
    let directory = target.parent().ok_or("文件目录无效")?;
    let name = target.file_name().ok_or("文件名称无效")?.to_string_lossy().into_owned();
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|error| error.to_string())?.as_millis();
    let backup = directory.join(format!("{name}.{stamp}.bak"));
    std::fs::copy(&target, &backup).map_err(|error| format!("写入备份失败：{error}"))?;
    // 保留最近 copies 份；多余的最旧备份删除。
    let prefix = format!("{name}.");
    let mut existing: Vec<PathBuf> = std::fs::read_dir(directory).map_err(|error| error.to_string())?
        .filter_map(|entry| entry.ok().map(|item| item.path()))
        .filter(|item| item.file_name().map(|file| { let text = file.to_string_lossy(); text.starts_with(&prefix) && text.ends_with(".bak") }).unwrap_or(false))
        .collect();
    existing.sort();
    while existing.len() > copies as usize {
        let oldest = existing.remove(0);
        std::fs::remove_file(&oldest).map_err(|error| format!("清理旧备份失败：{error}"))?;
    }
    Ok(Some(backup.to_string_lossy().into_owned()))
}
// S-41：在 HKCU 注册 `.md` 文件关联，双击用本程序打开；不需要管理员权限。
// 已存在 HKCU 关联时先备份到 `.markflowaw-backup`，便于撤销。
#[tauri::command]
pub fn register_file_association(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<String, String> {
    use windows::Win32::System::Registry::HKEY_CURRENT_USER;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let exe = exe.to_string_lossy().into_owned();
    // 文档图标独立于应用 Logo，保留折角纸张设计；随应用内嵌、无需联网。
    let icon = settings_root(&app, &window)?.join("markflowaw-document-v2.ico");
    crate::persistence::atomic_write(&icon, include_bytes!("../icons/document.ico"))?;
    let existing = read_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.md", "")
        .ok()
        .flatten();
    let mut note = String::new();
    if let Some(prog_id) = existing.as_deref() {
        if !prog_id.starts_with(".markflowaw") {
            let _ = set_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.markflowaw-backup", "", prog_id);
            note = format!("已记录原有 .md 关联（{prog_id}）到 .markflowaw-backup");
        }
    }
    set_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.markflowaw.md", "", "MarkFlow AW Markdown 文档")?;
    set_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.markflowaw.md\DefaultIcon", "", &format!("\"{}\",0", icon.display()))?;
    set_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.markflowaw.md\shell\open\command", "", &format!("\"{exe}\" \"%1\""))?;
    set_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.md", "", ".markflowaw.md")?;
    // 告知资源管理器重新读取关联图标，不删除全局缓存或重启 Explorer。
    unsafe { windows::Win32::UI::Shell::SHChangeNotify(windows::Win32::UI::Shell::SHCNE_ASSOCCHANGED, windows::Win32::UI::Shell::SHCNF_IDLIST, None, None); }
    Ok(if note.is_empty() { format!("已注册 .md 文件关联：{exe}") } else { format!("已注册 .md 文件关联：{exe}；{note}") })
}
#[tauri::command]
pub fn settings_directory(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<String, String> {
    Ok(settings_root(&app, &window)?.to_string_lossy().into_owned())
}
// 配置目录由应用自身确定，不经网页外链接口，也不接受任意路径。
#[tauri::command]
pub fn open_settings_directory(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    let directory = settings_root(&app, &window)?;
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    std::process::Command::new("explorer.exe").arg(&directory).creation_flags(0x08000000)
        .spawn().map_err(|error| format!("无法打开配置目录：{error}"))?;
    Ok(directory.to_string_lossy().into_owned())
}
#[tauri::command]
pub fn file_association_status() -> Result<Option<String>, String> {
    use windows::Win32::System::Registry::HKEY_CURRENT_USER;
    let current = read_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.md", "")?;
    let command = read_registry_string(HKEY_CURRENT_USER, r"Software\Classes\.markflowaw.md\shell\open\command", "")?;
    if current.as_deref() == Some(".markflowaw.md") { return Ok(command); }
    Ok(None)
}
fn registry_key(path: &str) -> Vec<u16> { path.encode_utf16().chain(Some(0)).collect() }
fn read_registry_string(root: windows::Win32::System::Registry::HKEY, path: &str, name: &str) -> Result<Option<String>, String> {
    use windows::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, RegQueryValueExW, KEY_READ, REG_SZ};
    let subkey = registry_key(path);
    let mut handle = windows::Win32::System::Registry::HKEY::default();
    if unsafe { RegOpenKeyExW(root, windows::core::PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut handle) }.is_err() { return Ok(None); }
    let value_name = registry_key(name);
    let mut kind = REG_SZ;
    let mut size = 0u32;
    let status = unsafe { RegQueryValueExW(handle, windows::core::PCWSTR(value_name.as_ptr()), None, Some(&mut kind), None, Some(&mut size)) };
    if status.is_err() || size == 0 { unsafe { let _ = RegCloseKey(handle); } return Ok(None); }
    let mut buffer = vec![0u16; (size as usize + 1) / 2];
    let status = unsafe { RegQueryValueExW(handle, windows::core::PCWSTR(value_name.as_ptr()), None, None, Some(buffer.as_mut_ptr() as *mut u8), Some(&mut size)) };
    unsafe { let _ = RegCloseKey(handle); }
    if status.is_err() { return Err("读取注册表失败".into()); }
    let text = String::from_utf16_lossy(&buffer);
    Ok(Some(text.trim_end_matches('\0').to_string()))
}
fn set_registry_string(root: windows::Win32::System::Registry::HKEY, path: &str, name: &str, value: &str) -> Result<(), String> {
    use windows::Win32::System::Registry::{RegCloseKey, RegCreateKeyExW, RegSetValueExW, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ};
    let subkey = registry_key(path);
    let mut handle = windows::Win32::System::Registry::HKEY::default();
    let status = unsafe { RegCreateKeyExW(root, windows::core::PCWSTR(subkey.as_ptr()), Some(0), None, REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut handle, None) };
    if status.is_err() { return Err(format!("打开注册表项失败：{path}")); }
    let value_name = registry_key(name);
    let bytes: Vec<u8> = value.encode_utf16().chain(Some(0)).flat_map(|unit| unit.to_le_bytes()).collect();
    let status = unsafe { RegSetValueExW(handle, windows::core::PCWSTR(value_name.as_ptr()), Some(0), REG_SZ, Some(&bytes)) };
    unsafe { let _ = RegCloseKey(handle); }
    if status.is_err() { return Err(format!("写入注册表失败：{path}")); }
    Ok(())
}
// D.1：首次保存/另存为时把被引用图片复制到目标 assets/，复制成功后才允许写 .md。
#[tauri::command]
pub fn copy_resource(source: String, relative: String, directory: String) -> Result<CopiedResource, String> {
    let relative = relative.replace('\\', "/");
    let rel = Path::new(&relative);
    if rel.components().any(|part| !matches!(part, std::path::Component::Normal(_) | std::path::Component::CurDir)) { return Err("图片相对路径无效".into()); }
    let bytes = std::fs::read(&source).map_err(|error| format!("读取资源失败 {source}: {error}"))?;
    let target = PathBuf::from(&directory).join(rel);
    std::fs::create_dir_all(target.parent().ok_or("资源目标目录无效")?).map_err(|error| error.to_string())?;
    if let Ok(existing) = std::fs::read(&target) {
        if existing == bytes {
            return Ok(CopiedResource { relative_path: relative, absolute_path: target.to_string_lossy().into_owned(), bytes: bytes.len() as u64 });
        }
        return Err(format!("图片名称冲突，目标已有不同内容：{}", target.display()));
    }
    crate::persistence::atomic_write(&target, &bytes)?;
    let written = std::fs::read(&target).map_err(|error| error.to_string())?;
    if written != bytes { return Err("资源复制校验失败，未绑定目标文件".into()); }
    Ok(CopiedResource { relative_path: relative, absolute_path: target.to_string_lossy().into_owned(), bytes: bytes.len() as u64 })
}
#[tauri::command]
pub fn read_document_image(window: tauri::WebviewWindow, path: String, relative: String) -> Result<String, String> {
    let document = PathBuf::from(path);
    if !document.is_absolute() || Path::new(&relative).is_absolute() || relative.contains(':') { return Err("图片路径无效".into()); }
    let target = document.parent().ok_or("文档目录无效")?.join(relative);
    let parent = target.parent().ok_or("图片目录无效")?.to_string_lossy().into_owned();
    let name = target.file_name().ok_or("图片名称无效")?.to_string_lossy().into_owned();
    crate::persistence::read_image(window, parent, name)
}
pub(crate) fn dialog(filter_index: u32, title: &str, suggested: Option<&str>, save: bool, extension: &str, owner: Option<windows::Win32::Foundation::HWND>) -> Option<String> {
    let filter_text = match extension { "docx" => "Word 文档\0*.docx\0\0", "exe" => "Pandoc 程序\0pandoc.exe\0\0", "image" => "图片\0*.png;*.jpg;*.jpeg;*.jpe;*.gif;*.webp;*.bmp;*.svg;*.ico\0所有文件\0*.*\0\0", "html" => "HTML\0*.html;*.htm\0所有文件\0*.*\0\0", "pdf" => "PDF\0*.pdf\0所有文件\0*.*\0\0", "zip" => "Zip 压缩包\0*.zip\0所有文件\0*.*\0\0", "xlsx" => "Excel 工作簿\0*.xlsx\0所有文件\0*.*\0\0",
        // v0.3.0：打开任意支持的文档；txt/代码可编辑，pdf/docx 只读查看。
        "any" => "支持的文档\0*.md;*.markdown;*.txt;*.log;*.pdf;*.docx;*.doc;*.png;*.jpg;*.jpeg;*.jpe;*.webp;*.gif;*.bmp;*.svg;*.ico;*.xlsx;*.xlsm;*.csv;*.tsv;*.tab;*.ipynb;*.mp3;*.wav;*.m4a;*.aac;*.ogg;*.flac;*.mp4;*.webm;*.m4v;*.mov;*.py;*.m;*.json;*.yaml;*.yml;*.js;*.mjs;*.ts;*.tsx;*.c;*.h;*.cpp;*.hpp;*.rs;*.go;*.java;*.cs;*.sh;*.ps1;*.bat;*.sql;*.html;*.htm;*.css;*.xml;*.toml;*.ini;*.tex;*.r;*.lua;*.rb;*.php;*.vue;*.scss;*.less;*.pl;*.kt;*.swift;*.jl\0所有文件\0*.*\0\0",
        "text" => "文本文件\0*.md;*.markdown;*.txt;*.log;*.json;*.yaml;*.yml;*.py;*.js;*.ts;*.c;*.h;*.cpp;*.rs;*.go;*.java;*.cs;*.sh;*.ps1;*.sql;*.html;*.css;*.xml;*.toml;*.ini;*.tex;*.r;*.lua;*.rb;*.php\0所有文件\0*.*\0\0",
        _ => "Markdown\0*.md;*.markdown;*.txt\0所有文件\0*.*\0\0" };
    let filter: Vec<u16> = crate::i18n::text(filter_text).encode_utf16().collect();
    let mut name: Vec<u16> = suggested.unwrap_or("").encode_utf16().chain(Some(0)).collect();
    name.resize(1024, 0);
    let title = wide(&crate::i18n::text(title));
    let extension = wide(extension);
    let mut options = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner.unwrap_or_default(),
        lpstrFilter: PCWSTR(filter.as_ptr()), nFilterIndex: filter_index,
        lpstrFile: windows::core::PWSTR(name.as_mut_ptr()), nMaxFile: name.len() as u32,
        lpstrTitle: PCWSTR(title.as_ptr()), lpstrDefExt: PCWSTR(extension.as_ptr()),
        Flags: OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST | if save { OFN_OVERWRITEPROMPT } else { OFN_FILEMUSTEXIST },
        ..Default::default()
    };
    let accepted = unsafe { if save { GetSaveFileNameW(&mut options) } else { GetOpenFileNameW(&mut options) } };
    if !accepted.as_bool() { return None; }
    let length = name.iter().position(|unit| *unit == 0).unwrap_or(0);
    if length == 0 { return None; }
    Some(String::from_utf16_lossy(&name[..length]))
}
// D-1：系统级拖入的图片按路径读取，交给渲染端走同一条落盘路径。
#[tauri::command]
pub fn read_binary(path: String) -> Result<String, String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() { return Err("需要绝对文件路径".into()); }
    let metadata = std::fs::metadata(&target).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > 32 * 1024 * 1024 { return Err("文件不存在或超过 32 MB".into()); }
    let bytes = std::fs::read(&target).map_err(|error| error.to_string())?;
    let mime = crate::persistence::image_type(target.extension().and_then(|s| s.to_str()).unwrap_or("")).unwrap_or("application/octet-stream");
    Ok(format!("data:{mime};base64,{}", crate::persistence::encode_base64(&bytes)))
}
#[tauri::command]
pub fn pick_images(window: tauri::WebviewWindow) -> Option<Vec<String>> {
    use windows::Win32::UI::Controls::Dialogs::OFN_ALLOWMULTISELECT;
    let owner = window.hwnd().ok().map(|handle| windows::Win32::Foundation::HWND(handle.0 as _));
    let filter = wide(&crate::i18n::text(&["图片", "*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp;*.svg", "所有文件", "*.*", ""].join(&char::from(0).to_string())));
    let title = wide(&crate::i18n::text("插入图片（引用原文件）")); let mut name = vec![0u16; 32768];
    let mut options = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32, hwndOwner: owner.unwrap_or_default(),
        lpstrFilter: PCWSTR(filter.as_ptr()), nFilterIndex: 1,
        lpstrFile: windows::core::PWSTR(name.as_mut_ptr()), nMaxFile: name.len() as u32, lpstrTitle: PCWSTR(title.as_ptr()),
        Flags: OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST | OFN_ALLOWMULTISELECT,
        ..Default::default()
    };
    if !unsafe { GetOpenFileNameW(&mut options) }.as_bool() { return None; }
    let parts: Vec<String> = name.split(|value| *value == 0).take_while(|part| !part.is_empty()).map(String::from_utf16_lossy).collect();
    if parts.len() <= 1 { return Some(parts); }
    let directory = PathBuf::from(&parts[0]);
    Some(parts[1..].iter().map(|file| directory.join(file).to_string_lossy().into_owned()).collect())
}

#[tauri::command]
pub fn clipboard_image_paths() -> Result<Vec<String>, String> {
    use windows::Win32::System::DataExchange::{OpenClipboard, CloseClipboard, GetClipboardData};
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
    unsafe {
        if OpenClipboard(None).is_err() { return Ok(Vec::new()); }
        let result = (|| {
            let Ok(handle) = GetClipboardData(15) else { return Ok(Vec::new()); };
            let drop = HDROP(handle.0); let count = DragQueryFileW(drop, u32::MAX, None);
            let mut paths = Vec::new();
            for index in 0..count {
                let mut name = vec![0u16; DragQueryFileW(drop, index, None) as usize + 1];
                let length = DragQueryFileW(drop, index, Some(&mut name)) as usize;
                let path = String::from_utf16_lossy(&name[..length]);
                if crate::persistence::image_type(Path::new(&path).extension().and_then(|s| s.to_str()).unwrap_or("")).is_some() { paths.push(path); }
            }
            Ok(paths)
        })();
        let _ = CloseClipboard(); result
    }
}
// E-1：系统文件选择器；取消返回 null，不改变任何文档状态。
#[tauri::command]
pub fn pick_file(window: tauri::WebviewWindow, save: bool, suggested: Option<String>, kind: Option<String>) -> Option<String> {
    let owner = window.hwnd().ok().map(|handle| windows::Win32::Foundation::HWND(handle.0 as _));
    let extension = if save { match kind.as_deref() { Some("code") | Some("text") => "text", _ => "md" } } else { "any" };
    dialog(1, if save { "保存文件" } else { "打开文件" }, suggested.as_deref(), save, extension, owner)
}
#[tauri::command]
pub fn pick_export(window: tauri::WebviewWindow, format: String, suggested: Option<String>) -> Result<Option<String>, String> {
    let title = match format.as_str() {
        "html" => "导出 HTML",
        "docx" => "导出 Word 文档",
        "md" => "导入 Word：保存为新的 Markdown",
        "pdf" => "导出 PDF",
        // 0.2.5：可分享副本保存为 zip。
        "zip" => "导出可分享副本（Zip）",
        // 0.3.4：只读 XLSX 查看器的有限内存编辑只能另存轻量副本，不覆盖原文件。
        "xlsx" => "另存 XLSX 轻量副本",
        _ => return Err("导出格式无效".into()),
    };
    let owner = window.hwnd().ok().map(|handle| windows::Win32::Foundation::HWND(handle.0 as _));
    Ok(dialog(1, title, suggested.as_deref(), true, &format, owner))
}
#[tauri::command]
pub fn write_export(path: String, html: String) -> Result<u64, String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() || !matches!(target.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(), Some("html" | "htm")) { return Err("需要绝对 .html 或 .htm 路径".into()); }
    crate::persistence::atomic_write(&target, html.as_bytes())?;
    Ok(html.len() as u64)
}
// 0.2.5：可分享副本由前端按字节生成 zip，这里只做 base64 解码、路径/大小校验与原子落盘。
fn decode_base64(text: &str) -> Result<Vec<u8>, String> {
    let mut output = Vec::with_capacity(text.len() / 4 * 3);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in text.bytes() {
        let value = match byte {
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            b'A'..=b'Z' => u32::from(byte - b'A'),
            b'a'..=b'z' => u32::from(byte - b'a') + 26,
            b'0'..=b'9' => u32::from(byte - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("导出数据不是合法 base64".into()),
        };
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((buffer >> bits) as u8);
        }
    }
    if output.is_empty() { return Err("导出数据为空".into()); }
    Ok(output)
}
#[tauri::command]
pub fn write_export_binary(path: String, base64: String) -> Result<u64, String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() { return Err("需要绝对 .zip 输出路径".into()); }
    if !matches!(target.extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(), Some("zip")) { return Err("需要绝对 .zip 输出路径".into()); }
    if base64.is_empty() { return Err("导出数据为空".into()); }
    let bytes = decode_base64(&base64)?;
    // 单张图片上限 32 MB，文档图片数量有限；512 MB 足以覆盖正常副本并阻止异常写入。
    if bytes.len() > 512 * 1024 * 1024 { return Err("可分享副本超过 512 MB，未写入".into()); }
    if !bytes.starts_with(b"PK\x03\x04") { return Err("导出数据不是 ZIP 文件".into()); }
    crate::persistence::atomic_write(&target, &bytes)?;
    let written = std::fs::metadata(&target).map_err(|error| error.to_string())?;
    if written.len() != bytes.len() as u64 { return Err("可分享副本写入校验失败".into()); }
    Ok(written.len())
}
// 0.3.4：XLSX 查看器“另存副本”。只接受 .xlsx 目标、拒绝覆盖原文件，原子落盘后回读逐字节校验。
fn canonical_for_guard(path: &Path) -> Option<String> {
    let resolved = if path.exists() {
        std::fs::canonicalize(path).ok()?
    } else {
        let parent = std::fs::canonicalize(path.parent()?).ok()?;
        parent.join(path.file_name()?.to_string_lossy().to_lowercase())
    };
    let text = resolved.to_string_lossy().replace('/', "\\");
    Some(text.strip_prefix("\\\\?\\").unwrap_or(&text).to_lowercase())
}
#[tauri::command]
pub fn save_xlsx_copy(path: String, base64: String, original: String) -> Result<u64, String> {
    let target = PathBuf::from(&path);
    let source = PathBuf::from(&original);
    let is_xlsx = target.extension().and_then(|value| value.to_str()).map(|value| value.eq_ignore_ascii_case("xlsx")).unwrap_or(false);
    if !target.is_absolute() || !is_xlsx { return Err("需要绝对的 .xlsx 副本路径".into()); }
    if !source.is_absolute() || original.trim().is_empty() { return Err("原 XLSX 文件路径无效".into()); }
    if let (Some(a), Some(b)) = (canonical_for_guard(&target), canonical_for_guard(&source)) {
        if a == b { return Err("不能覆盖原 XLSX 文件，请为副本换一个文件名。".into()); }
    }
    if base64.is_empty() { return Err("导出数据为空".into()); }
    let bytes = decode_base64(&base64)?;
    if bytes.len() > 256 * 1024 * 1024 { return Err("XLSX 副本超过 256 MB，未写入".into()); }
    if !bytes.starts_with(b"PK\x03\x04") { return Err("导出数据不是 XLSX 工作簿".into()); }
    crate::persistence::atomic_write(&target, &bytes)?;
    // 写盘后回读并与生成的字节比对，避免只按声明长度判断导致静默损坏。
    let written = std::fs::read(&target).map_err(|error| error.to_string())?;
    if written != bytes { return Err("XLSX 副本写入后回读校验失败，请检查磁盘空间后重试".into()); }
    Ok(written.len() as u64)
}
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !["https://", "http://", "mailto:"].iter().any(|prefix| lower.starts_with(prefix)) || url.chars().any(char::is_control) { return Err("外链协议无效".into()); }
    let verb = wide("open");
    let url = wide(&url);
    let result = unsafe { windows::Win32::UI::Shell::ShellExecuteW(None, PCWSTR(verb.as_ptr()), PCWSTR(url.as_ptr()), None, None, windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL) };
    if result.0 as usize <= 32 { return Err("系统浏览器未能打开链接".into()); }
    Ok(())
}
fn valid_filename(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    !name.is_empty() && name != "." && name != ".." && !name.ends_with(['.', ' '])
        && !name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !["CON", "PRN", "AUX", "NUL"].contains(&base.as_str())
        && !(base.len() == 4 && (base.starts_with("COM") || base.starts_with("LPT")) && matches!(base.as_bytes()[3], b'1'..=b'9'))
}
// 同目录改名，不替换已有文件；磁盘变化时保留两边内容。
#[tauri::command]
pub fn rename_document(path: String, name: String, expected_fingerprint: String) -> Result<TextFile, String> {
    if !valid_filename(&name) { return Err("文件名包含 Windows 不支持的字符或保留名称".into()); }
    let old = PathBuf::from(&path);
    if !old.is_absolute() { return Err("需要绝对文件路径".into()); }
    let mut result = read_text_file(path.clone())?;
    if result.fingerprint != expected_fingerprint { return Err("磁盘内容已变化，请重新加载或另存为后再重命名".into()); }
    let new = old.parent().ok_or("文件目录无效")?.join(&name);
    if old != new {
        let from = wide(&path); let to = wide(&new.to_string_lossy());
        unsafe { windows::Win32::Storage::FileSystem::MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), windows::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH) }.map_err(|error| format!("重命名失败（目标可能已存在）：{error}"))?;
    }
    result.path = new.to_string_lossy().into_owned();
    Ok(result)
}
#[tauri::command]
pub fn reveal_document(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.is_absolute() || !target.is_file() { return Err("文件不存在或路径无效".into()); }
    use std::os::windows::process::CommandExt;
    // 分开传递开关与文件名，由 Windows 参数编码处理中文、空格及引号。
    std::process::Command::new("explorer.exe").arg("/select,").arg(path.replace('/', "\\")).creation_flags(0x08000000).spawn().map_err(|error| error.to_string())?;
    Ok(())
}
// 设置窗口只复用配置读写，不放宽文档恢复和图片资源的权限。
fn settings_root(app: &tauri::AppHandle, window: &tauri::WebviewWindow) -> Result<PathBuf, String> {
    use tauri::Manager;
    if ["settings", "help", "shortcuts", "update"].contains(&window.label()) { return crate::persistence::app_root(app, &app.get_webview_window("main").ok_or("主窗口不存在")?); }
    crate::persistence::app_root(app, window)
}
#[tauri::command]
pub fn pick_word(window: tauri::WebviewWindow, kind: String) -> Result<Option<String>, String> {
    let (extension, title) = match kind.as_str() { "pandoc" => ("exe", "选择 pandoc.exe"), "reference" => ("docx", "选择 Word 参考样式"), "import" => ("docx", "导入 Word 文档"), _ => return Err("选择类型无效".into()) };
    let owner = window.hwnd().ok().map(|h| windows::Win32::Foundation::HWND(h.0 as _));
    Ok(dialog(1, title, None, false, extension, owner))
}
// I-4/I-7：配置持久化（主题 + 默认启动模式）。
// v0.2.7：读配置时修正手改/旧版本留下的非法值，避免一个坏字段阻塞之后所有设置写入。
fn normalized(mut settings: Settings) -> Settings {
    settings.recent.truncate(RECENT_LIMIT);
    if !valid_paper_zoom(settings.paper_zoom) { settings.paper_zoom = default_paper_zoom(); }
    // v0.3.2：手改或旧版本留下的非法 AI 设置按默认值修正，避免阻塞后续保存。
    if !["read-only", "workspace-write", "danger-full-access"].contains(&settings.ai_permission_mode.as_str()) { settings.ai_permission_mode = default_ai_permission_mode(); }
    if !["ask", "auto"].contains(&settings.ai_approval.as_str()) { settings.ai_approval = default_ai_approval(); }
    if !["workspace", "always", "never"].contains(&settings.ai_confirm_danger.as_str()) { settings.ai_confirm_danger = default_ai_confirm_danger(); }
    if !(360.0..=640.0).contains(&settings.ai_panel_width) { settings.ai_panel_width = default_ai_panel_width(); }
    settings
}
#[tauri::command]
pub fn read_settings(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<Settings, String> {
    let path = settings_root(&app, &window)?.join("settings.json");
    if !path.exists() { crate::i18n::set_language("zh-CN"); return Ok(Settings::default()); }
    let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
    match serde_json::from_slice::<Settings>(&bytes) {
        Ok(settings) => { let settings = normalized(settings); crate::i18n::set_language(&settings.language); Ok(settings) },
        // 兼容 M1–M5 的纯字符串主题记录。
        Err(_) => serde_json::from_slice::<String>(&bytes).map(|theme| Settings { theme, ..Settings::default() }).map_err(|error| error.to_string()),
    }
}
#[tauri::command]
pub fn write_settings(app: tauri::AppHandle, window: tauri::WebviewWindow, state: tauri::State<crate::persistence::Storage>, settings: Settings, patch: Option<serde_json::Value>) -> Result<(), String> {
    use tauri::Emitter;
    let _serial = state.0.lock().map_err(|error| error.to_string())?;
    // 两个窗口都只合并本次修改字段，避免旧设置快照覆盖主窗口的阅读位置。
    let settings = if let Some(patch) = patch {
        let mut latest = serde_json::to_value(read_settings(app.clone(), window.clone())?).map_err(|e| e.to_string())?;
        let object = latest.as_object_mut().ok_or("配置对象无效")?;
        for (key, value) in patch.as_object().ok_or("配置补丁无效")? { object.insert(key.clone(), value.clone()); }
        serde_json::from_value::<Settings>(latest).map_err(|e| e.to_string())?
    } else { settings };
    if !["system", "on", "off"].contains(&settings.motion.as_str()) { return Err("无效的界面动画设置".into()); }
    if !(60..=100).contains(&settings.render_width) { return Err("渲染页宽需在 60%–100% 之间".into()); }
    if settings.pandoc_path.len() > 4096 || settings.word_reference.len() > 4096 { return Err("工具路径过长".into()); }
    if !["system", "light", "dark"].contains(&settings.theme.as_str()) { return Err("主题配置无效".into()); }
    if !["light", "dark"].contains(&settings.code_theme.as_str()) { return Err("代码块主题配置无效".into()); }
    if !["edit", "read"].contains(&settings.default_mode.as_str()) { return Err("默认启动模式无效".into()); }
    if !["continuous", "paged"].contains(&settings.paper_layout.as_str()) { return Err("A4 排版方式无效".into()); }
    if !valid_paper_zoom(settings.paper_zoom) { return Err("A4 缩放比例需在 25%–250% 之间".into()); }
    if !["zh-CN", "en"].contains(&settings.language.as_str()) { return Err("Invalid interface language".into()); }
    if !["left", "center", "right", "justify"].contains(&settings.reading_align.as_str()) { return Err("Invalid reading alignment".into()); }
    if !["left", "center", "right", "justify"].contains(&settings.paper_align.as_str()) { return Err("A4 正文对齐方式无效".into()); }
    if !["fit", "natural"].contains(&settings.image_layout.as_str()) { return Err("图片显示方式无效".into()); }
    if !(180.0..=420.0).contains(&settings.sidebar_width) { return Err("侧栏宽度需在 180–420 px 之间".into()); }
    if !(20.0..=80.0).contains(&settings.file_list_ratio) { return Err("文件列表区域比例需在 20%–80% 之间".into()); }
    if !(20.0..=80.0).contains(&settings.split) { return Err("分栏比例需在 20%–80% 之间".into()); }
    let valid_size = match settings.font_unit.as_str() { "px" => (8.0..=32.0).contains(&settings.font_size), "em" => (0.5..=2.0).contains(&settings.font_size), _ => false };
    if !valid_size { return Err("正文字号或单位无效".into()); }
    if !(1.0..=3.0).contains(&settings.line_height) { return Err("行距需在 1.0–3.0 之间".into()); }
    if settings.backup_count > 20 { return Err("备份份数不能超过 20".into()); }
    if settings.recent.len() > RECENT_LIMIT { return Err("最近打开最多 5 条".into()); }
    if settings.recent_folders.len() > RECENT_LIMIT { return Err("最近打开文件夹最多 5 条".into()); }
    if let Some(session) = &settings.last_session {
        if !["files", "outline"].contains(&session.sidebar_tab.as_str()) { return Err("上次侧栏状态无效".into()); }
    }
    // v0.3.2：AI 设置只接受已知枚举与范围；路径长度受限，避免坏配置阻塞设置写入。
    if !["read-only", "workspace-write", "danger-full-access"].contains(&settings.ai_permission_mode.as_str()) { return Err("AI 默认权限无效".into()); }
    if !["ask", "auto"].contains(&settings.ai_approval.as_str()) { return Err("AI 审批策略无效".into()); }
    if !["workspace", "always", "never"].contains(&settings.ai_confirm_danger.as_str()) { return Err("AI 危险动作确认策略无效".into()); }
    if !(360.0..=640.0).contains(&settings.ai_panel_width) { return Err("AI 面板宽度需在 360–640 px 之间".into()); }
    if settings.ai_dsh_path.len() > 4096 || settings.ai_dsh_home.len() > 4096 || settings.ai_template_dir.len() > 4096 {
        return Err("AI 路径过长".into());
    }
    crate::persistence::atomic_write(&settings_root(&app, &window)?.join("settings.json"), &serde_json::to_vec(&settings).map_err(|error| error.to_string())?)?;
    crate::i18n::set_language(&settings.language);
    for label in ["main", "settings", "help", "shortcuts"] { if label != window.label() { let _ = app.emit_to(label, "settings-changed", ()); } }
    Ok(())
}

/// AI 回答中的“文件:行”引用在打开前确认目标确为已存在文件，避免把说明文字误判为可打开链接。
#[tauri::command]
pub fn path_is_file(path: String) -> bool {
    let candidate = std::path::Path::new(&path);
    candidate.is_absolute() && candidate.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_bridge_and_legacy_keys() {
        let defaults = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(defaults["backup_count"], 0);
        assert_eq!(defaults["default_mode"], "edit");
        assert_eq!(defaults["show_source"], true);
        assert!(defaults.get("backupCount").is_none());
        for json in [
            r#"{"default_mode":"read","backup_count":4,"font_body":"中文字体","font_mono":"Consolas","font_size":18,"line_height":2.0}"#,
            r#"{"defaultMode":"read","backupCount":4,"fontBody":"中文字体","fontMono":"Consolas","fontSize":18,"lineHeight":2.0}"#,
        ] {
            let settings: Settings = serde_json::from_str(json).unwrap();
            let output = serde_json::to_value(settings).unwrap();
            assert_eq!(output["default_mode"], "read");
            assert_eq!(output["show_source"], true);
            assert_eq!(output["backup_count"], 4);
            assert_eq!(output["font_body"], "中文字体");
            assert_eq!(output["font_size"], 18.0);
            assert_eq!(output["line_height"], 2.0);
        }
    }
    #[test]
    fn tex_settings_defaults_and_legacy_compatibility() {
        let defaults = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(defaults["tex_output_dir"], "");
        assert_eq!(defaults["tex_engine"], "auto");
        assert_eq!(defaults["tex_shell_escape"], false);
        // 旧配置没有 tex_* 字段时按默认值读取，其余字段不受影响。
        let legacy: Settings = serde_json::from_str(r#"{"theme":"dark","pandoc_path":"D:\\Pandoc\\pandoc.exe"}"#).unwrap();
        assert!(legacy.tex_output_dir.is_empty());
        assert_eq!(legacy.tex_engine, "auto");
        assert!(!legacy.tex_shell_escape);
        assert_eq!(legacy.theme, "dark");
        // 自定义值可正常序列化往返。
        let custom: Settings = serde_json::from_str(r#"{"tex_output_dir":"D:\\tex-out","tex_engine":"xelatex","tex_shell_escape":true}"#).unwrap();
        let saved = serde_json::to_value(&custom).unwrap();
        assert_eq!(saved["tex_output_dir"], "D:\\tex-out");
        assert_eq!(saved["tex_engine"], "xelatex");
        assert_eq!(saved["tex_shell_escape"], true);
    }
    #[test]
    fn source_visibility_settings_roundtrip() {
        for json in [r#"{"show_source":false}"#, r#"{"showSource":false}"#] {
            let settings: Settings = serde_json::from_str(json).unwrap();
            assert!(!settings.show_source);
            let saved = serde_json::to_string(&settings).unwrap();
            assert!(!serde_json::from_str::<Settings>(&saved).unwrap().show_source);
        }
    }
    #[test]
    fn paper_zoom_default_range_and_roundtrip() {
        let defaults = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(defaults["paper_zoom"], 1.0);
        // 旧配置没有 paper_zoom 字段时回落 100%，读取旧配置不失败、不丢其它字段。
        let legacy: Settings = serde_json::from_str(r#"{"theme":"dark","paper_enabled":true}"#).unwrap();
        assert_eq!(legacy.paper_zoom, 1.0);
        assert!(legacy.paper_enabled);
        assert_eq!(legacy.theme, "dark");
        for zoom in [0.25, 0.5, 1.0, 1.6, 2.5] {
            let settings: Settings = serde_json::from_str(&format!(r#"{{"paper_zoom":{zoom}}}"#)).unwrap();
            assert!(valid_paper_zoom(settings.paper_zoom));
            let saved = serde_json::to_value(&settings).unwrap();
            assert_eq!(saved["paper_zoom"], zoom);
            assert_eq!(serde_json::from_value::<Settings>(saved).unwrap().paper_zoom, zoom);
        }
        // 超出 25%–250%（含 NaN/∞）一律判无效，由 write_settings 拒绝写盘。
        for zoom in [0.0, 0.24, 2.5001, 2.51, 5.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(!valid_paper_zoom(zoom), "{zoom}");
        }
    }
    #[test]
    fn paper_zoom_invalid_config_is_normalized_on_read() {
        let fixed = normalized(serde_json::from_str(r#"{"paper_zoom":5.0,"recent":["a","b","c","d","e","f"]}"#).unwrap());
        assert_eq!(fixed.paper_zoom, 1.0);
        assert_eq!(fixed.recent.len(), RECENT_LIMIT);
        assert_eq!(normalized(serde_json::from_str(r#"{"paper_zoom":1.75}"#).unwrap()).paper_zoom, 1.75);
    }
    #[test]
    fn filename_validation() {
        for name in ["", ".", "..", "a/b.md", "a\\b.md", "a:.md", "CON.md", "LPT1.txt", "NUL", "x.", "x "] { assert!(!valid_filename(name), "{name}"); }
        for name in ["中文 文件.md", "a.md", "CONtext.md", "COM10.md"] { assert!(valid_filename(name), "{name}"); }
    }
    #[test]
    fn encoding_detection_and_roundtrip() {
        let (text, encoding, bom) = decode("中文".as_bytes()).unwrap();
        assert_eq!((text.as_str(), encoding.as_str(), bom), ("中文", "utf-8", false));
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice("中文".as_bytes());
        let (text, encoding, bom) = decode(&with_bom).unwrap();
        assert!(bom && encoding == "utf-8" && text.starts_with('\u{feff}'));
        assert_eq!(encode(&text, "utf-8", bom).unwrap(), with_bom);
        let gbk = gbk_encode("中文").unwrap();
        assert_eq!(gbk, vec![0xD6, 0xD0, 0xCE, 0xC4]);
        let (text, encoding, bom) = decode(&gbk).unwrap();
        assert_eq!((text.as_str(), encoding.as_str(), bom), ("中文", "gbk", false));
        assert!(gbk_encode("😀").is_err());
        for encoding in ["utf-16le", "utf-16be"] {
            let original = "\u{feff}中文 😀\r\n";
            let bytes = encode(original, encoding, true).unwrap();
            let (text, detected, bom) = decode(&bytes).unwrap();
            assert_eq!((text.as_str(), detected.as_str(), bom), (original, encoding, true));
            assert_eq!(encode(&text, &detected, bom).unwrap(), bytes);
            let mut truncated = bytes.clone(); truncated.pop(); assert!(decode(&truncated).is_err());
        }
        assert_eq!(newline_of("a\r\nb"), "\r\n");
        assert_eq!(newline_of("a\nb"), "\n");
        assert_eq!(newline_of("abc"), "\n");
        assert_eq!(fingerprint_bytes(b"abc"), fingerprint_bytes(b"abc"));
        assert_ne!(fingerprint_bytes(b"abc"), fingerprint_bytes(b"abd"));
    }
}
