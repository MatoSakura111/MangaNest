//! `sync` —— 音画偏差采样与校正。
//!
//! - `display-resample` 下音频跟随视频，理论上零漂移；
//! - 每秒算一次 `offset = time-pos - video-pts`，滑动中位数 >60ms 才动
//!   `audio-delay`，每次最多 ±20ms（避免抖）；
//! - P95 写进 state，抽屉显示「音画偏差 12ms」。
//!
//! 注意：`avsync` 属性是 mpv 自己算的（正 = 音频领先），这里用
//! `time-pos - video-pts` 是**另一路独立采样**，两个都看才能区分
//! 「设备缓冲固定延迟」和「视频链越跑越慢」。

use std::collections::VecDeque;

/// 两个时钟的差（毫秒）。正 = 音频领先（视频还没跟上）。
pub fn offset_ms(time_pos: f64, video_pts: f64) -> f64 {
    (time_pos - video_pts) * 1000.0
}

#[derive(Debug)]
pub struct Sync {
    window: VecDeque<f64>,
    cap: usize,
}

impl Default for Sync {
    fn default() -> Self {
        Self::new(120)
    }
}

impl Sync {
    pub fn new(cap: usize) -> Self {
        Self { window: VecDeque::with_capacity(cap), cap: cap.max(8) }
    }

    pub fn push(&mut self, ms: f64) {
        if !ms.is_finite() {
            return;
        }
        if self.window.len() >= self.cap {
            self.window.pop_front();
        }
        self.window.push_back(ms);
    }

    pub fn reset(&mut self) {
        self.window.clear();
    }

    pub fn median(&self) -> f64 {
        median(self.window.iter().copied())
    }

    pub fn p95(&self) -> f64 {
        p95(self.window.iter().copied())
    }

    /// 需要校正时回一个毫秒增量（正 = 把音频往后推）。
    ///
    /// 中位数 <60ms 不动：那是设备缓冲的正常范围，硬校会来回抖。
    pub fn correction(&self) -> Option<f64> {
        if self.window.len() < 8 {
            return None;
        }
        let m = self.median();
        if m.abs() <= 60.0 {
            return None;
        }
        Some(m.clamp(-20.0, 20.0))
    }
}

fn median(it: impl Iterator<Item = f64>) -> f64 {
    let mut v: Vec<f64> = it.collect();
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

fn p95(it: impl Iterator<Item = f64>) -> f64 {
    let mut v: Vec<f64> = it.collect();
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let idx = ((v.len() as f64 - 1.0) * 0.95).round() as usize;
    v[idx.min(v.len() - 1)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offset_sign_is_audio_leads() {
        assert!((offset_ms(10.050, 10.000) - 50.0).abs() < 0.001);
        assert!(offset_ms(9.990, 10.000) < 0.0);
    }

    #[test]
    fn median_handles_even_and_odd() {
        assert_eq!(median([3.0, 1.0, 2.0].into_iter()), 2.0);
        assert_eq!(median([4.0, 1.0, 3.0, 2.0].into_iter()), 2.5);
        assert_eq!(median(std::iter::empty()), 0.0);
    }

    #[test]
    fn small_offset_does_not_trigger_correction() {
        let mut s = Sync::new(32);
        for _ in 0..12 {
            s.push(25.0);
        }
        assert!(s.correction().is_none(), "25ms 是设备缓冲，不该硬校");
    }

    #[test]
    fn big_offset_is_clamped_to_twenty_ms() {
        let mut s = Sync::new(32);
        for _ in 0..12 {
            s.push(220.0);
        }
        assert_eq!(s.correction(), Some(20.0));
    }

    #[test]
    fn needs_enough_samples() {
        let mut s = Sync::new(32);
        s.push(500.0);
        assert!(s.correction().is_none(), "一两拍不够，避免起播时误校");
    }

    #[test]
    fn p95_is_not_max() {
        let mut s = Sync::new(200);
        for i in 0..100 {
            s.push(i as f64);
        }
        assert!((s.p95() - 94.0).abs() < 1.0, "p95={}", s.p95());
    }
}
