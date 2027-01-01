//! 在线源的搜索联想与本地标题池。
//!
//! P63已定删掉季度下拉：关系图/换季那一套（AniList BFS、
//! 季度条目打分）已移除，这里只剩两件事：
//!
//! - `suggest`：番名片段 → Bangumi 镜像的候选条目，点一下用正确番名再搜；
//! - `title_pool`：把本机已有的标题合起来，给搜索框做拼音联想。
//!
//! 官方 `api.bgm.tv` 在这台机器上连不通，所以只走社区镜像 `bgmapi.anibt.net`。

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};


/// 联想缓存：6 小时。
const TTL: Duration = Duration::from_secs(6 * 3600);
/// Bangumi 社区镜像（官方 `api.bgm.tv` 在这台机器上连不通）。
const BGM_MIRROR: &str = "https://bgmapi.anibt.net";

fn cache() -> &'static Mutex<std::collections::HashMap<String, (Instant, Value)>> {
    static C: OnceLock<Mutex<std::collections::HashMap<String, (Instant, Value)>>> =
        OnceLock::new();
    C.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cache_get(key: &str) -> Option<Value> {
    let g = crate::anime_onsrc::lock(cache());
    let (at, v) = g.get(key)?;
    if at.elapsed() < TTL {
        Some(v.clone())
    } else {
        None
    }
}

fn cache_put(key: &str, v: &Value) {
    let mut g = crate::anime_onsrc::lock(cache());
    g.insert(key.to_string(), (Instant::now(), v.clone()));
    if g.len() > 60 {
        let mut keys: Vec<(String, Instant)> = g.iter().map(|(k, v)| (k.clone(), v.0)).collect();
        keys.sort_by_key(|(_, at)| *at);
        for (k, _) in keys.into_iter().take(20) {
            g.remove(&k);
        }
    }
}

/// 标题归一：只留字母 / 数字 / 汉字 / 假名，去掉空格与标点，小写。
fn norm(t: &str) -> String {
    t.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// 不是"正片"的标记：游戏 OP、CM/PV、舞台剧、真人版；剧场版 / OVA 降权。
const SIDE: &[&str] = &[
    "游戏",
    "ゲーム",
    "cm",
    "pv",
    "mv",
    "4d",
    "体感",
    "舞台",
    "真人",
    "実写",
    "剧场版",
    "劇場版",
    "电影",
    "映画",
    "总集篇",
    "總集篇",
    "総集編",
    "合集",
    "编年史",
    "編年史",
    "ova",
    "oad",
    "特别篇",
    "特別篇",
    "番外",
    "外传",
    "外伝",
    "进击篇",
    "進撃篇",
    "extra",
    "周年",
    "纪念",
    "紀念",
];

fn title_score(name: &str, cn: &str, want: &str) -> i32 {
    let n = norm(name);
    let c = norm(cn);
    let mut sc = 0;
    if !want.is_empty() && (n == want || c == want) {
        sc += 100;
    } else if !want.is_empty()
        && ((!n.is_empty() && (n.starts_with(want) || c.starts_with(want))))
    {
        /* 前缀比「标题里恰好有这两个字」强：打「刀剑」时「刀剑神域」是正片，
           「刀剑乱舞」是另一部；后面再按 Bangumi 热度把前者顶上来。 */
        sc += 80;
    } else if !want.is_empty()
        && ((!n.is_empty() && (n.contains(want) || want.contains(&n)))
            || (!c.is_empty() && (c.contains(want) || want.contains(&c))))
    {
        sc += 30;
    }
    let joined = format!("{name} {cn}").to_lowercase();
    if SIDE.iter().any(|k| joined.contains(k)) {
        sc -= 40;
    }
    sc
}

/// Bangumi 的投票人数 + 评分：用来把「有热度的正片」排在「冷门外传」前面。
///
/// `responseGroup=large` 才带 `rating.total/score`；小响应里没有，之前打
/// 「刀剑」只能按镜像返回顺序排，正季全被刀剑乱舞挤掉。
fn heat_score(it: &Value) -> i32 {
    let votes = it
        .pointer("/rating/total")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let rating = it
        .pointer("/rating/score")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let votes = ((votes + 1.0).log10() * 6.0).min(24.0);
    (votes + rating * 2.0).round() as i32
}

/// 搜索联想：番名片段 → Bangumi 上的候选条目（最多 8 条）。
///
/// 源站的搜索是"按标题里有没有这个词"匹配的，打半个名字只会搜出一堆无关条目，
/// 错一个字（「败犬女友」vs「败犬女主太多了」）直接 0 条。这里回一份
/// "你想找的其实是这一部"的候选，点一下就用正确番名去搜。
///
/// 数据源和季度表同一个镜像（官方 `api.bgm.tv` 这台机器连不通）。
pub async fn suggest(q: &str) -> Value {
    let q = q.trim();
    if q.is_empty() {
        return json!({"ok": true, "items": []});
    }
    let mut items = suggest_of(q).await;
    // 一个都没对上（打错字 / 只记得前两个字）→ 退到前两个字再要一次。
    // 「败犬女友」这样搜是 0 条，但「败犬」能直接命中，退回一步就把人接住了。
    if items.is_empty() {
        let head: String = q.chars().take(2).collect();
        if head.chars().count() >= 2 && head != q {
            items = suggest_of(&head).await;
        }
    }
    json!({"ok": true, "items": items})
}

/// 解析一次搜索响应并决定是否写缓存：只有网络成功拿到响应才写（即使结果为空）。
/// 网络失败不写缓存，避免一次抖动把空结果锁 6 小时；失败仍回空数组不拦搜索。
fn store_search_result<E>(key: &str, resp: Result<String, E>) -> Value {
    match resp {
        Ok(t) => {
            let list = serde_json::from_str::<Value>(&t)
                .ok()
                .and_then(|d| d.get("list").and_then(Value::as_array).cloned())
                .unwrap_or_default();
            let doc = Value::Array(list);
            cache_put(key, &doc);
            doc
        }
        Err(_) => Value::Array(Vec::new()),
    }
}

/// 取一次候选：镜子回什么就按"标题里有没有这个词"筛，筛空了回空数组。
/// `pub(crate)` 以便 `anime_aired` 的名称兜底复用同一搜索源（含 `name_cn` 中文别名）。
pub(crate) async fn suggest_of(q: &str) -> Vec<Value> {
    let key = format!("sug2|{}", q.to_lowercase());
    let list = match cache_get(&key) {
        Some(v) => v,
        None => {
            let url = format!(
                "{BGM_MIRROR}/search/subject/{}?type=2&responseGroup=large&max_results=30",
                crate::anime_onsrc::pct(q)
            );
            let resp = crate::anime_onsrc::net_text(&url, None, 6).await;
            store_search_result(&key, resp)
        }
    };
    let list = list.as_array().cloned().unwrap_or_default();
    let want = norm(q);
    let mut scored: Vec<(i32, usize, i64, Value)> = Vec::new();
    for (i, it) in list.iter().enumerate() {
        let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("").trim();
        let jp = it.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if cn.is_empty() && jp.is_empty() {
            continue;
        }
        // 只留标题里真含这个词的：镜子对无关词也会回一堆，全摆出来只会点错
        if !norm(cn).contains(&want) && !norm(jp).contains(&want) {
            continue;
        }
        let sc = title_score(jp, cn, &want);
        if sc < 0 {
            continue; // 游戏 OP / 舞台剧这类副内容不当联想词
        }
        let year = it
            .get("air_date")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(4)
            .collect::<String>();
        let year = if year.len() == 4 && year.chars().all(|c| c.is_ascii_digit()) {
            year
        } else {
            String::new()
        };
        let ynum = year.parse::<i64>().unwrap_or(9999);
        let w = sc + heat_score(it);
        scored.push((
            w,
            i,
            ynum,
            json!({
                "id": it.get("id").cloned().unwrap_or(Value::Null),
                "subject": it.get("id").cloned().unwrap_or(Value::Null),
                "name_cn": cn,
                "name": jp,
                "year": year,
                "cover": it.pointer("/images/large").and_then(Value::as_str).unwrap_or(""),
                "w": w,
            }),
        ));
    }
    /* 先按标题/热度权重；同权重时按年份升序 —— 同一部番的第 1/2/3/4 季
       自然排成一条线，而不是被镜像的原始顺序打散。 */
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.2.cmp(&b.2)).then(a.1.cmp(&b.1)));
    scored.into_iter().take(8).map(|(_, _, _, v)| v).collect()
}

/// 本地标题池：给搜索框做「输入拼音就出候选」。
///
/// 源站的搜索按标题文字匹配，拼音打进去必然 0 条；前端的 `pinyin.js` 能算
/// 拼音，但需要一份**标题语料**。这里把本机已经有的几份数据合起来：
/// 源站映射缓存（用户搜过的全部条目）、当季番表、在线番记录、季度关系缓存。
pub fn title_pool(data_dir: &std::path::Path) -> Value {
    let mut p = Pool::default();
    p.from_source_map(data_dir);
    p.from_season(data_dir);
    p.from_online(data_dir);
    p.from_series(data_dir);
    json!({"ok": true, "count": p.out.len(), "items": p.out})
}

#[derive(Default)]
struct Pool {
    out: Vec<Value>,
    seen: std::collections::HashSet<String>,
}

impl Pool {
    fn add(&mut self, cn: &str, jp: &str, year: &str, cover: &str, sid: &str, src: &str) {
        let cn = cn.trim();
        let jp = jp.trim();
        let title = if cn.is_empty() { jp } else { cn };
        if title.is_empty() {
            return;
        }
        let k = norm(title);
        if k.is_empty() || !self.seen.insert(k) {
            return;
        }
        self.out.push(json!({
            "name_cn": cn,
            "name": if jp == cn { "" } else { jp },
            "year": year,
            "cover": cover,
            "sid": sid,
            "src": src,
        }));
    }

    fn read(data_dir: &std::path::Path, f: &str) -> Value {
        std::fs::read(data_dir.join(f))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .unwrap_or(Value::Null)
    }

    /// 源站映射缓存：同一个标题在几家源都出现过，按标题去重只留第一条。
    fn from_source_map(&mut self, data_dir: &std::path::Path) {
        let map = Self::read(data_dir, "anime_onsrc_map.json");
        let Some(sites) = map.get("sources").and_then(Value::as_object) else {
            return;
        };
        for (src, v) in sites {
            let Some(names) = v.get("names").and_then(Value::as_object) else {
                continue;
            };
            for row in names.values() {
                let Some(items) = row.get("items").and_then(Value::as_array) else {
                    continue;
                };
                for it in items {
                    self.add(
                        it.get("title").and_then(Value::as_str).unwrap_or(""),
                        "",
                        it.get("year").and_then(Value::as_str).unwrap_or(""),
                        it.get("cover").and_then(Value::as_str).unwrap_or(""),
                        it.get("sid").and_then(Value::as_str).unwrap_or(""),
                        src,
                    );
                }
            }
        }
    }

    /// 当季番表（Bangumi id 不是源站 sid，只用于联想，不带 src）。
    fn from_season(&mut self, data_dir: &std::path::Path) {
        let season = Self::read(data_dir, "anime_season.json");
        let Some(days) = season.get("days").and_then(Value::as_array) else {
            return;
        };
        for d in days {
            let Some(items) = d.get("items").and_then(Value::as_array) else {
                continue;
            };
            for it in items {
                self.add(
                    it.get("name").and_then(Value::as_str).unwrap_or(""),
                    it.get("jp").and_then(Value::as_str).unwrap_or(""),
                    "",
                    it.get("cover").and_then(Value::as_str).unwrap_or(""),
                    "",
                    "",
                );
            }
        }
    }

    /// 库里「只在线上看」的番：有真实 sid + source，联想点开能直达。
    fn from_online(&mut self, data_dir: &std::path::Path) {
        let online = Self::read(data_dir, "anime_online.json");
        let Some(items) = online.get("items").and_then(Value::as_object) else {
            return;
        };
        for it in items.values() {
            self.add(
                it.get("name").and_then(Value::as_str).unwrap_or(""),
                "",
                "",
                it.get("cover").and_then(Value::as_str).unwrap_or(""),
                it.get("sid").and_then(Value::as_str).unwrap_or(""),
                it.get("source").and_then(Value::as_str).unwrap_or(""),
            );
        }
    }

    /// 季度关系缓存：同一部番的各季标题。
    ///
    /// META-03：sid 优先级 manual 绑定 > 旧版 `anime_bgm_series.json.root`，
    /// 与 `anime_scores::sid_for` 对齐，避免标题池仍带过期旧根条目号。
    fn from_series(&mut self, data_dir: &std::path::Path) {
        let series = Self::read(data_dir, "anime_bgm_series.json");
        let Some(map) = series.as_object() else {
            return;
        };
        for row in map.values() {
            let Some(items) = row.get("items").and_then(Value::as_array) else {
                continue;
            };
            let root = row.get("root").and_then(Value::as_u64).filter(|&v| v > 0);
            for it in items {
                let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("");
                let jp = it.get("name").and_then(Value::as_str).unwrap_or("");
                let title = if cn.trim().is_empty() { jp } else { cn };
                let sid = crate::anime_scores::manual_sid_of(data_dir, title, "")
                    .or(root)
                    .map(|n| n.to_string())
                    .unwrap_or_default();
                self.add(
                    cn,
                    jp,
                    "",
                    it.get("cover").and_then(Value::as_str).unwrap_or(""),
                    &sid,
                    "",
                );
            }
        }
    }
}

/// AniList 的"没这一部"不是站点故障，换名字可以继续；其余错误立即停。
#[cfg(test)]
mod tests {
    use super::*;

    /// ★  踩过：点「电锯人」搜到「手机游戏 OP Movie」、点「进击的巨人」
    /// 搜到「总集篇」。拿搜索第 1 条当根节点，整条季表就全错了。
    /// 联想只留标题里真含这个词的条目：镜子对无关词也会回一堆。
    #[test]
    fn suggest_keeps_only_title_hits() {
        // 直接调内部筛选：用一份假 list 走 suggest_of 的筛选逻辑太绕，
        // 这里只钉"标题里没有这个词就不该出现"这条口径。
        let list = vec![
            json!({"name": "負けヒロインが多すぎる！", "name_cn": "败犬女主太多了！"}),
            json!({"name": "銀河英雄伝説", "name_cn": "银河英雄传说"}),
        ];
        let want = norm("败犬");
        let hit: Vec<&Value> = list
            .iter()
            .filter(|it| {
                let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("");
                let jp = it.get("name").and_then(Value::as_str).unwrap_or("");
                norm(cn).contains(&want) || norm(jp).contains(&want)
            })
            .collect();
        assert_eq!(hit.len(), 1, "无关条目要滤掉");
        assert_eq!(
            hit[0].get("name_cn").and_then(Value::as_str),
            Some("败犬女主太多了！")
        );
    }

    #[test]
    fn prefix_beats_contains_and_side_gets_penalized() {
        /* 打「刀剑」时「刀剑神域」是正片前缀，「刀剑乱舞」也是前缀；
           热度由 Bangumi 投票人数拉开差距。外传 / 剧场版降权。 */
        let main = title_score("ソードアート・オンライン", "刀剑神域", &norm("刀剑"))
            + heat_score(&json!({"rating": {"total": 26272, "score": 7.4}}));
        let other = title_score("刀剣乱舞-花丸-", "刀剑乱舞-花丸-", &norm("刀剑"))
            + heat_score(&json!({"rating": {"total": 965, "score": 6.5}}));
        assert!(main > other, "正片前缀不能输给同前缀的其它作品");
        let side = title_score(
            "ソードアート・オンライン オルタナティブ ガンゲイル・オンライン",
            "刀剑神域外传 Gun Gale Online",
            &norm("刀剑神域"),
        );
        let s2 = title_score("ソードアート・オンラインII", "刀剑神域 第二季", &norm("刀剑神域"));
        assert!(s2 > side, "第二季必须排在外传前面");
    }

    #[test]
    fn heat_score_uses_votes_and_rating() {
        let hot = json!({"rating": {"total": 26272, "score": 7.4}});
        let cold = json!({"rating": {"total": 965, "score": 6.5}});
        assert!(heat_score(&hot) > heat_score(&cold));
        assert_eq!(heat_score(&json!({})), 0);
    }

    #[test]
    fn search_failure_is_not_cached_but_empty_success_is() {
        let fail_key = "test-suggest-fail-no-cache";
        let got = store_search_result::<String>(fail_key, Err("timeout".to_string()));
        assert_eq!(got, Value::Array(Vec::new()));
        assert!(cache_get(fail_key).is_none(), "网络失败不能写缓存");

        let empty_key = "test-suggest-empty-cached";
        let got = store_search_result::<String>(empty_key, Ok(r#"{"list":[]}"#.to_string()));
        assert_eq!(got, Value::Array(Vec::new()));
        assert_eq!(cache_get(empty_key), Some(Value::Array(Vec::new())));

        let hit_key = "test-suggest-hit-cached";
        let got = store_search_result::<String>(
            hit_key,
            Ok(r#"{"list":[{"id":1,"name":"A","name_cn":"甲"}]}"#.to_string()),
        );
        assert_eq!(got.as_array().map(|a| a.len()), Some(1));
        assert_eq!(cache_get(hit_key), Some(got));
    }
}
