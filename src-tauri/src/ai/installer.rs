// v0.3.2：AI/TeX 依赖安装。下载到 MarkFlowAW.exe 同级目录；TeX Live 打开官方安装器，
// Pandoc 打开 MSI 安装器；MarkFlow 环境窗口显示下载/安装阶段和实时日志。
// 安装器本身需要用户交互（UAC/安装选项），因此不做静默安装。
#![allow(dead_code)]
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tauri::Emitter;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn emit(app: &tauri::AppHandle, kind: &str, phase: &str, line: impl Into<String>, done: bool, success: bool) {
    let _ = app.emit("ai://dependency-progress", serde_json::json!({
        "kind": kind, "phase": phase, "line": line.into(), "done": done, "success": success
    }));
}

fn download_target(kind: &str) -> Result<(PathBuf, &'static str), String> {
    let base = std::env::current_exe()
        .map_err(|error| format!("无法定位 MarkFlowAW.exe：{error}"))?
        .parent()
        .ok_or("无法定位 MarkFlowAW.exe 所在目录")?
        .to_path_buf();
    let (name, label) = match kind {
        "pandoc" => ("Pandoc-windows-x86_64.msi", "Pandoc"),
        "texlive" => ("texlive-install-tl-windows.exe", "TeX Live"),
        "miktex" => ("miktex-basic-installer.exe", "MiKTeX"),
        _ => return Err("未知的依赖类型".into()),
    };
    Ok((base.join(name), label))
}

fn powershell_script(kind: &str, target: &PathBuf) -> String {
    let escaped = target.to_string_lossy().replace('\'', "''");
    match kind {
        "pandoc" => format!(
            "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';$api=Invoke-RestMethod -Uri 'https://api.github.com/repos/jgm/pandoc/releases/latest' -Headers @{{'User-Agent'='MarkFlow-AW'}};$asset=$api.assets|Where-Object{{$_.name -like '*windows-x86_64.msi'}}|Select-Object -First 1;if(-not $asset){{throw '未找到 Pandoc Windows MSI'}};Invoke-WebRequest -Uri $asset.browser_download_url -OutFile '{}' -UseBasicParsing;Write-Output ('Pandoc MSI: ' + $asset.browser_download_url)", escaped),
        "texlive" => format!("$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';Invoke-WebRequest -Uri 'https://mirror.ctan.org/systems/texlive/tlnet/install-tl-windows.exe' -OutFile '{}' -UseBasicParsing;Write-Output 'TeX Live installer downloaded'", escaped),
        "miktex" => format!("$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';Invoke-WebRequest -Uri 'https://miktex.org/download/win/basic-miktex-x64.exe' -OutFile '{}' -UseBasicParsing;Write-Output 'MiKTeX installer downloaded'", escaped),
        _ => String::new(),
    }
}

fn run_stream(app: &tauri::AppHandle, kind: &str, mut child: std::process::Child, phase: &str) -> Result<std::process::ExitStatus, String> {
    let stderr = child.stderr.take();
    let app_err = app.clone();
    let kind_err = kind.to_string();
    let phase_err = phase.to_string();
    let reader = std::thread::spawn(move || {
        if let Some(stderr) = stderr {
            for line in BufReader::new(stderr).lines().flatten() {
                emit(&app_err, &kind_err, &phase_err, line, false, false);
            }
        }
    });
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().flatten() {
            emit(app, kind, phase, line, false, false);
        }
    }
    let status = child.wait().map_err(|error| format!("等待安装进程失败：{error}"))?;
    let _ = reader.join();
    Ok(status)
}

#[tauri::command(async)]
pub fn ai_install_dependency(app: tauri::AppHandle, kind: String) -> Result<String, String> {
    let kind = kind.trim().to_string();
    let (target, label) = download_target(&kind)?;
    emit(&app, &kind, "download", format!("下载 {label} 到 {}", target.display()), false, false);
    let script = powershell_script(&kind, &target);
    if script.is_empty() { return Err("未知的依赖类型".into()); }
    let child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script.as_str()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 PowerShell 下载：{error}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let monitor_stop = stop.clone();
    let monitor_app = app.clone();
    let monitor_kind = kind.clone();
    let monitor_target = target.clone();
    let monitor = std::thread::spawn(move || {
        while !monitor_stop.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_secs(1));
            if let Ok(meta) = std::fs::metadata(&monitor_target) {
                if meta.len() > 0 {
                    emit(&monitor_app, &monitor_kind, "download", format!("已下载 {:.1} MB", meta.len() as f64 / 1024.0 / 1024.0), false, false);
                }
            }
        }
    });
    let download_result = run_stream(&app, &kind, child, "download");
    stop.store(true, Ordering::Relaxed);
    let _ = monitor.join();
    let status = download_result.map_err(|error| {
        emit(&app, &kind, "error", error.clone(), true, false);
        error
    })?;
    if !status.success() || !target.is_file() {
        let message = format!("{label} 下载失败，请检查网络或代理；未启动安装器。");
        emit(&app, &kind, "error", message.clone(), true, false);
        return Err(message);
    }
    let size = std::fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
    emit(&app, &kind, "install", format!("下载完成（{} MB），打开 {label} 安装器…", size / 1024 / 1024), false, false);
    let program: PathBuf = if kind == "pandoc" { PathBuf::from("msiexec.exe") } else { target.clone() };
    let mut installer = Command::new(program);
    if kind == "pandoc" { installer.args(["/i", target.to_string_lossy().as_ref()]); }
    installer.creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    emit(&app, &kind, "install", "安装器窗口已打开，请在窗口中完成安装；MarkFlow 会等待安装器结束。", false, false);
    let child = installer.spawn()
        .map_err(|error| format!("无法启动 {label} 安装器：{error}"))?;
    let status = run_stream(&app, &kind, child, "install")?;
    if !status.success() {
        let message = format!("{label} 安装器退出码 {}，可能未完成安装。", status.code().unwrap_or(-1));
        emit(&app, &kind, "error", message.clone(), true, false);
        return Err(message);
    }
    let message = format!("{label} 安装器已结束，正在重新检测。安装包保留在 {}", target.display());
    emit(&app, &kind, "done", message.clone(), true, true);
    Ok(message)
}
