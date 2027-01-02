//! 宿主能力的 Tauri 实现（K12 的宿主侧）。
//!
//! 前端看到的仍是 `window.manganest.api.mh_*`（HTTP 垫片转过来的），
//! 这里负责把那些调用落到真实的窗口上。
//!
//! ⚠ 两条来自现版 `shell.py` 的血泪：
//! 1. `mh_shell_move_start()` **松手才回**。所以永远不要在它上面 await，
//!    也不要让 HTTP 层阻塞等它（我们这里是投递到主线程后立即返回）。
//! 2. 最大化要**铺满工作区**（不盖任务栏），不是 `SW_MAXIMIZE` 的默认语义。
//!    Tauri 的 `maximize()` 在 Windows 上走的是工作区，符合要求。
//! 3. 全屏只认**绝对语义**（`on`），翻转语义会永久错位。

use std::sync::{mpsc, Arc};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

use mh_core::store::Store;
use mh_server::host::{arg_bool, arg_str, HostKind, HostOps, HostResult};

/// 主窗口 label（`tauri.conf.json` 里 windows 是空的，由 setup 动态建）。
pub const MAIN: &str = "main";

pub struct TauriHost {
    app: AppHandle,
    /// 与 HTTP 层**共用**的内存配置：拖放登记书源后 `/api/library` 立刻可见。
    store: Arc<Store>,
}

impl TauriHost {
    pub fn new(app: AppHandle, store: Arc<Store>) -> Self {
        Self { app, store }
    }

    fn window(&self) -> Option<tauri::WebviewWindow> {
        self.app.get_webview_window(MAIN)
    }

    /// 给 `update_host` 用：退出进程要 AppHandle，但那个模块不该看见整个字段。
    pub(crate) fn app_handle(&self) -> AppHandle {
        self.app.clone()
    }

    /// 投递到主线程并等结果（建窗口 / 建子窗口必须在这个线程）。
    ///
    /// ⚠ 闭包里**不能**再调会「投递到主线程并等待」的 Tauri 窗口方法
    /// （set_title / show / set_focus / hwnd / scale_factor / is_fullscreen）：
    /// 同线程自等，8 秒后必然超时（2026-11-23 自检定位）。
    fn on_main<T, F>(&self, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let (tx, rx) = mpsc::channel();
        self.app
            .run_on_main_thread(move || {
                let _ = tx.send(f());
            })
            .map_err(|e| format!("投递到主线程失败：{e}"))?;
        rx.recv_timeout(Duration::from_secs(8))
            .map_err(|e| format!("主线程等待超时：{e}"))
    }


    /// 把动作投递到主线程后**立即返回**（窗口 API 必须在创建它的线程上调）。
    fn post<F>(&self, f: F)
    where
        F: FnOnce(&tauri::WebviewWindow) + Send + 'static,
    {
        // 两份 handle：一份用来调用（需要 &self），一份被闭包 move 进去查窗口。
        // 只 clone 一份的话闭包会把唯一的 handle 移走，`run_on_main_thread`
        // 就没有 self 可借了（E0505）。
        let runner = self.app.clone();
        let lookup = self.app.clone();
        let _ = runner.run_on_main_thread(move || {
            if let Some(w) = lookup.get_webview_window(MAIN) {
                f(&w);
            }
        });
    }

    /// `mh_player_warm`：只铺视频背衬（幂等，attach 再调也不花钱），立即返回。
    /// 不在后台线程预建 libmpv handle：旧实现会在 D3D 初始化时卡死并长期占着
    /// `ENSURE_LOCK`，把后续 `mh_player_open` 一起堵死（表现为播放器全播不了）。
    fn warm_player(&self) -> HostResult {
        crate::video_surface::warm()?;
        crate::video_surface::show_backdrop();
        Ok(json!({"ok": true}))
    }

    /// `mh_player_open`：校验请求携带的关闭代次后再交给 libmpv（libmpv 内部还会再校验一次）。
    fn open_player(&self, arg: Option<&Value>) -> HostResult {
        let req = arg.cloned().unwrap_or_else(|| json!({}));
        if let Some(exp) = req.get("closeEpoch").and_then(Value::as_u64) {
            if exp != crate::player::close_epoch() {
                return Ok(json!({
                    "ok": false, "cancelled": true,
                    "error": "已取消：播放器已关闭",
                }));
            }
        }
        match crate::player::open(&self.store, 0, &req) {
            Ok(v) => Ok(v),
            Err(e) if e.contains("已取消") => Ok(json!({
                "ok": false, "cancelled": true, "error": e,
            })),
            Err(e) => Err(e),
        }
    }

    /// 页面内停靠播放器：挂视频区 / 摆位置 / 开 / 控制 / 增强 / 卸下。
    ///
    /// 要求「和详情页联动、有动画地接合」「全屏要能切回来」：
    /// 不再开独立窗口，页面把 `#pdStage` 的矩形发过来，子窗就盖在那块上。
    fn player_call(&self, method: &str, args: &[Value]) -> HostResult {
        match method {
            // 建/复用视频子窗。必须在主线程建窗口；坐标是 CSS px，宿主按 DPI 换物理像素。
            "mh_player_attach" => {
                let r = args.first().cloned().unwrap_or_else(|| json!({}));
                let (x, y, w, h, dpr, vw, vh, rad) = rect_of(&r)?;
                self.on_main(move || {
                    crate::player::window::attach(x, y, w, h, dpr, vw, vh, rad)
                })??;
                /* 视频层（D3D + 合成目标 + 整窗背衬）**当场**起来，不等 mpv。
                   页面从这一刻起怎么挖洞、WebView2 怎么重排，底都是实心黑 ——
                   「初始化播放会透出桌面，干脆一黑到底」。
                   起不来只记日志：没有画面是 mpv 的事，别把 attach 也判失败。 */
                if let Err(e) = crate::video_surface::warm() {
                    tracing::error!(error = %e, "视频层背衬没起来");
                }
                crate::video_surface::show_backdrop();
                Ok(json!({"ok": true}))
            }

            /* 打开播放器时先把背衬铺上：页面已切到 pd-vid（主界面隐藏），
               没有背衬就是"整窗透明、能看见桌面"。幂等，attach 再调一次也不花钱。
               只铺背衬、立即返回，不再预建 libmpv handle（旧实现会卡死占锁，拖垮 /open）。 */
            "mh_player_warm" => self.warm_player(),

            // 只挪位置：页面布局变化（停靠/全屏/窗口缩放）走这条，不重建子窗。
            "mh_player_layout" => {
                let r = args.first().cloned().unwrap_or_else(|| json!({}));
                let (x, y, w, h, dpr, vw, vh, rad) = rect_of(&r)?;
                crate::player::window::set_rect(x, y, w, h, dpr, vw, vh, rad);
                Ok(json!({"ok": true}))
            }

            // 卸下：先停视频层（它会等渲染线程退出），再停 mpv（quit→join→destroy）。
            // 顺序反了就是"渲染线程摸已释放的 mpv handle"，点关闭直接 0xC0000005。
            "mh_player_detach" => {
                crate::video_surface::stop();
                crate::player::close();
                crate::memory_policy::on_player_closed();
                Ok(json!({"ok": true}))
            }

            // 开一集：画面由 render API 画进视频层，不再需要任何窗口句柄。
            // 带 closeEpoch 的请求先校验关闭代次，晚到请求不再把已关闭播放器拉起来。
            "mh_player_open" => self.open_player(args.first()),
            // 打开/关闭代次查询：服务端在飞 open 用它判断是否已被关闭/取代。
            "mh_player_epoch" => player_epoch_info(),

            // 播放控制（暂停/seek/音量/静音/字幕/音轨/速度）。
            "mh_player_cmd" => {
                let action = arg_str(args, 0).unwrap_or("");
                let arg = args.get(1).cloned().unwrap_or(Value::Null);
                if action == "close" {
                    crate::player::save_volume(&self.store);
                    crate::video_surface::stop();
                    crate::player::close();
                    crate::memory_policy::on_player_closed();
                    return Ok(json!({"ok": true}));
                }
                Ok(crate::player::command(action, &arg)?)
            }

            "mh_player_state" => {
                let mut st = crate::player::state();
                if let Some(obj) = st.as_object_mut() {
                    let on = self.store.config().get("pdMini").and_then(Value::as_bool).unwrap_or(true);
                    obj.insert("pdMini".into(), json!(on));
                }
                Ok(st)
            }

            // 右键菜单：**菜单本体已经搬到页面里**（自绘、跟皮肤、能加画面比例）。
            // 宿主只负责把坐标转过去，`mh_player_menu` 这条路已删。
            // 媒体详细信息：右键菜单第一项 / 抽屉里展示（全部读 mpv 只读属性）
            "mh_player_media" => Ok(crate::player::media_info()),

            // 截图存到 图片\MangaNest
            "mh_player_shot" => {
                let dir = std::env::var("USERPROFILE")
                    .map(|h| std::path::PathBuf::from(h).join("Pictures").join("MangaNest"))
                    .unwrap_or_else(|_| std::env::temp_dir());
                match crate::player::screenshot(&dir) {
                    Ok(p) => Ok(json!({"ok": true, "path": p})),
                    Err(e) => Err(e),
                }
            }

            // 载入中藏掉视频窗，让页面里的三点加载动画露出来
            "mh_player_video" => {
                let on = arg_bool(args, 0).unwrap_or(true);
                if on { crate::player::window::show() } else { crate::player::window::hide() }
                Ok(json!({"ok": true}))
            }

            // 全屏切换后把前台/键盘焦点抢回主窗：否则 Esc/F 收不到，
            // 用户看到的就是「全屏无法操作/回归」。
            "mh_player_focus" => {
                if let Some(w) = self.window() {
                    crate::player_dock::focus_main(&w);
                }
                Ok(json!({"ok": true}))
            }

            // 画质增强：改配置 + 立刻对当前 mpv 生效（不重开一集）。
            // `mode`：off / mvt（CPU 插帧）/ rife（GPU 插帧），见 mh_core::anime_player::FRAME_MODES。
            // `super=true` 时 shader 必须已安装；没装就如实报错，让页面先走 install。
            "mh_player_enhance" => self.enhance(args.first()), 

            // 增强自检：加载引擎 DLL 跑合成帧基准，给超分/插帧推荐。
            // 只读片源与硬件，不自动改档；应用推荐由页面上的按钮触发。
            "mh_player_selftest" => crate::player::selftest::run(),

            // 进度条悬停缩略图：抽取本地视频指定时间点的关键帧 JPEG 到缓存文件。
            "mh_player_thumb" => player_thumb(args),

            other if other.starts_with("mh_player_mini") => self.mini_call(other, args),
            other => Err(format!("宿主不支持播放器方法 {other}")),
        }
    }

    /// 小窗（独立 owned 子窗）：进出、尺寸、拖动、显隐、按钮命令转发。
    ///
    /// 进出只切视频合成目标 + 显隐窗口；小窗本身的生命周期/几何换算在
    /// `mini_window.rs`，这里不做 DComp/坐标细节。
    fn mini_call(&self, method: &str, args: &[Value]) -> HostResult {
        match method {
            "mh_player_mini_enter" => {
                let (w, h) = mini_size(args.first());
                let (hwnd, aw, ah) = crate::mini_window::open(&self.app, w, h)?;
                crate::video_surface::hide_backdrop();
                crate::video_surface::set_target(hwnd);
                crate::mini_window::show()?;
                let st = crate::mini_window::resize_state(hwnd);
                Ok(json!({
                    "ok": true, "hwnd": hwnd, "w": aw, "h": ah,
                    "maxW": st.get("maxW").cloned().unwrap_or(json!(320)),
                    "maxH": st.get("maxH").cloned().unwrap_or(json!(180)),
                }))
            }
            "mh_player_mini_leave" => {
                /* 先藏小窗再切回主窗目标并恢复背衬：不出现壳亮着而目标已回主窗。 */
                crate::mini_window::leave()?;
                crate::video_surface::set_target(0);
                crate::video_surface::show_backdrop();
                Ok(json!({"ok": true}))
            }
            "mh_player_mini_resize" => {
                let (w, h) = mini_size(args.first());
                let seq = args.first().and_then(|v| v.get("seq")).and_then(Value::as_u64).unwrap_or(0);
                crate::mini_window::resize(w, h, seq)
            }
            "mh_player_mini_drag" => {
                crate::mini_window::drag(&self.app);
                Ok(json!({"ok": true}))
            }
            "mh_player_mini_visible" => {
                let on = arg_bool(args, 0).unwrap_or(false);
                crate::mini_window::set_visible(on)?;
                Ok(json!({"ok": true}))
            }
            "mh_player_mini_cmd" => {
                let action = arg_str(args, 0).unwrap_or("");
                crate::mini_window::cmd(&self.app, action)?;
                Ok(json!({"ok": true}))
            }
            /* 小窗键盘：把非编辑类按键原样转回主窗，由主窗同一份 keyHandler 处理，
               避免小窗单独维护第二份键表（空格/方向键/f/m 等与主窗一致）。 */
            "mh_player_mini_key" => {
                let info = args.first().cloned().unwrap_or_else(|| json!({}));
                crate::mini_window::key(&self.app, &info)?;
                Ok(json!({"ok": true}))
            }
            other => Err(format!("宿主不支持小窗方法 {other}")),
        }
    }

    /// 插帧档 + 超分一起改，立刻对当前这一集生效。
    ///
    /// 单独拆出来是因为 `player_call` 已经顶到闸门 120 行；而且这段有
    /// "写配置 + 回报"三件事，塞在 match 里读不动。
    ///
    /// 2026-11-25：**不再自动降档/跳过**。4K 选 L 就按 L 挂，显存不够是用户
    /// 自己该看到的代价；抽屉里有实测帧率和掉帧数，他愿意降档再点一下。
    fn enhance(&self, arg: Option<&Value>) -> HostResult {
        let r = arg.cloned().unwrap_or_else(|| json!({}));
        let cfg = self.store.config();
        let mode = mh_core::anime_player::normalize_frame_mode(
            r.get("mode").and_then(Value::as_str).unwrap_or("off"),
        );
        let superres = r.get("super").and_then(Value::as_bool).unwrap_or(false);
        let tier = mh_core::anime_player::normalize_tier(
            r.get("tier").and_then(Value::as_str).unwrap_or("m"),
        );
        let work_h = match r.get("height").and_then(Value::as_i64) {
            Some(v) => mh_core::anime_player::normalize_frame_height(v),
            None => mh_core::anime_player::frame_height(&cfg),
        };
        /* 后端：调用方显式给就用调用方的，否则沿用配置（auto / ncnn / ov）。 */
        let backend = r
            .get("rifeBackend")
            .and_then(Value::as_str)
            .map(mh_core::anime_player::normalize_rife_backend)
            .unwrap_or_else(|| mh_core::anime_player::rife_backend(&cfg));
        let plugins = crate::player_dock::plugins_dir(&self.store);
        let glsl = if superres {
            /* i 卡 + UL：换成 VL 还原 + CAS 的轻量链（见 anime4k_glsl_for_gpu）。
               两边（这里和 libmpv 的 loadfile 路径）必须同一个函数，否则
               "设置里选的"和"播放时挂的"会不是一条链。 */
            mh_core::anime_player::anime4k_glsl_for_gpu(&plugins, tier)
        } else {
            None
        };
        if superres && glsl.is_none() {
            return Err(format!(
                "Anime4K {} 档还没安装（先点一次这个档位，会自动装）",
                tier.to_ascii_uppercase()
            ));
        }
        crate::player::enhance(mode, glsl.as_deref(), tier, work_h, backend)?;
        let mut patch = Map::new();
        patch.insert("animeFrameMode".into(), json!(mode));
        patch.insert("animeSuperRes".into(), json!(superres));
        patch.insert("anime4kTier".into(), json!(tier));
        patch.insert("animeFrameHeight".into(), json!(work_h));
        patch.insert("animeRifeBackend".into(), json!(backend));
        self.store.save_config(&patch);
        Ok(json!({
            "ok": true, "frameMode": mode, "superRes": superres, "tier": tier,
            "frameHeight": work_h, "rifeBackend": backend,
        }))
    }
}

// 拖放 / 入库 / 改分类 / 书源 / 回收站的公共入口在 `mh_server::host::dispatch_drop`。
impl TauriHost {
    /// `mh_shell_info`：`ok` 是 shell.js 的开关，没有它就一个像素都不画。
    fn shell_info(&self) -> HostResult {
        let (maxed, full) = self
            .window()
            .map(|w| {
                (
                    w.is_maximized().unwrap_or(false),
                    w.is_fullscreen().unwrap_or(false),
                )
            })
            .unwrap_or((false, false));
        Ok(json!({
            "ok": true,
            "frameless": true,
            "maximized": maxed,
            "fullscreen": full,
            "supported": self.window().is_some(),
        }))
    }

    /// 窗口 / 全屏这一组（`call` 的三组分派之一）。
    ///
    /// 单独成组的理由和 `player_call` / `drop_call` 一样：`fn call` 的行数
    /// 有 120 行硬线（体积闸门），而窗口组的分支每条都带注释。
    ///
    /// ⚠ `mh_set_fullscreen` / `mh_reader_full` 归窗口组而不是播放器组：
    /// 它们动的是**窗口态**，塞进 `player_call` 会让"关播放器"和"退全屏"
    /// 纠缠在一起（这两条历史上就分不清，别再混）。
    fn shell_call(&self, method: &str, args: &[Value]) -> HostResult {
        match method {
            // 唯一真源：说 false，前端就一个像素都不画
            "mh_shell_info" => self.shell_info(),

            "mh_shell_ctl" => {
                let op = arg_str(args, 0).unwrap_or("").to_ascii_lowercase();
                match op.as_str() {
                    "min" | "minimize" => self.post(|w| {
                        let _ = w.minimize();
                    }),
                    "max" | "maximize" => self.post(|w| {
                        let _ = w.maximize();
                    }),
                    "restore" | "unmax" => self.post(|w| {
                        let _ = w.unmaximize();
                    }),
                    "close" => self.post(|w| {
                        let _ = w.close();
                    }),
                    other => return Err(format!("未知窗口操作：{other}")),
                }
                Ok(Value::Null)
            }

            // 拖动：投递后立即返回。前端**不 await**（现版约定）。
            "mh_shell_move_start" => {
                self.post(|w| {
                    let _ = w.start_dragging();
                });
                Ok(Value::Null)
            }

            "mh_shell_drag" => {
                let edge = arg_str(args, 0).unwrap_or("");
                // 拿 HWND 后自己跑缩放循环（frameless 下系统循环不启动）。
                // 这个调用会阻塞到松手，但 HTTP 层已经用 spawn_blocking 兜住。
                let hwnd = self
                    .window()
                    .and_then(|w| w.hwnd().ok())
                    .map(|h| h.0 as isize)
                    .ok_or_else(|| "还没有窗口，无法缩放".to_string())?;
                crate::win_resize::resize_loop(hwnd, edge)?;
                Ok(Value::Null)
            }

            /* 深浅色切到系统层：标题栏 / 边框要跟 body.dark 一起变，
               否则浅色界面配深色标题栏（2026-11-24 之前一直是空实现，
               用户看到的就是"边框和整个软件不是一套"）。 */
            "mh_shell_theme" | "mh_shell_theme_set" => {
                let dark = args
                    .first()
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(h) = self.window().and_then(|w| w.hwnd().ok()) {
                    crate::win_frame::theme(h.0 as isize, dark);
                }
                Ok(Value::Null)
            }

            "mh_shell_geom" => {
                let Some(w) = self.window() else {
                    return Err("还没有窗口".into());
                };
                let pos = w.outer_position().map_err(|e| e.to_string())?;
                let size = w.outer_size().map_err(|e| e.to_string())?;
                let scale = w.scale_factor().unwrap_or(1.0);
                Ok(json!({
                    "x": pos.x, "y": pos.y, "w": size.width, "h": size.height,
                    "scale": (scale * 1000.0).round() / 1000.0,
                    "max": w.is_maximized().unwrap_or(false),
                    "full": w.is_fullscreen().unwrap_or(false),
                }))
            }

            // 真全屏。**绝对语义**：只认传进来的 on。
            "mh_set_fullscreen" => {
                let on = arg_bool(args, 0).unwrap_or(false);
                self.post(move |w| {
                    crate::player::window::fullscreen(w, on);
                });
                Ok(Value::Null)
            }

            /* 阅读器全屏：**先整屏盖住，再改窗口，最后淡出**。
               为什么不能只调 set_fullscreen：窗口从小变大那一下，窗口外的桌面
               在网页里盖不住，用户看到的就是“窗口跳了一下”。幕必须在宿主。
               三个参数：on / opening / 底色（阅读器当前底色，#rrggbb）。 */
            "mh_reader_full" => {
                let on = arg_bool(args, 0).unwrap_or(false);
                let opening = arg_bool(args, 1).unwrap_or(false);
                let color = arg_str(args, 2).unwrap_or("#000000");
                // 过场这 1 秒按住内存回收：EmptyWorkingSet 会把刚 JIT 的代码
                // 和 WebView2 一起换出去，8ms 一步的淡入就会跳步（现版教训）。
                mh_core::memtrim::hold(1.0);
                self.reader_full(on, opening, color)
            }

            // 两个文件选择器自带大段注释，再分一层（120 行硬线）。
            "mh_pick_folder" | "mh_pick_sub" | "mh_pick_save" => self.pick_call(method, args),

            other => Err(format!("宿主不支持方法 {other}")),
        }
    }

    /// 阅读器全屏过场：整屏幕 → 改窗口 → 淡出。
    ///
    /// 与旧版 `shell.py::mh_reader_full` 同一条结构：
    ///   · `opening=true`：阅读器还没挂层。一帧压满幕色，返回后前端才 `readerRender`，
    ///     所以“层出现”必然晚于“幕盖满”；再 90ms 淡出。
    ///   · `opening=false`：画面已经在。50ms 淡到不透明 → 改窗口 → 停 30ms →
    ///     120ms 淡回。F 键进出、关阅读器都走这条，方向对称。
    ///
    /// 返回时机：窗口**已经到目标态**才返回。前端据此决定“现在可以把层摘掉/挂上”，
    /// 不靠 sleep 猜时序。淡出留给后台线程，HTTP 不陪它等。
    fn reader_full(&self, on: bool, opening: bool, color: &str) -> HostResult {
        /* 同一时刻只允许一个过场：F 还没落地就按 Esc（或者关阅读器）时，
           退出必须排在它后面。否则第二个调用会在窗口还没变时判成
           “已经是要的状态”直接返回，窗口就留在全屏了。 */
        static FULL_SEQ: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = FULL_SEQ.lock().unwrap_or_else(|e| e.into_inner());

        let Some(w) = self.window() else {
            return Ok(Value::Null);
        };
        // 已经是目标态：什么都不做（`mh_reader_full` 是绝对语义）。
        if w.is_fullscreen().unwrap_or(false) == on {
            return Ok(Value::Null);
        }
        let main = w.hwnd().map(|h| h.0 as isize).map_err(|e| e.to_string())?;

        // 建窗必须在 UI 线程；之后的所有调用都只碰 HWND，可以在 blocking 线程做。
        let hwnd = match self.on_main(move || crate::win_curtain::prepare(main)) {
            Ok(Ok(h)) if h != 0 => h,
            Ok(Ok(_)) => 0,
            Ok(Err(e)) | Err(e) => {
                tracing::warn!(error = %e, "全屏幕没建起来，退回直接切窗口");
                0
            }
        };
        if hwnd == 0 {
            self.post(move |w| crate::player::window::fullscreen(w, on));
            return Ok(Value::Null);
        }

        let gen = match crate::win_curtain::cover(hwnd, opening, color) {
            Ok(g) => g,
            Err(e) => {
                tracing::warn!(error = %e, "全屏幕没盖上，退回直接切窗口");
                self.post(move |w| crate::player::window::fullscreen(w, on));
                return Ok(Value::Null);
            }
        };

        // 让这一帧真的出屏，再动窗口。开场已经先停过一拍，这里少等一点。
        std::thread::sleep(Duration::from_millis(if opening { 8 } else { 4 }));

        self.post(move |w| crate::player::window::fullscreen(w, on));

        // 等窗口真的到目标态。幕是整屏的，窗口怎么变都看不见；
        // 这一步只保证“淡出”发生在几何稳定之后。
        let deadline = std::time::Instant::now() + Duration::from_millis(1500);
        loop {
            if self.window().and_then(|w| w.is_fullscreen().ok()) == Some(on) {
                break;
            }
            if std::time::Instant::now() >= deadline {
                tracing::warn!(on, "等全屏状态超时，照常淡出");
                break;
            }
            std::thread::sleep(Duration::from_millis(8));
        }

        // 真全屏会把主窗抬到最前，幕要重新压回最上层。
        crate::win_curtain::raise(hwnd);

        /* 「这动画太长了吧，能不能快点」→「那就再压试试吧」。
           510ms → 260ms → 200ms（50 + 30 + 120）。
           2026-11-29：120 → 170 无感、220 仍“闪光弹”、400 “好多了但不自然”。
           结论是曲线不是时长：线性恒速爬亮像播幻灯片，前端窗口态那条
           （230ms + easeOutCubic）才是用户认可的样子。降到 320 并把幕的淡出
           也换成 easeOutCubic（见 win_curtain::ramp 的 `ease_out`）。
           窗口态（非全屏）仍走前端 ANIM.flipClose 的 230ms。 */
        let (hold, ms) = if opening { (16, 90) } else { (30, 320) };
        crate::win_curtain::reveal(hwnd, gen, hold, ms);
        Ok(Value::Null)
    }

    /// 原生选文件 / 选字幕（`shell_call` 的子组）。
    ///
    /// ⚠ 不能用 IFileOpenDialog/IFileDialog：在这台机器上 `Show()` 会静默终止
    /// 进程（2026-11-24 真机复现）。pick_folder 用 SHBrowseForFolderW、pick_file
    /// 用 GetOpenFileNameW，都自带消息泵，可以在 spawn_blocking 线程直接调。
    /// 都**阻塞到用户关掉对话框**；取消回空路径（前端 `if (r.path)`：空 = 取消）。
    fn pick_call(&self, method: &str, args: &[Value]) -> HostResult {
        let initial = arg_str(args, 0).unwrap_or("").to_string();
        let hwnd = self
            .window()
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let path = match method {
            "mh_pick_folder" => crate::pick_folder::pick_folder(hwnd, &initial)?,
            "mh_pick_sub" => crate::pick_folder::pick_file(
                hwnd,
                &initial,
                "选择外挂字幕",
                "字幕文件",
                &["srt", "ass", "ssa", "vtt"],
            )?,
            /* 另存为：arg0 是建议文件名（默认 manganest-snapshot-YYYY-MM-DD.json）。
               同样走传统 GetSaveFileNameW，避免 IFileDialog::Show 静默退出。 */
            "mh_pick_save" => crate::pick_folder::pick_save(hwnd, &initial, "导出配置备份")?,
            other => return Err(format!("宿主不支持方法 {other}")),
        };
        Ok(json!({"ok": true, "path": path}))
    }
}

impl HostOps for TauriHost {
    fn kind(&self) -> HostKind {
        HostKind::Desktop
    }

    fn call(&self, method: &str, args: &[Value]) -> HostResult {
        if let Some(res) = mh_server::host::dispatch_drop(&self.store, method, args, true) {
            return res;
        }
        match method {
            // 窗口组 / 播放器组各自成组：`call` 只做分派，
            // 保持在 120 行硬线以内（体积闸门 `rs_size_check`）。
            m if is_shell_method(m) => self.shell_call(m, args),
            m if m.starts_with("mh_player") => self.player_call(m, args),
            // 更新与安装：单独一组，理由同上面两组（`call` 有 120 行硬线）。
            m if is_update_method(m) => match m {
                "mh_install_info" => self.install_info(),
                "mh_update_install" => self.update_install(args),
                "mh_update_open_page" => self.update_open_page(args),
                other => Err(format!("宿主不支持方法 {other}")),
            },

            other => {
                // 未知方法要留痕：静默返回 null 会让前端以为成功
                tracing::warn!(method = other, "未知宿主方法");
                Err(format!("宿主不支持方法 {other}"))
            }
        }
    }
}

/// 播放器打开/关闭代次（服务端在飞 open 守卫用）。
fn player_epoch_info() -> HostResult {
    Ok(json!({
        "ok": true,
        "epoch": crate::player::open_epoch(),
        "closeEpoch": crate::player::close_epoch(),
    }))
}

/// 小窗尺寸参数（逻辑 px）：缺省 320×180，非正数按缺省。
fn mini_size(v: Option<&Value>) -> (f64, f64) {
    let n = |k: &str, d: f64| {
        v.and_then(|x| x.get(k))
            .and_then(Value::as_f64)
            .filter(|x| x.is_finite() && *x > 0.0)
            .unwrap_or(d)
    };
    (n("w", 320.0), n("h", 180.0))
}

/// 页面发来的视频区矩形（CSS px）。缺字段/非正数直接报错 —— 别拿 0 去建窗。
/// 页面矩形 + 它自己的 devicePixelRatio（宿主只做「原点 + CSS×dpr」）。
/// 进度条悬停缩略图：抽取本地视频指定时间点的关键帧 JPEG 到缓存文件。
fn player_thumb(args: &[Value]) -> HostResult {
    let path = arg_str(args, 0).unwrap_or("");
    let sec = args.get(1).and_then(Value::as_f64).unwrap_or(0.0);
    let out = arg_str(args, 2).unwrap_or("");
    if path.is_empty() || out.is_empty() {
        return Err("缺缩略图参数".into());
    }
    let p = crate::player::thumb::extract_to_file(path, sec, std::path::Path::new(out))?;
    Ok(json!({"ok": true, "path": p.to_string_lossy()}))
}

fn rect_of(v: &Value) -> Result<(f64, f64, f64, f64, f64, f64, f64, f64), String> {
    let n = |k: &str| {
        v.get(k)
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("视频区矩形缺 {k}"))
    };
    let (x, y, w, h) = (n("x")?, n("y")?, n("w")?, n("h")?);
    let dpr = v.get("dpr").and_then(Value::as_f64).unwrap_or(1.0);
    /* 页面视口（CSS px）：宿主用「客户区物理宽 ÷ vw」算真实缩放，
       不信任 devicePixelRatio（本机它报 1.8，实测排版比例 1.2）。 */
    let vw = v.get("vw").and_then(Value::as_f64).unwrap_or(0.0);
    let vh = v.get("vh").and_then(Value::as_f64).unwrap_or(0.0);
    /* 播放器圆角（CSS px）：视频窗是矩形，不裁的话四个直角会从
       WebView2 的圆角外面露出来。全屏时页面传 0。 */
    let rad = v.get("r").and_then(Value::as_f64).unwrap_or(0.0);
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0
        || ![x, y, dpr, vw, vh, rad].iter().all(|v| v.is_finite())
    {
        return Err(format!("视频区矩形非有限值或尺寸无效：{w}×{h}"));
    }
    Ok((x, y, w, h, dpr, vw, vh, rad))
}

/// 窗口组的方法名（`call` 用它分流到 `shell_call`）。
///
/// ⚠ `mh_set_fullscreen` / `mh_reader_full` 也归窗口组：它们动的是窗口态，
/// 不是播放器 —— 塞进 player_call 会让"关播放器"和"退全屏"纠缠在一起。
/// 更新与安装组的方法名（`call` 用它分流到 `update_host`）。
fn is_update_method(m: &str) -> bool {
    matches!(
        m,
        "mh_install_info" | "mh_update_install" | "mh_update_open_page"
    )
}

fn is_shell_method(m: &str) -> bool {
    matches!(
        m,
        "mh_shell_info"
            | "mh_shell_ctl"
            | "mh_shell_move_start"
            | "mh_shell_drag"
            | "mh_shell_theme"
            | "mh_shell_theme_set"
            | "mh_shell_geom"
            | "mh_set_fullscreen"
            | "mh_reader_full"
            | "mh_pick_folder"
            | "mh_pick_sub"
            | "mh_pick_save"
    )
}