//! 只读探针：扫给定目录（空 = 所有固定磁盘），打印归组结果。**不写任何文件**。
//!
//! 排障 / 结果核对用：
//! `cargo run -p mh-core --example anime_probe -- "F:/Anime"`

use std::path::PathBuf;

use mh_core::anime;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let roots: Vec<PathBuf> = if args.is_empty() {
        anime::fixed_drives().iter().map(PathBuf::from).collect()
    } else {
        args.iter().map(PathBuf::from).collect()
    };
    let mut files = Vec::new();
    for r in &roots {
        eprintln!("扫 {}", r.display());
        anime::walk_dir(r, &[], &[], &|| false, &mut |f| files.push(f), &mut || {});
    }
    let series = anime::group(&files, &[], &[]);
    println!("files={} series={}", files.len(), series.len());
    for s in series {
        println!(
            "{} | {} | {}集 | {} 字节 | tag={}",
            s.name, s.dir, s.count, s.bytes, s.tag
        );
        for e in &s.eps {
            println!("    s{}e{}  {}", e.s, e.e, e.name);
        }
    }
}
