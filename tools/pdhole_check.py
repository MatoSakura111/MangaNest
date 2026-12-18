# -*- coding: utf-8 -*-
"""播放器停靠「挖洞几何」离屏校验。

为什么要这个：挖洞的缺陷（详情卡被斜线切开、四角直角缺口透桌面）只在真机上
才看得见，而真机验收要开播放器、要 libmpv、要原生视频窗。这里把**页面这一半**
单独拎出来跑：真实加载 `web/` 里的 css/js，宿主桥换成桩，用无头 Edge 截图，
然后逐像素判红判绿。

做法（一次运行自证，不跨进程取值）：
  · 假视频层 = 整视口纯绿（原生视频窗的替身）；
  · 背板色 --bg 换成好认的深蓝；
  · 页面跑真实的 MHPLAYER.ensure() → syncHole()，把 --pd-h* 写到 <html>；
  · 落定后页面自己按**读到的** --pd-h* 画一个 1px 品红圆角框（"声明出来的洞"）；
  · 截图后：品红框 = 声明值，绿区 = 实际画出来的洞，两者必须重合。

判据（对应 spec 的 R-G1/R-G2/R-G3/R-G5/R-V2/R-V3）：
  1. 洞外整张图**不许有任何绿像素**（斜线、直角缺口都在这里判红）
  2. 洞内（收缩 3px 避开品红框与抗锯齿）必须 ≥99% 是绿
  3. 声明矩形四角 3×3 不许是绿（直角矩形会在这里判红）
  4. 圆角半径实测 ≈ 14（改成 --pd-r:8 的场景里 ≈ 8）

用法：
  python tools/pdhole_check.py              # 全部场景
  python tools/pdhole_check.py card r8      # 只跑指定场景
退出码 0 = 全绿。
"""
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = os.path.join(tempfile.gettempdir(), "manganest-pdhole")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
VIEW = (1440, 900)

GREEN = (0, 255, 0)             # 假视频（原生视频窗的替身）
PLATE = (18, 52, 86)            # 背板色 --bg
MARK = (255, 0, 255)            # 声明矩形标记

PAGE = """<!doctype html>
<html><head><meta charset="utf-8">
<title>pdhole</title>
<!-- 按真实加载顺序：基础 + 弹层骨架（.modal 的 flex/居中在 03）+ 流程页 + 播放器 -->
<link rel="stylesheet" href="file:///{root}/desktop/web/css/01-base.css">
<link rel="stylesheet" href="file:///{root}/desktop/web/css/03-appearance.css">
<link rel="stylesheet" href="file:///{root}/desktop/web/css/07-flows.css">
<link rel="stylesheet" href="file:///{root}/desktop/web/css/12-player-dock.css">
<style>
  /* 背板色换成好认的深蓝：任何绿像素都只可能来自"洞" */
  :root{{--bg:rgb({pr},{pg},{pb});--btn:transparent{extra_r}}}
  html,body{{margin:0;padding:0;width:100%;height:100%;overflow:hidden}}
  #fakevid{{position:fixed;inset:0;background:rgb({gr},{gg},{gb});z-index:1}}
  /* 上下栏是 absolute 浮层，藏掉不改变 stage 矩形 —— 整块洞才能逐像素检查 */
  .pdtop,.pdbottom{{display:none !important}}
  /* 品红参照圈：贴在 stage 内侧，由 CSS 画 —— 截图那一帧永远和布局同步
     （无头浏览器的最终尺寸是在截图那一刻套上的，JS 定时器追不上）。 */
  #pdStage{{box-shadow:inset 0 0 0 1px rgb({mr},{mg},{mb}) !important}}
  /* 入场动画带 translateX/scale：影子在 .modal 上、不吃这个 transform，
     虚拟时间下会量到过渡中的矩形 —— 几何校验不需要动画，直接关掉。 */
  .pdock{{animation:none !important}}
</style>
</head><body>
<div id="fakevid"></div>
{modal}
<script>
/* 宿主桥桩：mh_* 全部立刻 ok，state 直接报"已出画面"。 */
window.manganest = {{ api: {{
  mh_player_attach: function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_player_layout: function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_player_video:  function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_player_detach: function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_player_focus:  function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_player_cmd:    function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_set_fullscreen:function () {{ return Promise.resolve({{ ok: true }}); }},
  mh_shell_geom:    function () {{ return Promise.resolve({{ full: false }}); }},
  mh_player_state:  function () {{ return Promise.resolve({state}); }}
}} }};
</script>
<script src="file:///{root}/desktop/web/player-dock.js"></script>
<script>
MHPLAYER.ensure().catch(function (e) {{
  document.title = 'ERR ' + String((e && e.message) || e);
}});
</script>
</body></html>
"""

MODAL_SPLIT = '<div class="modal anidetail" id="m"><div class="modalbox"></div></div>'
MODAL_BARE = '<div class="modal anidetail" id="m"></div>'
MODAL_NONE = ""

STATE_OK = ("{title:'T',kind:'local',duration:1400,pos:4,starting:false,alive:true,"
            "pause:false,volume:100,tracks:[],sid:'no',aid:1,speed:1}")
STATE_LOADING = "{title:'T',kind:'local',duration:0,pos:0,starting:true,alive:true,tracks:[]}"

# 故意注入"旧写法"（一条 polygon 串起外框和内洞）的场景：校验必须判红。
# 对应 spec R-T3 —— 只判绿的测试等于没测。
BROKEN_CSS = """
body.pd-vid .modal.anidetail::before{
  left:0 !important;top:0 !important;width:100% !important;height:100% !important;
  border-radius:0 !important;box-shadow:none !important;
  background:var(--bg) !important;
  clip-path:polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%,
    var(--pd-hx) var(--pd-hy),
    calc(var(--pd-hx) + var(--pd-hw)) var(--pd-hy),
    calc(var(--pd-hx) + var(--pd-hw)) calc(var(--pd-hy) + var(--pd-hh)),
    var(--pd-hx) calc(var(--pd-hy) + var(--pd-hh))) !important;
}
"""

SCENES = {
    #  名称         modal 结构    状态             额外 CSS      期望  说明
    "card":       (MODAL_SPLIT, STATE_OK,      "", 1, "分栏（详情卡在左）—— bug1.png 的视角"),
    "cardoff":    (MODAL_BARE,  STATE_OK,      "", 1, "无卡片，播放器居中"),
    "standalone": (MODAL_NONE,  STATE_OK,      "", 1, "独立播放器（自己建 .pdstandalone）"),
    "loading":    (MODAL_SPLIT, STATE_LOADING, "", 1, "载入中：洞必须收起，整片背板"),
    "r8":         (MODAL_SPLIT, STATE_OK,      "--pd-r:8px", 1, "圆角单一来源：改成 8 洞跟着变"),
    "broken":     (MODAL_SPLIT, STATE_OK,      BROKEN_CSS, -1,
                   "注入旧写法（一条 polygon）：校验必须判红，否则等于没测"),
}


def write_page(name):
    modal, state, extra, _, _note = SCENES[name]
    html = PAGE.format(
        root=ROOT.replace("\\", "/"), pr=PLATE[0], pg=PLATE[1], pb=PLATE[2],
        gr=GREEN[0], gg=GREEN[1], gb=GREEN[2],
        mr=MARK[0], mg=MARK[1], mb=MARK[2],
        extra_r=(";" + extra) if extra else "",
        modal=modal, state=state,
    )
    path = os.path.join(TMP, "p_%s.html" % name)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(html)
    return path


def shoot(name, html):
    png = os.path.join(TMP, "p_%s.png" % name)
    if os.path.exists(png):
        os.remove(png)
    cmd = [EDGE, "--headless=new", "--disable-gpu", "--hide-scrollbars",
           "--force-device-scale-factor=1",
           "--window-size=%d,%d" % VIEW,
           "--user-data-dir=" + os.path.join(TMP, "profile"),
           "--no-first-run", "--no-default-browser-check",
           "--virtual-time-budget=6000",
           "--screenshot=" + png,
           "file:///" + html.replace("\\", "/")]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if not os.path.exists(png):
        raise RuntimeError("截图没生成：%s" % (p.stderr or p.stdout)[-300:])
    return png


# ---------------------------------------------------------------- 判定

def near(px, rgb, tol=40):
    return (abs(px[0] - rgb[0]) <= tol and abs(px[1] - rgb[1]) <= tol
            and abs(px[2] - rgb[2]) <= tol)


def is_green(px):
    r, g, b = px
    return g > 90 and r < 90 and b < 90


def inside(x, y, hx, hy, hw, hh, r, pad=0.0):
    """点是否在圆角矩形内；pad>0 向内收缩，pad<0 向外扩张。"""
    l, t, rr, bb = hx + pad, hy + pad, hx + hw - pad, hy + hh - pad
    if x < l or x > rr or y < t or y > bb:
        return False
    cx = min(max(x, l + r), rr - r)
    cy = min(max(y, t + r), bb - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= (r - pad) ** 2 + 1e-6


def fit_radius(px, x0, y0, big=26):
    """量左上角的圆弧：参考点是 stage 圈的外框角（x0,y0）。
    第 dy 行最靠左的绿像素应该落在 x = x0 + r - sqrt(r²-(r-dy)²)，扫 r 取误差最小。
    直角洞拟合结果会是 0–2。"""
    samples = []
    for dy in range(1, big):
        if not is_green(px[x0 + big, y0 + dy]):      # 这一行还没进到洞里，停
            break
        for dx in range(0, big + 2):
            if is_green(px[x0 + dx, y0 + dy]):
                samples.append((dy, dx))
                break
    if len(samples) < 4:
        return 0
    best, best_err = 0, 1e9
    for r in range(2, big - 2):
        err = 0.0
        n = 0
        for dy, dx in samples[:r]:
            pred = r - ((r * r) - (r - dy) ** 2) ** 0.5
            err += abs(dx - pred)
            n += 1
        if n and err / n < best_err:
            best, best_err = r, err / n
    return best


def check(name):
    from PIL import Image
    html = write_page(name)
    png = shoot(name, html)
    im = Image.open(png).convert("RGB")
    W, H = im.size
    px = im.load()

    # 绿 = 洞（假视频透上来），品红圈 = stage（页面下发的矩形，CSS 画的）
    gx = [W, H, -1, -1]
    mx = [W, H, -1, -1]
    for y in range(H):
        for x in range(W):
            p = px[x, y]
            if is_green(p):
                if x < gx[0]: gx[0] = x
                if y < gx[1]: gx[1] = y
                if x > gx[2]: gx[2] = x
                if y > gx[3]: gx[3] = y
            if near(p, MARK, 30):
                if x < mx[0]: mx[0] = x
                if y < mx[1]: mx[1] = y
                if x > mx[2]: mx[2] = x
                if y > mx[3]: mx[3] = y

    if name == "loading":
        if gx[2] < 0:
            return True, "不挖洞，整片背板（%dx%d）" % (W, H)
        return False, "载入中仍有洞：绿区 %s（应为 0）" % (tuple(gx),)

    if mx[2] < 0:
        return False, "找不到 stage 参照圈（测试页没渲染出来？）"
    if gx[2] < 0:
        return False, "没有绿区 = 背板根本没挖洞（%dx%d）" % (W, H)

    # 洞必须和 stage 重合（±2px：品红圈占 1px + 抗锯齿）
    dx = [abs(gx[i] - mx[i]) for i in range(4)]
    same = max(dx) <= 2
    hx, hy, hw, hh = mx[0], mx[1], mx[2] - mx[0] + 1, mx[3] - mx[1] + 1
    r = fit_radius(px, mx[0], mx[1])
    want_r = 8 if name == "r8" else 14

    # 1) 洞内必须绿（收缩 4px：品红圈 + 抗锯齿）
    miss = tot = 0
    for y in range(hy, hy + hh, 1):
        for x in range(hx, hx + hw, 1):
            if inside(x + .5, y + .5, hx, hy, hw, hh, r or 1, pad=4.0):
                tot += 1
                if not is_green(px[x, y]):
                    miss += 1

    # 2) 洞外不许有绿（斜线 / 直角缺口 / 洞跑偏 都在这里判红）
    leaks = 0
    first = None
    rr = r or 1
    for y in range(H):
        for x in range(W):
            if not is_green(px[x, y]):
                continue
            if inside(x + .5, y + .5, hx, hy, hw, hh, rr, pad=-2.5):
                continue
            leaks += 1
            if first is None:
                first = (x, y)

    # 3) 四个角不许是绿（直角矩形会在这里判红）
    k = 2 if want_r >= 10 else 1
    corner_bad = [(x, y) for x, y in
                  ((hx + k, hy + k), (hx + hw - 1 - k, hy + k),
                   (hx + k, hy + hh - 1 - k), (hx + hw - 1 - k, hy + hh - 1 - k))
                  if is_green(px[x, y])]

    ok = (same and tot > 0 and miss / tot <= 0.01 and leaks == 0
          and not corner_bad and abs(r - want_r) <= 3)
    det = ("洞 %dx%d 圆角 %d(应 %d) @(%d,%d)；与 stage 偏差 %s；洞内缺色 %d/%d；"
           "洞外漏绿 %d%s；四角破 %d"
           % (hw, hh, r, want_r, hx, hy, dx, miss, tot, leaks,
              (" 首个 %s" % (first,)) if first else "", len(corner_bad)))
    return ok, det


def main():
    names = sys.argv[1:] or list(SCENES)
    if not os.path.isdir(TMP):
        os.makedirs(TMP)
    if not os.path.exists(EDGE):
        print("[SKIP] 没有 Edge，跳过离屏几何校验")
        return 0
    fails = 0
    for n in names:
        if n not in SCENES:
            print("[?] 未知场景 %s（可选：%s）" % (n, " / ".join(SCENES)))
            fails += 1
            continue
        want = SCENES[n][3]
        try:
            ok, msg = check(n)
        except Exception as e:                      # noqa: BLE001
            ok, msg = False, "异常 %r" % (e,)
        good = (ok if want == 1 else not ok)
        print("[%s] %-11s %s" % ("PASS" if good else "FAIL", n, msg))
        if not good:
            fails += 1
    print("\n%d/%d 通过" % (len(names) - fails, len(names)))
    shutil.rmtree(os.path.join(TMP, "profile"), ignore_errors=True)
    return 0 if fails == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
