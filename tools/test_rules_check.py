#!/usr/bin/env python3
"""rules_check.py 纯函数单元测试（只读，不写仓库文件）。"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import rules_check as rc  # noqa: E402


class TestZ6DupProp(unittest.TestCase):
    def test_z6_dup_prop_reported(self):
        probs = rc.css_dup_prop_problems(
            "desktop/web/css/x.css", ".a{font-size:12px;font-size:14px}"
        )
        self.assertEqual(len(probs), 1)
        self.assertIn("[Z6]", probs[0])
        self.assertIn("'font-size'", probs[0])
        self.assertIn("'.a'", probs[0])

    def test_z6_custom_prop_allowed(self):
        text = ":root{--x:1px;--x:2px}"
        self.assertEqual(rc.css_dup_prop_problems("desktop/web/css/x.css", text), [])

    def test_z6_border_shorthand_overlap_allowed(self):
        text = ".a{border:0;border-top:1px solid red}"
        self.assertEqual(rc.css_dup_prop_problems("desktop/web/css/x.css", text), [])

    def test_z6_multi_selector_each_checked(self):
        text = ".a, .b { color:red; color:blue }"
        probs = rc.css_dup_prop_problems("desktop/web/css/x.css", text)
        self.assertEqual(len(probs), 2)
        self.assertTrue(any("'.a'" in p for p in probs))
        self.assertTrue(any("'.b'" in p for p in probs))

    def test_iter_css_blocks_skips_keyframes_and_comments(self):
        text = (
            "/* .a{color:red;color:blue} */\n"
            "@keyframes k{from{opacity:0}to{opacity:1}}\n"
            ".ok{color:red}\n"
        )
        blocks = rc.iter_css_blocks(text)
        self.assertEqual([b[0] for b in blocks], [".ok"])
        self.assertEqual(blocks[0][2], 3)


class TestZ7CrossFile(unittest.TestCase):
    def test_z7_spread_to_second_file(self):
        head = {"a.css": ".x{color:red}", "b.css": ".y{color:blue}"}
        staged = {
            "a.css": ".x{color:red}",
            "b.css": ".y{color:blue}\n.x{margin:0}",
        }
        probs = rc.staged_cross_file_problems(head, staged, ["b.css"])
        self.assertEqual(len(probs), 1)
        self.assertIn("[Z7]", probs[0])
        self.assertIn("'.x'", probs[0])
        self.assertIn("a.css", probs[0])

    def test_z7_spread_to_third_file(self):
        head = {
            "a.css": ".x{color:red}",
            "b.css": ".x{margin:0}",
            "c.css": ".y{color:blue}",
        }
        staged = {
            "a.css": ".x{color:red}",
            "b.css": ".x{margin:0}",
            "c.css": ".y{color:blue}\n.x{padding:0}",
        }
        probs = rc.staged_cross_file_problems(head, staged, ["c.css"])
        self.assertEqual(len(probs), 1)
        self.assertIn("[Z7]", probs[0])
        self.assertIn("a.css, b.css", probs[0])

    def test_z7_existing_two_files_edit_no_error(self):
        head = {"a.css": ".x{color:red}", "b.css": ".x{color:blue}"}
        staged = {"a.css": ".x{color:green}", "b.css": ".x{color:blue}"}
        self.assertEqual(rc.staged_cross_file_problems(head, staged, ["a.css"]), [])

    def test_z7_pure_move_single_file_ok(self):
        head = {"a.css": ".x{color:red}", "b.css": ".y{color:blue}"}
        staged = {"a.css": "", "b.css": ".y{color:blue}\n.x{color:red}"}
        self.assertEqual(
            rc.staged_cross_file_problems(head, staged, ["a.css", "b.css"]), []
        )

    def test_cross_file_dup_entries_sorted_unique(self):
        fmap = {
            ".x": {"b.css", "a.css"},
            ".y": {"a.css"},
            ".z": {"a.css", "c.css", "b.css"},
        }
        entries = rc.cross_file_dup_entries(fmap)
        self.assertEqual(
            entries,
            [
                ".x -> a.css, b.css",
                ".z -> a.css, b.css, c.css",
            ],
        )
        self.assertEqual(len(entries), len(set(entries)))


class TestZ8PartRs(unittest.TestCase):
    def test_z8_new_part_rs_blocked_whitelist_old_ok(self):
        allowed = {"desktop/crates/server/src/foo/part_a.rs"}
        rels = [
            "desktop/crates/server/src/foo/part_d.rs",
            "desktop/crates/server/src/foo/part_a.rs",
        ]
        probs = rc.part_rs_problems(rels, allowed)
        self.assertEqual(len(probs), 1)
        self.assertIn("desktop/crates/server/src/foo/part_d.rs", probs[0])
        self.assertIn("[Z8]", probs[0])
        self.assertNotIn("part_a.rs", probs[0])

    def test_z8_whitelist_passes(self):
        rels = ["desktop/crates/core/src/anime/part_a.rs"]
        self.assertEqual(rc.part_rs_problems(rels, set(rels)), [])

    def test_z8_src_tauri_part_blocked(self):
        probs = rc.part_rs_problems(
            ["desktop/src-tauri/src/part_b.rs"], set()
        )
        self.assertEqual(len(probs), 1)
        self.assertIn("[Z8]", probs[0])

    def test_z8_part_a_extra_not_flagged(self):
        rels = [
            "desktop/crates/server/src/foo/part_a_extra.rs",
            "desktop/crates/server/src/foo/other.rs",
            "webapp/part_a.rs",
        ]
        self.assertEqual(rc.part_rs_problems(rels, set()), [])


class TestKeydownBoundary(unittest.TestCase):
    def test_outside_module_blocked_including_onkeydown(self):
        probs = rc.keydown_boundary_problems(["desktop/web/new-mini.js"], {"desktop/web/core/base.js"})
        self.assertEqual(1, len(probs))
        self.assertIn("[ESC1]", probs[0])

    def test_allowed_module_and_cleanup_pass(self):
        allowed = {"desktop/web/core/base.js"}
        self.assertEqual([], rc.keydown_boundary_problems(["desktop/web/core/base.js"], allowed))
        self.assertEqual([], rc.keydown_boundary_problems([], allowed))

    def test_real_tree_passes_allowlist(self):
        self.assertEqual([], rc.keydown_boundary_problems(rc.current_keydown_files(), rc.KEYDOWN_ALLOWED_FILES))


class TestBaselineSmoke(unittest.TestCase):
    def test_baseline_has_new_keys_as_lists(self):
        data = json.loads(rc.BASELINE.read_text(encoding="utf-8"))
        self.assertIsInstance(data.get("part_rs_files"), list)
        self.assertIsInstance(data.get("css_cross_file_dups"), list)
        self.assertTrue(data["part_rs_files"])
        self.assertTrue(data["css_cross_file_dups"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
