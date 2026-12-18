"""录黄金样本：把一个正在运行的 MangaNest 后端的响应存成基线。

    python tools/golden_dump.py --base http://127.0.0.1:8791 --out desktop/tests/golden/baseline

三条原则：
1. **脱敏**：任何键名像密钥的，值一律替换成 "***"。基线要能进公开仓库。
2. **二进制只存指纹**：sha256 + content-type + 长度。
3. **失败也要录**：状态码和错误体也是契约的一部分（"做不到就说没实现"）。

需要书的端点在没有 fixture 时打印 SKIP，不录假数据。
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from golden_spec import BINARY, ENDPOINTS  # noqa: E402

# 只连本机：**必须**绕开 http_proxy 环境变量，否则 127.0.0.1 会被送进代理
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

SECRET_HINTS = ("token", "secret", "password", "passwd", "apikey", "api_key",
                "accesskey", "secretkey", "cookie", "authorization")


def sanitize(v, depth=0):
    """递归脱敏：键名命中敏感词 → "***"。"""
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
        return [sanitize(x, depth + 1) for x in v[:200]]  # 大数组截断
    if isinstance(v, str) and len(v) > 4000:
        return v[:4000] + "…[truncated]"
    return v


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8791")
    ap.add_argument("--out", default="desktop/tests/golden/baseline")
    ap.add_argument("--book", default="", help="用于 reader 端点的书路径")
    ap.add_argument("--book-id", default="", help="用于 thumb 端点的书 id")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    recorded, skipped = 0, 0
    for eid, method, path, body in ENDPOINTS:
        if "{BOOK}" in path:
            if not a.book:
                print(f"SKIP  {eid}（没有 --book）")
                skipped += 1
                continue
            path = path.replace("{BOOK}", urllib.parse.quote(a.book, safe=""))
        status, headers, raw = call(a.base, method, path, body)
        ctype = headers.get("Content-Type", "")
        rec = {
            "id": eid, "method": method, "path": path,
            "status": status, "content_type": ctype,
        }
        if "json" in ctype:
            try:
                rec["json"] = sanitize(json.loads(raw.decode("utf-8")))
            except Exception as e:
                rec["json_error"] = str(e)
                rec["raw_prefix"] = raw[:400].decode("utf-8", "replace")
        else:
            rec["sha256"] = hashlib.sha256(raw).hexdigest()
            rec["len"] = len(raw)
        with open(os.path.join(a.out, eid + ".json"), "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False, indent=1, sort_keys=True)
        recorded += 1
        print(f"OK    {eid}  {status}  {ctype.split(';')[0]}")

    for eid, method, path, body in BINARY:
        if not a.book_id:
            print(f"SKIP  {eid}（没有 --book-id）")
            skipped += 1
            continue
        p = path.replace("{BOOK_ID}", a.book_id)
        status, headers, raw = call(a.base, method, p, body)
        rec = {"id": eid, "method": method, "path": p, "status": status,
               "content_type": headers.get("Content-Type", ""),
               "sha256": hashlib.sha256(raw).hexdigest(), "len": len(raw)}
        with open(os.path.join(a.out, eid + ".json"), "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False, indent=1, sort_keys=True)
        recorded += 1
        print(f"OK    {eid}  {status}")

    print(f"\n录了 {recorded} 个，跳过 {skipped} 个 → {a.out}")


if __name__ == "__main__":
    main()
