"""黄金样本的端点清单（dump 与 check 共用这一份）。

设计取舍：
- **只录"能安全调用"的端点**。会改数据的（/api/config POST、/api/queue/add、
  /api/library/delete…）不在这里——黄金样本的用途是"同一输入给同一输出"，
  不是端到端测试（那是 e2e 的事）。
- 需要书的端点（reader/book、thumb）用 `BOOK_PATH` 占位；没有 fixture 时
  脚本会跳过并打印 SKIP，而不是录一个假的 404。
- 二进制端点只录 sha256 + content-type + 长度，不录字节（几 MB 的图进 git 没意义）。

用法：
    python tools/golden_dump.py --base http://127.0.0.1:8791 --out desktop/tests/golden/baseline
    python tools/golden_check.py --base http://127.0.0.1:8790 --gold desktop/tests/golden/baseline
"""

# (id, method, path, body)  —— id 决定文件名，改 id 等于换基线
# ⚠ 哪些端点**故意不录**：
#   /api/diagnostics、/api/data/health、/api/net/state、/api/cloud/list、
#   /api/anime/list、/api/anime/shelf、/api/cache/list
#   —— 它们是"实时状态/网络数据"（请求计数、探测年龄、缓存大小、Bangumi 抓取结果），
#   每次调用都在变（实测 anime_shelf 的"经典番"两次之间完全换了一批）。
#   把它们放进 golden 只会天天红，然后大家开始习惯性忽略红灯。
#   这类端点的正确性属于 e2e。
ENDPOINTS = [
    # --- 只读、无参 ---
    ("version", "GET", "/api/version", None),
    ("status", "GET", "/api/status", None),  # 只含任务计数，空闲时确定性
    ("paths_defaults", "GET", "/api/paths/defaults", None),
    ("config", "GET", "/api/config", None),
    ("library", "GET", "/api/library", None),
    ("queue", "GET", "/api/queue", None),
    ("progress", "GET", "/api/progress", None),
    ("channels", "GET", "/api/channels", None),
    ("stores_usage", "GET", "/api/stores/usage", None),
    ("cloud_audit", "GET", "/api/cloud/audit", None),
    ("mh_sources", "GET", "/api/mh/sources", None),
    ("online_sources", "GET", "/api/online/sources", None),
    ("selfcheck", "GET", "/api/selfcheck", None),
    ("reading_resume", "GET", "/api/reading/resume", None),
    ("library_stale", "GET", "/api/library/stale", None),
    # --- 动画 ---
    ("anime_aired", "GET", "/api/anime/aired", None),
    ("anime_updates", "GET", "/api/anime/updates", None),
    ("anime_resume", "GET", "/api/anime/resume", None),
    ("anime_bt_cache", "GET", "/api/anime/bt/cache", None),
    ("anime_bt_stat", "GET", "/api/anime/bt/stat", None),
    ("anime_bt_sources", "GET", "/api/anime/bt/sources", None),
    ("anime_dl_list", "GET", "/api/anime/dl/list", None),
    ("anime_qbt", "GET", "/api/anime/qbt", None),
    ("anime_onsrc_sources", "GET", "/api/anime/onsrc/sources", None),
    # --- 需要书的（没有 fixture 会 SKIP） ---
    ("reader_book", "GET", "/api/reader/book?path={BOOK}", None),
    ("book_meta", "GET", "/api/book/meta?path={BOOK}", None),
    # --- POST：**故意一个都不录** ---
    # /api/selfcheck 会真的去探网络（实测 3.5 秒、每次结果不同），
    # /api/tg/probe 同理。它们不是"同一输入同一输出"，放进黄金样本只会天天红。
    # 这类端点的验证属于 e2e，不属于 golden。
]

# 二进制端点：只录元信息
BINARY = [
    ("thumb", "GET", "/api/thumb/{BOOK_ID}", None),
]
