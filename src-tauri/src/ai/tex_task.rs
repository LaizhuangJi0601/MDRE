// v0.3.2：期刊模板 TeX 工程准备。MarkFlow AW 负责可复现的机械步骤：
// 复制模板支撑文件与图片、用本机 Pandoc 生成正文初稿；内容整合与修复交给 dsh Agent。
use std::path::{Path, PathBuf};
use serde::Serialize;

const SUPPORT_EXTENSIONS: &[&str] = &[
    "tex", "cls", "sty", "bib", "bst", "bbx", "cbx", "cfg", "def", "clo", "fd",
    "png", "jpg", "jpeg", "eps", "svg", "pdf", "ttf", "otf", "md", "txt",
];
const MAX_TEMPLATE_FILE: u64 = 64 * 1024 * 1024;
const MAX_COPIED_IMAGES: usize = 400;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexPrepared {
    pub body_tex: Option<String>,
    pub output_dir: String,
    pub entry_path: String,
    pub pandoc: bool,
    pub copied: usize,
    pub warnings: Vec<String>,
}

fn absolute_directory(path: &str, label: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(path.trim());
    if !target.is_absolute() { return Err(format!("{label}必须是绝对路径")); }
    if !target.is_dir() { return Err(format!("{label}不存在")); }
    Ok(target)
}

fn relative_safe(relative: &str) -> Option<PathBuf> {
    let path = Path::new(relative);
    if path.is_absolute() { return None; }
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::Normal(part) => result.push(part),
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    if result.as_os_str().is_empty() { None } else { Some(result) }
}

fn is_support_file(path: &Path) -> bool {
    path.extension().and_then(|value| value.to_str()).map(|value| value.to_ascii_lowercase()).is_some_and(|extension| SUPPORT_EXTENSIONS.contains(&extension.as_str()))
}

// 递归复制模板文件；保留相对目录结构，跳过超限文件并记录警告。
fn copy_template(source: &Path, destination: &Path, warnings: &mut Vec<String>) -> Result<usize, String> {
    let mut copied = 0usize;
    let mut stack = vec![source.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let entries = std::fs::read_dir(&directory).map_err(|error| format!("读取模板目录失败：{error}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let relative = path.strip_prefix(source).map_err(|_| "模板相对路径无效".to_string())?;
            if relative.components().any(|component| matches!(component, std::path::Component::ParentDir)) { continue; }
            let metadata = match entry.metadata() { Ok(metadata) => metadata, Err(_) => continue };
            if metadata.is_dir() { stack.push(path); continue; }
            if !metadata.is_file() || !is_support_file(&path) { continue; }
            if metadata.len() > MAX_TEMPLATE_FILE { warnings.push(format!("跳过过大的模板文件：{}", relative.display())); continue; }
            let target = destination.join(relative);
            if let Some(parent) = target.parent() { std::fs::create_dir_all(parent).map_err(|error| format!("创建输出目录失败：{error}"))?; }
            std::fs::copy(&path, &target).map_err(|error| format!("复制模板文件失败：{error}"))?;
            copied += 1;
        }
    }
    Ok(copied)
}

// 从 Markdown 中提取图片引用并复制到输出目录，保持相对路径可用；网络与 data URI 跳过。
fn copy_markdown_images(document: &Path, destination: &Path, warnings: &mut Vec<String>) -> usize {
    let text = match std::fs::read_to_string(document) { Ok(text) => text, Err(_) => return 0 };
    let parent = match document.parent() { Some(parent) => parent, None => return 0 };
    let mut copied = 0usize;
    let mut seen = std::collections::BTreeSet::new();
    let mut candidates: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    while let Some(offset) = text[cursor..].find("](") {
        let start = cursor + offset + 2;
        let Some(close) = text[start..].find(')') else { break; };
        candidates.push(text[start..start + close].trim().to_string());
        cursor = start + close + 1;
    }
    for candidate in candidates {
        if copied >= MAX_COPIED_IMAGES { warnings.push("图片超过 400 个，其余未复制".into()); break; }
        let raw = candidate.trim().trim_matches(|character| character == '<' || character == '>' || character == '"' || character == '\'');
        if raw.is_empty() || raw.starts_with("http://") || raw.starts_with("https://") || raw.starts_with("data:") { continue; }
        let Some(relative) = relative_safe(raw) else { continue };
        if !seen.insert(relative.clone()) { continue; }
        let source = parent.join(&relative);
        if !source.is_file() { continue; }
        let metadata = match std::fs::metadata(&source) { Ok(metadata) => metadata, Err(_) => continue };
        if metadata.len() > MAX_TEMPLATE_FILE { warnings.push(format!("跳过过大的图片：{raw}")); continue; }
        let target = destination.join(&relative);
        if let Some(directory) = target.parent() { let _ = std::fs::create_dir_all(directory); }
        if std::fs::copy(&source, &target).is_ok() { copied += 1; }
    }
    copied
}

fn resolve_entry(destination: &Path, template_entry: &str, warnings: &mut Vec<String>) -> PathBuf {
    if let Some(relative) = relative_safe(template_entry) {
        let candidate = destination.join(&relative);
        if candidate.is_file() { return candidate; }
    }
    // 模板入口缺失时按 main.tex → 唯一 tex → 最大 tex 兜底。
    let mut tex_files: Vec<PathBuf> = Vec::new();
    let mut stack = vec![destination.to_path_buf()];
    while let Some(directory) = stack.pop() {
        if let Ok(entries) = std::fs::read_dir(&directory) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() { stack.push(path); continue; }
                if path.extension().and_then(|value| value.to_str()).is_some_and(|value| value.eq_ignore_ascii_case("tex")) { tex_files.push(path); }
            }
        }
    }
    if let Some(main) = tex_files.iter().find(|path| path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.eq_ignore_ascii_case("main.tex"))) {
        return main.clone();
    }
    tex_files.sort_by_key(|path| std::fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0));
    if let Some(largest) = tex_files.pop() {
        if !tex_files.is_empty() { warnings.push("模板入口不唯一，已选择最大的 .tex 文件".into()); }
        return largest;
    }
    warnings.push("模板目录中没有 .tex 入口".into());
    destination.join("main.tex")
}

// 准备 TeX 工程：复制模板与图片、Pandoc 生成 body.tex，返回入口路径。
#[tauri::command]
pub fn ai_tex_prepare(
    document_path: Option<String>,
    template_name: String,
    template_dir: String,
    template_entry: String,
    output_dir: String,
    pandoc_path: Option<String>,
) -> Result<TexPrepared, String> {
    let template = absolute_directory(&template_dir, "模板目录")?;
    let destination = PathBuf::from(output_dir.trim());
    if !destination.is_absolute() { return Err("输出目录必须是绝对路径".into()); }
    if destination.exists() && !destination.is_dir() { return Err("输出目录已被同名文件占用".into()); }
    std::fs::create_dir_all(&destination).map_err(|error| format!("创建输出目录失败：{error}"))?;
    let mut warnings: Vec<String> = Vec::new();
    let copied = copy_template(&template, &destination, &mut warnings)?;
    let document = document_path.filter(|value| !value.trim().is_empty()).map(PathBuf::from);
    if let Some(document) = document.as_ref() {
        if !document.is_file() { return Err("当前 Markdown 文档不存在，请先保存".into()); }
        copy_markdown_images(document, &destination, &mut warnings);
    }
    let entry_path = resolve_entry(&destination, &template_entry, &mut warnings);
    let mut body_tex: Option<String> = None;
    let mut pandoc = false;
    if let Some(document) = document.as_ref() {
        let configured = pandoc_path.unwrap_or_default();
        match crate::word::detect(&configured) {
            Ok(tool) => {
                let output = destination.join("body.tex");
                let args = vec![
                    document.to_string_lossy().into_owned(),
                    "--from=markdown".into(), "--to=latex".into(), "--wrap=preserve".into(),
                    "-o".into(), output.to_string_lossy().into_owned(),
                ];
                match crate::word::run(Path::new(&tool.path), &args, document.parent(), 120) {
                    Ok(_) if output.is_file() => { pandoc = true; body_tex = Some(output.to_string_lossy().into_owned()); }
                    Ok(_) => warnings.push("Pandoc 未生成 body.tex".into()),
                    Err(error) => warnings.push(format!("Pandoc 转换失败：{error}")),
                }
            }
            Err(error) => warnings.push(format!("未检测到 Pandoc：{error}")),
        }
    }
    if template_name.trim().is_empty() { warnings.push("模板名称为空".into()); }
    let canonical_entry = if entry_path.is_file() { entry_path } else { destination.join(entry_path.file_name().unwrap_or_default()) };
    Ok(TexPrepared {
        body_tex,
        output_dir: destination.to_string_lossy().into_owned(),
        entry_path: canonical_entry.to_string_lossy().into_owned(),
        pandoc,
        copied,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("mdre-ai-tex-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn copies_template_and_detects_entry() {
        let root = temp("copy");
        let template = root.join("template");
        std::fs::create_dir_all(template.join("support")).unwrap();
        std::fs::write(template.join("main.tex"), "\\documentclass{article}").unwrap();
        std::fs::write(template.join("support/journal.cls"), "cls").unwrap();
        std::fs::write(template.join("skip.exe"), "x").unwrap();
        let document = root.join("paper.md");
        std::fs::write(&document, "![fig](images/fig.png)\n").unwrap();
        std::fs::create_dir_all(root.join("images")).unwrap();
        std::fs::write(root.join("images/fig.png"), b"png").unwrap();
        let output = root.join("out");
        let prepared = ai_tex_prepare(Some(document.to_string_lossy().into_owned()), "J".into(), template.to_string_lossy().into_owned(), "main.tex".into(), output.to_string_lossy().into_owned(), None).unwrap();
        assert!(Path::new(&prepared.entry_path).is_file());
        assert!(output.join("support/journal.cls").is_file());
        assert!(!output.join("skip.exe").exists());
        assert!(output.join("images/fig.png").is_file());
        assert!(prepared.copied >= 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn entry_falls_back_to_largest_tex() {
        let root = temp("entry");
        let template = root.join("template");
        std::fs::create_dir_all(&template).unwrap();
        std::fs::write(template.join("a.tex"), "a").unwrap();
        std::fs::write(template.join("b.tex"), "a longer body").unwrap();
        let output = root.join("out");
        let mut warnings = Vec::new();
        let _ = copy_template(&template, &output, &mut warnings).unwrap();
        let entry = resolve_entry(&output, "missing.tex", &mut warnings);
        assert_eq!(entry.file_name().unwrap(), "b.tex");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn relative_escape_is_rejected() {
        assert!(relative_safe("../evil").is_none());
        assert!(relative_safe("C:\\evil").is_none());
        assert!(relative_safe("a/b").is_some());
    }
}
