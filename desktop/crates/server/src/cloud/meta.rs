//! 云端书名清单：`<prefix>/<书id>/mh.json`
//!
//! 为什么要有：书的 id 是**本机路径**的哈希。账本一丢（换电脑 / 重装 / 纯净版），
//! 桶里就只剩 `p0001.jpg` 这种没名字的对象，云端页只能写「未登记 · 101864514058524」。
//!
//! 三条硬约束（现版 `cloudmeta.py`）：
//! 1. **只放书名和页数，不放本机路径** —— 桶是公开读的，写路径等于公开磁盘布局。
//! 2. **写失败不影响上传**：一次 300 字节 PUT 失败就报"整本失败"，用户会以为几千张图白传了。
//! 3. **读不到就是没有**，不猜书名。

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};

use super::{DResult, Driver};

/// 对象名。改它等于让所有老清单失效，别改。
pub const NAME: &str = "mh.json";
const V: u32 = 1;
/// 一次并行取多少份（纯净版一进来就是几十本）。
const WORKERS: usize = 8;

pub fn payload(title: &str, pages: usize) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "v": V,
        "title": title.trim(),
        "pages": pages,
    }))
    .unwrap_or_default()
}

/// 解析一份清单；坏了 / 没书名 / 不是我们的形状 → `None`。
pub fn parse(raw: &[u8]) -> Option<(String, usize)> {
    let got: Value = serde_json::from_slice(raw).ok()?;
    let title = got.get("title").and_then(Value::as_str)?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let pages = got
        .get("pages")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(u32::MAX as u64) as usize;
    Some((title, pages))
}

pub async fn get(drv: &Arc<dyn Driver>, book_id: &str) -> Option<(String, usize)> {
    let raw = drv.get_meta(book_id).await.ok().flatten()?;
    parse(&raw)
}

/// 一批书名清单（并行，取不到的就不在结果里）。
pub async fn many(drv: &Arc<dyn Driver>, ids: &[String]) -> HashMap<String, (String, usize)> {
    let mut out = HashMap::new();
    let mut it = ids.iter().filter(|s| !s.is_empty());
    loop {
        let mut set = tokio::task::JoinSet::new();
        for id in it.by_ref().take(WORKERS) {
            let d = Arc::clone(drv);
            let id = id.clone();
            set.spawn(async move {
                let got = get(&d, &id).await;
                (id, got)
            });
        }
        if set.is_empty() {
            break;
        }
        while let Some(joined) = set.join_next().await {
            if let Ok((id, Some(got))) = joined {
                out.insert(id, got);
            }
        }
    }
    out
}

/// 上传/搬家成功后补一份清单。**任何失败都不抛**（见模块注释第 2 条）。
pub async fn ensure(drv: &Arc<dyn Driver>, book_id: &str, title: &str, pages: usize) -> DResult<()> {
    if title.trim().is_empty() {
        return Err("这本书没有书名，不写空清单".to_string());
    }
    drv.put_meta(book_id, payload(title, pages)).await
}
