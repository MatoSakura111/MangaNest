use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-meta-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn filename_guess_only_reads_leading_brackets() {
        let g = from_name("[作者甲] 书名");
        assert_eq!(g["author"], "作者甲");
        assert_eq!(g["title"], "书名");
        let g = from_name("【汉化组】某漫画 第1话");
        assert_eq!(g["author"], "汉化组");
        assert!(from_name("书名里[作者]不在开头").is_empty());
        assert!(from_name("[12345] 纯数字").is_empty(), "纯数字不算作者");
    }

    #[test]
    fn meta_put_clears_and_removes_empty_record() {
        let dir = tmp("put");
        let m = Meta::new(&dir);
        let mut f = Map::new();
        f.insert("author".into(), json!("张三"));
        f.insert("tags".into(), json!("战斗, 日常"));
        let r = m.put("D:/lib/书一", &f);
        assert_eq!(r["ok"], true);

        let got = of(&m, "D:/lib/书一");
        assert_eq!(got["meta"]["author"], "张三");
        assert_eq!(got["meta"]["tags"], json!(["战斗", "日常"]));
        assert_eq!(got["source"], "manual");

        // 全清空 → 整条记录不留下空对象
        let mut empty = Map::new();
        empty.insert("author".into(), json!(""));
        empty.insert("tags".into(), json!([]));
        empty.insert("summary".into(), json!(""));
        m.put("D:/lib/书一", &empty);
        let doc: Value =
            serde_json::from_slice(&std::fs::read(dir.join("meta.json")).unwrap()).unwrap();
        assert!(doc["books"].get(norm_path("D:/lib/书一")).is_none(), "{doc}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_skips_manual_values_unless_overwrite() {
        let dir = tmp("batch");
        let m = Meta::new(&dir);
        let mut f = Map::new();
        f.insert("author".into(), json!("手填的人"));
        m.put("D:/lib/书一", &f);

        let items = vec![
            json!({"path": "D:/lib/书一", "meta": {"author": "猜的人"}}),
            json!({"path": "D:/lib/书二", "meta": {"author": "猜的人"}}),
        ];
        let r = m.put_many(&items, false);
        assert_eq!(r["saved"], 1, "{r}");
        assert_eq!(r["skipped"], 1);
        assert_eq!(r["details"][0]["code"], "blocked");
        assert_eq!(m.saved("D:/lib/书一")["author"], "手填的人", "猜的不许盖手填");

        let r = m.put_many(&items, true);
        assert_eq!(r["saved"], 1);
        assert_eq!(m.saved("D:/lib/书一")["author"], "猜的人");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn comicinfo_is_read_from_zip_and_never_invented() {
        let dir = tmp("ci");
        let zip_path = dir.join("b.zip");
        {
            use std::io::Write;
            let f = std::fs::File::create(&zip_path).unwrap();
            let mut zf = zip::ZipWriter::new(f);
            let opt: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
            zf.start_file("ComicInfo.xml", opt).unwrap();
            zf.write_all(
                r#"<?xml version="1.0"?>
                <ComicInfo><Writer>原作者</Writer><Genre>科幻, 冒险</Genre>
                <Summary>一段 &amp; 简介</Summary></ComicInfo>"#
                    .as_bytes(),
            )
            .unwrap();
            zf.finish().unwrap();
        }
        let got = read_comicinfo(&zip_path.to_string_lossy());
        assert_eq!(got["author"], "原作者");
        assert_eq!(got["tags"], json!(["科幻", "冒险"]));
        assert_eq!(got["summary"], "一段 & 简介", "实体要还原");
        assert_eq!(got["source"], "comicinfo");

        // 不是 zip / 文件不存在 → 空表，不猜
        assert!(read_comicinfo(&dir.join("nope.zip").to_string_lossy()).is_empty());
        std::fs::write(dir.join("x.rar"), b"x").unwrap();
        assert!(read_comicinfo(&dir.join("x.rar").to_string_lossy()).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_marks_blocked_books() {
        let dir = tmp("plan");
        let m = Meta::new(&dir);
        let mut f = Map::new();
        f.insert("author".into(), json!("已有"));
        m.put("D:/lib/[已有] 书一", &f);

        let rows = m.name_plan(&[
            "D:/lib/[已有] 书一".to_string(),
            "D:/lib/[新猜] 书二".to_string(),
        ]);
        assert_eq!(rows[0]["author"], "已有");
        assert_eq!(rows[0]["current"], "已有");
        assert_eq!(rows[0]["blocked"], true);
        assert_eq!(rows[1]["author"], "新猜");
        assert_eq!(rows[1]["blocked"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

