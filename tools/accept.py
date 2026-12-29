#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一键并行总验收脚本。

把「Rust 单测/检查、前端 node 测试、门禁与部署脚本测试」一次性并行跑完，
只回一张紧凑汇总表，极大减少模型逐条敲命令的往返等待。

用法：
  python tools/accept.py                 # 默认 --group all：Rust 三项 + 前端 + 门禁
  python tools/accept.py --group fast     # 快门禁：前端 node 测试 + 门禁（不含 Rust）
  python tools/accept.py --skip-rust      # 纯前端迭代：跳过 Rust 三项
  python tools/accept.py --json           # 输出结构化 JSON 而非摘要表

退出码：全过 0，任一失败 1。所有测试/门禁命令原样执行，绝不放宽。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# Windows 下隐藏子进程控制台窗口
CREATE_NO_WINDOW = 0x08000000
CREATE_FLAGS = CREATE_NO_WINDOW if os.name == "nt" else 0

# 仓库根 = tools/ 的上一级；不写死盘符
REPO = Path(__file__).resolve().parent.parent
DESKTOP = REPO / "desktop"
MINGW_BIN = r"D:\mingw64\bin"

# 打包收集前端测试时忽略的目录
_SKIP_PARTS = {"vendor", "dist", "node_modules"}


# --------------------------------------------------------------------------- #
# 基础执行
# --------------------------------------------------------------------------- #
def _env() -> dict:
    """子进程环境：PATH 前缀补 mingw（供 cargo 链接用）。"""
    env = dict(os.environ)
    if os.path.isdir(MINGW_BIN):
        env["PATH"] = MINGW_BIN + os.pathsep + env.get("PATH", "")
    return env


def _exec(cmd, cwd, timeout):
    """执行命令，返回 (ok, rc, 合并输出, 耗时秒)。不抛异常。"""
    t0 = time.time()
    try:
        p = subprocess.run(
            cmd,
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATE_FLAGS,
            env=_env(),
        )
        return (p.returncode == 0, p.returncode, p.stdout or "", time.time() - t0)
    except subprocess.TimeoutExpired as e:
        out = e.stdout if isinstance(e.stdout, str) else ""
        return (False, "TIMEOUT", out or "", time.time() - t0)
    except Exception as e:  # noqa: BLE001
        return (False, "ERROR", repr(e), time.time() - t0)


def _slug(name: str) -> str:
    return re.sub(r"[^0-9A-Za-z._-]+", "_", name).strip("_")


def _tail(text: str, max_lines: int = 20, max_chars: int = 1500) -> str:
    """失败时保留的关键错误尾部（≤20 行且 ≤1500 字符）。"""
    t = "\n".join(text.splitlines()[-max_lines:])
    if len(t) > max_chars:
        t = t[-max_chars:]
    return t


class Result:
    def __init__(self, name: str):
        self.name = name
        self.ok = False
        self.seconds = 0.0
        self.note = ""
        self.tail = ""
        self.log_path = None
        self._written = None


def _run(name, cmd, cwd, log_dir, timeout=300, note="") -> Result:
    """跑单条命令，完整输出落临时日志；成功删日志，失败保留并截尾部。"""
    ok, rc, out, secs = _exec(cmd, cwd, timeout)
    r = Result(name)
    r.seconds = secs
    r.note = note
    # 全量日志先落盘
    log_path = log_dir / (_slug(name) + ".log")
    try:
        log_path.write_text(out, encoding="utf-8")
        r._written = log_path
    except OSError:
        log_path = None
    if ok:
        # 成功：自动清理临时日志
        if log_path is not None:
            try:
                log_path.unlink()
            except OSError:
                pass
        r.ok = True
    else:
        if not r.note:
            r.note = "rc=%s" % rc
        r.log_path = log_path
        r.tail = _tail(out)
        r.ok = False
    return r


# --------------------------------------------------------------------------- #
# Worker：Rust（三项串行在同一线程，避免 cargo target 锁互等）
# --------------------------------------------------------------------------- #
def rust_worker(log_dir) -> list:
    specs = [
        ("rust_core", ["cargo", "test", "-p", "mh-core", "--lib", "-q"]),
        ("rust_server", ["cargo", "test", "-p", "mh-server", "--lib", "-q"]),
        ("rust_check", ["cargo", "check", "-p", "manganest", "--bins", "-q"]),
    ]
    results = []
    for name, cmd in specs:
        results.append(_run(name, cmd, DESKTOP, log_dir, timeout=900))
    return results


# --------------------------------------------------------------------------- #
# Worker：前端 node 测试（web/*.test.js + webapp/tests/*.test.mjs 一次跑完）
# --------------------------------------------------------------------------- #
def _collect_frontend() -> list:
    files = []
    web = DESKTOP / "web"
    if web.is_dir():
        for p in sorted(web.rglob("*.test.js")):
            if any(part in _SKIP_PARTS for part in p.parts):
                continue
            files.append(str(p))
    wa = REPO / "webapp" / "tests"
    if wa.is_dir():
        for p in sorted(wa.glob("*.test.mjs")):
            files.append(str(p))
    return files


def _split_batches(files, limit=24000):
    batches, cur, cur_len = [], [], len("node --test ")
    for f in files:
        if cur and cur_len + len(f) + 1 > limit:
            batches.append(cur)
            cur, cur_len = [], len("node --test ")
        cur.append(f)
        cur_len += len(f) + 1
    if cur:
        batches.append(cur)
    return batches


def frontend_worker(log_dir) -> list:
    name = "frontend(node)"
    files = _collect_frontend()
    if not files:
        r = Result(name)
        r.ok = True
        r.note = "no tests"
        return [r]

    batches = _split_batches(files)

    def run_batch(batch):
        return _exec(["node", "--test", *batch], REPO, 300)

    t0 = time.time()
    if len(batches) == 1:
        ok, rc, out, secs = run_batch(batches[0])
        outs = [out]
        all_ok = ok
    else:
        # 命令行过长：分两批并行
        with ThreadPoolExecutor(max_workers=len(batches)) as ex:
            rs = list(ex.map(run_batch, batches))
        outs = [x[2] for x in rs]
        all_ok = all(x[0] for x in rs)
        rc = 0
        secs = time.time() - t0

    full = "\n".join(outs)
    passes = sum(int(x) for x in re.findall(r"(?m)^# pass (\d+)", full))
    fails = sum(int(x) for x in re.findall(r"(?m)^# fail (\d+)", full))
    found = bool(re.search(r"(?m)^# (pass|fail) \d+", full))

    r = Result(name)
    r.seconds = secs
    ok = all_ok and fails == 0
    r.note = ("pass=%d fail=%d" % (passes, fails)) if found else ("rc=%s" % rc)
    log_path = log_dir / (_slug(name) + ".log")
    try:
        log_path.write_text(full, encoding="utf-8")
        r._written = log_path
    except OSError:
        log_path = None
    if ok:
        if log_path is not None:
            try:
                log_path.unlink()
            except OSError:
                pass
        r.ok = True
    else:
        r.ok = False
        r.log_path = log_path
        r.tail = _tail(full)
    return [r]


# --------------------------------------------------------------------------- #
# Worker：门禁与部署脚本测试（同线程依次跑，各 300s 上限）
# --------------------------------------------------------------------------- #
def gate_worker(log_dir) -> list:
    specs = [
        ("gate_verify_changed", [sys.executable, "tools/verify.py", "--changed"]),
        ("gate_verify_js", [sys.executable, "tools/verify.py", "--js"]),
        ("gate_rs_size", [sys.executable, "tools/rs_size_check.py"]),
        ("gate_test_deploy", [sys.executable, "tools/test_deploy_codeonly.py"]),
    ]
    results = []
    for name, cmd in specs:
        results.append(_run(name, cmd, REPO, log_dir, timeout=300))
    return results


# --------------------------------------------------------------------------- #
# 汇总输出
# --------------------------------------------------------------------------- #
def _print_summary(results, total_secs, log_dir):
    width = max([len(r.name) for r in results] + [4])
    print("")
    print("%-*s  %-6s %8s  %s" % (width, "TASK", "RESULT", "SECS", "NOTE"))
    print("-" * (width + 30))
    for r in results:
        status = "PASS" if r.ok else "FAIL"
        print("%-*s  %-6s %8.1f  %s" % (width, r.name, status, r.seconds, r.note))

    fails = [r for r in results if not r.ok]
    if fails:
        print("-" * (width + 30))
        print("FAILURES（完整日志已保留）：")
        for r in fails:
            print("\n[%s] log: %s" % (r.name, r.log_path))
            if r.tail:
                for line in r.tail.splitlines():
                    print("    " + line)
        print("\n日志目录: %s" % log_dir)

    passed = sum(1 for r in results if r.ok)
    failed = len(fails)
    print("=" * (width + 30))
    print("ACCEPT_RESULT pass=%d fail=%d seconds=%.1f" % (passed, failed, total_secs))
    return passed, failed


def _emit_json(results, total_secs, log_dir):
    passed = sum(1 for r in results if r.ok)
    failed = sum(1 for r in results if not r.ok)
    payload = {
        "result": "pass" if failed == 0 else "fail",
        "pass": passed,
        "fail": failed,
        "seconds": round(total_secs, 1),
        "log_dir": str(log_dir) if failed else None,
        "tasks": [
            {
                "name": r.name,
                "ok": r.ok,
                "seconds": round(r.seconds, 1),
                "note": r.note,
                "log": str(r.log_path) if (not r.ok and r.log_path) else None,
                "tail": r.tail if not r.ok else "",
            }
            for r in results
        ],
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return passed, failed


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="一键并行总验收")
    ap.add_argument("--group", choices=["all", "fast"], default="all",
                    help="all=全量(默认)；fast=快门禁(前端+门禁，不含 Rust)")
    ap.add_argument("--fast", action="store_true", help="等价于 --group fast")
    ap.add_argument("--skip-rust", action="store_true", help="跳过 Rust 三项")
    ap.add_argument("--json", action="store_true", help="输出结构化 JSON")
    args = ap.parse_args(argv)

    group = "fast" if args.fast else args.group
    include_rust = (group == "all") and (not args.skip_rust)

    stamp = time.strftime("%Y%m%d-%H%M%S")
    log_dir = Path(tempfile.gettempdir()) / ("accept-" + stamp)
    log_dir.mkdir(parents=True, exist_ok=True)

    # 组内并行：Rust / 前端 / 门禁 三路 worker 同时开跑
    workers = []
    if include_rust:
        workers.append(("rust", rust_worker))
    workers.append(("frontend", frontend_worker))
    workers.append(("gate", gate_worker))

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=len(workers)) as ex:
        packed = list(ex.map(lambda fn: fn(log_dir), [w[1] for w in workers]))
    total_secs = time.time() - t0

    results = [r for group_res in packed for r in group_res]

    if args.json:
        passed, failed = _emit_json(results, total_secs, log_dir)
    else:
        passed, failed = _print_summary(results, total_secs, log_dir)

    # 全过时清理空的临时日志目录
    if failed == 0:
        try:
            for leftover in log_dir.iterdir():
                leftover.unlink()
            log_dir.rmdir()
        except OSError:
            pass

    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
