#!/usr/bin/env python3
"""verify.py 改动文件解析单测（含中文/空格路径、rename、删除、引号）。"""
from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import verify  # noqa: E402


class ParsePorcelainTests(unittest.TestCase):
    def test_parse_chinese_and_space_paths(self):
        raw = (
            " M 前端/中文 文件.js\0"
            "?? 新 目录/另一个 文件.py\0"
        )
        self.assertEqual(
            verify.parse_porcelain_z(raw),
            ["前端/中文 文件.js", "新 目录/另一个 文件.py"],
        )

    def test_parse_quoted_name_literal(self):
        raw = '?? 带"引号"的 文件.txt\0'
        self.assertEqual(verify.parse_porcelain_z(raw), ['带"引号"的 文件.txt'])

    def test_parse_rename_takes_new_path_and_skips_old(self):
        raw = "R  新 名.txt\0旧 名.txt\0 M 其它.md\0"
        self.assertEqual(
            verify.parse_porcelain_z(raw),
            ["新 名.txt", "其它.md"],
        )

    def test_parse_delete_skipped(self):
        raw = " D 删除 文件.txt\0D  已删.md\0 M 保留.txt\0"
        self.assertEqual(verify.parse_porcelain_z(raw), ["保留.txt"])


class ChangedFilesIntegrationTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("git"), "git 不可用")
    def test_changed_files_returns_chinese_path_in_temp_repo(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            def git(*args: str) -> None:
                subprocess.run(
                    ["git", *args], cwd=td, check=True,
                    capture_output=True, text=True, encoding="utf-8",
                )
            git("init", "-q")
            git("config", "user.email", "t@example.com")
            git("config", "user.name", "t")
            tracked = root / "已有 文件.txt"
            tracked.write_text("a", encoding="utf-8")
            git("add", "-A")
            git("commit", "-qm", "init")
            tracked.write_text("b", encoding="utf-8")
            added = root / "中文 新增.txt"
            added.write_text("c", encoding="utf-8")
            with mock.patch.object(verify, "ROOT", root):
                found = {p.name for p in verify.changed_files()}
            self.assertIn("已有 文件.txt", found)
            self.assertIn("中文 新增.txt", found)


if __name__ == "__main__":
    unittest.main()
