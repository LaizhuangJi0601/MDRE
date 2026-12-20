// 0.3.1：音视频文件按原始字节读取，供前端生成 Blob URL 播放。
// 只接受常见音视频扩展名的绝对文件路径，并用大小上限避免一次读入超大文件。
use std::path::PathBuf;

const MEDIA_EXTENSIONS: [&str; 10] = ["mp3", "wav", "m4a", "aac", "ogg", "flac", "mp4", "webm", "m4v", "mov"];
const MAX_MEDIA_BYTES: u64 = 512 * 1024 * 1024;

fn media_extension(path: &str) -> Option<String> {
    PathBuf::from(path).extension().and_then(|extension| extension.to_str()).map(|extension| extension.to_ascii_lowercase())
}

fn supported_extension(extension: &str) -> bool {
    MEDIA_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
}

fn within_limit(bytes: u64) -> bool {
    bytes <= MAX_MEDIA_BYTES
}

fn media_file(path: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(path);
    if !target.is_absolute() { return Err("需要绝对文件路径".into()); }
    if !media_extension(path).is_some_and(|extension| supported_extension(&extension)) {
        return Err("只支持读取常见的音频或视频文件（mp3/wav/m4a/aac/ogg/flac/mp4/webm/m4v/mov）".into());
    }
    let metadata = std::fs::metadata(&target).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "音视频文件不存在".to_string(),
        _ => format!("无法读取音视频文件信息：{error}"),
    })?;
    if !metadata.is_file() { return Err("音视频路径不是文件".into()); }
    if !within_limit(metadata.len()) {
        return Err(format!("音视频文件超过 {} MiB 上限，未打开", MAX_MEDIA_BYTES / (1024 * 1024)));
    }
    Ok(target)
}

#[tauri::command]
pub async fn read_media(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let target = media_file(&path)?;
        let bytes = std::fs::read(&target).map_err(|error| format!("读取音视频文件失败：{error}"))?;
        // 读取期间文件可能被追加，读入后再确认一次大小。
        if !within_limit(bytes.len() as u64) {
            return Err(format!("音视频文件超过 {} MiB 上限，未打开", MAX_MEDIA_BYTES / (1024 * 1024)));
        }
        Ok(bytes)
    })
    .await
    .map_err(|error| format!("音视频读取任务异常：{error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_whitelist_is_case_insensitive() {
        for extension in ["mp3", "wav", "m4a", "aac", "ogg", "flac", "mp4", "webm", "m4v", "mov"] {
            assert!(supported_extension(extension));
            assert!(supported_extension(&extension.to_ascii_uppercase()));
        }
        for extension in ["mp5", "avi", "mkv", "wma", "m4b", "exe", ""] {
            assert!(!supported_extension(extension), "{extension:?} 不应被允许");
        }
        assert_eq!(media_extension(r"D:\媒体\视频.MP4").as_deref(), Some("mp4"));
        assert_eq!(media_extension("relative.mp3").as_deref(), Some("mp3"));
        assert_eq!(media_extension(r"D:\媒体\没有扩展名"), None);
    }

    #[test]
    fn size_limit_and_path_validation() {
        assert!(within_limit(0));
        assert!(within_limit(MAX_MEDIA_BYTES));
        assert!(!within_limit(MAX_MEDIA_BYTES + 1));
        // 相对路径与非音视频扩展名在访问磁盘前就会被拒绝。
        assert!(media_file("relative.mp3").is_err());
        assert!(media_file(r"D:\媒体\文档.pdf").is_err());
        assert!(media_file(r"D:\媒体\不存在.mp3").is_err());
    }
}
