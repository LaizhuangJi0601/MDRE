// v0.3.2：AI 面板会话记录持久化。
// 每条会话保存为 <app_data_dir>/ai/sessions/<id>.json（前端序列化的 JSON 原样保存），
// 列表只从 JSON 中尽力解析标题/工作区/文档/消息数等摘要，字段缺失或 JSON 损坏都不报错，
// 避免一条坏记录让整个面板无法加载。写入先写同目录临时文件再原子替换，防止断电留下半截文件。
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::persistence::atomic_write;

// 会话数据上限 4 MB；超出直接拒绝，避免把大量工具输出写进配置目录。
const MAX_SESSION_BYTES: usize = 4 * 1024 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionSummary {
    pub id: String,
    pub title: String,
    pub workspace: String,
    pub document: String,
    pub updated_at: u64,
    pub message_count: u64,
}

fn validate_session_id(id: &str) -> Result<(), String> {
    let valid = !id.is_empty() && id.len() <= 128
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if valid { Ok(()) } else { Err("会话 ID 只能包含字母、数字、下划线和连字符（最多 128 个字符）".into()) }
}

// AI 数据统一放在 MarkFlowAI 根目录的 sessions 子目录（测试可用 MDRE_DATA_DIR 隔离）。
fn sessions_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::ai::ai_dir(app, "sessions")
}

fn modified_ms(metadata: &fs::Metadata) -> u64 {
    metadata.modified().ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn text_field(value: &serde_json::Value, keys: &[&str]) -> String {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(|field| field.as_str()))
        .unwrap_or_default()
        .to_string()
}

fn number_field(value: &serde_json::Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| {
        let field = value.get(*key)?;
        field.as_u64().or_else(|| field.as_f64().filter(|number| *number >= 0.0).map(|number| number as u64))
    })
}

// 摘要解析全部走“尽力而为”：字段缺失给空串/0，JSON 解析失败也给空摘要，绝不返回错误。
fn summarize(id: &str, data: &[u8], fallback_updated: u64) -> AiSessionSummary {
    let value = serde_json::from_slice::<serde_json::Value>(data).ok();
    let Some(value) = value else {
        return AiSessionSummary {
            id: id.to_string(), title: String::new(), workspace: String::new(), document: String::new(),
            updated_at: fallback_updated, message_count: 0,
        };
    };
    let message_count = number_field(&value, &["messageCount", "message_count"])
        .or_else(|| value.get("messages").and_then(|messages| messages.as_array()).map(|messages| messages.len() as u64))
        .unwrap_or(0);
    let updated_at = number_field(&value, &["updatedAt", "updated_at"]).filter(|value| *value > 0).unwrap_or(fallback_updated);
    AiSessionSummary {
        id: id.to_string(),
        title: text_field(&value, &["title", "name"]),
        workspace: text_field(&value, &["workspace", "workspacePath"]),
        document: text_field(&value, &["document", "documentPath"]),
        updated_at,
        message_count,
    }
}

// ---------- 可单测的核心逻辑（root 为会话存储根，便于临时目录测试） ----------

pub(crate) fn session_list(base: &Path) -> Result<Vec<AiSessionSummary>, String> {
    let mut summaries = Vec::new();
    let Ok(entries) = fs::read_dir(base) else { return Ok(summaries); };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|extension| extension.to_str()) != Some("json") { continue; }
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else { continue; };
        if validate_session_id(id).is_err() { continue; }
        let Ok(metadata) = fs::metadata(&path) else { continue; };
        let updated_at = modified_ms(&metadata);
        let Ok(data) = fs::read(&path) else { continue; };
        summaries.push(summarize(id, &data, updated_at));
    }
    summaries.sort_by(|left, right| right.updated_at.cmp(&left.updated_at).then_with(|| left.id.cmp(&right.id)));
    Ok(summaries)
}

pub(crate) fn session_save(base: &Path, id: &str, data: &str) -> Result<(), String> {
    validate_session_id(id)?;
    if data.len() > MAX_SESSION_BYTES { return Err("会话记录超过 4 MB，未保存".into()); }
    fs::create_dir_all(base).map_err(|error| format!("无法创建会话目录：{error}"))?;
    atomic_write(&base.join(format!("{id}.json")), data.as_bytes())
}

pub(crate) fn session_load(base: &Path, id: &str) -> Result<Option<String>, String> {
    validate_session_id(id)?;
    let path = base.join(format!("{id}.json"));
    if !path.is_file() { return Ok(None); }
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    if metadata.len() > MAX_SESSION_BYTES as u64 { return Err("会话记录超过 4 MB，无法读取".into()); }
    let bytes = fs::read(&path).map_err(|error| format!("读取会话记录失败：{error}"))?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

pub(crate) fn session_delete(base: &Path, id: &str) -> Result<(), String> {
    validate_session_id(id)?;
    let path = base.join(format!("{id}.json"));
    if path.exists() { fs::remove_file(&path).map_err(|error| format!("删除会话记录失败：{error}"))?; }
    Ok(())
}

// ---------- IPC 命令（由 main.rs 集成时注册） ----------

#[tauri::command]
pub fn ai_session_list(app: tauri::AppHandle) -> Result<Vec<AiSessionSummary>, String> {
    session_list(&sessions_root(&app)?)
}

#[tauri::command]
pub fn ai_session_save(app: tauri::AppHandle, id: String, data: String) -> Result<(), String> {
    session_save(&sessions_root(&app)?, &id, &data)
}

#[tauri::command]
pub fn ai_session_load(app: tauri::AppHandle, id: String) -> Result<Option<String>, String> {
    session_load(&sessions_root(&app)?, &id)
}

#[tauri::command]
pub fn ai_session_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    session_delete(&sessions_root(&app)?, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    // 单测只写项目 .tmp/rust-snapshot，避免污染用户数据目录或写 C 盘。
    struct Store(PathBuf);
    impl Drop for Store {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }
    fn store(tag: &str) -> Store {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/rust-snapshot")
            .join(format!("session-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("应能创建测试目录");
        Store(root)
    }

    #[test]
    fn save_load_list_delete_roundtrip() {
        let store = store("roundtrip");
        let base = store.0.join("sessions");
        assert!(session_list(&base).unwrap().is_empty());
        let data = serde_json::json!({
            "title": "论文润色",
            "workspace": "D:\\docs",
            "document": "D:\\docs\\main.tex",
            "messageCount": 3,
            "updatedAt": 1234,
            "messages": [],
        }).to_string();
        session_save(&base, "session-1", &data).unwrap();
        assert_eq!(session_load(&base, "session-1").unwrap().as_deref(), Some(data.as_str()));

        let list = session_list(&base).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "session-1");
        assert_eq!(list[0].title, "论文润色");
        assert_eq!(list[0].workspace, "D:\\docs");
        assert_eq!(list[0].document, "D:\\docs\\main.tex");
        assert_eq!(list[0].updated_at, 1234);
        assert_eq!(list[0].message_count, 3);

        session_delete(&base, "session-1").unwrap();
        assert_eq!(session_load(&base, "session-1").unwrap(), None);
        assert!(session_list(&base).unwrap().is_empty());
        // 原子写不留临时文件。
        assert!(fs::read_dir(&base).unwrap().all(|entry| !entry.unwrap().file_name().to_string_lossy().contains(".pending")));
    }

    #[test]
    fn summary_tolerates_missing_fields_and_broken_json() {
        let store = store("tolerant");
        let base = store.0.join("sessions");
        session_save(&base, "plain", "{\"messageCount\":2}").unwrap();
        session_save(&base, "broken", "not-json").unwrap();
        let list = session_list(&base).unwrap();
        assert_eq!(list.len(), 2);
        let plain = list.iter().find(|item| item.id == "plain").unwrap();
        assert_eq!(plain.title, "");
        assert_eq!(plain.workspace, "");
        assert_eq!(plain.document, "");
        assert_eq!(plain.message_count, 2);
        // 缺失 updatedAt 时回退为文件修改时间，保证列表可排序。
        assert!(plain.updated_at > 0);
        let broken = list.iter().find(|item| item.id == "broken").unwrap();
        assert_eq!(broken.message_count, 0);
        assert_eq!(broken.title, "");
        // 只有 messages 数组时用数组长度兜底。
        session_save(&base, "messages", "{\"messages\":[{},{}]}").unwrap();
        let list = session_list(&base).unwrap();
        let messages = list.iter().find(|item| item.id == "messages").unwrap();
        assert_eq!(messages.message_count, 2);
    }

    #[test]
    fn invalid_ids_and_oversized_data_are_rejected() {
        let store = store("reject");
        let base = store.0.join("sessions");
        for id in ["", ".", "..", "a/b", "a\\b", "会话", "a".repeat(129).as_str()] {
            assert!(session_save(&base, id, "{}").is_err(), "会话 ID 应被拒绝：{id}");
            assert!(session_load(&base, id).is_err());
            assert!(session_delete(&base, id).is_err());
        }
        let huge = "x".repeat(MAX_SESSION_BYTES + 1);
        assert!(session_save(&base, "huge", &huge).is_err());
        assert!(!base.join("huge.json").exists());
    }
}
