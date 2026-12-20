#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod files;
mod explorer;
mod fonts;
mod persistence;
mod word;
mod watch;
mod window_state;
mod preferences;
mod i18n;
mod updater;
mod pdf_file;
mod tex;
mod folder;
mod media;
mod ppt;
mod ai;

use std::{path::PathBuf, sync::{Arc, Mutex}, time::{Duration, SystemTime, UNIX_EPOCH}};
use serde::Serialize;
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;
use webview2_com::{Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment6, ICoreWebView2_7}, PrintToPdfCompletedHandler, WebMessageReceivedEventHandler};
use windows::core::{Interface, HSTRING, PWSTR};

#[derive(Serialize)]
struct PdfResult { path: String, bytes: u64, engine: &'static str }

// 文件快照避开 NavigateToString 的 2 MB 上限；任一返回路径都清理临时文件。
struct PdfSnapshot(PathBuf);
impl Drop for PdfSnapshot { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }

#[tauri::command]
async fn export_pdf(app: tauri::AppHandle, window: tauri::WebviewWindow, html: String, path: String, layout: Option<String>) -> Result<PdfResult, String> {
    if window.label() != "main" { return Err("导出内容没有应用 IPC 权限".into()); }
    let long_page = match layout.as_deref() { None | Some("paged") => false, Some("long") => true, _ => return Err("PDF 页面方式无效".into()) };
    let output = PathBuf::from(&path);
    if !output.is_absolute() || !output.extension().and_then(|s| s.to_str()).is_some_and(|extension| extension.eq_ignore_ascii_case("pdf")) { return Err("需要绝对 .pdf 输出路径".into()); }
    std::fs::create_dir_all(output.parent().unwrap()).map_err(|e| e.to_string())?;
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string();
    let snapshot = PdfSnapshot(output.parent().unwrap().join(format!(".mdre-export-{nonce}.html")));
    std::fs::write(&snapshot.0, html).map_err(|e| e.to_string())?;
    let snapshot_url = tauri::Url::from_file_path(&snapshot.0).map_err(|_| "PDF 快照文件路径无效".to_string())?.to_string();
    let ready = format!("mdre-ready-{nonce}");
    let init = format!(r#"
      delete window.__TAURI_INTERNALS__; delete window.__TAURI__;
      window.addEventListener('DOMContentLoaded', async () => {{
        try {{
          await document.fonts.ready;
          await Promise.all(Array.from(document.images, image => image.decode()));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          let height = 297;
          if ({long_page}) {{
            document.body.style.width = '180mm';
            const bottom = document.body.getBoundingClientRect().bottom + parseFloat(getComputedStyle(document.body.lastElementChild || document.body).marginBottom || '0');
            height = Math.max(50, Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, bottom) * 25.4 / 96 + 34));
            if (height > 5080) throw new Error('全文超过打印引擎的单页长度上限（5.08 米），请选择分页导出。');
            const style = document.createElement('style'); style.textContent = '@page {{size:210mm ' + height + 'mm; margin:15mm}}'; document.head.append(style);
          }}
          window.chrome.webview.postMessage('{ready}:' + height);
        }} catch(error) {{ window.chrome.webview.postMessage('mdre-error:' + String(error)); }}
      }}, {{once:true}});
    "#);
    let export = WebviewWindowBuilder::new(&app, format!("export-{nonce}"), WebviewUrl::External("about:blank".parse().unwrap()))
        .title("MarkFlow AW PDF 快照").visible(false).inner_size(680.0, 1000.0)
        .initialization_script(&init).build().map_err(|e| e.to_string())?;
    let (sender, receiver) = oneshot::channel::<Result<(), String>>();
    let completion = Arc::new(Mutex::new(Some(sender)));
    let start_completion = completion.clone();
    let print_path = path.clone();
    let setup = export.with_webview(move |platform| {
        let result: windows::core::Result<()> = (|| unsafe {
            let core = platform.controller().CoreWebView2()?;
            let printer: ICoreWebView2_7 = core.cast()?;
            let settings = platform.environment().cast::<ICoreWebView2Environment6>()?.CreatePrintSettings()?;
            settings.SetPageWidth(210.0 / 25.4)?; settings.SetPageHeight(297.0 / 25.4)?;
            settings.SetMarginTop(15.0 / 25.4)?; settings.SetMarginBottom(15.0 / 25.4)?;
            settings.SetMarginLeft(15.0 / 25.4)?; settings.SetMarginRight(15.0 / 25.4)?;
            settings.SetShouldPrintBackgrounds(true)?; settings.SetShouldPrintHeaderAndFooter(false)?;
            let callback_completion = completion.clone();
            let mut token = 0;
            core.add_WebMessageReceived(&WebMessageReceivedEventHandler::create(Box::new(move |_core, args| {
                let mut message = PWSTR::null();
                args.unwrap().TryGetWebMessageAsString(&mut message)?;
                let text = message.to_string()?;
                windows::Win32::System::Com::CoTaskMemFree(Some(message.0.cast()));
                if let Some(height) = text.strip_prefix(&(ready.clone() + ":")) {
                    let height: f64 = height.parse().unwrap_or(297.0);
                    if !height.is_finite() || !(50.0..=5080.0).contains(&height) { return Ok(()); }
                    settings.SetPageHeight(height / 25.4)?;
                    let finish = callback_completion.clone();
                    let callback = PrintToPdfCompletedHandler::create(Box::new(move |status, success| {
                        let result = status.map_err(|e| e.to_string()).and_then(|_| if success { Ok(()) } else { Err("WebView2 PrintToPdf 回调返回 false".into()) });
                        if let Some(sender) = finish.lock().unwrap().take() { let _ = sender.send(result); }
                        Ok(())
                    }));
                    if let Err(error) = printer.PrintToPdf(&HSTRING::from(&print_path), &settings, &callback) {
                        if let Some(sender) = callback_completion.lock().unwrap().take() { let _ = sender.send(Err(error.to_string())); }
                    }
                } else if text.starts_with("mdre-error:") {
                    if let Some(sender) = callback_completion.lock().unwrap().take() { let _ = sender.send(Err(text)); }
                }
                Ok(())
            })), &mut token)?;
            core.Navigate(&HSTRING::from(snapshot_url))?;
            Ok(())
        })();
        if let Err(error) = result { if let Some(sender) = start_completion.lock().unwrap().take() { let _ = sender.send(Err(error.to_string())); } }
    });
    if let Err(error) = setup { let _ = export.close(); return Err(error.to_string()); }
    let result = tokio::time::timeout(Duration::from_secs(90), receiver).await.map_err(|_| "原生 PDF 回调超时".to_string()).and_then(|r| r.map_err(|e| e.to_string())).and_then(|r| r);
    let _ = export.close();
    result?;
    let bytes = std::fs::read(&output).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") || !bytes.windows(5).any(|s| s == b"%%EOF") { return Err("回调完成但输出不是完整 PDF".into()); }
    Ok(PdfResult { path, bytes: bytes.len() as u64, engine: "WebView2 PrintToPdf / native callback" })
}

#[derive(Clone, serde::Serialize)]
struct LaunchPayload { args: Vec<String> }

// S-41：从命令行参数里取出第一个像文件路径的参数（跳过 exe 自身与开关）。
fn launch_path(args: &[String]) -> Option<String> {
    args.iter().skip(1).find(|value| !value.starts_with('-')).map(|value| {
        std::fs::canonicalize(value).map(|item| item.to_string_lossy().into_owned()).unwrap_or_else(|_| value.clone())
    })
}

// S-41：待打开文件用队列保存，前端在启动与获得焦点时主动取走。
// 用队列而不是「事件 + 标题」双通道，避免第二次启动早于前端监听就绪时丢请求。
#[derive(Default)]
struct PendingOpen(std::sync::Mutex<Vec<String>>);

#[tauri::command]
fn take_launch_path(state: tauri::State<PendingOpen>) -> Option<String> {
    let mut queue = state.0.lock().ok()?;
    if queue.is_empty() { return None; }
    Some(queue.remove(0))
}

// v0.3.0：顶部版本信息与设置页“检查版本更新”共用；设置窗口通过该命令请求主窗口检查。
#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String { app.package_info().version.to_string() }

#[tauri::command]
fn request_update_check(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Emitter;
    app.emit_to("main", "update-check-request", ()).map_err(|reason| reason.to_string())
}

// v0.3.0：独立检查更新窗口完成检查后通知主窗口刷新版本按钮蓝点。
#[tauri::command]
fn update_status_to_main(app: tauri::AppHandle, available: bool, _latest: String) -> Result<(), String> {
    use tauri::Emitter;
    app.emit_to("main", "update-status", serde_json::json!({ "available": available })).map_err(|reason| reason.to_string())
}

fn push_open(state: &PendingOpen, path: String) {
    if let Ok(mut queue) = state.0.lock() {
        if !queue.iter().any(|item| item == &path) { queue.push(path); }
    }
}

fn main() {
    // WebView2 用户数据目录默认在 C 盘缓存中；优先放到 EXE 同级的 MarkFlowAI，减少 C 盘占用。
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        if let Some(root) = ai::ai_root_from_exe() {
            let directory = root.join("webview2");
            if std::fs::create_dir_all(&directory).is_ok() { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &directory); }
        }
    }
    // 单实例：第二次启动（例如双击另一个 .md）把路径排队给已有窗口，而不是再开一个进程。
    let args: Vec<String> = std::env::args().collect();
    let launch = launch_path(&args);
    let pending = PendingOpen::default();
    if let Some(path) = launch.clone() { push_open(&pending, path); }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            use tauri::Manager;
            if let Some(path) = launch_path(&argv) { push_open(&app.state::<PendingOpen>(), path); }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = tauri::Emitter::emit(app, "single-instance", LaunchPayload { args: argv });
        }))
        .setup(|app| {
            use tauri::Manager;
            // v0.3.4：清理上次运行遗留的 Office 预览缓存（本次运行缓存在应用退出前始终保留）。
            let _ = ppt::cleanup_stale_previews(app.handle());
            // 本机 MCP 服务：供 dsh 查询应用状态与执行应用动作。启动失败不阻塞主应用。
            match ai::mcp::start(app.handle().clone()) {
                Ok(state) => { app.manage(state); }
                Err(error) => eprintln!("MarkFlow MCP 服务启动失败（已忽略）：{error}"),
            }
            // 0.3.1：identifier 改为 com.markflow.aw 后，首次启动把旧目录的配置/会话/图片库复制到新目录。
            // 只迁移白名单内容（不复制 tex-build/tex-preview 缓存），旧目录保留不删；失败不阻塞启动。
            if std::env::var_os("MDRE_DATA_DIR").is_none() {
                if let Ok(root) = app.path().app_data_dir() {
                    let legacy_roots = std::env::var_os("APPDATA")
                        .map(|appdata| persistence::legacy_app_data_roots(&PathBuf::from(appdata)))
                        .unwrap_or_default();
                    match persistence::migrate_legacy_app_data(&root, &legacy_roots) {
                        Ok(copied) if !copied.is_empty() => eprintln!("MarkFlow AW 已从旧配置目录迁移 {} 项：{copied:?}", copied.len()),
                        Ok(_) => (),
                        Err(error) => eprintln!("MarkFlow AW 旧配置迁移失败（已忽略）：{error}"),
                    }
                }
            }
            if std::env::var_os("MDRE_DATA_DIR").is_none() {
                match persistence::migrate_ai_storage(app.handle()) {
                    Ok(copied) if !copied.is_empty() => eprintln!("MarkFlow AW 已把旧 images/recovery 复制到 MarkFlowAI：{copied:?}"),
                    Ok(_) => (),
                    Err(error) => eprintln!("MarkFlow AW AI 数据迁移失败（已忽略）：{error}"),
                }
            }
            Ok(())
        })
        .manage(persistence::Storage::default())
        .manage(pending)
        .manage(watch::Watches::default())
        .manage(preferences::SettingsExit::default())
        .manage(ai::acp::AcpState::default())
        .invoke_handler(tauri::generate_handler![
            take_launch_path, app_version, request_update_check, update_status_to_main, preferences::open_settings_window, preferences::open_aux_window, preferences::prepare_settings_shutdown, preferences::settings_shutdown_result, fonts::list_system_fonts, word::detect_pandoc, word::word_convert, watch::watch_files, files::pick_word,
files::pick_images, files::clipboard_image_paths, files::path_is_file,
            explorer::pick_folder, explorer::list_directory, explorer::create_document,
            export_pdf,
            persistence::write_recovery, persistence::read_recovery, persistence::discard_recovery, persistence::discard_recovery_dir, persistence::save_image, persistence::read_image,
            files::read_text_file, files::write_text_file, files::rotate_backup, files::copy_resource, files::read_document_image, files::pick_file, files::pick_export, files::write_export, files::write_export_binary, files::save_xlsx_copy, files::read_binary,
            files::read_settings, files::write_settings, files::open_external, files::rename_document, files::reveal_document,
            files::register_file_association, files::file_association_status, files::settings_directory, files::open_settings_directory,
            updater::check_latest_release, updater::download_update, updater::restart_after_update, updater::cleanup_stale_update,
            pdf_file::pdf_file_length, pdf_file::read_file_range,
            ppt::ppt_to_pdf, ppt::office_cleanup_session, word::word_to_pdf,
            tex::detect_tex, tex::compile_tex, tex::compile_tex_stream, tex::compile_tex_preview, tex::tex_export_dir, tex::list_tex_artifacts, tex::export_tex_artifacts, tex::discard_tex_artifacts, tex::tex_preview_info, tex::cleanup_tex_previews, tex::tex_document_info, tex::synctex_forward, tex::synctex_edit, tex::tex_word_count, tex::clean_tex_artifacts,
            window_state::load_window_state, window_state::save_window_state,
            folder::rename_entry, folder::create_entry, folder::delete_entry, folder::reveal_entry, folder::pick_tex_output_directory, media::read_media,
            // v0.3.2：AI 助手（dsh 诊断 / ACP / 快照 / 会话 / 模板 / TeX 工程 / 独立工作台）。
            ai::dsh::ai_detect, ai::dsh::ai_pick_dsh, ai::dsh::ai_open_config_dir, ai::dsh::ai_probe_credentials,
            ai::acp::ai_acp_start, ai::acp::ai_acp_send, ai::acp::ai_acp_stop, ai::acp::ai_acp_status,
            ai::context::ai_context_prepare, ai::context::ai_context_cleanup, ai::context::ai_open_in_main, ai::context::ai_pick_zip, ai::context::ai_search_files, ai::context::ai_prepare_knowledge, ai::write_app_log, ai::ai_call_log_path, ai::ai_call_log_append, ai::ai_call_log_read, ai::ai_call_log_clear,
            ai::mcp::ai_mcp_info, ai::mcp::ai_mcp_publish_state, ai::mcp::ai_mcp_action_result,
            ai::snapshot::ai_snapshot_create, ai::snapshot::ai_snapshot_diff, ai::snapshot::ai_snapshot_rollback, ai::snapshot::ai_snapshot_discard, ai::snapshot::ai_snapshot_list,
            ai::session_store::ai_session_list, ai::session_store::ai_session_save, ai::session_store::ai_session_load, ai::session_store::ai_session_delete,
            ai::template::ai_template_root, ai::template::ai_template_list, ai::template::ai_template_import, ai::template::ai_template_sync, ai::installer::ai_install_dependency, ai::template::ai_template_delete, ai::template::ai_template_files, ai::template::ai_template_detail, ai::template::ai_template_open_folder,
            ai::tex_task::ai_tex_prepare,
                    ai::home::ai_markflow_home
        ])
        .run(tauri::generate_context!()).expect("MarkFlow AW 桌面应用启动失败");
}
