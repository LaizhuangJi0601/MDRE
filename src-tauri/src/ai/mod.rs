// v0.3.2：AI 接入：dsh 诊断、ACP v1 stdio 客户端、快照/回滚、会话记录与期刊模板。
// 本文件只声明子模块；各命令由 main.rs 的 invoke_handler 统一注册。
pub mod acp;
pub mod context;
pub mod dsh;
pub mod installer;
pub mod mcp;
pub mod session_store;
pub mod snapshot;
pub mod template;
pub mod tex_task;
pub mod home;

use std::path::PathBuf;

/// AI 产生的数据根目录。
/// 默认使用 `<MarkFlowAW.exe 同级>/MarkFlowAI/`，按用途分目录：
/// `dsh-home/`（MarkFlow 自己的 DSH_HOME：凭据、profile、会话、projection cache）、
/// `dsh-agents-home/`（MarkFlow 自己的 DSH_AGENTS_HOME：用户级 AGENTS.md 与 skills）、
/// `sessions/`（AI 面板聊天记录）、`snapshots/`、`docs/`、`temp/`。
/// EXE 目录不可写时回退应用数据目录；测试设置 `MDRE_DATA_DIR` 时写到该目录，避免污染发布目录。
pub fn ai_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let candidate = ai_root_from_exe();
    if let Some(candidate) = candidate {
        if writable_directory(&candidate) { return Ok(candidate); }
    }
    let fallback = app.path().app_data_dir().map_err(|error| format!("无法确定 AI 数据目录：{error}"))?.join("ai");
    if !writable_directory(&fallback) { return Err(format!("AI 数据目录不可写：{}", fallback.display())); }
    Ok(fallback)
}

/// 不依赖 AppHandle 的 AI 根目录（main 启动早期设置 WebView2 用户数据目录时使用）。
/// 测试设置 MDRE_DATA_DIR 时写到该目录，避免污染发布目录。
pub fn ai_root_from_exe() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("MDRE_DATA_DIR") {
        if !dir.is_empty() { return Some(PathBuf::from(dir).join("ai")); }
    }
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("MarkFlowAI")))
}

/// TeX 预览、编译日志与工作台临时目录统一放在 MarkFlowAI/temp，退出时清理。
pub fn ai_temp_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    ai_dir(app, "temp")
}

fn writable_directory(directory: &std::path::Path) -> bool {
    if std::fs::create_dir_all(directory).is_err() { return false; }
    let probe = directory.join(format!(".write-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"probe") {
        Ok(()) => { let _ = std::fs::remove_file(&probe); true }
        Err(_) => false,
    }
}

/// 在 AI 根目录下创建并返回子目录。
pub fn ai_dir(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let directory = ai_root(app)?.join(name);
    std::fs::create_dir_all(&directory).map_err(|error| format!("创建 AI 数据目录失败：{error}"))?;
    Ok(directory)
}

/// 应用使用日志：只记录操作/状态/错误，不记录凭据和完整回答正文。
pub fn log_line(app: &tauri::AppHandle, level: &str, message: &str) {
    let Ok(root) = ai_root(app) else { return; };
    let directory = root.join("logs");
    if fs_create_dir(&directory).is_err() { return; }
    let path = directory.join("app.log");
    if std::fs::metadata(&path).map(|meta| meta.len() > 2 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(&path, directory.join("app.log.1"));
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_millis()).unwrap_or(0);
    let line = format!("{{\"time\":{stamp},\"level\":\"{}\",\"message\":{}}}\n", level.replace('"', "'"), serde_json::to_string(message).unwrap_or_else(|_| "\"\"".into()));
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}
fn fs_create_dir(path: &std::path::Path) -> std::io::Result<()> { std::fs::create_dir_all(path) }

#[tauri::command(async)]
pub fn write_app_log(app: tauri::AppHandle, level: String, message: String) {
    log_line(&app, &level, &message);
}

/// AI 调用日志：MarkFlowAI/logs/ai-calls.jsonl，每次调用一行，不保存完整提示词/回答。
pub fn ai_call_log_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = ai_dir(app, "logs")?;
    Ok(directory.join("ai-calls.jsonl"))
}

#[tauri::command]
pub fn ai_call_log_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(ai_call_log_file(&app)?.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn ai_call_log_append(app: tauri::AppHandle, entry: String) -> Result<(), String> {
    let value: serde_json::Value = serde_json::from_str(&entry).map_err(|error| format!("AI 日志不是有效 JSON：{error}"))?;
    if !value.is_object() { return Err("AI 日志必须是 JSON 对象".into()); }
    let path = ai_call_log_file(&app)?;
    if std::fs::metadata(&path).map(|meta| meta.len() > 2 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(&path, path.with_extension("jsonl.1"));
    }
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)
        .map_err(|error| format!("无法写入 AI 调用日志：{error}"))?;
    let line = serde_json::to_string(&value).map_err(|error| error.to_string())?;
    file.write_all(line.as_bytes()).and_then(|_| file.write_all(b"\n")).map_err(|error| format!("无法写入 AI 调用日志：{error}"))
}

#[tauri::command]
pub fn ai_call_log_read(app: tauri::AppHandle, limit: Option<usize>) -> Result<String, String> {
    let path = ai_call_log_file(&app)?;
    if !path.is_file() { return Ok(String::new()); }
    let text = std::fs::read_to_string(&path).map_err(|error| format!("无法读取 AI 调用日志：{error}"))?;
    let take = limit.unwrap_or(100).clamp(1, 500);
    let lines: Vec<&str> = text.lines().rev().take(take).collect();
    Ok(lines.into_iter().rev().collect::<Vec<_>>().join("\n"))
}

#[tauri::command]
pub fn ai_call_log_clear(app: tauri::AppHandle) -> Result<(), String> {
    let path = ai_call_log_file(&app)?;
    if path.is_file() { std::fs::remove_file(&path).map_err(|error| format!("无法清理 AI 调用日志：{error}"))?; }
    Ok(())
}
