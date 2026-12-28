use super::*;

/// 合并下载：多本按传入顺序拼成**一个** zip / PDF / 图集目录。
///
/// 只建一条任务：`parts` 保存每一本的来源（本地路径或云端索引字段），落地时
/// 逐本列页、按顺序把页写进同一个文件（folder 则连续编号写进同一个目录）。
impl Downloads {
    pub fn add_merged(
        &self,
        books: &[Value],
        dest: &str,
        fmt: &str,
        idx: &Index,
        name: &str,
    ) -> (usize, Vec<String>) {
        if !matches!(fmt, "zip" | "pdf" | "folder") || books.len() < 2 {
            return (0, Vec::new());
        }
        let mut parts: Vec<JobPart> = Vec::new();
        for b in books {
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
            let rec = idx.get(&path).unwrap_or_default();
            parts.push(JobPart {
                title,
                path,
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
                page_files: refs_of(rec.get("pageFiles")),
                kind: rec
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            });
        }
        let title = {
            let n = name.trim();
            if n.is_empty() {
                parts[0].title.clone()
            } else {
                n.to_string()
            }
        };
        let mut items = self.items.lock().unwrap_or_else(|e| e.into_inner());
        let dup = items.iter().any(|i| {
            !i.parts.is_empty()
                && i.format == fmt
                && i.title == title
                && matches!(i.status.as_str(), "pending" | "running")
        });
        if dup {
            return (0, vec![title]);
        }
        let id = items
            .iter()
            .map(|i| i.id)
            .max()
            .unwrap_or(0)
            .saturating_add(1);
        let first = &parts[0];
        items.push(Job {
            id,
            title,
            path: first.path.clone(),
            format: fmt.to_string(),
            dest: dest.to_string(),
            status: "pending".into(),
            pages: 0,
            done: 0,
            bytes: 0,
            out: String::new(),
            error: String::new(),
            store: first.store.clone(),
            file_id: first.file_id.clone(),
            page_files: first.page_files.clone(),
            kind: first.kind.clone(),
            parts,
        });
        (1, Vec::new())
    }

    /// 合并任务：先把每一本解析成本地文件 / 目录（盘上没有就走云端取回），再按格式落地。
    pub(super) fn one_merged(
        &self,
        rt: &tokio::runtime::Handle,
        state: &Arc<AppState>,
        job_id: u64,
        job: &Job,
    ) -> Result<(), Stop> {
        let mut sources: Vec<(String, String, String)> = Vec::new();
        for part in &job.parts {
            self.stop()?;
            let real = part
                .path
                .split('#')
                .next()
                .unwrap_or(&part.path)
                .to_string();
            let src = if Path::new(&real).exists() {
                real
            } else {
                let tmp = Job {
                    id: job_id,
                    title: part.title.clone(),
                    path: part.path.clone(),
                    format: job.format.clone(),
                    dest: job.dest.clone(),
                    status: String::new(),
                    pages: 0,
                    done: 0,
                    bytes: 0,
                    out: String::new(),
                    error: String::new(),
                    store: part.store.clone(),
                    file_id: part.file_id.clone(),
                    page_files: part.page_files.clone(),
                    kind: part.kind.clone(),
                    parts: Vec::new(),
                };
                self.fetch(rt, state, job_id, &tmp)?
            };
            sources.push((part.title.clone(), part.path.clone(), src));
        }
        let bytes: u64 = sources
            .iter()
            .map(|(_, _, s)| std::fs::metadata(s).map(|m| m.len()).unwrap_or(0))
            .sum();
        self.patch(job_id, |it| it.bytes = bytes);
        match job.format.as_str() {
            "zip" => self.land_merged_zip(job_id, job, &sources),
            "pdf" => self.land_merged_pdf(job_id, job, &sources),
            _ => self.land_merged_folder(job_id, job, &sources),
        }
    }

    /// 合并成一个图集目录：所有页按「卷顺序 → 页顺序」连续编号 `00001.jpg`… 写进同一个目录。
    /// 失败/取消时把本次建出来的目录整个删掉，不留半成品。
    pub(super) fn land_merged_folder(
        &self,
        job_id: u64,
        job: &Job,
        sources: &[(String, String, String)],
    ) -> Result<(), Stop> {
        let mut out = free_path(&Path::new(&job.dest).join(safe_name(&job.title)));
        /* 先写同卷临时目录 `<out>.part-<job_id>`，全部写完再改名：进程被杀/崩溃不会留下
        带最终名的半成品目录（与 zip/pdf 的 .part 做法一致）。 */
        let tmp = PathBuf::from(format!("{}.part-{}", out.to_string_lossy(), job_id));
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        if let Err(e) = std::fs::create_dir_all(&tmp) {
            return Err(Stop::Failed(format!("建目录失败：{e}")));
        }
        let res = (|| -> Result<(), Stop> {
            let groups = self.merged_pages(job_id, sources)?;
            let mut used: HashSet<String> = HashSet::new();
            let mut seq = 0usize;
            for (title, src, list) in &groups {
                for p in list {
                    self.stop()?;
                    let data = pages::read_page(src, &p.src).ok_or_else(|| {
                        Stop::Failed(format!("《{title}》第 {} 页读不出来（文件可能坏了）", p.no))
                    })?;
                    seq += 1;
                    let name = page_name(&mut used, &format!("{seq:05}"), seq - 1, &data);
                    std::fs::write(tmp.join(&name), &data)
                        .map_err(|e| Stop::Failed(format!("写第 {seq} 页失败：{e}")))?;
                    self.tick(job_id, job, seq);
                }
            }
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(e);
        }
        if mh_core::atomic::atomic_rename(&tmp, &out).is_err() {
            /* 目标名被并发占走：重新取一个空闲名再试一次。 */
            let out2 = free_path(&Path::new(&job.dest).join(safe_name(&job.title)));
            if let Err(e) = mh_core::atomic::atomic_rename(&tmp, &out2) {
                let _ = std::fs::remove_dir_all(&tmp);
                return Err(Stop::Failed(format!("收尾目录失败：{e}")));
            }
            out = out2;
            self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        }
        Ok(())
    }

    /// 逐本列出页清单；返回 `(书名, 源路径, 页清单)`，并顺手把总页数写回任务。
    fn merged_pages(
        &self,
        job_id: u64,
        sources: &[(String, String, String)],
    ) -> Result<Vec<(String, String, Vec<pages::PageRef>)>, Stop> {
        let mut out = Vec::new();
        let mut total = 0usize;
        for (title, vpath, src) in sources {
            self.stop()?;
            let list = pages::page_list(src, &[], vpath).map_err(Stop::Failed)?;
            total += list.len();
            out.push((title.clone(), src.clone(), list));
        }
        if total == 0 {
            return Err(Stop::Failed("这些书里都没有图片".to_string()));
        }
        self.patch(job_id, |it| it.pages = total);
        Ok(out)
    }

    /// 合并成一个 zip：页按「卷顺序 → 页顺序」连续编号 `00001.jpg`…，按内容认后缀。
    pub(super) fn land_merged_zip(
        &self,
        job_id: u64,
        job: &Job,
        sources: &[(String, String, String)],
    ) -> Result<(), Stop> {
        let out = free_path(&Path::new(&job.dest).join(format!("{}.zip", safe_name(&job.title))));
        /* 先写 .part，收尾成功再改名：写到一半的文件不会以最终名出现（用户提前打开会读坏）。 */
        let tmp = PathBuf::from(format!("{}.part", out.to_string_lossy()));
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        let res = (|| -> Result<(), Stop> {
            let groups = self.merged_pages(job_id, sources)?;
            let f = std::fs::File::create(&tmp)
                .map_err(|e| Stop::Failed(format!("建 zip 失败：{e}")))?;
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let mut used: HashSet<String> = HashSet::new();
            let mut seq = 0usize;
            for (title, src, list) in &groups {
                for p in list {
                    self.stop()?;
                    let data = pages::read_page(src, &p.src).ok_or_else(|| {
                        Stop::Failed(format!("《{title}》第 {} 页读不出来（文件可能坏了）", p.no))
                    })?;
                    seq += 1;
                    let name = page_name(&mut used, &format!("{seq:05}"), seq - 1, &data);
                    zw.start_file(name, opts)
                        .map_err(|e| Stop::Failed(format!("写 zip 失败：{e}")))?;
                    {
                        use std::io::Write;
                        zw.write_all(&data)
                            .map_err(|e| Stop::Failed(format!("写 zip 失败：{e}")))?;
                    }
                    self.tick(job_id, job, seq);
                }
            }
            let f = zw
                .finish()
                .map_err(|e| Stop::Failed(format!("收尾 zip 失败：{e}")))?;
            f.sync_all()
                .map_err(|e| Stop::Failed(format!("落盘 zip 失败：{e}")))?;
            drop(f);
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        if let Err(e) = mh_core::atomic::atomic_rename(&tmp, &out) {
            if let Err(rm_err) = std::fs::remove_file(&tmp) {
                tracing::warn!(path = %tmp.display(), error = %rm_err, "清理 zip 临时文件失败");
            }
            return Err(Stop::Failed(format!("收尾 zip 失败：{e}")));
        }
        Ok(())
    }

    /// 合并成一个 PDF：所有页按「卷顺序 → 页顺序」排进同一个 PDF。
    pub(super) fn land_merged_pdf(
        &self,
        job_id: u64,
        job: &Job,
        sources: &[(String, String, String)],
    ) -> Result<(), Stop> {
        let out = free_path(&Path::new(&job.dest).join(format!("{}.pdf", safe_name(&job.title))));
        /* 先写 .part，收尾成功再改名：几百页的合并 PDF 要写十几秒，提前打开半成品会读坏。 */
        let tmp = PathBuf::from(format!("{}.part", out.to_string_lossy()));
        self.patch(job_id, |it| it.out = out.to_string_lossy().to_string());
        let res = (|| -> Result<(), Stop> {
            let groups = self.merged_pages(job_id, sources)?;
            let f = std::fs::File::create(&tmp)
                .map_err(|e| Stop::Failed(format!("建 PDF 失败：{e}")))?;
            let f_sync = f
                .try_clone()
                .map_err(|e| Stop::Failed(format!("建 PDF 失败：{e}")))?;
            let mut w = PdfWriter::new(f).map_err(|e| Stop::Failed(format!("建 PDF 失败：{e}")))?;
            let mut seq = 0usize;
            for (title, src, list) in &groups {
                for p in list {
                    self.stop()?;
                    let data = pages::read_page(src, &p.src).ok_or_else(|| {
                        Stop::Failed(format!("《{title}》第 {} 页读不出来（文件可能坏了）", p.no))
                    })?;
                    let jpg = match jpeg_info(&data) {
                        Some((_, _, 1)) | Some((_, _, 3)) => data,
                        _ => render::to_jpeg(&data, u32::MAX, 92).ok_or_else(|| {
                            Stop::Failed(format!("《{title}》第 {} 页转不成 JPEG", p.no))
                        })?,
                    };
                    let (wpx, hpx, comps) = jpeg_info(&jpg).ok_or_else(|| {
                        Stop::Failed(format!("《{title}》第 {} 页不是能用的 JPEG", p.no))
                    })?;
                    if !w
                        .add_jpeg(&jpg, wpx, hpx, comps)
                        .map_err(|e| Stop::Failed(format!("写 PDF 失败：{e}")))?
                    {
                        return Err(Stop::Failed(format!("《{title}》第 {} 页塞不进 PDF", p.no)));
                    }
                    seq += 1;
                    self.tick(job_id, job, seq);
                }
            }
            w.finish()
                .map_err(|e| Stop::Failed(format!("收尾 PDF 失败：{e}")))?;
            f_sync
                .sync_all()
                .map_err(|e| Stop::Failed(format!("落盘 PDF 失败：{e}")))?;
            drop(f_sync);
            Ok(())
        })();
        if let Err(e) = res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        if let Err(e) = mh_core::atomic::atomic_rename(&tmp, &out) {
            if let Err(rm_err) = std::fs::remove_file(&tmp) {
                tracing::warn!(path = %tmp.display(), error = %rm_err, "清理 PDF 临时文件失败");
            }
            return Err(Stop::Failed(format!("收尾 PDF 失败：{e}")));
        }
        Ok(())
    }
}
