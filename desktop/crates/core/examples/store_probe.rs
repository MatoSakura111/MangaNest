//! 互操作探针：读/写一份真实 `data/`，把配置打印成 JSON。
//!
//! 用途只有一个：**验证 store 读写配置的往返一致性**。不是产品代码。
//!
//! ```text
//! cargo run -p mh-core --example store_probe -- <data_dir>
//! cargo run -p mh-core --example store_probe -- <data_dir> '{"startTab":"anime"}'
//! ```

use mh_core::store::Store;

fn die(msg: &str) -> ! {
    eprintln!("{msg}");
    std::process::exit(2)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let Some(dir) = args.get(1) else {
        die("用法: store_probe <data_dir> [patch_json]");
    };

    let st = Store::new(dir);

    if let Some(patch_raw) = args.get(2) {
        let parsed: serde_json::Value = match serde_json::from_str(patch_raw) {
            Ok(v) => v,
            Err(e) => die(&format!("patch 不是合法 JSON：{e}")),
        };
        let Some(map) = parsed.as_object().cloned() else {
            die("patch 必须是 JSON 对象");
        };
        let out = st.save_config(&map);
        let dump = serde_json::to_string_pretty(&serde_json::Value::Object(out))
            .unwrap_or_else(|e| format!("<序列化失败：{e}>"));
        println!("{dump}");
    } else {
        let cfg = st.config();
        let dump = serde_json::to_string_pretty(&serde_json::Value::Object(cfg))
            .unwrap_or_else(|e| format!("<序列化失败：{e}>"));
        println!("{dump}");
    }

    for (name, issue) in st.issues() {
        eprintln!("ISSUE {name} {} {}", issue.status, issue.error);
    }
}
