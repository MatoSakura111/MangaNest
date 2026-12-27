use super::*;

pub(super) fn cache_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("cloud_cache.json")
}

/// 云端有增删后清掉磁盘缓存，下一次 `/api/cloud/list` 必须真列桶。
pub fn invalidate_cache(state: &AppState) {
    let _ = std::fs::remove_file(cache_path(state));
}

pub(super) fn cache_read(state: &AppState) -> Option<(u64, Value)> {
    let raw = std::fs::read(cache_path(state)).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    let saved = doc.get("savedAt").and_then(Value::as_u64)?;
    let payload = doc.get("payload")?.clone();
    Some((saved, payload))
}

pub(super) fn cache_write(state: &AppState, payload: &Value) {
    let doc = json!({"savedAt": now_secs(), "payload": payload});
    if let Err(e) = mh_core::atomic::atomic_json(&cache_path(state), &doc, Some(2)) {
        tracing::warn!(error = %e, "云端清单缓存写不进去");
    }
}
