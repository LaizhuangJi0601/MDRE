// 0.3.1：文件树右键菜单所需的重命名、新建与资源管理器定位。
// 目录选择、目录列举与新建默认文档沿用 explorer.rs；这里的操作只接受绝对路径。
use std::path::PathBuf;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn absolute(path: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(path);
    if !target.is_absolute() { return Err("需要绝对文件路径".into()); }
    Ok(target)
}

// Windows 文件名限制：不能含路径分隔符与 * ? " < > |，不能是 . / ..，
// 也不能是 CON/PRN/AUX/NUL 与 COM1-9/LPT1-9（忽略大小写与扩展名）。
fn validate_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() { return Err("名称不能为空".into()); }
    if trimmed == "." || trimmed == ".." { return Err("名称不能是 . 或 ..".into()); }
    if trimmed.chars().any(|character| matches!(character, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
        return Err("名称不能包含 / \\ : * ? \" < > |".into());
    }
    if trimmed.chars().any(|character| character < ' ') { return Err("名称不能包含控制字符".into()); }
    // 保留名按扩展名前的部分判断，例如 CON.txt 同样不可用。
    let stem = trimmed.split('.').next().unwrap_or(trimmed).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'));
    if reserved { return Err(format!("「{trimmed}」是 Windows 保留名称，不能使用")); }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn rename_entry(path: String, new_name: String) -> Result<String, String> {
    let source = absolute(&path)?;
    if !source.exists() { return Err("源文件或文件夹不存在".into()); }
    let parent = source.parent().ok_or("不能重命名磁盘根目录")?;
    let name = validate_name(&new_name)?;
    let target = parent.join(&name);
    if target != source {
        if target.exists() && !target.to_string_lossy().eq_ignore_ascii_case(&source.to_string_lossy()) {
            return Err(format!("目标名称已存在：{name}"));
        }
        std::fs::rename(&source, &target).map_err(|error| format!("重命名失败：{error}"))?;
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn create_entry(parent: String, name: String, is_dir: bool) -> Result<String, String> {
    let directory = absolute(&parent)?;
    let metadata = std::fs::metadata(&directory).map_err(|_| "父文件夹不存在".to_string())?;
    if !metadata.is_dir() { return Err("父路径不是文件夹".into()); }
    let name = validate_name(&name)?;
    let target = directory.join(&name);
    if target.exists() { return Err(format!("目标名称已存在：{name}")); }
    if is_dir {
        std::fs::create_dir(&target).map_err(|error| format!("新建文件夹失败：{error}"))?;
    } else {
        // 独占创建：即使刚才的 exists 检查之后出现同名文件，也不会覆盖已有内容。
        std::fs::OpenOptions::new().write(true).create_new(true).open(&target)
            .map_err(|error| format!("新建文件失败：{error}"))?;
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn reveal_entry(path: String) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let target = absolute(&path)?;
    if !target.exists() { return Err("文件或文件夹不存在".into()); }
    let argument = format!("/select,\"{}\"", target.display());
    std::process::Command::new("explorer.exe")
        .arg(argument)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("无法打开资源管理器：{error}"))?;
    Ok(())
}

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

// 0.3.1：TeX 编译输出目录选择器；参考 explorer::pick_folder 的 IFileOpenDialog 写法。
// 取消或 COM 失败返回 None；由 main.rs 统一注册命令，未注册时用 allow(dead_code) 保持 cargo check 干净。
#[allow(dead_code)]
#[tauri::command]
pub fn pick_tex_output_directory() -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PICKFOLDERS, SIGDN_FILESYSPATH};
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> Option<String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            dialog.SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR).ok()?;
            let title = wide(&crate::i18n::text("选择 TeX 编译输出目录"));
            dialog.SetTitle(PCWSTR(title.as_ptr())).ok()?;
            // 没有窗口参数时以无主对话框显示；用户取消与失败都返回 None。
            if dialog.Show(None).is_err() { return None; }
            let item = dialog.GetResult().ok()?;
            let path = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let value = path.to_string().ok();
            CoTaskMemFree(Some(path.0.cast()));
            value
        })();
        if initialized { CoUninitialize(); }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mdre-folder-{}-{tag}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("应能创建测试目录");
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn names_reject_invalid_and_reserved() {
        for name in ["正常名称", "笔记.md", "a b.txt", ".gitignore", "v1.2.3"] {
            assert_eq!(validate_name(name).unwrap(), name);
        }
        for name in ["", "   ", ".", "..", "a/b", r"a\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b", "a\nb"] {
            assert!(validate_name(name).is_err(), "{name:?} 应被拒绝");
        }
        for name in ["CON", "con", "Con.txt", "NUL", "aux.tar.gz", "COM1", "lpt9", "COM9.log"] {
            assert!(validate_name(name).is_err(), "{name:?} 是保留名");
        }
        for name in ["COM0", "COM10", "LPT0", "CONSOLE", "CON-1", "nul.txt.bak"] {
            if name == "nul.txt.bak" { assert!(validate_name(name).is_err(), "NUL 带多段扩展名仍是保留名"); }
            else { assert!(validate_name(name).is_ok(), "{name:?} 不是保留名"); }
        }
        assert_eq!(validate_name("  笔记  ").unwrap(), "笔记");
    }

    #[test]
    fn rename_entry_moves_and_rejects_conflicts() {
        let root = TempDir::new("rename");
        std::fs::write(root.0.join("old.md"), b"x").unwrap();
        let renamed = rename_entry(root.0.join("old.md").to_string_lossy().into_owned(), "new.md".into()).unwrap();
        assert!(renamed.ends_with("new.md"));
        assert!(root.0.join("new.md").is_file());
        assert!(!root.0.join("old.md").exists());
        // 目标已存在时报错，源文件保留。
        std::fs::write(root.0.join("other.md"), b"y").unwrap();
        let error = rename_entry(root.0.join("new.md").to_string_lossy().into_owned(), "other.md".into()).unwrap_err();
        assert!(error.contains("已存在"), "{error}");
        assert!(root.0.join("new.md").is_file());
        // 源不存在、相对路径、非法名称都拒绝。
        assert!(rename_entry(root.0.join("missing.md").to_string_lossy().into_owned(), "x.md".into()).is_err());
        assert!(rename_entry("relative.md".into(), "x.md".into()).is_err());
        assert!(rename_entry(root.0.join("new.md").to_string_lossy().into_owned(), "a/b".into()).is_err());
    }

    #[test]
    fn create_entry_creates_without_overwriting() {
        let root = TempDir::new("create");
        let parent = root.0.to_string_lossy().into_owned();
        let file = create_entry(parent.clone(), "新建.md".into(), false).unwrap();
        assert!(PathBuf::from(&file).is_file());
        assert_eq!(std::fs::metadata(&file).unwrap().len(), 0);
        // 同名文件不覆盖。
        assert!(create_entry(parent.clone(), "新建.md".into(), false).is_err());
        let directory = create_entry(parent.clone(), "新文件夹".into(), true).unwrap();
        assert!(PathBuf::from(&directory).is_dir());
        assert!(create_entry(parent.clone(), "新文件夹".into(), true).is_err());
        // 父目录不存在、父路径是文件、保留名都拒绝。
        assert!(create_entry(root.0.join("missing").to_string_lossy().into_owned(), "a.md".into(), false).is_err());
        assert!(create_entry(file, "b.md".into(), false).is_err());
        assert!(create_entry(parent, "CON".into(), false).is_err());
    }
}

#[tauri::command]
pub fn delete_entry(path: String) -> Result<(), String> {
    let target = absolute(&path)?;
    if !target.exists() { return Err("文件或文件夹不存在".into()); }
    let metadata = std::fs::metadata(&target).map_err(|error| format!("无法读取目标：{error}"))?;
    if metadata.is_dir() {
        std::fs::remove_dir_all(&target).map_err(|error| format!("删除文件夹失败：{error}"))?;
    } else {
        std::fs::remove_file(&target).map_err(|error| format!("删除文件失败：{error}"))?;
    }
    Ok(())
}