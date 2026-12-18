//! 只读探活：拿**真实配置**验证每个云端库能不能连上。
//!
//! ```bash
//! cargo run -p mh-server --example cloud_probe -- --data "<安装目录>/data"
//! cargo run -p mh-server --example cloud_probe -- --data "..." --usage
//! ```
//!
//! 两条硬约束：
//! - **只读**：Telegram 走 `getMe`，S3 走 ListObjectsV2。不写测试对象 ——
//!   在用户的频道/桶里留垃圾，比"没验到写"更糟。
//! - **不打密钥**：只打 bot 用户名、桶名、对象数。这段输出可以安全贴出来。

use std::path::PathBuf;

use mh_core::store::Store;
use mh_server::cloud;

#[tokio::main]
async fn main() {
    let mut data = PathBuf::from("data");
    let mut only = String::new();
    let mut usage = false;
    let mut write_test = false;
    let mut list_prefix: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--data" => {
                if let Some(v) = args.next() {
                    data = PathBuf::from(v);
                }
            }
            "--key" => {
                if let Some(v) = args.next() {
                    only = v;
                }
            }
            "--usage" => usage = true,
            "--write-test" => write_test = true,
            "--list" => list_prefix = args.next(),
            other => {
                eprintln!("未知参数：{other}");
                eprintln!(
                    "用法：cloud_probe --data <data目录> [--key <库key>] [--usage] [--write-test]"
                );
                std::process::exit(2);
            }
        }
    }

    let store = Store::new(&data);
    let cfg = store.config();
    let rows = store.stores();
    println!("数据目录：{}", data.display());
    println!("配置里的库：{} 个", rows.len());
    if rows.is_empty() {
        println!("没有配云端库（设置页「多仓库」里加一条）");
        return;
    }

    let mut bad = 0;
    for row in rows {
        let key = row
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !only.is_empty() && key != only {
            continue;
        }
        probe_one(&cfg, &row, usage, write_test, list_prefix.as_deref(), &mut bad).await;
    }
    if bad > 0 {
        eprintln!("有 {bad} 个库不通（上面的原因就是用户在设置页会看到的那句）");
        std::process::exit(1);
    }
}

fn brief(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Object(m) => m
            .iter()
            .map(|(k, v)| format!("{k}={}", v.as_str().map(str::to_string).unwrap_or(v.to_string())))
            .collect::<Vec<_>>()
            .join(" "),
        other => other.to_string(),
    }
}

/// 探一个库：打印结果，返回是否通。`bad` 在失败时 +1。
async fn probe_one(
    cfg: &serde_json::Map<String, serde_json::Value>,
    row: &serde_json::Map<String, serde_json::Value>,
    usage: bool,
    write_test: bool,
    list_prefix: Option<&str>,
    bad: &mut usize,
) -> bool {
    let key = row.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let label = row
        .get("label")
        .and_then(|v| v.as_str())
        .unwrap_or(&key)
        .to_string();
    let provider = row
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let drv = match cloud::driver_for(cfg, &key).await {
        Err(e) => {
            *bad += 1;
            println!("[{key}] {label} ({provider}) → 造不出驱动：{e}");
            return false;
        }
        Ok(d) => d,
    };
    let (ok, info) = drv.probe().await;
    if ok {
        println!("[{key}] {label} ({provider}) → 通  {}", brief(&info));
        if let Some(prefix) = list_prefix {
            match drv.list_prefix(prefix, 200).await {
                Ok(rows) => {
                    println!("      列 {prefix}：{} 个对象", rows.len());
                    for (k, size) in rows.iter().take(30) {
                        println!("        {size:>10}  {k}");
                    }
                }
                Err(e) => println!("      列不出来：{e}"),
            }
        }
    } else {
        *bad += 1;
        println!(
            "[{key}] {label} ({provider}) → 不通  {}",
            info.as_str().unwrap_or(&info.to_string())
        );
    }
    if write_test {
        if drv.supports_delete() {
            let prefix = row
                .get("prefix")
                .and_then(|v| v.as_str())
                .unwrap_or("mh")
                .trim_matches('/')
                .to_string();
            match write_probe(&drv, &prefix).await {
                Ok(k) => println!("      写测试：PUT/GET/DELETE 全通，临时对象已删除（{k}）"),
                Err(e) => {
                    *bad += 1;
                    println!("      写测试：失败 —— {e}");
                }
            }
        } else {
            println!("      写测试：跳过（这个库删不掉对象，不能留垃圾）");
        }
    }
    if usage {
        let u = drv.usage().await;
        println!(
            "      用量：bytes={:?} objects={:?} exact={} {}",
            u.bytes, u.objects, u.exact, u.error
        );
    }
    ok
}

/// 真写一次再删掉：证明 PUT / GET / DELETE 的签名都对。
///
/// 只在**临时前缀** `<prefix>/_selftest_<时间戳>/` 下动，最后必须列一遍确认删干净。
async fn write_probe(drv: &std::sync::Arc<dyn cloud::Driver>, prefix: &str) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let bid = format!("_selftest_{stamp}");
    let payload = b"MANGANEST-SELFTEST".to_vec();
    let key = drv
        .put_page(payload.clone(), &bid, 1, "")
        .await
        .map_err(|e| format!("PUT 失败：{e}"))?;
    let back = drv
        .get_bytes(&key)
        .await
        .map_err(|e| format!("GET 失败：{e}"))?;
    if back != payload {
        let _ = drv.delete(&key).await;
        return Err("读回来的字节和写进去的不一样".to_string());
    }
    drv.delete(&key).await.map_err(|e| format!("DELETE 失败：{e}"))?;
    let head = format!("{prefix}/{bid}/");
    let left = drv
        .list_prefix(&head, 10)
        .await
        .map_err(|e| format!("删除后列不出来：{e}"))?;
    if !left.is_empty() {
        return Err(format!("删完还剩 {} 个对象：{:?}", left.len(), left));
    }
    Ok(key)
}
