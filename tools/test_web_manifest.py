#!/usr/bin/env python3
"""web_manifest_check.py 纯函数单元测试（临时目录，不写仓库文件）。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import web_manifest_check as wm  # noqa: E402


class TestWebManifest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.web = Path(self.tmp.name)
        (self.web / "css").mkdir()
        (self.web / "style.css").write_text('@import "css/a.css";\n', encoding="utf-8")
        (self.web / "css" / "a.css").write_text("body{}", encoding="utf-8")
        (self.web / "main.js").write_text("", encoding="utf-8")
        (self.web / "mini-page.js").write_text("", encoding="utf-8")
        (self.web / "lazy.js").write_text("", encoding="utf-8")
        self.old_web = wm.WEB
        self.old_lazy = wm.LAZY_SCRIPTS
        wm.WEB = str(self.web)
        wm.LAZY_SCRIPTS = set()

    def tearDown(self):
        wm.WEB = self.old_web
        wm.LAZY_SCRIPTS = self.old_lazy
        self.tmp.cleanup()

    def write_html(self, index_scripts, mini_scripts=None):
        index = "\n".join(f'<script src="{s}"></script>' for s in index_scripts)
        (self.web / "index.html").write_text(index, encoding="utf-8")
        mini = "\n".join(f'<script src="{s}"></script>' for s in (mini_scripts or []))
        (self.web / "mini.html").write_text(mini, encoding="utf-8")

    def check(self):
        problems = []
        wm.desktop_scripts(problems)
        return problems

    def test_mini_only_registration_is_legal(self):
        (self.web / "lazy.js").unlink()
        self.write_html(["/main.js"], ["/__mh_shim.js", "/mini-page.js"])
        self.assertEqual(self.check(), [])

    def test_lazy_registration_is_legal(self):
        self.write_html(["/main.js"], ["/mini-page.js"])
        wm.LAZY_SCRIPTS = {"/lazy.js"}
        self.assertEqual(self.check(), [])

    def test_duplicate_registration_is_reported(self):
        self.write_html(["/main.js", "/lazy.js"], ["/mini-page.js"])
        wm.LAZY_SCRIPTS = {"/lazy.js"}
        problems = self.check()
        self.assertTrue(any("重复登记" in p for p in problems), problems)

    def test_missing_registration_is_reported(self):
        self.write_html(["/main.js"], ["/mini-page.js"])
        problems = self.check()
        self.assertTrue(any("/lazy.js 在 web/ 里但没在" in p for p in problems), problems)

    def test_missing_file_reference_is_reported(self):
        self.write_html(["/main.js", "/nope.js"], ["/mini-page.js"])
        problems = self.check()
        self.assertTrue(any("不存在的文件：/nope.js" in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main()