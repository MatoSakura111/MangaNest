use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "mh-enh-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&d).expect("建测试目录");
        d
    }

    #[test]
    fn safe_rel_blocks_zip_slip() {
        assert_eq!(safe_rel("models/rife-v4.6/x.bin"), Some(PathBuf::from("models/rife-v4.6/x.bin")));
        assert_eq!(safe_rel("./a/b"), Some(PathBuf::from("a/b")));
        assert!(safe_rel("../evil.dll").is_none());
        assert!(safe_rel("a/../../evil.dll").is_none());
        assert!(safe_rel("C:/Windows/evil.dll").is_none());
        assert!(safe_rel("/etc/passwd").is_none());
        assert!(safe_rel("").is_none());
    }

    #[test]
    fn manifest_rejects_bad_entries() {
        let ok = br#"{"version":"1.0.0","totalBytes":1,"files":[
            {"path":"a.dll","size":1,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}]}"#;
        assert!(parse_manifest(ok).is_ok());
        let bad_path = br#"{"version":"1","files":[{"path":"../a.dll","size":1,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}]}"#;
        assert!(parse_manifest(bad_path).is_err());
        let bad_hash = br#"{"version":"1","files":[{"path":"a.dll","size":1,"sha256":"zz"}]}"#;
        assert!(parse_manifest(bad_hash).is_err());
    }

    #[test]
    fn backends_explicit_pick_installs_only_that_backend() {
        let raw = br#"{
          "version":"1.2.0","totalBytes":21,
          "files":[
            {"path":"mh_rife_ncnn.dll","size":1,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"},
            {"path":"flownet.param","size":2,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"},
            {"path":"mh_rife_ov.dll","size":3,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"},
            {"path":"rife-1920x1080.xml","size":4,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"},
            {"path":"mh_rife_rs.dll","size":5,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"},
            {"path":"rife-1280x720.onnx","size":6,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}
          ],
          "backends":[
            {"id":"ncnn","vendorIds":[],"zip":"enhance-1.2.0.zip","files":["mh_rife_ncnn.dll","flownet.param"]},
            {"id":"ov","vendorIds":[32902],"zip":"enhance-1.2.0-ov.zip","files":["mh_rife_ov.dll","rife-1920x1080.xml"]},
            {"id":"rs","vendorIds":[32902],"zip":"enhance-1.2.0-rs.zip","files":["mh_rife_rs.dll","rife-1280x720.onnx"]}
          ]}"#;
        let m = parse_manifest(raw).expect("清单应通过");
        let base: Vec<&str> = m.files_for("").unwrap().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(base, ["mh_rife_ncnn.dll", "flownet.param"]);
        let intel: Vec<&str> = m.files_for("ov").unwrap().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(intel, ["mh_rife_ov.dll", "rife-1920x1080.xml"], "Intel 只装 ov，不再叠 ncnn");
        let rust: Vec<&str> = m.files_for("rs").unwrap().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(rust, ["mh_rife_rs.dll", "rife-1280x720.onnx"], "Rust 只装 rs");
        assert_eq!(m.zips_for("").unwrap(), ["enhance-1.2.0.zip"]);
        assert_eq!(m.zips_for("ov").unwrap(), ["enhance-1.2.0-ov.zip"]);
        assert_eq!(m.zips_for("rs").unwrap(), ["enhance-1.2.0-rs.zip"]);
        assert_eq!(m.bytes_for("ov").unwrap(), 7);
        assert_eq!(m.bytes_for("rs").unwrap(), 11);
        assert!(m.files_for("dml").is_err(), "未知后端必须报错");
    }

    #[test]
    fn manifest_rejects_backend_with_unknown_file() {
        let raw = br#"{"version":"1","files":[
          {"path":"a.dll","size":1,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}],
          "backends":[{"id":"ncnn","vendorIds":[],"zip":"x.zip","files":["b.dll"]}]}"#;
        assert!(parse_manifest(raw).unwrap_err().contains("不在清单"));
    }

    #[test]
    fn verify_checks_size_and_hash() {
        let d = tmp("verify");
        std::fs::write(d.join("a.dll"), b"hello").unwrap();
        let hash = sha256_file(&d.join("a.dll")).unwrap();
        let m = Manifest {
            version: "1".into(),
            total_bytes: 5,
            files: vec![FileEntry { path: "a.dll".into(), size: 5, sha256: hash.clone() }],
            backends: Vec::new(),
        };
        assert_eq!(verify_dir(&d, &m).unwrap(), 5);
        // 改一个字节就必须失败
        std::fs::write(d.join("a.dll"), b"hellp").unwrap();
        assert!(verify_dir(&d, &m).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn installed_requires_any_engine_and_version() {
        let root = tmp("installed");
        let cur = current_dir(&root);
        std::fs::create_dir_all(&cur).unwrap();
        assert!(installed(&root).is_none());
        std::fs::write(cur.join("mh_rife_ncnn.dll"), b"x").unwrap();
        std::fs::write(cur.join("version.txt"), "1.2.3\n").unwrap();
        let (v, _) = installed(&root).expect("应识别为已安装");
        assert_eq!(v, "1.2.3");
        assert_eq!(backends_in(&cur), ["ncnn"]);
        std::fs::write(cur.join("mh_rife_ov.dll"), b"x").unwrap();
        std::fs::write(cur.join("openvino_c.dll"), b"x").unwrap();
        std::fs::write(cur.join("openvino.dll"), b"x").unwrap();
        assert_eq!(backends_in(&cur), ["ncnn", "ov"]);
        std::fs::write(cur.join("mh_rife_rs.dll"), b"x").unwrap();
        assert_eq!(backends_in(&cur), ["ncnn", "rs", "ov"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ov_models_require_xml_and_bin() {
        let root = tmp("ov-models");
        let m = root.join("models").join("rife-v4.6");
        std::fs::create_dir_all(&m).unwrap();
        std::fs::write(m.join("rife-1920x1080.xml"), b"x").unwrap();
        assert!(ov_models_in(&root).is_empty(), "缺 .bin 不能算可用");
        std::fs::write(m.join("rife-1920x1080.bin"), b"x").unwrap();
        std::fs::write(m.join("rife-1280x720.xml"), b"x").unwrap();
        std::fs::write(m.join("rife-1280x720.bin"), b"x").unwrap();
        assert_eq!(ov_models_in(&root), [(1280, 720), (1920, 1080)]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rust_engine_is_detected_by_dll() {
        let root = tmp("rs-backend");
        std::fs::create_dir_all(&root).unwrap();
        assert!(backends_in(&root).is_empty());
        std::fs::write(root.join("mh_rife_rs.dll"), b"x").unwrap();
        assert_eq!(backends_in(&root), ["rs"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn gpu_probe_smoke() {
        if let Some(g) = probe_gpu() {
            println!(
                "gpu: {} {:04x}:{:04x} {}MB -> {}",
                g.name,
                g.vendor_id,
                g.device_id,
                g.dedicated_video_memory / 1048576,
                recommended_backend()
            );
        } else {
            println!("gpu: 未探测到物理适配器（非 Windows 或服务环境）");
        }
    }
}

