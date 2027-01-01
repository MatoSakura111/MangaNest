#!/usr/bin/env python3
"""deploy.ps1 -CodeOnly 与 update_desktop.ps1 -Fast 计划生成的隔离回归测试。

只在 D:\\MangaNest\\manganest-build\\tmp 下建一次性目录，绝不触碰正式安装目录。
测试子进程内部临时覆盖 Get-Process 返回空数组，因此正式 MangaNest 正在运行也能执行；
该覆盖仅在测试 PowerShell 子进程作用域内生效，绝不关闭或影响真实系统进程。
"""
from __future__ import annotations

import base64
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEPLOY = ROOT / "tools" / "deploy.ps1"
UPDATE = ROOT / "tools" / "update_desktop.ps1"
TMP_PARENT = Path(r"D:\MangaNest\manganest-build\tmp")


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def run_ps_mocked(script: Path, *args: str) -> subprocess.CompletedProcess:
    tokens = " ".join(
        a if a.startswith("-") and " " not in a else ps_quote(str(a)) for a in args
    )
    invocation = f"& {ps_quote(str(script))}" + (f" {tokens}" if tokens else "")
    wrapper = (
        "function Get-Process { @() }\n"
        f"try {{\n    {invocation}\n    exit 0\n}}\n"
        "catch {\n    Write-Host ($_ | Out-String)\n    exit 1\n}\n"
    )
    encoded = base64.b64encode(wrapper.encode("utf-16-le")).decode("ascii")
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]
    return subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=120)


def write_file(base: Path, rel: str, content: str) -> Path:
    p = base / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    return p


def make_source(base: Path, tag: str) -> Path:
    write_file(base, "web/index.html", f"<html>{tag}</html>")
    write_file(base, "web/app.js", f"console.log('{tag}');\n")
    write_file(base, "web/prebaked/never-copy.json", '{"src":"must not be copied"}')
    write_file(base, "online_seed/index.json", f'{{"tag":"{tag}"}}')
    write_file(base, "vendor/libmpv/libmpv-2.dll", f"dummy-dll-{tag}")
    exe = write_file(base, f"MangaNest-自用版.exe", f"exe-{tag}")
    # 源 exe 固定给近期时间，具体新旧顺序由各用例显式设置 LastWriteTime。
    os.utime(exe, (1700000000, 1700000000))
    write_file(base, "WebView2Loader.dll", f"wv-{tag}")
    write_file(base, "BUILD.txt", f"tag={tag}\n")
    return base


def make_target(base: Path) -> Path:
    write_file(base, "web/index.html", "<html>old</html>")
    write_file(base, "web/stale-removed.js", "old stale file that must disappear")
    prebake = write_file(base, "web/prebaked/keep.bin", "PRECIOUS_PREBAKE")
    old_ts = 1750000000
    os.utime(prebake, (old_ts, old_ts))
    write_file(base, "online_seed/index.json", '{"tag":"old"}')
    write_file(base, "vendor/libmpv/libmpv-2.dll", "REAL_VENDOR_DLL")
    write_file(base, "data/config.json", '{"secret":"keep-me"}')
    write_file(base, "extras/enhance.bin", "REAL_EXTRA_ENGINE")
    exe = write_file(base, "MangaNest-自用版.exe", "OLD_EXE")
    os.utime(exe, (1750000100, 1750000100))
    return base


class DeployCodeOnlyTests(unittest.TestCase):
    def setUp(self) -> None:
        TMP_PARENT.mkdir(parents=True, exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="codeonly-test-", dir=str(TMP_PARENT)))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def run_ps(self, script: Path, *args: str) -> subprocess.CompletedProcess:
        for i, a in enumerate(args[:-1]):
            if a in ("-Target", "-FullTarget"):
                resolved = Path(args[i + 1]).resolve()
                if not resolved.is_relative_to(self.tmp.resolve()):
                    raise AssertionError(f"测试目标越界，不在 self.tmp 内：{resolved}")
        return run_ps_mocked(script, *args)

    def assert_no_leftover_swap_dirs(self, target: Path) -> None:
        leftovers = [
            p.name for p in target.iterdir()
            if p.name.startswith("_stage-deploy-") or p.name.startswith("_old-deploy-")
        ]
        self.assertEqual([], leftovers, f"残留部署暂存目录：{leftovers}")

    def test_noexe_replaces_code_preserves_payload_and_prebaked(self) -> None:
        src = make_source(self.tmp / "src", "new")
        dst = make_target(self.tmp / "dst")

        r = self.run_ps(DEPLOY, "-CodeOnly", "-NoExe", "-Source", str(src), "-Target", str(dst))
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)

        self.assertIn("new", (dst / "web" / "index.html").read_text(encoding="utf-8"))
        self.assertFalse((dst / "web" / "stale-removed.js").exists(), "旧代码残留未清理")
        self.assertIn('"tag":"new"', (dst / "online_seed" / "index.json").read_text(encoding="utf-8"))
        self.assertFalse((dst / "web" / "prebaked" / "never-copy.json").exists(), "源 prebaked 不应被复制")
        prebake = dst / "web" / "prebaked" / "keep.bin"
        self.assertEqual("PRECIOUS_PREBAKE", prebake.read_text(encoding="utf-8"))
        self.assertEqual(int(1750000000), int(prebake.stat().st_mtime), "prebaked 时间戳被改动")

        self.assertEqual("REAL_VENDOR_DLL", (dst / "vendor" / "libmpv" / "libmpv-2.dll").read_text(encoding="utf-8"))
        self.assertEqual('{"secret":"keep-me"}', (dst / "data" / "config.json").read_text(encoding="utf-8"))
        self.assertEqual("REAL_EXTRA_ENGINE", (dst / "extras" / "enhance.bin").read_text(encoding="utf-8"))
        exe = dst / "MangaNest-自用版.exe"
        self.assertEqual("OLD_EXE", exe.read_text(encoding="utf-8"), "-NoExe 不得替换 exe")
        self.assertEqual(1750000100, int(exe.stat().st_mtime))
        self.assert_no_leftover_swap_dirs(dst)

        prev = dst / "_prev-deploy"
        self.assertTrue((prev / "web" / "stale-removed.js").exists(), "回滚副本应保留旧代码")
        self.assertFalse((prev / "web" / "prebaked").exists(), "_prev-deploy 不应复制 342MB prebaked")

    def test_dryrun_does_not_touch_target(self) -> None:
        src = make_source(self.tmp / "src", "dry")
        dst = make_target(self.tmp / "dst")
        before = sha256(dst / "web" / "index.html")
        r = self.run_ps(DEPLOY, "-CodeOnly", "-NoExe", "-DryRun", "-Source", str(src), "-Target", str(dst))
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(before, sha256(dst / "web" / "index.html"))

    def test_exe_version_guard_and_force(self) -> None:
        src = make_source(self.tmp / "src", "newexe")
        dst = make_target(self.tmp / "dst")
        # 源 exe mtime=1700000000 早于目标 exe=1750000100，G8 版本守护应拒绝。
        r = self.run_ps(DEPLOY, "-CodeOnly", "-Source", str(src), "-Target", str(dst))
        self.assertNotEqual(0, r.returncode, "旧 exe 未经 -Force 不应允许覆盖")
        self.assertEqual("OLD_EXE", (dst / "MangaNest-自用版.exe").read_text(encoding="utf-8"))

        r2 = self.run_ps(DEPLOY, "-CodeOnly", "-Force", "-Source", str(src), "-Target", str(dst))
        self.assertEqual(0, r2.returncode, r2.stdout + r2.stderr)
        self.assertEqual("exe-newexe", (dst / "MangaNest-自用版.exe").read_text(encoding="utf-8"))
        self.assertEqual("PRECIOUS_PREBAKE", (dst / "web" / "prebaked" / "keep.bin").read_text(encoding="utf-8"))
        self.assert_no_leftover_swap_dirs(dst)

    def test_mid_swap_failure_rolls_back_everything(self) -> None:
        src = make_source(self.tmp / "src", "fault")
        dst = make_target(self.tmp / "dst")
        target_exe = dst / "MangaNest-自用版.exe"

        # Windows 下以读方式打开且不共享删除，可确定性卡住流程末尾的 exe Move-Item，
        # 此时 web 已换新、prebaked 已挪回新目录，必然走反向回滚日志。
        with open(target_exe, "rb"):
            r = self.run_ps(DEPLOY, "-CodeOnly", "-Force", "-Source", str(src), "-Target", str(dst))
        self.assertNotEqual(0, r.returncode, "注入故障后必须返回非零退出码")
        self.assertEqual("<html>old</html>", (dst / "web" / "index.html").read_text(encoding="utf-8"))
        self.assertTrue((dst / "web" / "stale-removed.js").exists(), "回滚未恢复旧代码文件")
        self.assertFalse((dst / "web" / "prebaked" / "never-copy.json").exists())
        self.assertEqual("PRECIOUS_PREBAKE", (dst / "web" / "prebaked" / "keep.bin").read_text(encoding="utf-8"))
        self.assertEqual("OLD_EXE", target_exe.read_text(encoding="utf-8"))
        self.assertEqual('{"tag":"old"}', (dst / "online_seed" / "index.json").read_text(encoding="utf-8"))
        self.assert_no_leftover_swap_dirs(dst)

    def test_guard_rejects_invalid_combinations(self) -> None:
        src = make_source(self.tmp / "src", "guard")
        dst = make_target(self.tmp / "dst")
        r1 = self.run_ps(DEPLOY, "-NoExe", "-Source", str(src), "-Target", str(dst))
        self.assertNotEqual(0, r1.returncode, "单独传 -NoExe 必须报错")
        r2 = self.run_ps(DEPLOY, "-CodeOnly", "-WithData", "-NoExe", "-Source", str(src), "-Target", str(dst))
        self.assertNotEqual(0, r2.returncode, "-CodeOnly -WithData 必须报错")

    def test_update_fast_dryrun_plans(self) -> None:
        r_fe = self.run_ps(
            UPDATE, "-Fast", "-Kind", "frontend", "-DryRun", "-NoLaunch",
            "-FullTarget", str(self.tmp / "full"),
        )
        self.assertEqual(0, r_fe.returncode, r_fe.stdout + r_fe.stderr)
        self.assertIn("-CodeOnly", r_fe.stdout)
        self.assertIn("-NoExe", r_fe.stdout)
        self.assertIn("-SkipPrebake", r_fe.stdout)
        self.assertIn("-SkipDataStage", r_fe.stdout)
        self.assertIn("-Release", r_fe.stdout, "纯前端快更必须复用 release profile 而非 dev-opt")
        self.assertIn("-SkipBuild", r_fe.stdout)
        self.assertIn("-Edition full", r_fe.stdout, "Fast 只部署自用版 full")
        self.assertNotIn("dev-opt", r_fe.stdout, "纯前端快更（不重编）不应引用 dev-opt 二进制")
        self.assertNotIn("-Clean", r_fe.stdout, "Fast 不应再组装纯净版")
        self.assertNotIn("-Edition clean", r_fe.stdout, "Fast 不应再部署纯净版")

        r_rs = self.run_ps(
            UPDATE, "-Fast", "-Kind", "rust", "-DryRun", "-NoLaunch",
            "-FullTarget", str(self.tmp / "full"),
        )
        self.assertEqual(0, r_rs.returncode, r_rs.stdout + r_rs.stderr)
        self.assertIn("dev-opt", r_rs.stdout)
        self.assertIn("-CodeOnly", r_rs.stdout)
        self.assertIn("-Edition full", r_rs.stdout, "Fast 只部署自用版 full")
        self.assertNotIn("-NoExe", r_rs.stdout)
        self.assertNotIn("-Clean", r_rs.stdout, "Fast 不应再组装纯净版")
        self.assertNotIn("-Edition clean", r_rs.stdout, "Fast 不应再部署纯净版")

        r_rel = self.run_ps(
            UPDATE, "-DryRun", "-SkipBuild", "-NoLaunch",
            "-FullTarget", str(self.tmp / "full"),
        )
        self.assertEqual(0, r_rel.returncode, r_rel.stdout + r_rel.stderr)
        self.assertIn("-Edition full", r_rel.stdout, "标准模式只部署自用版 full")
        self.assertNotIn("-Clean", r_rel.stdout, "标准模式不再组装纯净版")
        self.assertNotIn("-Edition clean", r_rel.stdout, "标准模式不再部署纯净版")

    def test_full_deploy_prev_excludes_prebaked_and_keeps_single_rollback(self) -> None:
        """完整部署的回滚槽：只保留本次 1 份、先清旧再写入，且不把 342MB prebaked 塞进 _prev-deploy。"""
        src = make_source(self.tmp / "src", "new")
        dst = make_target(self.tmp / "dst")
        # 预置旧的 _prev-deploy 垃圾：验证"先清理旧 _prev-deploy 再干净写入"，绝不 merge 累积
        write_file(dst, "_prev-deploy/web/old-junk.js", "STALE_FROM_PRIOR_DEPLOY")

        r = self.run_ps(DEPLOY, "-Edition", "full", "-Force", "-Source", str(src), "-Target", str(dst))
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)

        # 目标已换新（完整部署会带入源 prebaked）
        self.assertIn("new", (dst / "web" / "index.html").read_text(encoding="utf-8"))
        self.assertTrue((dst / "web" / "prebaked" / "never-copy.json").exists(), "完整部署应带入源 prebaked")

        prev = dst / "_prev-deploy"
        self.assertTrue((prev / "web" / "index.html").exists(), "回滚副本应保留旧 web")
        self.assertEqual("<html>old</html>", (prev / "web" / "index.html").read_text(encoding="utf-8"))
        self.assertFalse((prev / "web" / "prebaked").exists(), "_prev-deploy 不应包含 prebaked 缓存")
        # 旧 _prev-deploy 残留必须被清掉（先清理再写入，不累积）
        self.assertFalse((prev / "web" / "old-junk.js").exists(), "旧 _prev-deploy 残留必须被清理")
        self.assert_no_leftover_swap_dirs(dst)
        # data / extras 不动
        self.assertEqual('{"secret":"keep-me"}', (dst / "data" / "config.json").read_text(encoding="utf-8"))
        self.assertEqual("REAL_EXTRA_ENGINE", (dst / "extras" / "enhance.bin").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
