use super::*;

/// 手动「立即检查」后端防抖窗口（秒）。
pub(crate) const MANUAL_COOLDOWN_SECS: i64 = 30;

pub(crate) fn subs_path(data_dir: &Path) -> PathBuf {
    data_dir.join("online_dl_subs.json")
}

fn normalize_doc(v: Value) -> Value {
    let mut obj = v.as_object().cloned().unwrap_or_default();
    if !obj.get("subs").map(|x| x.is_array()).unwrap_or(false) {
        obj.insert("subs".into(), json!([]));
    }
    obj.insert("version".into(), json!(1));
    Value::Object(obj)
}

/// 读追新账本：坏文件由 `atomic::read_json` 隔离成 `.corrupt-<秒>` 并回默认值。
pub fn load_subs(data_dir: &Path) -> Value {
    let (got, issue) = atomic::read_json(
        &subs_path(data_dir),
        json!({"version": 1, "subs": []}),
        |v| v.is_object(),
    );
    if let Some(i) = issue {
        tracing::warn!(file = %i.file, error = %i.error, "online_dl_subs.json 有问题，已隔离/恢复");
    }
    normalize_doc(got)
}

pub fn save_subs(data_dir: &Path, doc: &Value) -> Result<(), String> {
    let norm = normalize_doc(doc.clone());
    atomic::atomic_json(&subs_path(data_dir), &norm, Some(2))
        .map_err(|e| format!("写追新账本失败：{e}"))
}

/// 合并提交的 sub：标量字段以本次提交为准；`chapters` 按 key 合并（未提交的已有 key 保留，
/// 同 key 以本次提交条目更新）。没有 chapters 的局部更新也不会擦掉已有章节记录。
pub(crate) fn merge_sub_patch(
    existing: Option<&Map<String, Value>>,
    incoming: &Map<String, Value>,
) -> Map<String, Value> {
    let mut out = existing.cloned().unwrap_or_default();
    for (k, v) in incoming {
        if k == "chapters" {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    let old_ch = out.get("chapters").and_then(Value::as_object).cloned();
    let new_ch = incoming.get("chapters").and_then(Value::as_object);
    if old_ch.is_some() || new_ch.is_some() {
        let mut merged = old_ch.unwrap_or_default();
        if let Some(inc) = new_ch {
            for (k, v) in inc {
                merged.insert(k.clone(), v.clone());
            }
        }
        out.insert("chapters".into(), Value::Object(merged));
    }
    out
}

/// 手动检查冷却守卫纯函数：距上次触发小于 `cooldown` 秒返回还剩多少秒，否则 Ok。
pub fn manual_gate(last_at: i64, now: i64, cooldown: i64) -> Result<(), i64> {
    if last_at <= 0 || cooldown <= 0 {
        return Ok(());
    }
    if now >= last_at && now - last_at < cooldown {
        return Err(cooldown - (now - last_at));
    }
    Ok(())
}

/// 在账本顶层 `_meta.lastManualAt` 上执行手动检查守卫；通过时写入本次时间戳。
pub fn apply_manual_gate(doc: &mut Value, now: i64, cooldown: i64) -> Result<(), i64> {
    let last = doc
        .get("_meta")
        .and_then(|m| m.get("lastManualAt"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    manual_gate(last, now, cooldown)?;
    let obj = doc.as_object_mut().ok_or(1_i64)?;
    let meta = obj
        .entry("_meta".to_string())
        .or_insert_with(|| json!({}));
    if !meta.is_object() {
        *meta = json!({});
    }
    if let Some(m) = meta.as_object_mut() {
        m.insert("lastManualAt".into(), json!(now));
    }
    Ok(())
}
