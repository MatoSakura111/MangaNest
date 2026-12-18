//! `preroll` —— 起播门。
//!
//! 目标：**不许等**，但也不许让音频先跑、视频链后到（"开头一两秒
//! 口型对不上"）。做法是「先暂停 → 等这一集真的加载完 → 等视频链吐出第一帧
//! → 才放开音频」，全程最多 15s + 2.5s，超时就照常放。
//!
//! 两个代次（generation）解决换集竞态：
//! - [`bump`] 每次 open / 用户命令都 +1，老线程看到代次变了就收手；
//! - [`on_file_loaded`] 把"当前代次已加载"记进 `LOADED` —— 不能拿 `duration`
//!   判，换集时它还留着上一集的值。

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mh_mpv::{self as mpv, Backend};
use std::sync::LazyLock as Lazy;

#[derive(Default)]
struct PrerollSig {
    gen: u64,
    loaded: u64,
    frame: u64,
}

/// 预滚代次。
static PREROLL: AtomicU64 = AtomicU64::new(0);
/// 现在是不是正处在"等首帧"的预滚里（页面据此不把播放键画成暂停）。
static ON: AtomicBool = AtomicBool::new(false);
/// 最近一次 `FILE_LOADED` 属于哪个预滚代次。
static LOADED: AtomicU64 = AtomicU64::new(0);
/// 最近一次由渲染层画出的首帧属于哪个预滚代次。
static FRAME: AtomicU64 = AtomicU64::new(0);
/// 条件变量：加载完、首帧画完、换集、取消全部 0ms 唤醒，不再做 sleep 轮询。
static SIG: Lazy<(Mutex<PrerollSig>, Condvar)> =
    Lazy::new(|| (Mutex::new(PrerollSig::default()), Condvar::new()));
/// 预滚线程句柄。销毁播放器前必须 join（线程里有裸 handle）。
static THREAD: Lazy<Mutex<Option<JoinHandle<()>>>> = Lazy::new(|| Mutex::new(None));

/// 开新一集 / 用户主动操作：代次 +1，老的预滚线程立刻唤醒并作废。
pub fn bump() -> u64 {
    let gen = PREROLL.fetch_add(1, Ordering::SeqCst) + 1;
    let (lock, cv) = &*SIG;
    let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
    g.gen = gen;
    cv.notify_all();
    gen
}

/// 取消当前预滚（用户点了暂停 / 加载出错 / 关闭播放器）。
pub fn cancel() {
    let gen = PREROLL.fetch_add(1, Ordering::SeqCst) + 1;
    ON.store(false, Ordering::SeqCst);
    let (lock, cv) = &*SIG;
    let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
    g.gen = gen;
    cv.notify_all();
}

/// 等上一个预滚线程退出。bump/cancel 会立即唤醒 Condvar，不再空等 sleep 周期。
pub fn join() {
    if let Some(t) = THREAD.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = t.join();
    }
}

pub fn active() -> bool {
    ON.load(Ordering::SeqCst)
}

/// 渲染层检查：这一集已经 FILE_LOADED + 滤镜落定，正等第一帧离屏渲染。
pub fn needs_first_frame() -> bool {
    let gen = PREROLL.load(Ordering::SeqCst);
    ON.load(Ordering::SeqCst)
        && LOADED.load(Ordering::SeqCst) == gen
        && FRAME.load(Ordering::SeqCst) != gen
}

/// 事件线程在 `MPV_EVENT_FILE_LOADED` 且滤镜挂完后调用。
pub fn on_file_loaded() {
    let gen = PREROLL.load(Ordering::SeqCst);
    LOADED.store(gen, Ordering::SeqCst);
    {
        let (lock, cv) = &*SIG;
        let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
        g.loaded = gen;
        cv.notify_all();
    }
    crate::video_surface::notify_render();
}

/// 渲染层已把本集首帧画进纹理并 report_swap：立刻放行起播门。
pub fn on_frame_ready() {
    let gen = PREROLL.load(Ordering::SeqCst);
    if LOADED.load(Ordering::SeqCst) != gen || FRAME.load(Ordering::SeqCst) == gen {
        return;
    }
    FRAME.store(gen, Ordering::SeqCst);
    let (lock, cv) = &*SIG;
    let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
    g.frame = gen;
    cv.notify_all();
}

fn has_video(api: &mpv::Api, h: *mut c_void) -> bool {
    let n = mpv::get_i64(api, h, "track-list/count").unwrap_or(0).clamp(0, 64);
    (0..n).any(|i| {
        mpv::get_string(api, h, &format!("track-list/{i}/type")).as_deref() == Some("video")
    })
}

fn wait_loaded(gen: u64, limit: Duration) {
    let deadline = Instant::now() + limit;
    let (lock, cv) = &*SIG;
    let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
    while g.gen == gen && g.loaded != gen {
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            break;
        }
        let (next, _) = cv
            .wait_timeout(g, remain)
            .unwrap_or_else(|e| e.into_inner());
        g = next;
    }
}

fn wait_first_frame(api: &mpv::Api, h: *mut c_void, gen: u64, limit: Duration) {
    let deadline = Instant::now() + limit;
    let (lock, cv) = &*SIG;
    while PREROLL.load(Ordering::SeqCst) == gen {
        if FRAME.load(Ordering::SeqCst) == gen || mpv::get_double(api, h, "video-pts").is_some() {
            break;
        }
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            break;
        }
        let g = lock.lock().unwrap_or_else(|e| e.into_inner());
        if g.gen != gen || g.frame == gen {
            break;
        }
        let slice = remain.min(Duration::from_millis(40));
        let _ = cv
            .wait_timeout(g, slice)
            .unwrap_or_else(|e| e.into_inner());
    }
}

/// 起播预滚。`gen` 必须是 [`bump`] 的返回值。
pub fn spawn(backend: Arc<Backend>, h_addr: usize, gen: u64) {
    join();
    ON.store(true, Ordering::SeqCst);
    let be = backend.clone();
    let spawned = thread::Builder::new()
        .name("mh-preroll".into())
        .spawn(move || {
            let api = &be.api;
            let h = h_addr as *mut c_void;
            let t0 = Instant::now();
            /* ① 等这一集加载完（FILE_LOADED + 滤镜就绪），Condvar 0ms 唤醒。 */
            wait_loaded(gen, Duration::from_secs(15));
            let loaded_ms = t0.elapsed().as_millis() as u64;
            if PREROLL.load(Ordering::SeqCst) == gen && has_video(api, h) {
                /* ② 等渲染层画完首帧（或 video-pts 出现）。render API 下 video-pts
                   常年为 None，由 video_surface 离屏预绘首帧并立即唤醒，兜底上限 600ms。 */
                crate::video_surface::notify_render();
                wait_first_frame(api, h, gen, Duration::from_millis(600));
            }
            let frame_ms = t0.elapsed().as_millis() as u64;
            if PREROLL.load(Ordering::SeqCst) == gen {
                let _ = mpv::set_prop(api, h, "options/start", "0");
                let _ = mpv::set_prop(api, h, "pause", "no");
                ON.store(false, Ordering::SeqCst);
                tracing::info!(loaded_ms, frame_ms, "起播：加载/首帧");
                crate::libmpv::wake();
            }
        });
    match spawned {
        Ok(t) => {
            *THREAD.lock().unwrap_or_else(|e| e.into_inner()) = Some(t);
        }
        Err(_) => {
            ON.store(false, Ordering::SeqCst);
            mpv::set_prop(&backend.api, h_addr as *mut c_void, "pause", "no").ok();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一个测试里跑完：两个测试并行会互相 bump 代次，断言必炸。
    #[test]
    fn generations_and_loaded_marker() {
        let a = bump();
        let b = bump();
        assert!(b > a);
        cancel();
        let c = bump();
        assert!(c > b);
        assert!(!active());
        ON.store(true, Ordering::SeqCst);
        on_file_loaded();
        assert_eq!(LOADED.load(Ordering::SeqCst), c);
        assert!(needs_first_frame());
        on_frame_ready();
        assert!(!needs_first_frame());
        assert_eq!(FRAME.load(Ordering::SeqCst), c);
        cancel();
    }
}
