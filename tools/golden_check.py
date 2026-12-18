"""比对黄金样本：把一个正在运行的后端与基线逐字段比。

    python tools/golden_check.py --base http://127.0.0.1:8790 --gold desktop/tests/golden/baseline

比较顺序（**顺序有讲究**）：
  1. HTTP 状态码
  2. Content-Type（只比 `type/subtype`，忽略 charset 差异）
  3. JSON 的**键集合**（多一个少一个都算红——这是最容易漂的地方）
  4. 值的类型（"1" vs 1、[] vs null）
  5. 数组长度
  6. 值本身

为什么会漂：前端读不到字段不报错，只显示 0/空白，而接口测试全绿。
`totalImages` 写成 `images` 就是这类事故（现版 ARCHITECTURE 有专表）。

退出码：0 全绿；1 有差异；2 基线缺失。
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request

# 这些键每次调用都会变，比了只会天天红
# 只连本机：**必须**绕开 http_proxy 环境变量，否则 127.0.0.1 会被送进代理
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

IGNORE_KEYS = {
    "requestid", "at", "now", "mtime", "elapsed", "uptime", "port",
    "datadir", "webdir", "backend", "sessionid", "token", "ts",
    "updatedat", "generatedat", "startedat", "cwd", "pid",
    # 下面这些是环境相关：基线在 A 机器录、在 B 机器比会天然不同
    "mangaroot", "downloadroot", "lastfolder", "animeroots",
    "winpath", "exepath", "hostname",
    # 实时进度类：/api/anime/list 的 age 是"距上次扫描多少秒"，
    # cover 是封面预热的 busy/done 计数——都在动，不是契约。
    "age", "cover", "cache_age",
}

MAX_REPORT = 40


def call(base, method, path, body):
    url = base.rstrip("/") + path
    data = body.encode() if isinstance(body, str) else body
    req = urllib.request.Request(url, data=data, method=method)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with _OPENER.open(req, timeout=30) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()
    except Exception as e:
        return 0, {}, str(e).encode()


SECRET_HINTS = ("token", "secret", "password", "passwd", "apikey", "api_key",
                "accesskey", "secretkey", "cookie", "authorization")


def sanitize(v, depth=0):
    """与 golden_dump 完全相同的脱敏规则。

    ⚠ 必须两边都过一遍：基线里存的是 `***`，而实际响应里是打码值
    `860197…L1R8`（含 `…`）。不统一脱敏，这两个永远"不等"。
    """
    if depth > 12:
        return v
    if isinstance(v, dict):
        out = {}
        for k, val in v.items():
            if any(h in str(k).lower() for h in SECRET_HINTS):
                out[k] = "***" if val else val
            else:
                out[k] = sanitize(val, depth + 1)
        return out
    if isinstance(v, list):
        return [sanitize(x, depth + 1) for x in v[:200]]
    if isinstance(v, str) and len(v) > 4000:
        return v[:4000]
    return v


def hget(headers, name):
    """大小写不敏感地取响应头。

    必须这样：直连时响应头可能是 `Content-Type`，而经过 reqwest 转发后
    头名会变成小写 `content-type`（HTTP header 名本来就不区分大小写）。
    按字面取会让 33 个端点全部误判成"丢了 Content-Type"。
    """
    want = name.lower()
    for k, v in (headers or {}).items():
        if k.lower() == want:
            return v
    return None


def ctype_main(s):
    return (s or "").split(";")[0].strip().lower()


def type_name(v):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, (int, float)):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    return type(v).__name__


def diff(gold, got, path, out):
    """递归比。差异写进 out（列表）。"""
    if len(out) >= MAX_REPORT:
        return
    if type_name(gold) != type_name(got):
        out.append(f"{path}: 类型不同 {type_name(gold)} != {type_name(got)} (gold={gold!r} got={got!r})")
        return
    if isinstance(gold, dict):
        gk, tk = set(gold), set(got)
        for k in sorted(gk - tk):
            if k.lower() not in IGNORE_KEYS:
                out.append(f"{path}.{k}: 基线有、实际没有")
        for k in sorted(tk - gk):
            if k.lower() not in IGNORE_KEYS:
                out.append(f"{path}.{k}: 实际多出来了")
        for k in sorted(gk & tk):
            if k.lower() in IGNORE_KEYS:
                continue
            diff(gold[k], got[k], f"{path}.{k}", out)
        return
    if isinstance(gold, list):
        if len(gold) != len(got):
            out.append(f"{path}: 长度 {len(gold)} != {len(got)}")
        for i, (g, t) in enumerate(zip(gold, got)):
            diff(g, t, f"{path}[{i}]", out)
        return
    if gold != got:
        out.append(f"{path}: {gold!r} != {got!r}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8790")
    ap.add_argument("--gold", default="desktop/tests/golden/baseline")
    a = ap.parse_args()

    if not os.path.isdir(a.gold):
        print(f"基线目录不存在：{a.gold}", file=sys.stderr)
        return 2

    files = sorted(f for f in os.listdir(a.gold) if f.endswith(".json"))
    if not files:
        print("基线是空的", file=sys.stderr)
        return 2

    bad = 0
    for fn in files:
        with open(os.path.join(a.gold, fn), encoding="utf-8") as f:
            gold = json.load(f)
        status, headers, raw = call(a.base, gold["method"], gold["path"], gold.get("body"))
        problems = []

        if status != gold["status"]:
            problems.append(f"状态码 {gold['status']} != {status}")
        if ctype_main(hget(headers, "Content-Type")) != ctype_main(gold.get("content_type")):
            problems.append(
                f"Content-Type {gold.get('content_type')!r} != {hget(headers, 'Content-Type')!r}")

        if "json" in gold:
            try:
                got = json.loads(raw.decode("utf-8"))
            except Exception as e:
                problems.append(f"返回不是 JSON：{e}；前 200 字节={raw[:200]!r}")
            else:
                diff(sanitize(gold["json"]), sanitize(got), "$", problems)
        elif "sha256" in gold:
            h = hashlib.sha256(raw).hexdigest()
            if gold["status"] == 200 and h != gold["sha256"]:
                # 二进制内容变了不算致命（图可能会被重新生成），但长度差太多要提
                if abs(len(raw) - gold.get("len", 0)) > max(64, gold.get("len", 0) * 0.1):
                    problems.append(f"二进制长度 {gold.get('len')} != {len(raw)}")

        if problems:
            bad += 1
            print(f"FAIL  {gold['id']}  ({gold['path']})")
            for p in problems[:8]:
                print(f"      - {p}")
            if len(problems) > 8:
                print(f"      … 还有 {len(problems) - 8} 条")
        else:
            print(f"ok    {gold['id']}")

    print(f"\n{len(files) - bad}/{len(files)} 一致")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
