//! `health` —— 吞吐监测与降档决策。
//!
//! **唯一可信的信号是丢帧率**。不能用 `time-pos` 推进速度判卡：跑不满时
//! mpv 会丢帧硬追音频，`time-pos` 照样按 1.0× 走（0.4× 的卡顿就是这么
//! 被"看起来正常"掩盖的）。
//!
//! 判据（每 500ms 采一次）：
//!
//! ```text
//! drop_rate = Δframe-drop-count / (target_fps × Δt)
//! Good   drop_rate < 0.5%  &&  rife_fps >= target × 0.95
//! Warn   0.5% ~ 5%
//! Bad    drop_rate > 5% 连续 3 秒        ← 只有这里才降档
//! ```
//!
//! 状态机是纯的：调用方喂 `(drops, now, target, rife_fps)`，它只回判词。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// 样本还不够（第一拍）
    Unknown,
    Good,
    Warn,
    Bad,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Verdict::Unknown => "unknown",
            Verdict::Good => "good",
            Verdict::Warn => "warn",
            Verdict::Bad => "bad",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Reading {
    /// 本窗口丢帧率（0.0 ~ 1.0）
    pub drop_rate: f64,
    pub verdict: Verdict,
    /// 滤镜实际输出帧率 / 目标帧率；没有滤镜时为 1.0
    pub fps_ratio: f64,
}

#[derive(Debug)]
pub struct Monitor {
    prev: Option<(u64, f64)>,
    bad_since: Option<f64>,
    last: Reading,
    degrades: u32,
    last_degrade: f64,
}

impl Default for Monitor {
    fn default() -> Self {
        Self::new()
    }
}

impl Monitor {
    pub fn new() -> Self {
        Self {
            prev: None,
            bad_since: None,
            last: Reading {
                drop_rate: 0.0,
                verdict: Verdict::Unknown,
                fps_ratio: 1.0,
            },
            degrades: 0,
            last_degrade: f64::NEG_INFINITY,
        }
    }

    /// 新一集 / 重挂 vf 后清零：上一集的丢帧不能算到这一集头上。
    pub fn reset(&mut self) {
        self.prev = None;
        self.bad_since = None;
        self.last = Reading {
            drop_rate: 0.0,
            verdict: Verdict::Unknown,
            fps_ratio: 1.0,
        };
        self.degrades = 0;
        self.last_degrade = f64::NEG_INFINITY;
    }

    /// 每 500ms 喂一拍。`now` 是单调秒（调用方自己保证）。
    pub fn sample(&mut self, drops: u64, now: f64, target_fps: f64, rife_fps: f64) -> Reading {
        let Some((pd, pt)) = self.prev else {
            self.prev = Some((drops, now));
            return self.last;
        };
        let dt = now - pt;
        if dt < 0.2 {
            return self.last;
        }
        let dd = drops.saturating_sub(pd);
        self.prev = Some((drops, now));

        let target = if target_fps > 1.0 { target_fps } else { 60.0 };
        let expected = target * dt;
        let rate = if expected > 0.0 { dd as f64 / expected } else { 0.0 };
        let ratio = if rife_fps > 1.0 { rife_fps / target } else { 1.0 };
        let slow = rife_fps > 1.0 && ratio < 0.95;

        let verdict = if rate > 0.05 {
            let since = *self.bad_since.get_or_insert(now);
            let bad_for = now - since;
            if bad_for >= 3.0 {
                Verdict::Bad
            } else {
                Verdict::Warn
            }
        } else {
            self.bad_since = None;
            if rate > 0.005 || slow {
                Verdict::Warn
            } else {
                Verdict::Good
            }
        };
        self.last = Reading {
            drop_rate: (rate * 10000.0).round() / 10000.0,
            verdict,
            fps_ratio: (ratio * 100.0).round() / 100.0,
        };
        self.last
    }
}

#[cfg(test)]
impl Monitor {
    fn verdict(&self) -> Verdict {
        self.last.verdict
    }

    fn degrades(&self) -> u32 {
        self.degrades
    }

    /// 是否该降一档：Bad 且没降满 3 次，且距上次降档 ≥3 秒。
    fn should_degrade(&self, now: f64) -> bool {
        self.last.verdict == Verdict::Bad && self.degrades < 3 && now - self.last_degrade >= 3.0
    }

    /// 降档后调用：清空窗口重新计 3 秒，避免连环降。
    fn note_degrade(&mut self, now: f64) {
        self.degrades += 1;
        self.last_degrade = now;
        self.prev = None;
        self.bad_since = None;
        self.last = Reading {
            drop_rate: 0.0,
            verdict: Verdict::Unknown,
            fps_ratio: 1.0,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_sample_is_unknown() {
        let mut m = Monitor::new();
        assert_eq!(m.sample(0, 0.0, 48.0, 48.0).verdict, Verdict::Unknown);
    }

    #[test]
    fn clean_playback_is_good() {
        let mut m = Monitor::new();
        m.sample(0, 0.0, 48.0, 48.0);
        for i in 1..=6 {
            let r = m.sample(0, i as f64 * 0.5, 48.0, 47.9);
            assert_eq!(r.verdict, Verdict::Good, "第 {i} 拍");
            assert!(r.drop_rate < 0.005);
        }
    }

    #[test]
    fn heavy_drops_need_three_seconds_before_bad() {
        let mut m = Monitor::new();
        m.sample(0, 0.0, 48.0, 48.0);
        let mut bad_at = None;
        for i in 1..=9 {
            let t = i as f64 * 0.5;
            let r = m.sample(i as u64 * 5, t, 48.0, 48.0);
            if r.verdict == Verdict::Bad && bad_at.is_none() {
                bad_at = Some(t);
            }
        }
        let t = bad_at.expect("持续 20% 丢帧必须判 Bad");
        assert!((3.0..=4.5).contains(&t), "Bad 应在第 3 秒后出现，实际 {t}");
    }

    #[test]
    fn low_filter_fps_is_warn_even_without_drops() {
        let mut m = Monitor::new();
        m.sample(0, 0.0, 48.0, 20.0);
        let r = m.sample(0, 0.5, 48.0, 20.0);
        assert_eq!(r.verdict, Verdict::Warn);
        assert!(r.fps_ratio < 0.95);
    }

    #[test]
    fn degrade_is_rate_limited_and_capped() {
        let mut m = Monitor::new();
        m.sample(0, 0.0, 48.0, 48.0);
        for i in 1..=9 {
            m.sample(i as u64 * 6, i as f64 * 0.5, 48.0, 48.0);
        }
        assert!(m.should_degrade(10.0));
        m.note_degrade(10.0);
        assert_eq!(m.verdict(), Verdict::Unknown);
        assert!(!m.should_degrade(11.0), "刚降完 3 秒内不许再降");
        m.note_degrade(14.0);
        m.note_degrade(18.0);
        assert_eq!(m.degrades(), 3);
        assert!(!m.should_degrade(30.0), "降 3 次仍 Bad → 交给调用方关插帧");
    }

    #[test]
    fn reset_forgets_previous_episode() {
        let mut m = Monitor::new();
        m.sample(0, 0.0, 48.0, 48.0);
        m.sample(100, 0.5, 48.0, 48.0);
        m.reset();
        assert_eq!(m.verdict(), Verdict::Unknown);
        assert_eq!(m.degrades(), 0);
    }
}
