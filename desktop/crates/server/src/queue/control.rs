use super::*;

impl Queue {
    // ---------------- 开跑 / 暂停 ----------------
    pub fn start(self: &Arc<Self>, state: Arc<AppState>) -> bool {
        if self
            .flags
            .running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            self.flags.paused.store(false, Ordering::Relaxed);
            return false;
        }
        if !self.lock().iter().any(|i| i.status == "pending") {
            self.flags.running.store(false, Ordering::SeqCst);
            self.set_message("没有待上传的书");
            return false;
        }
        self.flags.paused.store(false, Ordering::Relaxed);
        self.flags.cancel.store(false, Ordering::Relaxed);
        self.set_message("");
        let q = Arc::clone(self);
        tokio::spawn(async move { run(state, q).await });
        true
    }
    pub fn pause(&self) -> bool {
        if !self.flags.running.load(Ordering::Relaxed) {
            return false;
        }
        self.flags.paused.store(true, Ordering::Relaxed);
        self.set_message("已暂停（当前这一页传完就停）");
        true
    }
    pub fn resume(self: &Arc<Self>, state: Arc<AppState>) -> bool {
        self.flags.paused.store(false, Ordering::Relaxed);
        if self.flags.running.load(Ordering::Relaxed) {
            self.set_message("");
            return true;
        }
        self.start(state)
    }
    pub fn cancel(&self) -> bool {
        if !self.flags.running.load(Ordering::Relaxed) {
            return false;
        }
        self.flags.cancel.store(true, Ordering::Relaxed);
        self.set_message("正在停止（当前这一页传完就停）…");
        true
    }
}

pub(super) async fn run(state: Arc<AppState>, q: Arc<Queue>) {
    let mut message = "全部完成";
    loop {
        if q.cancelled() {
            message = "已取消（剩下的没传）";
            break;
        }
        if q.paused() {
            message = "已暂停";
            break;
        }
        let Some(item) = q.pick() else { break };
        let outcome = process(&state, &q, item.id, &item).await;
        q.save();
        // 移除「正在跑的这一本」会请求 cancel：它已经不在队列里了，
        // 这时清掉 cancel 继续跑剩下的，不要把整条队列一起停掉。
        if outcome == Outcome::Cancelled && !q.lock().iter().any(|i| i.id == item.id) {
            q.flags.cancel.store(false, Ordering::Relaxed);
            continue;
        }
        if matches!(outcome, Outcome::Paused | Outcome::Cancelled) {
            message = if outcome == Outcome::Paused {
                "已暂停"
            } else {
                "已取消（剩下的没传）"
            };
            break;
        }
    }
    q.flags.running.store(false, Ordering::Relaxed);
    q.flags.cancel.store(false, Ordering::Relaxed);
    q.set_current("");
    q.set_message(message);
}
