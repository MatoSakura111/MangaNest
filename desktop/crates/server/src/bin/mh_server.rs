//! `mh-server`：无窗口启动，同时也是**网页版**。
//!
//! 用途有四个，都很实际：
//! 1. **黄金样本对比**：它不需要窗口，`golden_check.py` 直接打端口。
//! 2. **排障**：窗口出问题时，先确认 HTTP 层是否正常。
//! 3. **网页版**：`--host 0.0.0.0 --token …` 之后手机/平板/另一台电脑用浏览器打开。
//! 4. **P6 之后的正式形态**：那时 `src-tauri` 只是它的一个启动器。
//!
//! 网页版的宿主是 [`WebHost`]：文件动作真实现，窗口与播放器明确报不支持，
//! 播放交给浏览器（`/api/anime/stream`）。
//!
//! ```text
//! mh-server --web <dir> --data <dir> [--port 8790]
//! ```

use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::Arc;

use mh_server::host_web::WebHost;
use mh_server::port::{bind_on, bind_preferred, DEFAULT_PORT, PORT_SPAN};
use mh_server::state::{resolve_dirs, AppState};

struct Args {
    web: Option<PathBuf>,
    data: Option<PathBuf>,
    port: u16,
    /// 监听地址。默认回环；`--host 0.0.0.0` 就是网页版 / 手机连。
    host: Ipv4Addr,
    /// 访问令牌。不给就自动生成并写进 `data/auth.json`。
    token: Option<String>,
    /// 明确同意"对外监听且不加认证"。**默认不许**，见 `main` 的检查。
    allow_no_auth: bool,
    /// 启动后自动打开默认浏览器（发布包双击入口用）。
    open: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        web: None,
        data: None,
        port: DEFAULT_PORT,
        host: Ipv4Addr::LOCALHOST,
        token: None,
        allow_no_auth: false,
        open: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--web" => args.web = Some(PathBuf::from(it.next().ok_or("--web 缺参数")?)),
            "--data" => args.data = Some(PathBuf::from(it.next().ok_or("--data 缺参数")?)),
            "--port" => {
                let v = it.next().ok_or("--port 缺参数")?;
                args.port = v.parse().map_err(|_| format!("端口不是数字：{v}"))?;
            }
            "--host" => {
                let v = it.next().ok_or("--host 缺参数")?;
                args.host = v
                    .parse()
                    .map_err(|_| format!("--host 需要 IPv4 地址（如 0.0.0.0）：{v}"))?;
            }
            "--token" => args.token = Some(it.next().ok_or("--token 缺参数")?),
            "--allow-no-auth" => args.allow_no_auth = true,
            "--open" => args.open = true,
            "--help" | "-h" => {
                println!(
                    "mh-server --web <dir> --data <dir> [--port {}]\n\
                     \n\
                     网页版 / 手机连（对外监听必须带令牌）：\n\
                     \x20 --host 0.0.0.0            监听所有网卡\n\
                     \x20 --token <至少 8 个字符>    访问令牌（不给则自动生成到 data/auth.json）\n\
                     \x20 --allow-no-auth           明确同意对外监听但不要认证（危险）\n\
                     \x20 --open                    启动后自动打开默认浏览器",
                    DEFAULT_PORT
                );
                std::process::exit(0);
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    Ok(args)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,mh_server=debug".into()),
        )
        .init();

    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("参数错误：{e}");
            std::process::exit(2);
        }
    };

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));
    let (web_default, data_default) = resolve_dirs(&exe_dir, args.data.as_deref());
    let web = args.web.unwrap_or(web_default);
    let data = args.data.unwrap_or(data_default);

    if !web.is_dir() {
        eprintln!("web 目录不存在：{}", web.display());
        std::process::exit(2);
    }
    std::fs::create_dir_all(&data).ok();

    // ---- 对外监听 = 必须有认证 ----
    //
    // 这个判据放在**绑定端口之前**：宁可起不来，也不能先开一个裸奔的端口再检查。
    // 裸奔的代价不是"别人能看你的漫画"，而是 `/api/config` 回明文密钥、
    // `/api/list_dir` 能列主机任意目录、`/api/library/delete` 能删书。
    let want_auth = require_auth(args.host, args.allow_no_auth);

    let auth = if want_auth {
        match mh_server::auth::Auth::load(&data, args.token.as_deref()) {
            Ok(a) => a,
            Err(e) => {
                eprintln!("认证初始化失败：{e}");
                std::process::exit(2);
            }
        }
    } else {
        mh_server::auth::Auth::disabled()
    };

    // P1 起配置由 Store 统一管理（Store 自己读盘并处理损坏/备份），
    // 这里不再单独加载 ConfigDoc。
    //
    // 网页版宿主与 HTTP 层**共用同一个 Store**：改分类 / 书源登记 / 回收站
    // 都要落到同一份内存配置上，否则「登记成功但书架没有」。
    let store = mh_server::state::open_store(&data);
    let host = Arc::new(WebHost::new(store.clone()));
    let state = AppState::with_store(web.clone(), data.clone(), host, store, auth);

    let bound = if args.host.is_loopback() {
        bind_preferred(args.port, PORT_SPAN).await
    } else {
        bind_on(args.host, args.port, PORT_SPAN).await
    };
    let (listener, port) = match bound {
        Ok(v) => v,
        Err(e) => {
            eprintln!("端口绑定失败：{e}");
            std::process::exit(1);
        }
    };

    let local = listener
        .local_addr()
        .unwrap_or_else(|_| std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
    println!("LISTEN http://{local}/");
    println!("WEB    {}", web.display());
    println!("DATA   {}", data.display());
    if args.open {
        /* 等 axum 真正开始 accept 再开浏览器：listener 已 bind，但 serve 还没跑。
           350ms 是冷启动留的余量；打不开最多是浏览器自己重试，不会影响服务。 */
        let url = format!("http://{local}/");
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(350));
            open_browser(&url);
        });
    }
    // 令牌只在控制台打印（本机可见）。**不要**把它塞进 HTTP 响应或日志文件。
    if state.auth.enabled() {
        println!("AUTH   on（局域网访问需要令牌）");
        if let Some(t) = state.auth.token_of() {
            println!("TOKEN  {t}");
        }
        if !args.host.is_loopback() {
            println!("       手机/网页打开：http://<本机局域网 IP>:{port}/");
        }
    } else {
        println!("AUTH   off（只监听回环，仅本机可访问）");
    }

    if let Err(e) = mh_server::serve(state, listener).await {
        eprintln!("服务退出：{e}");
        std::process::exit(1);
    }
}
/// 对外监听且没认证 → 直接拒绝启动。返回本次是否启用认证。
///
/// 必须在 bind 之前调用：先开端口再检查，中间那段时间就是裸奔窗口。
fn require_auth(host: Ipv4Addr, allow_no_auth: bool) -> bool {
    let exposed = !host.is_loopback();
    let want_auth = exposed && !allow_no_auth;
    if exposed && !want_auth {
        eprintln!(
            "拒绝启动：--host {host} 是对外监听，但没有认证。\n\
             \n\
             同网段的任何人都能调 /api/config（回明文密钥）、/api/list_dir（列你的磁盘）、\n\
             /api/library/delete（删你的书）。\n\
             \n\
             要做网页版/手机连，请带令牌：\n\
             \x20 mh-server --host 0.0.0.0 --token <至少 8 个字符>\n\
             \n\
             确实不要认证（例如已经在可信反代后面自己做了鉴权）：\n\
             \x20 mh-server --host 0.0.0.0 --allow-no-auth"
        );
        std::process::exit(2);
    }
    want_auth
}

/// `--open`：把实际绑定地址交给系统默认浏览器。
#[cfg(windows)]
fn open_browser(url: &str) {
    // `start` 的第一个引号参数会被当成窗口标题；显式给空标题
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .spawn();
}

#[cfg(not(windows))]
fn open_browser(url: &str) {
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}
