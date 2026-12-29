use super::*;

/// 文件 → 一部部番。
///
/// `blocked` 是用户点过「不是动画」的目录（按**文件实际所在目录**判，只屏蔽一季也生效）；
/// `loose` 是动画库根目录，落在这一层的散装视频算在线播放缓存，不构成一部番。
pub fn group(files: &[AnimeFile], blocked: &[String], loose: &[String]) -> Vec<Series> {
    let loose_set: HashSet<String> = loose.iter().map(|p| norm_key(p)).collect();
    struct Bucket<'a> {
        files: Vec<&'a AnimeFile>,
        tag: String,
    }
    let mut buckets: HashMap<String, Bucket> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for f in files {
        let Some(d) = bucket_key(f, &loose_set, blocked) else {
            continue;
        };
        if !buckets.contains_key(&d) {
            order.push(d.clone());
            buckets.insert(
                d.clone(),
                Bucket {
                    files: Vec::new(),
                    tag: String::new(),
                },
            );
        }
        if let Some(b) = buckets.get_mut(&d) {
            if b.tag.is_empty() && !f.tag.is_empty() {
                b.tag = f.tag.clone();
            }
            b.files.push(f);
        }
    }

    let mut series: Vec<Series> = Vec::new();
    for d in order {
        let Some(b) = buckets.get(&d) else { continue };
        if let Some(s) = series_of(&d, &b.files, &b.tag) {
            series.push(s);
        }
    }
    let mut series = drop_containers(series);
    series.sort_by(|a, b| {
        b.latest
            .cmp(&a.latest)
            .then_with(|| a.name.cmp(&b.name))
    });
    series
}

/// 一个文件归到哪一部（`None` = 这一条不算）。
///
/// 屏蔽按**文件实际所在目录**判断：归组会把 `Season 03` 上提到番名那一层，
/// 等到那时再比就漏掉了"只屏蔽某一季"的情况。
pub(super) fn bucket_key(f: &AnimeFile, loose: &HashSet<String>, blocked: &[String]) -> Option<String> {
    let raw = parent_of(&f.path);
    if !loose.is_empty() && loose.contains(&norm_key(&raw)) {
        return None;
    }
    if !blocked.is_empty() && under(&raw, blocked) {
        return None;
    }
    /* 一个番目录 = 一部：同一目录里文件名怎么起（中文名 / 罗马字 / 带不带 Ⅲ）
       都归到一起。以前用文件名解析出的番名当键，同一部会被拆成两张卡。 */
    let mut d = raw;
    if season_no(&d) > 0 {
        d = parent_of(&d);
    }
    Some(d)
}

/// 一个目录的文件 → 一部番（判定 + 体积门槛都在这）。
///
/// 判定：有字幕组标记 → 动画；没有 → 至少 2 集且带 `SxxExx`；剧场版单文件放行。
pub(super) fn series_of(dir: &str, files: &[&AnimeFile], tag0: &str) -> Option<Series> {
    let mut eps: Vec<Episode> = files
        .iter()
        .map(|f| {
            let (mut s, e) = episode_of(&f.name);
            if s == 0 {
                s = season_no(&parent_of(&f.path));
            }
            Episode {
                path: f.path.clone(),
                name: f.name.clone(),
                s,
                e,
                size: f.size,
                mtime: f.mtime,
                tag: f.tag.clone(),
            }
        })
        .collect();
    // `s/e` 为 0 的排在最后（和现版的 `or 99 / or 9999` 同一口径）
    let key = |x: &Episode| (if x.s == 0 { 99 } else { x.s }, if x.e == 0 { 9999 } else { x.e }, x.name.clone());
    eps.sort_by(|a, b| key(a).cmp(&key(b)));

    let has_tag = !tag0.is_empty() || eps.iter().any(|e| !e.tag.is_empty());
    /* 「至少 2 集」的命名信号：SxxExx 会带季号；纯中文「第N集/话」解析出的季号是 0
       （留给目录名补季），但它同样是明确的集号命名，不能因为没有字幕组标签就被整部丢掉。 */
    let named = eps.iter().any(|e| e.s > 0 && e.e > 0)
        || eps.iter().any(|e| hit(&CN_EP, &e.name));
    let folder = Path::new(dir)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| dir.to_string());
    let movie = eps.len() == 1
        && hit(&MOVIE_RE, &format!("{folder} {}", eps.first().map(|e| e.name.as_str()).unwrap_or("")));
    if !has_tag && !movie && !(eps.len() >= 2 && named) {
        return None;
    }
    let bytes: u64 = eps.iter().map(|e| e.size).sum();
    if bytes < MIN_SERIES_BYTES {
        return None;
    }
    let latest = eps.iter().map(|e| e.mtime).max().unwrap_or(0);
    let tag = if tag0.is_empty() {
        eps.iter()
            .map(|e| e.tag.clone())
            .find(|t| !t.is_empty())
            .unwrap_or_default()
    } else {
        tag0.to_string()
    };
    // 单文件剧场版 / 单集若没有解析出有效集号（e==0），规范为第 1 集：
    // 详情页显示「共 1 集 / 第 1 集」，而不是分辨率数字或「集数未标」。
    // 多文件组里 e==0 仍表示「集数未标」，绝不在这里一并改成 1（避免误伤正片集号）。
    if eps.len() == 1 {
        if let Some(only) = eps.first_mut() {
            if only.e == 0 {
                only.e = 1;
            }
        }
    }
    Some(Series {
        dir: dir.to_string(),
        name: clean_name(&folder),
        folder,
        tag,
        count: eps.len(),
        bytes,
        latest,
        eps,
    })
}

/// ★ 容器不是番：某个目录里还装着别的番目录，它只是动画库的根。
///
/// 判定用目录边界，`动画` 不会吃掉 `动画2`。
pub(super) fn drop_containers(series: Vec<Series>) -> Vec<Series> {
    if series.len() <= 1 {
        return series;
    }
    let dirs: Vec<String> = series.iter().map(|s| norm_key(&s.dir)).collect();
    let containers: HashSet<String> = dirs
        .iter()
        .filter(|d| {
            let pre = format!("{d}\\");
            dirs.iter().any(|x| x != *d && x.starts_with(&pre))
        })
        .cloned()
        .collect();
    if containers.is_empty() {
        return series;
    }
    series
        .into_iter()
        .filter(|s| !containers.contains(&norm_key(&s.dir)))
        .collect()
}

pub(super) fn parent_of(path: &str) -> String {
    Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 番名比对键：去括号标记、去尾部标点、忽略大小写。
///
/// `学生会也有洞！ [bgm-554779]` 和搜索词 `学生会也有洞` 要认成同一部，
/// 否则「在线看的登记」和「下载建出来的目录」会各算一部。
pub fn name_key(name: &str) -> String {
    let s = clean_name(name).trim().to_lowercase();
    s.trim_end_matches(|c: char| {
        matches!(
            c,
            ' ' | '！' | '!' | '·' | '・' | ':' | '：' | '-' | '—' | '_' | '~' | '～'
        )
    })
    .to_string()
}

/// 搜索词/标题 → 合法且干净的番目录名（下载落点用）。
pub fn safe_folder(name: &str) -> String {
    let mut s = clean_name(name);
    if let Some(re) = SXXE.as_ref() {
        if let Some(m) = re.find(&s) {
            s.truncate(m.start());
        }
    }
    if let Some(re) = CN_EP.as_ref() {
        if let Some(m) = re.find(&s) {
            s.truncate(m.start());
        }
    }
    if let Some(re) = QUALITY_TAIL.as_ref() {
        s = re.replace(&s, "").to_string();
    }
    let s: String = s
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            other => other,
        })
        .collect();
    let mut out = String::new();
    let mut last_space = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
            }
            last_space = true;
        } else {
            out.push(ch);
            last_space = false;
        }
    }
    let trimmed = out.trim_matches(|c: char| c == ' ' || c == '.' || c == '_' || c == '-');
    trimmed.chars().take(80).collect::<String>()
}

/// 一个目录树 → 视频记录。`on_file` 每收一条调一次（后台线程据此更新进度）。
///
/// 不跟 junction / 符号链接：会绕回自己或跨盘重复。
pub fn walk_dir(
    root: &Path,
    blocked: &[String],
    loose: &[String],
    stop: &dyn Fn() -> bool,
    on_file: &mut dyn FnMut(AnimeFile),
    on_dir: &mut dyn FnMut(),
) {
    let loose_set: HashSet<String> = loose.iter().map(|p| norm_key(p)).collect();
    let root_s = root.to_string_lossy().to_string();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if stop() {
            break;
        }
        let cur_s = cur.to_string_lossy().to_string();
        let in_loose = !loose_set.is_empty() && loose_set.contains(&norm_key(&cur_s));
        let Ok(rd) = std::fs::read_dir(&cur) else {
            on_dir();
            continue;
        };
        for ent in rd.flatten() {
            if stop() {
                break;
            }
            let name = ent.file_name().to_string_lossy().to_string();
            let path = ent.path();
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_dir() {
                if skip_dir(&name) || ft.is_symlink() || is_reparse(&ent) {
                    continue;
                }
                if !blocked.is_empty() && under(&path.to_string_lossy(), blocked) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !ft.is_file() || in_loose {
                continue;
            }
            let ext = Path::new(&name)
                .extension()
                .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
                .unwrap_or_default();
            if !VIDEO_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let Ok(md) = ent.metadata() else { continue };
            if md.len() < MIN_EP_BYTES {
                continue;
            }
            let seg = rel_head(&root_s, &path.to_string_lossy());
            let tag = fansub_hit(&format!("{name} {seg}"));
            if tag.is_empty()
                && !(hit(&SXXE, &name) || hit(&CN_EP, &name) || quality_hit(&name))
            {
                continue;
            }
            let mtime = md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            on_file(AnimeFile {
                path: path.to_string_lossy().to_string(),
                name,
                size: md.len(),
                mtime,
                tag,
                series: String::new(),
            });
        }
        on_dir();
    }
}

/// 路径相对扫描根的前两个目录名（判字幕组时带上，命中"目录里带组名"的发布）。
pub(super) fn rel_head(root: &str, path: &str) -> String {
    let rest = path
        .strip_prefix(root)
        .unwrap_or(path)
        .trim_start_matches(['\\', '/']);
    let mut parts: Vec<&str> = rest.split(['\\', '/']).collect();
    parts.pop(); // 文件名本身已经单独拼了
    parts
        .into_iter()
        .take(2)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\\")
}

#[cfg(windows)]
pub(super) fn is_reparse(ent: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    ent.metadata()
        .map(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
pub(super) fn is_reparse(_ent: &std::fs::DirEntry) -> bool {
    false
}

/// 读索引。
///
/// - 文件不存在 / JSON 损坏：返回空索引 + `stale = true`（没有任何可用数据）。
/// - `ver == RULES_VER`：按原逻辑剔噪音条目后返回，`stale` 保持默认（false）。
/// - `ver != RULES_VER`（如旧 `ver=2`）：**同样保留原 `files`**（只剔噪音），但强制
///   `stale = true` —— 旧版兜底数据仍然可用，同时让上层知道它需要重扫升级。
///   绝不再因为版本号对不上就把整份文件列表清空（那会让「文件还在、卡片全没了」）。
pub fn load_index(path: &Path) -> AnimeIndex {
    let Ok(raw) = std::fs::read(path) else {
        return empty_index();
    };
    let Ok(mut doc) = serde_json::from_slice::<AnimeIndex>(&raw) else {
        return empty_index();
    };
    /* 旧索引可能是在排除规则生效前建的：读出来先把噪音条目剔掉，
       否则界面看到的就是「某番 48MB」那种测试番。磁盘一个字节不动。 */
    doc.files.retain(|f| !path_skipped(&f.path));
    if doc.ver == RULES_VER {
        return doc;
    }
    // 旧版索引：保留文件列表当兜底，但标记 stale 让上层触发一次后台重扫升级。
    // 不伪造 ts / at：保持原值，别让上层以为这是刚扫完的新数据。
    doc.stale = true;
    doc
}

/// 空兜底：文件缺失 / JSON 损坏时用（`stale = true`）。
fn empty_index() -> AnimeIndex {
    AnimeIndex {
        at: String::new(),
        ts: 0.0,
        ver: 0,
        files: Vec::new(),
        stale: true,
    }
}

/// 自动重扫节流（秒）：旧版兜底索引最多每这么久自动起一次全量扫描升级。
pub const AUTO_RESCAN_MIN_SECS: f64 = 60.0;

/// 是否该为旧版兜底索引自动触发一次后台重扫（**纯函数**，便于单测，无 IO / 无墙钟）。
///
/// - `stale`：索引是不是旧版/无效兜底（只有旧版兜底才需要自动重扫升级）
/// - `last_auto_ts`：上次自动重扫触发时刻（0 = 从未触发）
/// - `now_ts`：当前时刻
/// - `roots_exist`：配置的扫描根目录是否至少有一个**存在且非空**
///   （防止配置指错时空扫把兜底保留的好文件列表覆盖成 0 条）
pub fn should_auto_rescan(stale: bool, last_auto_ts: f64, now_ts: f64, roots_exist: bool) -> bool {
    if !stale || !roots_exist {
        return false;
    }
    if last_auto_ts <= 0.0 {
        return true;
    }
    // 时钟回拨时 elapsed 为负 → false，安全不触发。
    now_ts - last_auto_ts >= AUTO_RESCAN_MIN_SECS
}

/// 写索引（原子替换）。返回写下去的那份文档。
pub fn save_index(path: &Path, files: &[AnimeFile]) -> std::io::Result<AnimeIndex> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let doc = AnimeIndex {
        at: fmt_stamp(ts),
        ts,
        ver: RULES_VER,
        files: files.to_vec(),
        stale: false,
    };
    let body = serde_json::to_vec(&doc).unwrap_or_else(|_| b"{}".to_vec());
    crate::atomic::atomic_bytes(path, &body)?;
    Ok(doc)
}

/// `YYYY-MM-DD HH:MM:SS`（UTC）。`at` 只给人看，判定用的是 `ts`。
pub(super) fn fmt_stamp(ts: f64) -> String {
    let secs = ts.max(0.0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = crate::clock::civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

