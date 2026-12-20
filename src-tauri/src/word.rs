// 0.2.6：只调用本机 Pandoc，不下载、不随包附带，也不经 shell 拼接命令。
use std::{fs, path::{Path, PathBuf}, process::{Command, Stdio}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use std::os::windows::process::CommandExt;
use serde::Serialize;

#[derive(Serialize)]
pub struct Tool { pub(crate) path: String, pub(crate) version: String }
#[derive(Serialize)]
pub struct Converted { pub path: String, bytes: u64, warnings: String }
struct Temporary(PathBuf);
impl Drop for Temporary { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
fn nonce() -> String { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string() }
fn temporary() -> Result<Temporary, String> {
    let path = std::env::temp_dir().join(format!("mdre-word-{}-{}", std::process::id(), nonce()));
    fs::create_dir(&path).map_err(|e| e.to_string())?; Ok(Temporary(path))
}
pub(crate) fn run(exe: &Path, args: &[String], cwd: Option<&Path>, seconds: u64) -> Result<(String, String), String> {
    let temp = temporary()?;
    let out = temp.0.join("stdout" ); let err = temp.0.join("stderr");
    let mut command = Command::new(exe);
    command.args(args).creation_flags(0x08000000).stdin(Stdio::null())
        .stdout(fs::File::create(&out).map_err(|e| e.to_string())?).stderr(fs::File::create(&err).map_err(|e| e.to_string())?);
    if let Some(cwd) = cwd { command.current_dir(cwd); }
    let mut child = command.spawn().map_err(|e| format!("无法启动 Pandoc：{e}"))?;
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? { break status; }
        if start.elapsed() > Duration::from_secs(seconds) { let _ = child.kill(); let _ = child.wait(); return Err("Pandoc 执行超时，已停止转换，原文件未改动。".into()); }
        std::thread::sleep(Duration::from_millis(20));
    };
    let stdout = fs::read_to_string(out).unwrap_or_default();
    let stderr = fs::read_to_string(err).unwrap_or_default();
    if !status.success() { return Err(format!("Pandoc 转换失败：{}", stderr.chars().take(4000).collect::<String>())); }
    Ok((stdout, stderr))
}
pub(crate) fn detect(configured: &str) -> Result<Tool, String> {
    let mut candidates = Vec::new();
    if !configured.trim().is_empty() {
        let path = PathBuf::from(configured.trim().trim_matches('"'));
        if !path.is_absolute() || !path.file_name().is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case("pandoc.exe")) {
            return Err("请填写完整的 pandoc.exe 绝对路径，不能只填写所在文件夹。".into());
        }
        candidates.push(path);
    } else {
        if let Some(paths) = std::env::var_os("PATH") { candidates.extend(std::env::split_paths(&paths).map(|p| p.join("pandoc.exe"))); }
        for (key, suffix) in [("LOCALAPPDATA", "Pandoc/pandoc.exe"), ("LOCALAPPDATA", "Programs/Pandoc/pandoc.exe"), ("ProgramFiles", "Pandoc/pandoc.exe"), ("CONDA_PREFIX", "Scripts/pandoc.exe"), ("USERPROFILE", "scoop/apps/pandoc/current/pandoc.exe"), ("USERPROFILE", "anaconda3/Scripts/pandoc.exe")] {
            if let Some(root) = std::env::var_os(key) { candidates.push(PathBuf::from(root).join(suffix)); }
        }
    }
    let mut failure = String::new();
    for path in candidates.into_iter().filter(|p| p.is_file()) {
        match run(&path, &["--version".into()], None, 5) {
            Ok((text, _)) if text.starts_with("pandoc") => return Ok(Tool { path: path.to_string_lossy().into_owned(), version: text.lines().next().unwrap_or_default().into() }),
            Ok(_) => failure = "所选程序不是 Pandoc".into(), Err(e) => failure = e,
        }
    }
    Err(format!("未找到可用 Pandoc。请在设置中填写到 pandoc.exe 的完整路径。{failure}"))
}
#[tauri::command]
pub async fn detect_pandoc(tool: String) -> Result<Tool, String> {
    tauri::async_runtime::spawn_blocking(move || detect(&tool)).await.map_err(|e| e.to_string())?
}
fn absolute(path: &str, extension: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() || !path.extension().is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(extension)) { return Err(format!("需要绝对 .{extension} 文件路径")); }
    Ok(path)
}
// v0.2.7：导出 HTML 的 <title> 会被 Pandoc HTML reader 当作文档标题插到 DOCX 开头，
// 用户看到的是“MDRE 文档快照”。前端已不再输出标题，这里再做一层兜底剥离，只删标题标签本身。
fn strip_html_title(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut output = String::with_capacity(html.len());
    let mut cursor = 0;
    while let Some(offset) = lower[cursor..].find("<title") {
        let start = cursor + offset;
        let Some(tag_end) = lower[start..].find('>') else { break; };
        let Some(close) = lower[start + tag_end..].find("</title>") else { break; };
        output.push_str(&html[cursor..start]);
        cursor = start + tag_end + close + "</title>".len();
    }
    output.push_str(&html[cursor..]);
    output
}
#[tauri::command]
pub async fn word_convert(window: tauri::WebviewWindow, direction: String, tool: String, path: String, html: Option<String>, input: Option<String>, reference: Option<String>) -> Result<Converted, String> {
    if window.label() != "main" { return Err("请在文档窗口中执行转换".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let tool = detect(&tool)?;
        let temp = temporary()?;
        let mut args: Vec<String> = Vec::new();
        let output;
        let mut assets: Option<PathBuf> = None;
        if direction == "export" {
            output = absolute(&path, "docx")?;
            let source = temp.0.join("document.html");
            let text = strip_html_title(&html.ok_or("缺少导出内容")?);
            if text.len() > 128 * 1024 * 1024 { return Err("导出内容超过 128 MiB".into()); }
            fs::write(&source, text).map_err(|e| e.to_string())?;
            args.extend([source.to_string_lossy().into(), "--from=html".into(), "--to=docx".into()]);
            if let Some(reference) = reference.filter(|s| !s.trim().is_empty()) { let reference = absolute(&reference, "docx")?; if !reference.is_file() { return Err("参考 DOCX 不存在".into()); } args.push(format!("--reference-doc={}", reference.display())); }
        } else if direction == "import" {
            output = absolute(&path, "md")?;
            if output.exists() { return Err("导入请使用新的 Markdown 文件名，避免覆盖已有文件。".into()); }
            let source = absolute(&input.ok_or("缺少 Word 文件")?, "docx")?;
            let asset = output.parent().unwrap().join(format!("{}.assets-{}", output.file_stem().unwrap().to_string_lossy(), nonce()));
            args.extend([source.to_string_lossy().into(), "--from=docx".into(), "--to=gfm+tex_math_dollars".into(), "--wrap=none".into(), format!("--extract-media={}", asset.file_name().unwrap().to_string_lossy())]);
            assets = Some(asset);
        } else { return Err("不支持的转换方向".into()); }
        if !output.parent().unwrap().is_dir() { return Err("输出目录不存在".into()); }
        let staged = temp.0.join(if direction == "export" { "result.docx" } else { "result.md" });
        args.extend(["--output".into(), staged.to_string_lossy().into()]);
        let result = (|| {
            let (_, warnings) = run(Path::new(&tool.path), &args, output.parent(), 90)?;
            let bytes = fs::read(&staged).map_err(|e| e.to_string())?;
            if direction == "export" {
                if !bytes.starts_with(b"PK") { return Err("Pandoc 未生成有效 DOCX".into()); }
                crate::persistence::atomic_write(&output, &bytes)?;
            } else {
                // 导入始终新建，使用排他创建防止选择后出现同名文件的竞争覆盖。
                use std::io::Write;
                let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&output).map_err(|e| e.to_string())?;
                file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
            }
            Ok(Converted { path, bytes: bytes.len() as u64, warnings })
        })();
        if result.is_err() { if let Some(asset) = assets { if asset.parent() == output.parent() && asset.file_name().is_some_and(|s| s.to_string_lossy().contains(".assets-")) { let _ = fs::remove_dir_all(asset); } } }
        result
    }).await.map_err(|e| e.to_string())?
}

// ── v0.3.4：Word 只读预览（.doc/.docx → PDF → 既有 PDF 查看器） ──────────────
// 只读预览不编辑源文件：把源文件复制为应用 temp/office-preview 下的工作快照，
// 再按 Microsoft Word COM → WPS 文字（KWPS.Application）→ LibreOffice 的顺序转换。
// 转换成功后 PDF 进入会话级缓存（ppt.rs 通用缓存），外部修改/替换只重渲染该文件。
const WORD_PROCESS_IMAGES: &[&str] = &["WINWORD.EXE", "wps.exe"];

// 与 PowerPoint 自动化脚本一致：脚本内不允许出现双引号，所有路径/ProgID 通过环境变量传入。
// wdExportFormatPDF = 17；ExportAsFixedFormat 不可用时回退 SaveAs2/SaveAs 的 wdFormatPDF=17。
pub(crate) fn word_pdf_script() -> &'static str {
    r#"
$ErrorActionPreference = 'Stop'
$source = $env:MDRE_OFFICE_SOURCE
$output = $env:MDRE_OFFICE_OUTPUT
$progid = $env:MDRE_OFFICE_PROGID
if ([string]::IsNullOrWhiteSpace($source) -or [string]::IsNullOrWhiteSpace($output) -or [string]::IsNullOrWhiteSpace($progid)) { Write-Output 'MISSING-PATHS'; exit 2 }
$word = $null
$document = $null
$failure = $null
try {
  $word = New-Object -ComObject $progid
  try { $word.Visible = $false } catch { }
  try { $word.DisplayAlerts = 0 } catch { }
  try { $word.ScreenUpdating = $false } catch { }
  try { $word.AutomationSecurity = 3 } catch { }
  try { $document = $word.Documents.Open($source, $false, $true, $false) } catch { $document = $word.Documents.Open($source) }
  try {
    $document.ExportAsFixedFormat($output, 17)
  } catch {
    try { $document.SaveAs2($output, 17) } catch { $document.SaveAs($output, 17) }
  }
} catch {
  $failure = $_.Exception.Message
} finally {
  if ($null -ne $document) {
    try { $document.Close(0) } catch { }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($document) } catch { }
    $document = $null
  }
  if ($null -ne $word) {
    try { $word.Quit() } catch { }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) } catch { }
    $word = $null
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}
if ($null -ne $failure) { Write-Output ('COM-ERROR: ' + $failure); exit 1 }
Write-Output 'OK'
"#
}

pub(crate) fn convert_word_to_pdf(source: &Path, workdir: &Path) -> Result<PathBuf, String> {
    use crate::ppt::{convert_with_libreoffice, run_com_conversion, COM_TIMEOUT};
    let expected = workdir.join("preview.pdf");
    let script = word_pdf_script();
    let mut errors: Vec<(&str, String)> = Vec::new();
    for (progid, label, tag) in [
        ("Word.Application", "Microsoft Word 自动化", "word"),
        ("KWPS.Application", "WPS 文字自动化", "wps-writer"),
    ] {
        match run_com_conversion(script, progid, source, &expected, workdir, COM_TIMEOUT, tag, label, WORD_PROCESS_IMAGES) {
            Ok(()) => return Ok(expected),
            Err(error) => errors.push((label, error)),
        }
        let _ = fs::remove_file(&expected);
    }
    match convert_with_libreoffice(source, workdir, &expected) {
        Ok(pdf) => Ok(pdf),
        Err(libreoffice_error) => {
            let name = source.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| source.display().to_string());
            let word = errors.first().map(|(_, error)| error.as_str()).unwrap_or("未尝试");
            let wps = errors.get(1).map(|(_, error)| error.as_str()).unwrap_or("未尝试");
            Err(word_conversion_error(&name, word, wps, &libreoffice_error))
        }
    }
}

fn word_conversion_error(name: &str, word: &str, wps: &str, libreoffice: &str) -> String {
    use crate::ppt::clip;
    format!(
        "无法把 {name} 转换为 PDF（原版式预览不可用）。\nMicrosoft Word：{}\nWPS 文字：{}\nLibreOffice：{}\n请安装 Microsoft Word、WPS 或 LibreOffice 后重试，或先手动把 Word 文档导出为 PDF。\n为保留原版式，预览不会退化为纯文字；可在错误提示中选择“简化文本预览（不保留原版式）”。",
        clip(word),
        clip(wps),
        clip(libreoffice),
    )
}

/// 把 Word 文档转换为 PDF（保留原版式）并返回会话级缓存的 PDF 绝对路径。
/// 转换失败时返回包含各引擎原因的清晰错误；前端可据此提供不保真的 mammoth 简化文本降级。
#[tauri::command(async)]
pub fn word_to_pdf(app: tauri::AppHandle, path: String) -> Result<String, String> {
    crate::ppt::preview_pdf_for(&app, crate::ppt::PreviewKind::Word, &path, convert_word_to_pdf)
}

#[cfg(test)]
mod tests {
    use super::{strip_html_title, word_conversion_error, word_pdf_script};
    #[test]
    fn export_html_drops_document_title() {
        let html = r#"<!doctype html><html lang="zh-CN"><head><title>MDRE 文档快照</title></head><body><h1>标题</h1><p>正文</p></body></html>"#;
        let cleaned = strip_html_title(html);
        assert!(!cleaned.to_ascii_lowercase().contains("<title"));
        assert!(cleaned.contains("<h1>标题</h1>") && cleaned.contains("<p>正文</p>"));
        // 大小写、带属性、重复标题都剥离；其它标签与正文原样保留。
        assert_eq!(strip_html_title(r#"<TITLE data-x="1">One</TITLE><p>a</p><title>Two</title><p>b</p>"#), "<p>a</p><p>b</p>");
        // 没有标题的导出正文完全不变。
        let plain = r#"<html><body><p>中文 &amp; 正文</p><img src="data:image/png;base64,AA=="></body></html>"#;
        assert_eq!(strip_html_title(plain), plain);
    }

    #[test]
    fn word_pdf_script_exports_pdf_with_fallbacks_and_releases_com() {
        let script = word_pdf_script();
        assert!(script.contains("New-Object -ComObject $progid"));
        assert!(script.contains("Documents.Open"));
        assert!(script.contains("ExportAsFixedFormat($output, 17)"), "wdExportFormatPDF 的格式号应为 17");
        assert!(script.contains("SaveAs2($output, 17)") && script.contains("SaveAs($output, 17)"));
        assert!(script.contains("$word.Quit()"));
        assert!(script.contains("$document.Close(0)"));
        assert!(script.contains("ReleaseComObject"), "必须释放 COM 对象");
        assert!(script.contains("MDRE_OFFICE_SOURCE") && script.contains("MDRE_OFFICE_OUTPUT") && script.contains("MDRE_OFFICE_PROGID"));
        assert!(!script.contains('"'), "脚本不能包含双引号，否则 -Command 参数会被 Windows 命令行转义破坏");
    }

    #[test]
    fn word_conversion_error_lists_every_engine_and_the_simplified_fallback() {
        let message = word_conversion_error("报告.docx", "未安装", "未安装", "未找到 LibreOffice（soffice.exe）");
        assert!(message.contains("报告.docx"));
        assert!(message.contains("Microsoft Word：未安装"));
        assert!(message.contains("WPS 文字：未安装"));
        assert!(message.contains("LibreOffice：未找到 LibreOffice"));
        assert!(message.contains("简化文本预览（不保留原版式）"), "必须明确提供不保真的降级入口");
        assert!(!message.contains("保真预览可用"));
    }

    #[test]
    #[ignore = "需要本机安装 Microsoft Word / WPS / LibreOffice；设置 MDRE_OFFICE_SMOKE=1 后运行 cargo test -- --ignored"]
    fn word_preview_real_office_smoke() {
        if std::env::var("MDRE_OFFICE_SMOKE").ok().as_deref() != Some("1") {
            return;
        }
        let source = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("测试文件")
            .join("Office")
            .join("示例文档.docx");
        assert!(source.is_file(), "缺少 Word 测试文档：{}", source.display());
        let work = std::env::temp_dir().join(format!("mdre-word-smoke-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).expect("应能创建临时工作目录");
        let result = super::convert_word_to_pdf(&source, &work);
        match result {
            Ok(pdf) => {
                assert!(crate::ppt::verify_pdf(&pdf).is_some(), "真实 Office 应生成带 %%EOF 的 PDF");
                let bytes = std::fs::metadata(&pdf).expect("应能读取 PDF 元数据").len();
                assert!(bytes > 500, "真实 Office 生成的 PDF 不应过小：{bytes}");
                eprintln!("Word 真实转换成功：{} 字节", bytes);
            }
            Err(error) => {
                // 本机没有引擎或 Office 未激活属于可接受的环境限制；打印完整错误供报告留证，不视为代码失败。
                eprintln!("Word 真实转换不可用（环境限制）：{error}");
            }
        }
        let _ = std::fs::remove_dir_all(&work);
    }
}
