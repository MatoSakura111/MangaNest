use super::*;

pub(super) fn mime_of(blob: &[u8]) -> String {
    let m = core_covers::is_image(blob);
    if m.is_empty() {
        "image/jpeg".to_string()
    } else {
        m.to_string()
    }
}

pub(super) fn read_img(path: &Path) -> Option<(Vec<u8>, String)> {
    let blob = std::fs::read(path).ok()?;
    let mime = core_covers::is_image(&blob);
    if mime.is_empty() {
        return None;
    }
    Some((blob, mime.to_string()))
}

pub(super) fn write_img(path: &Path, blob: &[u8]) {
    if let Err(e) = mh_core::atomic::atomic_bytes(path, blob) {
        tracing::warn!(path = %path.display(), error = %e, "写封面缓存失败");
    }
}

pub(super) fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub(super) fn sha1_short(url: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(url.as_bytes());
    let d = h.finalize();
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    hex.chars().take(20).collect()
}
