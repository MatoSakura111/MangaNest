#!/usr/bin/env python3
"""工作流工具轻量自测（纯逻辑 + 临时目录，<1s，不跑测试套件/cargo/浏览器）。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import task_packet
import verify

ROOT = Path(__file__).resolve().parents[1]


class WorkflowToolsTests(unittest.TestCase):
    def test_packet_size_and_top_verify(self):
        text = task_packet.build_packet("小窗")
        self.assertLessEqual(len(text.encode("utf-8")), task_packet.MAX_BYTES)
        self.assertIn("desktop/src-tauri/src/mini_window.rs", text)
        self.assertIn("verify.py --changed", text)
        # 验证块必须在源码命中之前，保证任何截断都不会吃掉验证命令。
        self.assertLess(text.index("verify.py --changed"), text.index("## 源码命中"))

    def test_packet_symbol_and_budget(self):
        text = task_packet.build_packet("mh_player_mini_resize")
        self.assertLessEqual(len(text.encode("utf-8")), task_packet.MAX_BYTES)
        self.assertTrue("mini_window.rs" in text or "mini-page.js" in text)

    def test_rust_pkg_mapping(self):
        self.assertEqual("mh-server", verify.rust_pkg_for("desktop/crates/server/src/queue.rs"))
        self.assertEqual("manganest", verify.rust_pkg_for("desktop/src-tauri/src/mini_window.rs"))
        self.assertIsNone(verify.rust_pkg_for("desktop/web/mini-page.js"))

    def test_milestone_changed_delta_and_no_marker_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            gd = Path(td)
            with mock.patch.object(verify, "git_dir", return_value=gd):
                # 无快照时回落到未提交改动
                with mock.patch.object(verify, "uncommitted_rel_paths", return_value={"desktop/web/a.js"}):
                    self.assertEqual({"desktop/web/a.js"}, verify.milestone_changed_paths({"desktop/web/a.js": "1"}))
                snap = {"a": "1", "b": "1"}
                verify.save_milestone_snapshot(snap)
                self.assertEqual(set(), verify.milestone_changed_paths({"a": "1", "b": "1"}))
                self.assertEqual({"b", "c"}, verify.milestone_changed_paths({"a": "1", "b": "2", "c": "3"}))

    def test_milestone_scope_selects_only_touched_domain(self):
        fake_snap = {"x": "1"}
        with mock.patch.object(verify, "snapshot_files", return_value=fake_snap):
            # 纯前端批：不跑 webapp 测试、不跑 cargo
            with mock.patch.object(verify, "milestone_changed_paths", return_value={"desktop/web/player/mini.js"}):
                names = [s[0] for s in verify.milestone_steps()[0]]
                self.assertIn("node-test-batch", names)
                self.assertFalse(any(n.startswith("rs-") for n in names), names)
            # 纯后端 server 批：跑 server lib 测试，不跑 web 单测
            with mock.patch.object(verify, "milestone_changed_paths", return_value={"desktop/crates/server/src/a.rs"}):
                steps = verify.milestone_steps()[0]
                names = [s[0] for s in steps]
                self.assertNotIn("node-test-batch", names)
                self.assertIn("rs-test-mh-server", names)
                cargo = [s for s in steps if s[0] == "rs-test-mh-server"][0][1]
                self.assertEqual(cargo, ["cargo", "test", "-p", "mh-server", "--lib"])
            # Tauri 壳改动单独 --bin 测试
            with mock.patch.object(verify, "milestone_changed_paths", return_value={"desktop/src-tauri/src/mini_window.rs"}):
                names = [s[0] for s in verify.milestone_steps()[0]]
                self.assertIn("rs-test-manganest-bin", names)


if __name__ == "__main__":
    unittest.main()
