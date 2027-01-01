use super::*;

pub(super) const BAD_CHARS: &str = "<>:\"/\\|?*";

/// 合并下载里的一本（多本合成一个 zip / PDF / 图集目录时按传入顺序逐本取页）。
#[derive(Clone)]
pub(super) struct JobPart {
    pub(super) title: String,
    pub(super) path: String,
    pub(super) store: String,
    pub(super) file_id: String,
    pub(super) page_files: Vec<(usize, String)>,
    pub(super) kind: String,
}

/// 一次「下载」里的一本。
#[derive(Clone)]
pub struct Job {
    pub id: u64,
    pub title: String,
    pub path: String,
    pub format: String,
    pub dest: String,
    pub status: String,
    pub pages: usize,
    pub done: usize,
    pub bytes: u64,
    pub out: String,
    pub error: String,
    // ---- 内部：入队那一刻从账本抄下来，跑的时候不再读账本 ----
    pub(super) store: String,
    pub(super) file_id: String,
    pub(super) page_files: Vec<(usize, String)>,
    pub(super) kind: String,
    /// 非空 = 合并任务：多本按顺序拼进同一个 zip / PDF / 图集目录（其余字段取第一本兜底）。
    pub(super) parts: Vec<JobPart>,
}

impl Job {
    pub(super) fn view(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "format": self.format,
            "status": self.status,
            "pages": self.pages,
            "done": self.done,
            "bytes": self.bytes,
            "out": self.out,
            "error": self.error,
            "merged": !self.parts.is_empty(),
        })
    }
}

pub(super) enum Stop {
    Cancelled,
    Failed(String),
}

/// 下载流水线（单例挂在 `AppState` 上）。
#[derive(Default)]
pub struct Downloads {
    pub(super) items: Mutex<Vec<Job>>,
    pub(super) running: AtomicBool,
    pub(super) cancel: AtomicBool,
    pub(super) message: Mutex<String>,
}

impl Downloads {
    pub fn new() -> Self {
        Self::default()
    }
    // ---------------------------------------------------------------- 对前端
    pub fn snapshot(&self) -> Value {
        let items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        let views: Vec<Value> = items.iter().map(Job::view).collect();
        let done = items.iter().filter(|i| i.status == "done").count();
        let error = items.iter().filter(|i| i.status == "error").count();
        let pages: usize = items.iter().map(|i| i.pages).sum();
        json!({
            "running": self.running.load(Ordering::SeqCst),
            "message": self.message.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            "items": views,
            "total": items.len(),
            "done": done,
            "error": error,
            "pages": pages,
        })
    }
    /// 入队。同一本 + 同一格式还在跑/排队就不重复加。返回 `(入队数, 跳过的书名)`。
    pub fn add(&self, books: &[Value], dest: &str, fmt: &str, idx: &Index) -> (usize, Vec<String>) {
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        let mut live: HashSet<(u64, String)> = items
            .iter()
            .filter(|i| matches!(i.status.as_str(), "pending" | "running"))
            .map(|i| (i.id, i.format.clone()))
            .collect();
        let mut added = 0;
        let mut dup = Vec::new();
        for b in books {
            let id = b.get("id").and_then(Value::as_u64).unwrap_or(0);
            let path = b
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let title = b
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| {
                    Path::new(&path)
                        .file_name()
                        .map(|x| x.to_string_lossy().to_string())
                        .unwrap_or_else(|| path.clone())
                });
            if !live.insert((id, fmt.to_string())) {
                dup.push(title);
                continue;
            }
            let rec = idx.get(&path).unwrap_or_default();
            let page_files = refs_of(rec.get("pageFiles"));
            items.push(Job {
                id,
                title,
                path,
                format: fmt.to_string(),
                dest: dest.to_string(),
                status: "pending".into(),
                pages: 0,
                done: 0,
                bytes: 0,
                out: String::new(),
                error: String::new(),
                store: rec
                    .get("store")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                file_id: rec
                    .get("fileId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                page_files,
                kind: rec
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                parts: Vec::new(),
            });
            added += 1;
        }
        (added, dup)
    }
    pub fn start(self: &Arc<Self>, state: Arc<AppState>) -> bool {
        if self.running.swap(true, Ordering::SeqCst) {
            return false;
        }
        let has_pending = self
            .items
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|i| i.status == "pending");
        if !has_pending {
            self.running.store(false, Ordering::SeqCst);
            self.set_message("没有待下载的书");
            return false;
        }
        self.cancel.store(false, Ordering::SeqCst);
        self.set_message("");
        let rt = tokio::runtime::Handle::current();
        let me = Arc::clone(self);
        // 长任务放 OS 线程：云端取回在这里 block_on，写盘也是同步的
        std::thread::spawn(move || me.run(rt, state));
        true
    }
    pub fn cancel(&self) -> bool {
        if !self.running.load(Ordering::SeqCst) {
            return false;
        }
        self.cancel.store(true, Ordering::SeqCst);
        self.set_message("正在停止下载…");
        true
    }
    pub fn clear_finished(&self) {
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        items.retain(|i| matches!(i.status.as_str(), "pending" | "running"));
    }
    // ---------------------------------------------------------------- 内部
    pub(super) fn set_message(&self, msg: impl Into<String>) {
        *self.message.lock().unwrap_or_else(|e| e.into_inner()) = msg.into();
    }
    pub(super) fn job(&self, id: u64) -> Option<Job> {
        self.items
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|it| it.id == id)
            .cloned()
    }
    /// 改一条任务的字段。**只在持锁期间改内存**，不做 IO。
    pub(super) fn patch(&self, id: u64, f: impl FnOnce(&mut Job)) {
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(it) = items.iter_mut().find(|it| it.id == id) {
            f(it);
        }
    }
    pub(super) fn take_pending(&self) -> Option<Job> {
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        let it = items.iter_mut().find(|i| i.status == "pending")?;
        it.status = "running".into();
        Some(it.clone())
    }
    pub(super) fn run(self: Arc<Self>, rt: tokio::runtime::Handle, state: Arc<AppState>) {
        loop {
            let Some(job) = self.take_pending() else { break };
            let job_id = job.id;
            match self.one(&rt, &state, job_id, &job) {
                Ok(()) => self.patch(job_id, |it| it.status = "done".into()),
                Err(Stop::Failed(e)) => {
                    self.patch(job_id, |it| {
                        it.status = "error".into();
                        it.error = e;
                    });
                    self.drop_partial(job_id);
                }
                Err(Stop::Cancelled) => {
                    self.patch(job_id, |it| {
                        it.status = "cancelled".into();
                        it.error = "已取消".into();
                    });
                    self.drop_partial(job_id);
                    // 取消是"这一批到此为止"：剩下的不能继续挂 pending，
                    // 否则队列球永远显示还有 N 个没干完
                    let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
                    for rest in items.iter_mut().filter(|x| x.status == "pending") {
                        rest.status = "cancelled".into();
                        rest.error = "已取消".into();
                    }
                    break;
                }
            }
        }
        self.running.store(false, Ordering::SeqCst);
        self.cancel.store(false, Ordering::SeqCst);
        let items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        let ok_n = items.iter().filter(|i| i.status == "done").count();
        let bad_n = items.iter().filter(|i| i.status == "error").count();
        let msg = if bad_n == 0 {
            format!("下载结束：成功 {ok_n} 本")
        } else {
            format!("下载结束：成功 {ok_n} 本，失败 {bad_n} 本")
        };
        drop(items);
        self.set_message(msg);
    }
    pub(super) fn one(
        &self,
        rt: &tokio::runtime::Handle,
        state: &Arc<AppState>,
        job_id: u64,
        job: &Job,
    ) -> Result<(), Stop> {
        if !job.parts.is_empty() {
            return self.one_merged(rt, state, job_id, job);
        }
        let real = job.path.split('#').next().unwrap_or(&job.path).to_string();
        let src = if Path::new(&real).exists() {
            real
        } else {
            self.fetch(rt, state, job_id, job)?
        };
        let bytes = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        self.patch(job_id, |it| it.bytes = bytes);

        match job.format.as_str() {
            "zip" => self.land_zip(job_id, job, &src),
            "pdf" => self.land_pdf(job_id, job, &src),
            _ => self.land_folder(job_id, job, &src),
        }
    }
    /// 盘上没有 → 从云端取回到 `data/tmp`。整包走 `fileId`，逐页走 `pageFiles`
    /// （断了的页只补缺的那几张 —— 下次再点「下载」接着来）。
    pub(super) fn fetch(
        &self,
        rt: &tokio::runtime::Handle,
        state: &Arc<AppState>,
        job_id: u64,
        job: &Job,
    ) -> Result<String, Stop> {
        let dir = state
            .data_dir
            .join("tmp")
            .join(format!("dl_{}", book_id_str(&job.path)));
        std::fs::create_dir_all(&dir).map_err(|e| Stop::Failed(format!("建临时目录失败：{e}")))?;
        let cfg = state.config();
        let drv = rt
            .block_on(state.cloud.driver(&cfg, &job.store))
            .map_err(|e| Stop::Failed(format!("取回失败：{e}")))?;

        if !job.file_id.is_empty() {
            let ext = if job.kind == "pdf" { ".pdf" } else { ".zip" };
            let dest = dir.join(format!("pack{ext}"));
            if dest.is_file()
                && std::fs::metadata(&dest)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                return Ok(dest.to_string_lossy().to_string());
            }
            self.patch(job_id, |it| it.done = 0);
            rt.block_on(drv.get_to(&job.file_id, &dest))
                .map_err(|e| Stop::Failed(format!("从「{}」取回失败：{e}", drv.label())))?;
            return Ok(dest.to_string_lossy().to_string());
        }

        if job.page_files.is_empty() {
            return Err(Stop::Failed("这本书既不在盘上、也没有云端记录".to_string()));
        }
        let total = job.page_files.len();
        self.patch(job_id, |it| it.pages = total);
        for (k, (no, rf)) in job.page_files.iter().enumerate() {
            self.stop()?;
            let dest = dir.join(format!("p{no:04}.jpg"));
            if dest.is_file()
                && std::fs::metadata(&dest)
                    .map(|m| m.len() > 0)
                    .unwrap_or(false)
            {
                continue;
            }
            self.set_message(format!(
                "{} · 从「{}」取回 {}/{}",
                job.title,
                drv.label(),
                k + 1,
                total
            ));
            rt.block_on(drv.get_to(rf, &dest)).map_err(|e| {
                Stop::Failed(format!("从「{}」取回第 {no} 张失败：{e}", drv.label()))
            })?;
        }
        Ok(dir.to_string_lossy().to_string())
    }
    // ---------------------------------------------------------------- 三种落地
    pub(super) fn land_folder(&self, job_id: u64, job: &Job, src: &str) -> Result<(), Stop> {
        let out = free_path(&Path::new(&job.dest).join(safe_name(&job.title)));
        // 先写同卷临时目录，全部成功再原子改名成最终目录：崩在写页途中只会留下
        // `.part-dir-*` 临时物，扫描器会跳过，不会把半截图集当正片入库。
        let tmp = temp_sibling(&out, job_id, true);
        if tmp.exists() {
            let _ = std::fs::remove_dir_all(&tmp);
        }
        std::fs::create_dir_all(&tmp).map_err(|e| Stop::Failed(format!("建临时目录失败：{e}")))?;
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        let res = (|| -> Result<(), Stop> {
            let list = pages::blocking_io(|| pages::page_list(src, &[], &job.path))
                .map_err(Stop::Failed)?;
            if list.is_empty() {
                return Err(Stop::Failed("这本书里没有图片".to_string()));
            }
            self.patch(job_id, |it| it.pages = list.len());
            let mut used: HashSet<String> = HashSet::new();
            for (n, p) in list.iter().enumerate() {
                self.stop()?;
                pages::blocking_io(|| -> Result<(), Stop> {
                    let data = pages::read_page(src, &p.src).ok_or_else(|| {
                        Stop::Failed(format!("第 {} 页读不出来（文件可能坏了）", n + 1))
                    })?;
                    let name = page_name(&mut used, &p.name, n, &data);
                    std::fs::write(tmp.join(&name), &data)
                        .map_err(|e| Stop::Failed(format!("写第 {} 页失败：{e}", n + 1)))
                })?;
                self.tick(job_id, job, n + 1);
            }
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(e);
        }
        mh_core::atomic::atomic_rename(&tmp, &out).map_err(|e| {
            let _ = std::fs::remove_dir_all(&tmp);
            Stop::Failed(format!("图集落盘失败：{e}"))
        })
    }
    pub(super) fn land_zip(&self, job_id: u64, job: &Job, src: &str) -> Result<(), Stop> {
        let out = free_path(&Path::new(&job.dest).join(format!("{}.zip", safe_name(&job.title))));
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        // 本来就是 zip 且不是分话书 → 原样复制（不重打包，保留原压缩与文件名）
        if !job.path.contains('#') && media::arch_kind(src) == "zip" {
            return self.copy_file(job_id, src, &out);
        }
        // 重建 zip 也先写同卷 `.part` 临时文件，刷盘成功后再原子改名。
        let tmp = temp_sibling(&out, job_id, false);
        let res = (|| -> Result<(), Stop> {
            let list = pages::page_list(src, &[], &job.path).map_err(Stop::Failed)?;
            if list.is_empty() {
                return Err(Stop::Failed("这本书里没有图片".to_string()));
            }
            self.patch(job_id, |it| it.pages = list.len());
            let f = std::fs::File::create(&tmp)
                .map_err(|e| Stop::Failed(format!("建 zip 失败：{e}")))?;
            let mut zw = zip::ZipWriter::new(f);
            // STORED：漫画页已经是 JPEG，deflate 只会白烧 CPU
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let mut used: HashSet<String> = HashSet::new();
            for (n, p) in list.iter().enumerate() {
                self.stop()?;
                let data = pages::read_page(src, &p.src).ok_or_else(|| {
                    Stop::Failed(format!("第 {} 页读不出来（文件可能坏了）", n + 1))
                })?;
                let name = page_name(&mut used, &p.name, n, &data);
                zw.start_file(name, opts)
                    .map_err(|e| Stop::Failed(format!("写 zip 失败：{e}")))?;
                {
                    use std::io::Write;
                    zw.write_all(&data)
                        .map_err(|e| Stop::Failed(format!("写 zip 失败：{e}")))?;
                }
                self.tick(job_id, job, n + 1);
            }
            let _ = zw.finish().map_err(|e| Stop::Failed(format!("收尾 zip 失败：{e}")))?;
            sync_file(&tmp).map_err(|e| Stop::Failed(format!("落盘 zip 失败：{e}")))?;
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        mh_core::atomic::atomic_rename(&tmp, &out).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            Stop::Failed(format!("压缩包落盘失败：{e}"))
        })
    }
}

impl Downloads {
    pub(super) fn land_pdf(&self, job_id: u64, job: &Job, src: &str) -> Result<(), Stop> {
        let out = free_path(&Path::new(&job.dest).join(format!("{}.pdf", safe_name(&job.title))));
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        if !job.path.contains('#') && media::arch_kind(src) == "pdf" {
            return self.copy_file(job_id, src, &out);
        }
        let tmp = temp_sibling(&out, job_id, false);
        let res = (|| -> Result<(), Stop> {
            let list = pages::page_list(src, &[], &job.path).map_err(Stop::Failed)?;
            if list.is_empty() {
                return Err(Stop::Failed("这本书里没有图片".to_string()));
            }
            self.patch(job_id, |it| it.pages = list.len());
            let f = std::fs::File::create(&tmp)
                .map_err(|e| Stop::Failed(format!("建 PDF 失败：{e}")))?;
            let mut w = PdfWriter::new(f).map_err(|e| Stop::Failed(format!("建 PDF 失败：{e}")))?;
            for (n, p) in list.iter().enumerate() {
                self.stop()?;
                let data = pages::read_page(src, &p.src).ok_or_else(|| {
                    Stop::Failed(format!("第 {} 页读不出来（文件可能坏了）", n + 1))
                })?;
                // 已经是标准 JPEG 就直塞（不重压）；否则按原尺寸重编成 JPEG
                let jpg = match jpeg_info(&data) {
                    Some((_, _, 1)) | Some((_, _, 3)) => data,
                    _ => render::to_jpeg(&data, u32::MAX, 92)
                        .ok_or_else(|| Stop::Failed(format!("第 {} 页转不成 JPEG", n + 1)))?,
                };
                let (wpx, hpx, comps) = jpeg_info(&jpg)
                    .ok_or_else(|| Stop::Failed(format!("第 {} 页不是能用的 JPEG", n + 1)))?;
                if !w
                    .add_jpeg(&jpg, wpx, hpx, comps)
                    .map_err(|e| Stop::Failed(format!("写 PDF 失败：{e}")))?
                {
                    return Err(Stop::Failed(format!("第 {} 页塞不进 PDF", n + 1)));
                }
                self.tick(job_id, job, n + 1);
            }
            w.finish().map_err(|e| Stop::Failed(format!("收尾 PDF 失败：{e}")))?;
            sync_file(&tmp).map_err(|e| Stop::Failed(format!("落盘 PDF 失败：{e}")))?;
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        mh_core::atomic::atomic_rename(&tmp, &out).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            Stop::Failed(format!("PDF 落盘失败：{e}"))
        })
    }
    /// 原样复制（本来就是包的书）。分块写，顺带报字节进度、每块之间可取消。
    pub(super) fn copy_file(&self, job_id: u64, src: &str, out: &Path) -> Result<(), Stop> {
        use std::io::{Read, Write};
        let tmp = temp_sibling(out, job_id, false);
        let res = (|| -> Result<(), Stop> {
            self.patch(job_id, |it| {
                it.pages = 1;
                it.done = 0;
            });
            let total = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0).max(1);
            let mut r =
                std::fs::File::open(src).map_err(|e| Stop::Failed(format!("读源文件失败：{e}")))?;
            let mut w = std::fs::File::create(&tmp)
                .map_err(|e| Stop::Failed(format!("写目标文件失败：{e}")))?;
            let mut buf = vec![0u8; 1 << 20];
            let mut got: u64 = 0;
            loop {
                self.stop()?;
                let n = r
                    .read(&mut buf)
                    .map_err(|e| Stop::Failed(format!("读源文件失败：{e}")))?;
                if n == 0 {
                    break;
                }
                w.write_all(&buf[..n])
                    .map_err(|e| Stop::Failed(format!("写目标文件失败：{e}")))?;
                got += n as u64;
                self.patch(job_id, |it| {
                    it.bytes = got;
                    it.done = usize::from(got >= total);
                });
            }
            w.sync_all()
                .map_err(|e| Stop::Failed(format!("落盘目标文件失败：{e}")))?;
            self.patch(job_id, |it| {
                it.bytes = got;
                it.done = 1;
            });
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        mh_core::atomic::atomic_rename(&tmp, out).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            Stop::Failed(format!("目标文件落盘失败：{e}"))
        })
    }
    pub(super) fn tick(&self, job_id: u64, job: &Job, done: usize) {
        let total = self.job(job_id).map(|j| j.pages).unwrap_or(job.pages);
        self.patch(job_id, |it| it.done = done);
        self.set_message(format!("{} · {done}/{total} 页", job.title));
    }
    pub(super) fn stop(&self) -> Result<(), Stop> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        Ok(())
    }
    /// 删半成品 —— 留一个残包比报错更让人以为"下好了"。
    /// 只删这一轮自己刚建的那个路径（`free_path` 保证之前不存在）。
    pub(super) fn drop_partial(&self, job_id: u64) {
        let Some(job) = self.job(job_id) else { return };
        let out = job.out;
        if out.is_empty() {
            return;
        }
        let p = Path::new(&out);
        let _ = if p.is_dir() {
            std::fs::remove_dir_all(p)
        } else if p.is_file() {
            std::fs::remove_file(p)
        } else {
            Ok(())
        };
        self.patch(job_id, |it| it.out.clear());
    }
}

/// 同卷临时路径：`.{最终名}.part-<job_id>` / `.part-dir-<job_id>`。
/// 与最终名同目录（同卷），保证写完后 `atomic_rename` 只做目录项改名，不跨盘复制。
fn temp_sibling(final_path: &Path, job_id: u64, is_dir: bool) -> std::path::PathBuf {
    let name = final_path
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "out".to_string());
    let tag = if is_dir { "part-dir" } else { "part" };
    let tmp_name = format!(".{name}.{tag}-{job_id}");
    match final_path.parent() {
        Some(p) => p.join(tmp_name),
        None => std::path::PathBuf::from(tmp_name),
    }
}

/// 刷盘：把已写完的文件句柄 flush + fsync，确保 rename 前数据真正落盘。
fn sync_file(p: &Path) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().write(true).open(p)?;
    f.flush()?;
    f.sync_all()
}

pub(super) fn refs_of(v: Option<&Value>) -> Vec<(usize, String)> {
    let mut out: Vec<(usize, String)> = v
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let no = k.parse::<usize>().ok()?;
                    let r = v.as_str()?.to_string();
                    if r.is_empty() {
                        None
                    } else {
                        Some((no, r))
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|(no, _)| *no);
    out
}

#[cfg(test)]
mod atomic_land_tests {
    use super::*;

    #[test]
    fn temp_sibling_uses_part_marks_in_same_dir() {
        let f = std::path::Path::new("D:/lib/我的书 (2).zip");
        let t = temp_sibling(f, 7, false);
        assert_eq!(t.parent(), f.parent(), "临时物必须与最终名同目录同卷");
        assert_eq!(
            t.file_name().unwrap().to_string_lossy(),
            ".我的书 (2).zip.part-7"
        );

        let d = temp_sibling(std::path::Path::new("D:/lib/我的书"), 7, true);
        assert_eq!(d.file_name().unwrap().to_string_lossy(), ".我的书.part-dir-7");
    }
}

