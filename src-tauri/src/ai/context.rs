// v0.3.2：AI 任务上下文文件与主窗口打开通道。
// 上下文写入工作区 .markflow/context/<taskId>.md，任务消息只引用路径，避免提示词膨胀。
use std::path::PathBuf;

const MAX_CONTEXT_BYTES: usize = 8 * 1024 * 1024;

fn safe_task_id(task_id: &str) -> Result<&str, String> {
    let valid = !task_id.is_empty() && task_id.len() <= 64 && task_id.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'));
    if valid { Ok(task_id) } else { Err("任务 ID 无效".into()) }
}

fn workspace_directory(workspace: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(workspace);
    if !root.is_absolute() { return Err("工作区必须是绝对路径".into()); }
    if !root.is_dir() { return Err("工作区目录不存在".into()); }
    Ok(root)
}

// 只在工作区内写 .markflow/context，其他位置一律拒绝。
#[tauri::command]
pub fn ai_context_prepare(workspace: String, task_id: String, content: String) -> Result<String, String> {
    let root = workspace_directory(&workspace)?;
    let id = safe_task_id(&task_id)?;
    if content.len() > MAX_CONTEXT_BYTES { return Err("任务上下文超过 8 MB，请缩小文档或选区".into()); }
    let directory = root.join(".markflow").join("context");
    std::fs::create_dir_all(&directory).map_err(|error| format!("创建上下文目录失败：{error}"))?;
    let target = directory.join(format!("{id}.md"));
    crate::persistence::atomic_write(&target, content.as_bytes())?;
    Ok(target.to_string_lossy().into_owned())
}

// 任务结束（接受/回滚/取消）后清理本次上下文；只删除 .markflow/context/*.md 与空目录。
#[tauri::command]
pub fn ai_context_cleanup(workspace: String) -> Result<(), String> {
    let root = workspace_directory(&workspace)?;
    let context = root.join(".markflow").join("context");
    if context.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&context) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() && path.extension().and_then(|value| value.to_str()).is_some_and(|value| value.eq_ignore_ascii_case("md")) {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let _ = std::fs::remove_dir(&context);
    }
    let markflow = root.join(".markflow");
    if markflow.is_dir() {
        // 只删除空目录，用户自建的 .markflow 内容保持原样。
        let _ = std::fs::remove_dir(&markflow);
    }
    Ok(())
}

// 期刊模板导入使用独立的 ZIP 文件选择器：默认过滤器必须能看到 .zip，而不是退回“全部文件”。
#[tauri::command]
pub fn ai_pick_zip(window: tauri::WebviewWindow) -> Option<String> {
    let owner = window.hwnd().ok().map(|handle| windows::Win32::Foundation::HWND(handle.0 as _));
    crate::files::dialog(1, "导入期刊模板 ZIP", None, false, "zip", owner)
}

// @ 文件引用：在工作区内按名称搜索文件与文件夹（排除依赖/缓存目录），最多返回 limit 项。
#[tauri::command]
pub fn ai_search_files(workspace: String, query: String, limit: Option<usize>) -> Result<Vec<SearchEntry>, String> {
    let root = workspace_directory(&workspace)?;
    let query = query.trim().to_lowercase();
    let limit = limit.unwrap_or(80).min(200);
    let mut results: Vec<SearchEntry> = Vec::new();
    let excluded = ["node_modules", "target", ".git", ".tmp", ".markflow", "dist", "out", "MarkFlowAI"];
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.clone(), 0)];
    while let Some((directory, depth)) = stack.pop() {
        if stack.len() + results.len() > 4000 { break; }
        let Ok(entries) = std::fs::read_dir(&directory) else { continue; };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') && name != ".markflow" { continue; }
            if excluded.contains(&name.as_str()) { continue; }
            let path = entry.path();
            let metadata = match entry.metadata() { Ok(metadata) => metadata, Err(_) => continue };
            if file_attributes_hidden(&metadata) { continue; }
            let relative = path.strip_prefix(&root).map(|value| value.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            let is_dir = metadata.is_dir();
            let matched = query.is_empty() || relative.to_lowercase().contains(&query) || name.to_lowercase().contains(&query);
            if matched {
                results.push(SearchEntry { path: path.to_string_lossy().into_owned(), relative, directory: is_dir });
                // 先收集再统一排序截断；DFS 中途凑满 limit 就返回会漏掉排序更靠前的匹配。
                if results.len() >= 4000 { break; }
            }
            if is_dir && depth < 12 { stack.push((path, depth + 1)); }
        }
    }
    results.sort_by(|a, b| a.relative.cmp(&b.relative));
    results.truncate(limit);
    Ok(results)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchEntry { pub path: String, pub relative: String, pub directory: bool }

fn file_attributes_hidden(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x2 != 0
    }
    #[cfg(not(windows))]
    { let _ = metadata; false }
}

// 应用帮助文档写入 AI 数据目录：AI 需要回答 MarkFlow 用法与语法问题时读取。
#[derive(serde::Deserialize)]
pub struct KnowledgeFile { pub name: String, pub content: String }

#[tauri::command]
pub fn ai_prepare_knowledge(app: tauri::AppHandle, files: Vec<KnowledgeFile>) -> Result<String, String> {
    let directory = crate::ai::ai_dir(&app, "docs")?;
    for file in files {
        let name = file.name.trim();
        let valid = !name.is_empty() && name.len() <= 80 && name.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.'));
        if !valid { continue; }
        if file.content.len() > 2 * 1024 * 1024 { continue; }
        crate::persistence::atomic_write(&directory.join(name), file.content.as_bytes())?;
    }
    Ok(directory.to_string_lossy().into_owned())
}

// 设置页的模板详情双击：把路径交回主窗口的现有查看器打开。
#[tauri::command]
pub fn ai_open_in_main(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri::Emitter;
    let target = PathBuf::from(&path);
    if !target.is_absolute() || !target.exists() { return Err("文件不存在或路径无效".into()); }
    if !target.is_file() { return Err("只能打开文件".into()); }
    app.emit_to("main", "ai-open-path", serde_json::json!({ "path": path })).map_err(|error| error.to_string())
}



#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("mdre-ai-context-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn prepare_and_cleanup_context_files() {
        let root = temp_root("prepare");
        let workspace = root.to_string_lossy().into_owned();
        let file = ai_context_prepare(workspace.clone(), "t123abc".into(), "# 上下文\n".into()).unwrap();
        assert!(file.ends_with("t123abc.md"));
        assert!(PathBuf::from(&file).is_file());
        assert!(ai_context_prepare(workspace.clone(), "../evil".into(), "x".into()).is_err());
        assert!(ai_context_prepare("relative".into(), "t1".into(), "x".into()).is_err());
        ai_context_cleanup(workspace.clone()).unwrap();
        assert!(!PathBuf::from(&file).exists());
        assert!(!root.join(".markflow").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn task_id_validation() {
        assert!(safe_task_id("t-abc_123").is_ok());
        for invalid in ["", "../x", "a/b", "a\\b", "a b", &"x".repeat(65)] { assert!(safe_task_id(invalid).is_err(), "{invalid:?}"); }
    }


    #[test]
    fn file_search_collects_then_sorts_before_limit_and_marks_folders() {
        let root = temp_root("search");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("z-last.txt"), "z").unwrap();
        std::fs::write(root.join("a-first.txt"), "a").unwrap();
        std::fs::write(root.join("docs").join("b-middle.txt"), "b").unwrap();
        let workspace = root.to_string_lossy().into_owned();
        let all = ai_search_files(workspace.clone(), "t".into(), Some(2)).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].relative, "a-first.txt", "应先全局排序再截断，而不是 DFS 凑满就返回：{:?}", all.iter().map(|e| &e.relative).collect::<Vec<_>>());
        assert_eq!(all[1].relative, "docs/b-middle.txt");
        let folders = ai_search_files(workspace.clone(), "docs".into(), None).unwrap();
        let folder = folders.iter().find(|entry| entry.relative == "docs").expect("应返回文件夹条目");
        assert!(folder.directory);
        let children = ai_search_files(workspace.clone(), "txt".into(), None).unwrap();
        assert!(children.iter().any(|entry| entry.relative == "docs/b-middle.txt"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
