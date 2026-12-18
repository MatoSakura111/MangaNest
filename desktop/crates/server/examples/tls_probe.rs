//! 验证 native-tls 真的可用（P3 出网的前置）。
//!
//! ```text
//! cargo run -p mh-server --example tls_probe
//! ```

fn main() {
    let rt = match tokio::runtime::Runtime::new() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("建 runtime 失败：{e}");
            std::process::exit(1);
        }
    };
    rt.block_on(async {
        // 直连 + 被墙的两条路各试一次：TLS 栈本身能工作就够了，
        // 具体域名通不通是网络环境的事
        for (label, url) in [
            ("baidu(国内直连)", "https://www.baidu.com/"),
            ("telegram", "https://api.telegram.org/"),
        ] {
            let c = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(12))
                .build()
                .unwrap_or_default();
            match c.get(url).send().await {
                Ok(r) => println!("{label:<18} OK   status={}", r.status()),
                Err(e) => println!("{label:<18} FAIL {e}"),
            }
        }
    });
}
