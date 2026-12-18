use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-auth-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 第一次启用就生成令牌并落盘；第二次读同一份（重启不掉线）。
    #[test]
    fn token_is_generated_once_and_reused() {
        let dir = tmp("gen");
        let a = Auth::load(&dir, None).unwrap();
        let t1 = a.token_of().unwrap().to_string();
        assert_eq!(t1.len(), 64, "32 字节 hex 应是 64 位");
        assert!(a.enabled());
        assert!(a.path().ends_with("auth.json"));

        let b = Auth::load(&dir, None).unwrap();
        assert_eq!(b.token_of().unwrap(), t1, "重启后必须复用同一个令牌");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 命令行给的令牌优先，并且会写盘。
    #[test]
    fn explicit_token_wins_and_is_persisted() {
        let dir = tmp("given");
        let a = Auth::load(&dir, Some("my-strong-token")).unwrap();
        assert_eq!(a.token_of(), Some("my-strong-token"));
        let b = Auth::load(&dir, None).unwrap();
        assert_eq!(b.token_of(), Some("my-strong-token"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 太短的令牌直接拒 —— 这是唯一挡住"1234"的地方。
    #[test]
    fn weak_token_is_rejected() {
        let dir = tmp("weak");
        let e = match Auth::load(&dir, Some("1234")) {
            Ok(_) => panic!("弱令牌不该被接受"),
            Err(e) => e,
        };
        assert!(e.contains("至少 8"), "{e}");
        assert!(Auth::load(&dir, Some("12345678")).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_comparison_is_exact() {
        let dir = tmp("cmp");
        let a = Auth::load(&dir, Some("correct-horse")).unwrap();
        assert!(a.matches("correct-horse"));
        assert!(!a.matches("correct-hors"));
        assert!(!a.matches("correct-horsee"));
        assert!(!a.matches(""));
        // 未启用认证时一律放行
        assert!(Auth::disabled().matches("anything"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 连续失败到阈值就锁，锁过期后放行。
    #[test]
    fn failures_lock_and_unlock() {
        let dir = tmp("lock");
        let a = Auth::load(&dir, Some("a-good-token")).unwrap();
        let ip: IpAddr = "192.168.1.50".parse().unwrap();
        assert!(!a.locked(ip));
        for _ in 0..MAX_FAILS {
            a.note_fail(ip);
        }
        assert!(a.locked(ip), "到阈值必须锁住");
        // 别的 IP 不受牵连
        assert!(!a.locked("192.168.1.51".parse().unwrap()));
        // 成功一次就清零
        a.clear_fails(ip);
        assert!(!a.locked(ip));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 放行清单只认精确/前缀，别用"包含"（否则 `/api/auth/x/config` 能绕过）。
    #[test]
    fn open_paths_are_not_bypassable() {
        assert!(is_open("/__mh_shim.js"));
        assert!(is_open("/api/auth/state"));
        assert!(is_open("/api/auth/login"));
        assert!(!is_open("/api/config"), "配置里有明文密钥，必须验");
        assert!(!is_open("/api/list_dir"));
        assert!(!is_open("/api/library/delete"));
        assert!(!is_open("/index.html"), "页面也要拦，否则先给空壳再报错");
        assert!(!is_open("/api/authx/login"), "前缀要带斜杠，不能靠包含");
        assert!(!is_open("/api/host/mh_shell_info"));
    }

    #[test]
    fn loopback_detection() {
        assert!(is_loopback(Some("127.0.0.1:5000".parse().unwrap())));
        assert!(is_loopback(Some("[::1]:5000".parse().unwrap())));
        assert!(!is_loopback(Some("192.168.1.9:5000".parse().unwrap())));
        assert!(!is_loopback(None), "拿不到 peer 时要按不安全处理");
    }
}

