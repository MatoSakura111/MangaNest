//! 文件系统相关：目录选择器、新建文件夹、打开所在目录、默认路径。
//!
//! 这些端点不碰书库账本，但前端选目录全靠它们。两条边界：
//! 1. `list_dir` 只读**一层**名字（不打开图片、不进子目录），选择器要秒回；
//! 2. `mkdir` 的父目录必须真的存在 —— 路径拼错时 `create_dir_all` 会把中间层一起造出来，
//!    那已经不是用户按下按钮时看到的那一屏了，属于"背着他建东西"。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::media;

use crate::state::AppState;

use mh_core::store::s;

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| {
            let d = std::env::var_os("HOMEDRIVE")?;
            let p = std::env::var_os("HOMEPATH")?;
            Some(PathBuf::from(format!(
                "{}{}",
                d.to_string_lossy(),
                p.to_string_lossy()
            )))
        })
        .unwrap_or_else(|| PathBuf::from("C:\\"))
}

/// `POST /api/browse {initial}` —— 桌面宿主优先弹**系统**文件夹对话框；
/// 没有桌面能力（服务化/远程/测试）才回 `needInternal` 让前端走自绘选择器。
///
/// 顺序不能反：旧版无条件 `needInternal`，于是 Tauri 桌面壳里也永远显示那套
/// 自绘磁盘列表 —— 用户明确说那是废弃方案，要 Windows 原生对话框。
pub async fn post_browse(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let initial = s(body.get("initial"));
    let host = state.host.clone();
    let got = tokio::task::spawn_blocking(move || {
        host.call("mh_pick_folder", &[json!(initial)])
    })
    .await;

    match got {
        // 宿主有桌面能力：取消时 path 为空串，前端当"取消"处理。
        Ok(Ok(v)) => {
            let path = v
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            axum::Json(json!({"path": path})).into_response()
        }
        Ok(Err(e)) => {
            // NullHost / 非 Windows：明确告诉前端"这里没有原生对话框"，别当成取消。
            tracing::debug!(error = %e, "宿主没有原生选目录，回退自绘选择器");
            axum::Json(json!({"needInternal": true})).into_response()
        }
        Err(e) => {
            tracing::warn!(error = %e, "原生选目录任务失败，回退自绘选择器");
            axum::Json(json!({"needInternal": true})).into_response()
        }
    }
}

/// 这一层自己是不是一本书：直接放着多少张图 / 多少个压缩包。
/// 读不到就回 -1（**不装成 0** —— 假 0 会让用户以为"这层没图"）。
fn dir_kind(dir: &Path) -> (i64, i64) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return (-1, -1);
    };
    let (mut images, mut archives) = (0i64, 0i64);
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if media::is_image_name(&name) {
            images += 1;
        } else if !media::arch_kind(&name).is_empty() {
            archives += 1;
        }
    }
    (images, archives)
}

fn shortcuts(cfg: &Map<String, Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for (key, label) in [("mangaRoot", "漫画主目录"), ("downloadRoot", "下载目录")] {
        let v = s(cfg.get(key));
        if !v.is_empty() {
            out.push(json!({"name": label, "path": v}));
        }
    }
    let home = home_dir();
    out.push(json!({"name": "用户目录", "path": home.to_string_lossy()}));
    let desk = home.join("Desktop");
    if desk.is_dir() {
        out.push(json!({"name": "桌面", "path": desk.to_string_lossy()}));
    }
    out
}

/// `GET /api/list_dir?path=&files=1` —— 目录选择器。
pub async fn get_list_dir(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let cfg = state.config();
    let mut path = params.get("path").cloned().unwrap_or_default();
    if path.trim().is_empty() {
        path = {
            let m = s(cfg.get("mangaRoot"));
            if m.is_empty() { home_dir().to_string_lossy().to_string() } else { m }
        };
    }
    let want_files = params.get("files").map(|v| v == "1").unwrap_or(false);
    let root = match std::path::absolute(&path) {
        Ok(p) => p,
        Err(_) => PathBuf::from(&path),
    };
    let out = tokio::task::spawn_blocking(move || {
        let mut out = Map::new();
        out.insert("path".into(), json!(root.to_string_lossy()));
        out.insert("parent".into(), json!(""));
        out.insert("dirs".into(), json!([]));
        out.insert("files".into(), json!([]));
        out.insert("shortcuts".into(), json!(shortcuts(&cfg)));
        out.insert(
            "drives".into(),
            json!(mh_core::anime::logical_drives()
                .into_iter()
                .map(|d| json!({"name": d.trim_end_matches('\\'), "path": d}))
                .collect::<Vec<_>>()),
        );
        out.insert("error".into(), json!(""));
        out.insert("images".into(), json!(0));
        out.insert("archives".into(), json!(0));
        if let Some(parent) = root.parent() {
            if parent != root {
                out.insert("parent".into(), json!(parent.to_string_lossy()));
            }
        }
        if !root.is_dir() {
            out.insert("error".into(), json!("目录不存在或不可读"));
            return out;
        }
        let (images, archives) = dir_kind(&root);
        out.insert("images".into(), json!(images));
        out.insert("archives".into(), json!(archives));

        let Ok(rd) = std::fs::read_dir(&root) else {
            out.insert("error".into(), json!("目录读不了"));
            return out;
        };
        let mut names: Vec<String> = rd
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| !n.starts_with('.'))
            .collect();
        names.sort_by_cached_key(|a| media::natkey(a));
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        for n in names {
            let full = root.join(&n);
            if full.is_dir() {
                let (im, ar) = dir_kind(&full);
                dirs.push(json!({
                    "name": n, "path": full.to_string_lossy(),
                    "count": im.max(0) + ar.max(0), "images": im, "archives": ar,
                }));
            } else if want_files {
                let kind = media::arch_kind(&n);
                if !kind.is_empty() {
                    let bytes = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
                    files.push(json!({
                        "name": n, "path": full.to_string_lossy(), "kind": kind, "bytes": bytes,
                    }));
                }
            }
        }
        out.insert("dirs".into(), Value::Array(dirs));
        out.insert("files".into(), Value::Array(files));
        out
    })
    .await
    .unwrap_or_else(|_| {
        let mut m = Map::new();
        m.insert("error".into(), json!("列目录任务失败"));
        m
    });
    axum::Json(Value::Object(out)).into_response()
}

/// `POST /api/mkdir {path,name}` —— 在选择器**当前这一层**建一个空文件夹。
pub async fn post_mkdir(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let cfg = state.config();
    let mut base = s(body.get("path"));
    if base.is_empty() {
        base = {
            let m = s(cfg.get("mangaRoot"));
            if m.is_empty() { home_dir().to_string_lossy().to_string() } else { m }
        };
    }
    let base = std::path::absolute(&base)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(base);
    if !Path::new(&base).is_dir() {
        return crate::json_fail(format!("这一层不存在：{base}"));
    }
    let name = s(body.get("name"))
        .trim_matches(['\\', '/'])
        .to_string();
    if name.is_empty() {
        return crate::json_fail("文件夹名不能为空");
    }
    if name == "." || name == ".." || name.chars().count() > 60 {
        return crate::json_fail("这个名字不能用（不能带 \\ / : * ? \" < > |，也不要太长）");
    }
    if name.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')) {
        return crate::json_fail("这个名字不能用（不能带 \\ / : * ? \" < > |，也不要太长）");
    }
    let dest = Path::new(&base).join(&name);
    if dest.is_dir() {
        return axum::Json(json!({"ok": false, "error": format!("这一层已经有「{name}」了"), "exists": true}))
            .into_response();
    }
    if dest.exists() {
        return crate::json_fail(format!("同名文件已经存在（不是文件夹）：{name}"));
    }
    // 不写 create_dir_all：父目录刚刚判过存在，真撞上了就该报错，别静默成功
    match std::fs::create_dir(&dest) {
        Ok(_) => axum::Json(json!({
            "ok": true, "name": name, "path": dest.to_string_lossy(),
        }))
        .into_response(),
        Err(e) => crate::json_fail(format!("建不出来：{e}")),
    }
}

/// `POST /api/reveal {path,ensure}` —— 在资源管理器里定位（只打开，不动文件）。
pub async fn post_reveal(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let mut p = s(body.get("path"));
    if p.is_empty() {
        return crate::json_fail("没给路径");
    }
    // 「只在线上看」的番还没有本地目录：ensure 就先建出来（仅允许在合法扫描根/下载根内创建）
    if body.get("ensure").and_then(Value::as_bool).unwrap_or(false) && !Path::new(&p).exists() {
        let cfg = state.store.config();
        let mut roots = mh_core::library::scan_roots(&cfg);
        roots.extend(mh_core::anime::anime_scan_roots(&cfg, &state.data_dir));
        let dl_root = s(cfg.get("downloadRoot"));
        if !dl_root.is_empty() {
            roots.push(dl_root);
        }
        let target = Path::new(&p);
        let has_dotdot = target
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir));
        let mut anc = Some(target);
        while let Some(cur) = anc {
            if cur.exists() {
                break;
            }
            anc = cur.parent();
        }
        let allowed_create = !has_dotdot
            && anc.is_some_and(|a| mh_core::paths::is_under_any_root(a, &roots));
        if !allowed_create {
            return crate::json_fail("拒绝在非托管目录外创建文件夹");
        }
        let _ = std::fs::create_dir_all(target);
    }
    if !Path::new(&p).exists() {
        return crate::json_fail(format!("路径不存在：{p}"));
    }
    let is_dir = Path::new(&p).is_dir();
    p = p.replace('/', "\\");
    let spawned = if is_dir {
        std::process::Command::new("explorer.exe").arg(&p).spawn()
    } else {
        // `/select,` 必须和路径拼成**同一个参数**，拆开就变成打开默认位置
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{p}"))
            .spawn()
    };
    match spawned {
        Ok(_) => axum::Json(json!({"ok": true})).into_response(),
        Err(e) => crate::json_fail(e.to_string()),
    }
}

/// `GET /api/paths/defaults` —— 软件目录下的默认库路径（向导/设置页填空用）。
pub async fn get_paths_defaults(State(state): State<Arc<AppState>>) -> Response {
    let app = state
        .data_dir
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| state.data_dir.clone());
    // 界面上要显示成 Windows 路径（`D:/tmp\manga` 这种混排会让用户以为填错了）
    let win = |p: &Path| p.to_string_lossy().replace('/', "\\");
    axum::Json(json!({
        "app": win(&app),
        "mangaRoot": win(&state.data_dir.join("manga")),
        // 动画主目录和下载落点是同一个地方（`download`），不再另给 `anime/`
        "animeRoot": win(&app.join("download")),
        "downloadRoot": win(&app.join("download")),
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;

    fn state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let d = std::env::temp_dir().join(format!("mh-fs-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            d.clone(),
            Arc::new(NullHost),
            Hub::real());
        (st, d)
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }

    fn touch(dir: &Path, name: &str) {
        std::fs::write(dir.join(name), b"x").unwrap();
    }

    #[tokio::test]
    async fn list_dir_reports_books_and_archives() {
        let (st, d) = state("list");
        let lib = d.join("lib");
        let book = lib.join("某漫画");
        std::fs::create_dir_all(&book).unwrap();
        for i in 1..=3 {
            touch(&book, &format!("{i}.png"));
        }
        touch(&lib, "合集.zip");
        std::fs::create_dir_all(lib.join(".hidden")).unwrap();
        let mut q = HashMap::new();
        q.insert("path".to_string(), lib.to_string_lossy().to_string());
        q.insert("files".to_string(), "1".to_string());
        let v = body_json(get_list_dir(State(st), Query(q)).await).await;
        assert_eq!(v["error"], "");
        assert_eq!(v["images"], 0);
        assert_eq!(v["archives"], 1);
        let dirs = v["dirs"].as_array().unwrap();
        assert_eq!(dirs.len(), 1, "点目录不该出现：{v}");
        assert_eq!(dirs[0]["name"], "某漫画");
        assert_eq!(dirs[0]["images"], 3);
        let files = v["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["kind"], "zip");
        assert!(v["drives"].as_array().unwrap().iter().any(|x| x["path"] == "C:\\"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn mkdir_validates_and_creates() {
        let (st, d) = state("mkdir");
        let base = d.join("lib");
        std::fs::create_dir_all(&base).unwrap();
        let call = |name: &str| {
            let st = Arc::clone(&st);
            let base = base.clone();
            let name = name.to_string();
            async move {
                let mut b = Map::new();
                b.insert("path".into(), json!(base.to_string_lossy()));
                b.insert("name".into(), json!(name));
                body_json(post_mkdir(State(st), axum::Json(b)).await).await
            }
        };
        assert_eq!(call("").await["ok"], false);
        assert_eq!(call("a/b").await["ok"], false);
        assert_eq!(call("..").await["ok"], false);
        let ok = call("新分类").await;
        assert_eq!(ok["ok"], true, "{ok}");
        assert!(base.join("新分类").is_dir());
        assert_eq!(call("新分类").await["exists"], true);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn reveal_and_defaults() {
        let (st, d) = state("reveal");
        let mut b = Map::new();
        b.insert("path".into(), json!(d.join("没这个").to_string_lossy()));
        let v = body_json(post_reveal(State(Arc::clone(&st)), axum::Json(b)).await).await;
        assert_eq!(v["ok"], false, "不存在的路径不许调 explorer");

        // 生产里 data_dir = <app>/data，默认路径的 app 是它的上一级
        let base = std::env::temp_dir().join(format!("mh-fs-def-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let app = base.join("app");
        let data = app.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let st2 = AppState::with_cloud(
            PathBuf::from("web"),
            data,
            Arc::new(NullHost),
            Hub::real());
        let v = body_json(get_paths_defaults(State(st2)).await).await;
        assert_eq!(v["app"], app.to_string_lossy().as_ref());
        let mr = v["mangaRoot"].as_str().unwrap();
        assert!(mr.ends_with("data\\manga") || mr.ends_with("data/manga"));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn browse_falls_back_to_internal_picker_without_host() {
        // NullHost = 没有桌面会话：必须回 needInternal，而不是把"没有对话框"
        // 伪装成"用户取消了"（那会让前端静默什么都不做）。
        let (st, d) = state("browse");
        let v = body_json(post_browse(State(st), axum::Json(Map::new())).await).await;
        assert_eq!(v["needInternal"], true);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn dir_kind_distinguishes_missing_empty_and_mixed() {
        let (_, d) = state("dir-kind");
        assert_eq!(dir_kind(&d.join("nope")), (-1, -1));

        let empty = d.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(dir_kind(&empty), (0, 0));

        let mixed = d.join("mixed");
        std::fs::create_dir_all(mixed.join("sub")).unwrap();
        touch(&mixed, "01.jpg");
        touch(&mixed, "02.WEBP");
        touch(&mixed, "vol1.cbz");
        touch(&mixed, "readme.txt");
        assert_eq!(dir_kind(&mixed), (2, 1));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn shortcuts_includes_configured_roots_only_when_present() {
        let mut cfg = Map::new();
        let s0 = shortcuts(&cfg);
        assert!(s0.iter().any(|x| x["name"] == "用户目录"));
        assert!(!s0.iter().any(|x| x["name"] == "漫画主目录"));
        assert!(!s0.iter().any(|x| x["name"] == "下载目录"));

        cfg.insert("mangaRoot".into(), json!("D:\\manga"));
        cfg.insert("downloadRoot".into(), json!("D:\\dl"));
        let s1 = shortcuts(&cfg);
        assert!(s1.iter().any(|x| x["name"] == "漫画主目录" && x["path"] == "D:\\manga"));
        assert!(s1.iter().any(|x| x["name"] == "下载目录" && x["path"] == "D:\\dl"));
    }

    #[tokio::test]
    async fn list_dir_handles_missing_dir_natural_sort_and_files_flag() {
        let (st, d) = state("list-edge");
        let mut q_missing = HashMap::new();
        q_missing.insert("path".into(), d.join("no-such-dir").to_string_lossy().into());
        let vm = body_json(get_list_dir(State(Arc::clone(&st)), Query(q_missing)).await).await;
        assert!(!vm["error"].as_str().unwrap_or("").is_empty());
        assert!(vm["dirs"].as_array().unwrap().is_empty());
        assert!(vm["files"].as_array().unwrap().is_empty());

        let lib = d.join("lib");
        std::fs::create_dir_all(lib.join("vol10")).unwrap();
        std::fs::create_dir_all(lib.join("vol2")).unwrap();
        touch(&lib, "pack.zip");
        let mut q_no_files = HashMap::new();
        q_no_files.insert("path".into(), lib.to_string_lossy().into());
        let vf = body_json(get_list_dir(State(st), Query(q_no_files)).await).await;
        assert_eq!(vf["error"], "");
        assert_eq!(vf["archives"], 1);
        assert!(vf["files"].as_array().unwrap().is_empty(), "files!=1 不返回文件列表");
        let names: Vec<&str> = vf["dirs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x["name"].as_str())
            .collect();
        assert_eq!(names, vec!["vol2", "vol10"], "应按自然序排序");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn mkdir_rejects_bad_parent_invalid_names_and_file_collision() {
        let (st, d) = state("mkdir-edge");
        let base = d.join("lib");
        std::fs::create_dir_all(&base).unwrap();
        touch(&base, "taken");

        let call = |parent: PathBuf, name: String| {
            let st = Arc::clone(&st);
            async move {
                let mut b = Map::new();
                b.insert("path".into(), json!(parent.to_string_lossy()));
                b.insert("name".into(), json!(name));
                body_json(post_mkdir(State(st), axum::Json(b)).await).await
            }
        };

        // 不存在的父目录不得 create_dir_all
        let missing_parent = d.join("nope").join("nested");
        assert_eq!(call(missing_parent.clone(), "x".into()).await["ok"], false);
        assert!(!missing_parent.exists());

        // 各类非法名与路径穿越
        for bad in [
            ".",
            "..",
            "/../",
            "///",
            "a\\b",
            "C:foo",
            "a*b",
            "a?b",
            "a<b",
            "a>b",
            "a\"b",
            "a|b",
        ] {
            let r = call(base.clone(), bad.into()).await;
            assert_eq!(r["ok"], false, "应当拒绝非法文件夹名 {bad:?}: {r}");
        }
        assert_eq!(call(base.clone(), "a".repeat(61)).await["ok"], false);

        // 边界 60 字符合法
        let len60 = "b".repeat(60);
        assert_eq!(call(base.clone(), len60.clone()).await["ok"], true);
        assert!(base.join(&len60).is_dir());

        // 首尾斜杠会剥离后创建
        assert_eq!(call(base.clone(), "/trimmed/".into()).await["ok"], true);
        assert!(base.join("trimmed").is_dir());

        // 同名普通文件存在时拒绝且不标记 exists:true
        let col = call(base.clone(), "taken".into()).await;
        assert_eq!(col["ok"], false);
        assert!(col.get("exists").is_none(), "{col}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn reveal_guards_empty_traversal_and_unmanaged_roots() {
        let (st, d) = state("reveal-guard");
        let root = d.join("manga");
        let sibling = d.join("manga2");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let mut cfg = st.store.config();
        cfg.insert("mangaRoot".into(), json!(root.to_string_lossy()));
        st.store.save_config(&cfg);

        let call = |path: String, ensure: bool| {
            let st = Arc::clone(&st);
            async move {
                let mut b = Map::new();
                b.insert("path".into(), json!(path));
                b.insert("ensure".into(), json!(ensure));
                body_json(post_reveal(State(st), axum::Json(b)).await).await
            }
        };

        assert_eq!(call(String::new(), false).await["ok"], false);
        assert_eq!(call(String::new(), true).await["ok"], false);

        // .. 穿越必须拒绝且不能创建目录
        let trav = root.join("sub").join("..").join("..").join("manga2").join("evil");
        let r_trav = call(trav.to_string_lossy().into(), true).await;
        assert_eq!(r_trav["ok"], false, "{r_trav}");
        assert!(!sibling.join("evil").exists());

        // 同前缀兄弟目录不在 mangaRoot 之下
        let sib_new = sibling.join("escaped");
        let r_sib = call(sib_new.to_string_lossy().into(), true).await;
        assert_eq!(r_sib["ok"], false, "{r_sib}");
        assert!(!sib_new.exists());

        // 托管目录外的任意目录拒绝创建
        let outside = d.join("outside").join("dir");
        let r_out = call(outside.to_string_lossy().into(), true).await;
        assert_eq!(r_out["ok"], false, "{r_out}");
        assert!(!outside.exists());

        // 相对路径拒绝创建
        let r_rel = call("relative\\dir".into(), true).await;
        assert_eq!(r_rel["ok"], false, "{r_rel}");

        let _ = std::fs::remove_dir_all(&d);
    }
}
