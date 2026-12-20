// v0.3.4：AI 助手使用独立的 DSH 数据根，与桌面端 DSH 的会话、projection cache、
// 用户级记忆（AGENTS.md）和技能目录双向隔离。
//
// DSH 0.3 有两个彼此独立的用户数据根：
// - DSH_HOME：profiles / sessions / storages / cache / skills / .credentials.yaml；
// - DSH_AGENTS_HOME：共享 agent 配置根，dsh-agent-instructions 读取 <agentsHome>/AGENTS.md，
//   dsh-skill-filesystem 扫描 <agentsHome>/skills（未设置时默认 ~/.agents，与桌面端共用）。
// 因此只设置 DSH_HOME 仍会共享用户级记忆与技能，ACP 进程必须同时设置两者。
use std::path::{Path, PathBuf};

/// 解析「本机 DSH」来源目录，仅用于首次复制托管凭据；AI 助手自身的数据永远不写回这里。
/// 优先级：调用方传入（设置里的 ai_dsh_home / 诊断出的桌面 DSH_HOME）→ 环境变量 DSH_HOME → ~/.dsh。
fn source_home_from(dsh_home: Option<&str>, env_home: Option<&std::ffi::OsStr>, user_profile: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    if let Some(home) = dsh_home.map(str::trim).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(home) = env_home {
        let home = PathBuf::from(home);
        if !home.as_os_str().is_empty() {
            return Some(home);
        }
    }
    user_profile.map(|home| PathBuf::from(home).join(".dsh"))
}

fn source_home(dsh_home: Option<&str>) -> Option<PathBuf> {
    let env_home = std::env::var_os("DSH_HOME");
    let user_profile = std::env::var_os("USERPROFILE");
    source_home_from(dsh_home, env_home.as_deref(), user_profile.as_deref())
}

/// 只复制 DSH 托管凭据（.credentials.yaml），让用户无需在 MarkFlow 里重新填写 API Key。
/// 明确不复制 profiles、sessions、storages、settings、.env、skills、AGENTS.md 等任何配置/记忆数据：
/// 桌面端 DSH 的默认模型、provider 覆盖、历史会话与记忆都不应该影响 MarkFlow 的 AI 助手。
fn copy_managed_credentials(source: &Path, target: &Path) {
    if source == target {
        return;
    }
    let from = source.join(".credentials.yaml");
    let to = target.join(".credentials.yaml");
    if from.is_file() && !to.exists() {
        let _ = std::fs::copy(&from, &to);
    }
}

/// MarkFlow 自己的 DSH_HOME（<MarkFlowAI>/dsh-home）。ACP 进程的 DSH_HOME 只允许指向这里。
pub fn markflow_home(app: &tauri::AppHandle, source: Option<&str>) -> Result<PathBuf, String> {
    let home = crate::ai::ai_dir(app, "dsh-home")?;
    if let Some(source) = source_home(source) {
        copy_managed_credentials(&source, &home);
    }
    Ok(home)
}

/// MarkFlow 自己的 DSH_AGENTS_HOME（<MarkFlowAI>/dsh-agents-home）。
/// 与桌面端共用 ~/.agents 会让两边的 AGENTS.md 记忆与 skills 互相可见/互相修改；因此单独建根。
pub fn markflow_agents_home(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::ai::ai_dir(app, "dsh-agents-home")
}

/// 面板/设置页显示的 MarkFlow DSH 工作目录（只读回显；真正的 ACP 启动由 Rust 侧直接调用 markflow_home）。
#[tauri::command]
pub fn ai_markflow_home(app: tauri::AppHandle, dsh_home: Option<String>) -> Result<String, String> {
    markflow_home(&app, dsh_home.as_deref()).map(|home| home.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn temp(tag: &str) -> Temp {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/rust-ai-home")
            .join(format!("{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("应能创建测试目录");
        Temp(root)
    }

    #[test]
    fn only_managed_credentials_are_copied_from_desktop_home() {
        let dir = temp("copy");
        let desktop = dir.0.join("desktop-home");
        let markflow = dir.0.join("dsh-home");
        std::fs::create_dir_all(desktop.join("sessions")).unwrap();
        std::fs::create_dir_all(desktop.join("skills")).unwrap();
        std::fs::create_dir_all(&markflow).unwrap();
        std::fs::write(desktop.join(".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: placeholder\n").unwrap();
        std::fs::write(desktop.join("settings.yaml"), "legacy: true\n").unwrap();
        std::fs::write(desktop.join("AGENTS.md"), "desktop memory\n").unwrap();
        std::fs::write(desktop.join("sessions").join("desktop-session.jsonl"), "{}\n").unwrap();
        std::fs::write(desktop.join("skills").join("desktop-skill.md"), "x\n").unwrap();
        std::fs::write(desktop.join(".env"), "DEEPSEEK_API_KEY=placeholder\n").unwrap();

        copy_managed_credentials(&desktop, &markflow);
        assert!(markflow.join(".credentials.yaml").is_file(), "凭据应复制到 MarkFlow 自己的 home");
        for name in ["settings.yaml", "AGENTS.md", ".env", "sessions", "skills"] {
            assert!(!markflow.join(name).exists(), "{name} 不应复制到隔离 home");
        }

        // 已有凭据时不覆盖（用户可能在 MarkFlow home 中更新过 key）。
        std::fs::write(markflow.join(".credentials.yaml"), "markflow-own\n").unwrap();
        copy_managed_credentials(&desktop, &markflow);
        assert_eq!(std::fs::read_to_string(markflow.join(".credentials.yaml")).unwrap(), "markflow-own\n");
        // 源与目标相同时不做任何事。
        copy_managed_credentials(&markflow, &markflow);
        assert_eq!(std::fs::read_to_string(markflow.join(".credentials.yaml")).unwrap(), "markflow-own\n");
    }

    #[test]
    fn source_home_prefers_argument_then_env() {
        let argument = source_home(Some("D:\\manual\\home")).unwrap();
        assert_eq!(argument.to_string_lossy(), "D:\\manual\\home");
        // 空白参数视为未提供，不把当前目录当 home。
        let from_env = source_home_from(Some("   "), Some(std::ffi::OsStr::new("D:\\env\\home")), Some(std::ffi::OsStr::new("C:\\Users\\demo"))).unwrap();
        assert_eq!(from_env.to_string_lossy(), "D:\\env\\home");
        let from_profile = source_home_from(None, None, Some(std::ffi::OsStr::new("C:\\Users\\demo"))).unwrap();
        assert_eq!(from_profile, PathBuf::from("C:\\Users\\demo").join(".dsh"));
        assert!(source_home_from(None, Some(std::ffi::OsStr::new("")), None).is_none());
    }
}
