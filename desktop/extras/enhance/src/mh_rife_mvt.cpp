/*
 * mh_rife_mvt.cpp — MangaNest 插帧引擎 · MVTools 后端（纯 C / 无 Python）
 *
 * 与 mh_rife_ncnn.dll / mh_rife_ov.dll 同一 ABI（见 mh_rife.h），
 * 内部用 VapourSynth **C API**（R63 / API R4.0）直接驱动 mv 插件：
 *
 *   Source(3 帧滑动窗) → mv.Super → mv.Analyse(双向) → mv.FlowInter(time=50)
 *
 * 关键设计：
 *   · 不加载 Python：VS 内核本身是 C 库，插件由 portable.vs 自动挂载；
 *   · **不做颜色转换**：RGB 拆成 3 个平面塞进 YUV444P，mvtools 三个平面独立插值，
 *     运动估计走 plane0（R 通道，近似亮度）。正逆变换都是恒等，不存在矩阵误差，
 *     CPU 代价只有一次 deinterleave / interleave；
 *   · 3 帧窗口（prev/a/b）让双向 Analyse 有前后向上下文，比只有 2 帧的矢量质量高；
 *     上一对帧的 b 就是这一对的 a，所以每对只需拆 1 帧；
 *   · 每对帧新建一次图（VS 节点按 n 缓存，复用节点会拿到旧帧），用完立刻释放。
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

#include "VapourSynth4.h"
#include "mh_rife.h"

struct MhMvt;

/* 源滤镜实例数据：3 帧窗口的平面缓冲 */
typedef struct Src {
    const VSVideoFormat *fmt;
    int w, h;
    int stride;          /* 每行字节数（= w * bytesPerSample） */
    const uint8_t *pl[3][3];   /* [帧][平面] */
} Src;

struct MhMvt {
    HMODULE vsdll;
    const VSAPI *api;
    VSCore *core;
    VSPlugin *mv;
    VSVideoFormat fmt;
    int w, h, depth, bps, threads;

    /* 平面缓冲：p[slot][plane] */
    uint8_t *p[3][3];
    int stride;
    int have_prev;
    double last_ms;
    long calls;

    /* 常驻的图（只建一次）：每对帧只更新缓冲，不再重建节点/重分配 VSFrame。
       缓存必须关掉，否则 VS 会按 (node, n) 把上一对的结果当成这一对的。 */
    Src *src_inst;
    VSNode *n_src, *n_super, *n_bw, *n_fw, *n_fi;

    /* 运动估计参数（可用环境变量覆盖，方便在 1080p 上做速度/画质取舍实验） */
    int pel;          /* 1 = 整数像素（快一倍，细节略糙）/ 2 = 半像素 */
    int blk_w, blk_h; /* 块大小 */
    int ovl_w, ovl_h; /* 块重叠（0 = 关，边缘略跳） */
    int search;       /* 0=onetime 1=ngstep 2=log 3=exhaustive */
    int param;        /* 搜索半径 */
    int pelsearch;    /* 子像素搜索半径 */

    /* 连续性判定：多 worker 时同一实例拿到的帧对可能不连续，
       "这一对的 a 就是上一对的 b" 不能想当然，得用指纹验一下。 */
    uint64_t last_b_hash;
    int hop_pairs;    /* 统计：不连续对的数量 */
};

static void dump_bmp(const char *dir, const char *tag, int idx,
                     const uint8_t *rgb, int w, int h, int stride);

/* ------------------------------------------------------------------ */
/* 像素搬运                                                            */

/* 快速指纹：每 128 字节取一个样本做 FNV-1a，1080p 一帧约 45K 次读，忽略不计。
   用途只是"这帧是不是刚才那帧"，不是校验，采样足够。 */
static uint64_t rgb_hash(const uint8_t *rgb, int w, int h, int stride)
{
    uint64_t v = 1469598103934665603ULL;
    int rowbytes = w * 3;
    for (int y = 0; y < h; y++) {
        const uint8_t *r = rgb + (size_t)y * stride;
        for (int x = 0; x < rowbytes; x += 128) {
            v ^= r[x];
            v *= 1099511628211ULL;
        }
    }
    return v;
}

static void rgb_to_planes(const uint8_t *rgb, int w, int h, int stride, int bps,
                          uint8_t *p0, uint8_t *p1, uint8_t *p2)
{
    int rowbytes = w * bps;
    if (bps == 1) {
        for (int y = 0; y < h; y++) {
            const uint8_t *s = rgb + (size_t)y * stride;
            uint8_t *o0 = p0 + (size_t)y * rowbytes;
            uint8_t *o1 = p1 + (size_t)y * rowbytes;
            uint8_t *o2 = p2 + (size_t)y * rowbytes;
            for (int x = 0; x < w; x++) {
                o0[x] = s[x * 3 + 0];
                o1[x] = s[x * 3 + 1];
                o2[x] = s[x * 3 + 2];
            }
        }
    } else {
        for (int y = 0; y < h; y++) {
            const uint8_t *s = rgb + (size_t)y * stride;
            uint16_t *o0 = (uint16_t *)(p0 + (size_t)y * rowbytes);
            uint16_t *o1 = (uint16_t *)(p1 + (size_t)y * rowbytes);
            uint16_t *o2 = (uint16_t *)(p2 + (size_t)y * rowbytes);
            for (int x = 0; x < w; x++) {
                const uint16_t *q = (const uint16_t *)(s + x * 6);
                o0[x] = q[0];
                o1[x] = q[1];
                o2[x] = q[2];
            }
        }
    }
}

static void planes_to_rgb(const uint8_t *q0, const uint8_t *q1, const uint8_t *q2,
                          int s0, int s1, int s2, int w, int h, int bps,
                          uint8_t *out, int stride)
{
    if (bps == 1) {
        for (int y = 0; y < h; y++) {
            const uint8_t *a = q0 + (size_t)y * s0;
            const uint8_t *b = q1 + (size_t)y * s1;
            const uint8_t *c = q2 + (size_t)y * s2;
            uint8_t *o = out + (size_t)y * stride;
            for (int x = 0; x < w; x++) {
                o[x * 3 + 0] = a[x];
                o[x * 3 + 1] = b[x];
                o[x * 3 + 2] = c[x];
            }
        }
    } else {
        for (int y = 0; y < h; y++) {
            const uint16_t *a = (const uint16_t *)(q0 + (size_t)y * s0);
            const uint16_t *b = (const uint16_t *)(q1 + (size_t)y * s1);
            const uint16_t *c = (const uint16_t *)(q2 + (size_t)y * s2);
            uint8_t *o = out + (size_t)y * stride;
            for (int x = 0; x < w; x++) {
                uint16_t *d = (uint16_t *)(o + x * 6);
                d[0] = a[x];
                d[1] = b[x];
                d[2] = c[x];
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* 源滤镜：把 3 帧窗口吐成 clip                                        */

static const VSFrame *VS_CC src_get_frame(int n, int activationReason,
                                          void *instanceData, void **frameData,
                                          VSFrameContext *frameCtx, VSCore *core,
                                          const VSAPI *vsapi)
{
    (void)frameData; (void)frameCtx;
    Src *s = (Src *)instanceData;
    if (activationReason != arInitial)
        return NULL;
    if (n < 0 || n > 2)
        return NULL;

    VSFrame *f = vsapi->newVideoFrame(s->fmt, s->w, s->h, NULL, core);
    if (!f)
        return NULL;
    int rowbytes = s->w * s->fmt->bytesPerSample;
    for (int p = 0; p < 3; p++) {
        uint8_t *dst = vsapi->getWritePtr(f, p);
        int dstride = (int)vsapi->getStride(f, p);
        const uint8_t *src = s->pl[n][p];
        for (int y = 0; y < s->h; y++)
            memcpy(dst + (size_t)y * dstride, src + (size_t)y * rowbytes, rowbytes);
    }
    return f;
}

static void VS_CC src_free(void *instanceData, VSCore *core, const VSAPI *vsapi)
{
    (void)core; (void)vsapi;
    free(instanceData);
}

/* 调一个 mv 函数，返回输出 clip 节点（所有权归调用方，需 freeNode） */
static VSNode *invoke_clip(const VSAPI *api, VSPlugin *pl, const char *fn,
                           VSMap *args, char *err, int cap)
{
    VSMap *out = api->invoke(pl, fn, args);
    if (!out) {
        snprintf(err, cap, "%s: invoke 返回空", fn);
        return NULL;
    }
    const char *e = api->mapGetError(out);
    if (e) {
        snprintf(err, cap, "%s: %s", fn, e);
        api->freeMap(out);
        return NULL;
    }
    int errflag = 0;
    VSNode *node = api->mapGetNode(out, "clip", 0, &errflag);
    api->freeMap(out);
    if (!node || errflag) {
        snprintf(err, cap, "%s: 没有输出 clip", fn);
        if (node) api->freeNode(node);
        return NULL;
    }
    return node;
}

static VSMap *map_with(const VSAPI *api, const char *k, VSNode *v)
{
    VSMap *m = api->createMap();
    api->mapSetNode(m, k, v, 0);
    return m;
}

/* ------------------------------------------------------------------ */
/* 建图（一次）                                                         */

static bool build_graph(MhMvt *m, char *err, int cap)
{
    const VSAPI *api = m->api;
    Src *src = (Src *)calloc(1, sizeof(Src));
    if (!src) { snprintf(err, cap, "内存不足"); return false; }
    src->fmt = &m->fmt;
    src->w = m->w; src->h = m->h;
    src->stride = m->stride;
    for (int s = 0; s < 3; s++)
        for (int p = 0; p < 3; p++) src->pl[s][p] = m->p[s][p];
    m->src_inst = src;

    VSVideoInfo vi = {0};
    vi.format = m->fmt;
    vi.fpsNum = 24000; vi.fpsDen = 1001;
    vi.width = m->w; vi.height = m->h;
    vi.numFrames = 3;

    VSMap *outm = api->createMap();
    api->createVideoFilter(outm, "mhSrc", &vi, src_get_frame, src_free,
                           fmUnordered, NULL, 0, src, m->core);
    const char *cerr = api->mapGetError(outm);
    VSNode *n_src = cerr ? NULL : api->mapGetNode(outm, "clip", 0, NULL);
    api->freeMap(outm);
    if (!n_src) {
        snprintf(err, cap, "创建源节点失败：%s", cerr ? cerr : "(无错误信息)");
        m->src_inst = NULL;      /* src_free 已被 VS 调用 */
        return false;
    }
    m->n_src = n_src;

    VSMap *args = map_with(api, "clip", n_src);
    api->mapSetInt(args, "hpad", 16, 0);
    api->mapSetInt(args, "vpad", 16, 0);
    api->mapSetInt(args, "pel", m->pel, 0);
    api->mapSetInt(args, "sharp", 1, 0);
    api->mapSetInt(args, "rfilter", 4, 0);
    m->n_super = invoke_clip(api, m->mv, "Super", args, err, cap);
    api->freeMap(args);
    if (!m->n_super) return false;

    /* 后向：从 b 指向 a（isb=1） */
    args = map_with(api, "super", m->n_super);
    api->mapSetInt(args, "isb", 1, 0);
    api->mapSetInt(args, "blksize", m->blk_w, 0);
    api->mapSetInt(args, "blksizev", m->blk_h, 0);
    api->mapSetInt(args, "search", m->search, 0);
    api->mapSetInt(args, "searchparam", m->param, 0);
    api->mapSetInt(args, "pelsearch", m->pelsearch, 0);
    api->mapSetInt(args, "overlap", m->ovl_w, 0);
    api->mapSetInt(args, "overlapv", m->ovl_h, 0);
    api->mapSetInt(args, "truemotion", 1, 0);
    api->mapSetInt(args, "opt", 1, 0);
    m->n_bw = invoke_clip(api, m->mv, "Analyse", args, err, cap);
    api->freeMap(args);
    if (!m->n_bw) return false;

    args = map_with(api, "super", m->n_super);
    api->mapSetInt(args, "isb", 0, 0);
    api->mapSetInt(args, "blksize", m->blk_w, 0);
    api->mapSetInt(args, "blksizev", m->blk_h, 0);
    api->mapSetInt(args, "search", m->search, 0);
    api->mapSetInt(args, "searchparam", m->param, 0);
    api->mapSetInt(args, "pelsearch", m->pelsearch, 0);
    api->mapSetInt(args, "overlap", m->ovl_w, 0);
    api->mapSetInt(args, "overlapv", m->ovl_h, 0);
    api->mapSetInt(args, "truemotion", 1, 0);
    api->mapSetInt(args, "opt", 1, 0);
    m->n_fw = invoke_clip(api, m->mv, "Analyse", args, err, cap);
    api->freeMap(args);
    if (!m->n_fw) return false;

    args = map_with(api, "clip", n_src);
    api->mapSetNode(args, "super", m->n_super, 0);
    api->mapSetNode(args, "mvbw", m->n_bw, 0);
    api->mapSetNode(args, "mvfw", m->n_fw, 0);
    api->mapSetFloat(args, "time", 50.0, 0);
    api->mapSetFloat(args, "ml", 60.0, 0);
    m->n_fi = invoke_clip(api, m->mv, "FlowInter", args, err, cap);
    api->freeMap(args);
    if (!m->n_fi) return false;

    /* 关掉整条链的缓存：源帧每对都在变，缓存会把上一对的结果喂回来 */
    api->setCacheMode(m->n_fi, cmForceDisable);
    api->setCacheMode(m->n_super, cmForceDisable);
    api->setCacheMode(m->n_bw, cmForceDisable);
    api->setCacheMode(m->n_fw, cmForceDisable);
    api->setCacheMode(m->n_src, cmForceDisable);
    return true;
}

/* ------------------------------------------------------------------ */
/* 打开 / 关闭                                                         */

static const char *module_dir(char *buf, int cap)
{
    HMODULE self = NULL;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                            GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCWSTR)&module_dir, &self))
        return NULL;
    wchar_t wpath[MAX_PATH];
    if (!GetModuleFileNameW(self, wpath, MAX_PATH))
        return NULL;
    wchar_t *slash = wcsrchr(wpath, L'\\');
    if (slash) *slash = 0;
    if (!WideCharToMultiByte(CP_UTF8, 0, wpath, -1, buf, cap, NULL, NULL))
        return NULL;
    return buf;
}

static void VS_CC log_cb(int type, const char *msg, void *ud)
{
    (void)ud;
    if (type >= mtWarning && getenv("MH_MVT_DEBUG"))
        fprintf(stderr, "[VS%d] %s", type, msg);
}

extern "C" MhRife *mh_rife_open(const char *model_dir, const MhRifeCfg *cfg,
                                char *err, int cap)
{
    (void)model_dir;
    if (!cfg || cfg->abi_version != MH_RIFE_ABI_VERSION) {
        snprintf(err, cap, "ABI 版本不符");
        return NULL;
    }
    if (cfg->work_w <= 0 || cfg->work_h <= 0) {
        snprintf(err, cap, "工作分辨率无效");
        return NULL;
    }

    char dir[MAX_PATH] = {0};
    char vsdir[MAX_PATH * 2] = {0};
    char path[MAX_PATH * 2] = {0};
    if (!module_dir(dir, sizeof(dir))) {
        snprintf(err, cap, "无法定位引擎目录");
        return NULL;
    }
    snprintf(vsdir, sizeof(vsdir), "%s\\mvt", dir);
    snprintf(path, sizeof(path), "%s\\VapourSynth.dll", vsdir);

    wchar_t wdir[MAX_PATH * 2] = {0};
    if (!MultiByteToWideChar(CP_UTF8, 0, vsdir, -1, wdir, MAX_PATH * 2)) {
        snprintf(err, cap, "VapourSynth 路径转码失败：%s", vsdir);
        return NULL;
    }
    SetDllDirectoryW(wdir);

    /* 安装目录可能带中文（如「-纯净版」）。LoadLibraryA + UTF-8 char*
       会按系统 ANSI 码页解释，中文路径直接 126；必须用宽字符加载。 */
    wchar_t wpath[MAX_PATH * 2] = {0};
    if (!MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, MAX_PATH * 2)) {
        snprintf(err, cap, "VapourSynth 路径转码失败：%s", path);
        return NULL;
    }
    HMODULE vsdll = LoadLibraryW(wpath);
    if (!vsdll) {
        snprintf(err, cap, "加载 VapourSynth.dll 失败（%lu）：%s", GetLastError(), path);
        return NULL;
    }
    typedef const VSAPI *(__stdcall * PFN)(int);
    PFN getapi = (PFN)GetProcAddress(vsdll, "getVapourSynthAPI");
    if (!getapi) {
        snprintf(err, cap, "VapourSynth.dll 缺少 getVapourSynthAPI");
        return NULL;
    }
    const VSAPI *api = getapi(4);
    if (!api) {
        snprintf(err, cap, "VapourSynth 不支持 API 4");
        return NULL;
    }

    MhMvt *m = (MhMvt *)calloc(1, sizeof(MhMvt));
    if (!m) {
        snprintf(err, cap, "内存不足");
        return NULL;
    }
    m->vsdll = vsdll;
    m->api = api;
    m->w = cfg->work_w;
    m->h = cfg->work_h;
    m->depth = cfg->depth == 16 ? 16 : 8;
    m->bps = m->depth == 16 ? 2 : 1;
    m->threads = cfg->threads > 0 ? cfg->threads : 4;
    m->stride = m->w * m->bps;

    /* 默认：半像素 + 64x32 块 + 32/16 重叠 —— 对任何分辨率都一样，不做降画质换速度。 */
    m->pel = 2; m->blk_w = 64; m->blk_h = 32;
    m->ovl_w = 32; m->ovl_h = 16;
    m->search = 1; m->param = 2; m->pelsearch = 2;
    if (getenv("MH_MVT_PEL")) m->pel = atoi(getenv("MH_MVT_PEL")) == 1 ? 1 : 2;
    if (getenv("MH_MVT_BLK")) m->blk_w = atoi(getenv("MH_MVT_BLK"));
    if (getenv("MH_MVT_BLKH")) m->blk_h = atoi(getenv("MH_MVT_BLKH"));
    if (getenv("MH_MVT_OVL")) m->ovl_w = atoi(getenv("MH_MVT_OVL"));
    if (getenv("MH_MVT_OVLH")) m->ovl_h = atoi(getenv("MH_MVT_OVLH"));
    if (getenv("MH_MVT_SEARCH")) m->search = atoi(getenv("MH_MVT_SEARCH"));
    if (getenv("MH_MVT_PARAM")) m->param = atoi(getenv("MH_MVT_PARAM"));
    if (getenv("MH_MVT_PELSEARCH")) m->pelsearch = atoi(getenv("MH_MVT_PELSEARCH"));

    m->core = api->createCore(0);
    if (!m->core) {
        snprintf(err, cap, "createCore 失败");
        free(m);
        return NULL;
    }
    api->setThreadCount(m->threads, m->core);
    api->setMaxCacheSize(256LL << 20, m->core);
    api->addLogHandler(log_cb, NULL, NULL, m->core);

    m->mv = api->getPluginByNamespace("mv", m->core);
    if (!m->mv) {
        snprintf(err, cap, "mvtools 未挂载（检查 %s\\vapoursynth64\\plugins）", vsdir);
        api->freeCore(m->core);
        free(m);
        return NULL;
    }

    int ok = api->queryVideoFormat(&m->fmt, cfYUV, stInteger, m->depth, 0, 0, m->core);
    if (!ok) {
        snprintf(err, cap, "YUV444P%d 格式不可用", m->depth);
        api->freeCore(m->core);
        free(m);
        return NULL;
    }

    /* 复用 vf_rife 的临时目录约定前，先自己开一块（关闭时统一释放） */
    size_t planeBytes = (size_t)m->stride * m->h;
    for (int s = 0; s < 3; s++)
        for (int p = 0; p < 3; p++) {
            m->p[s][p] = (uint8_t *)_aligned_malloc(planeBytes, 64);
            if (!m->p[s][p]) {
                snprintf(err, cap, "分配平面缓冲失败");
                for (int s2 = 0; s2 <= s; s2++)
                    for (int p2 = 0; p2 < 3; p2++)
                        if (m->p[s2][p2]) _aligned_free(m->p[s2][p2]);
                api->freeCore(m->core);
                free(m);
                return NULL;
            }
        }
    if (!build_graph(m, err, cap)) {
        if (m->n_fi) api->freeNode(m->n_fi);
        if (m->n_fw) api->freeNode(m->n_fw);
        if (m->n_bw) api->freeNode(m->n_bw);
        if (m->n_super) api->freeNode(m->n_super);
        if (m->n_src) api->freeNode(m->n_src);
        for (int s = 0; s < 3; s++)
            for (int p = 0; p < 3; p++)
                if (m->p[s][p]) _aligned_free(m->p[s][p]);
        api->freeCore(m->core);
        free(m);
        return NULL;
    }
    return (MhRife *)m;
}

extern "C" void mh_rife_close(MhRife *r)
{
    MhMvt *m = (MhMvt *)r;
    if (!m)
        return;
    if (m->n_fi) m->api->freeNode(m->n_fi);
    if (m->n_fw) m->api->freeNode(m->n_fw);
    if (m->n_bw) m->api->freeNode(m->n_bw);
    if (m->n_super) m->api->freeNode(m->n_super);
    if (m->n_src) m->api->freeNode(m->n_src);
    for (int s = 0; s < 3; s++)
        for (int p = 0; p < 3; p++)
            if (m->p[s][p]) _aligned_free(m->p[s][p]);
    if (m->core) m->api->freeCore(m->core);
    if (m->vsdll) FreeLibrary(m->vsdll);
    free(m);
}

/* ------------------------------------------------------------------ */
/* 插一帧                                                              */

static uint64_t g_dumpseq;

extern "C" int mh_rife_interp(MhRife *r, const uint8_t *a, const uint8_t *b,
                              int w, int h, int stride, uint8_t *out,
                              char *err, int cap)
{
    MhMvt *m = (MhMvt *)r;
    if (!m) {
        snprintf(err, cap, "引擎未打开");
        return -1;
    }
    if (w != m->w || h != m->h) {
        snprintf(err, cap, "尺寸变化（%dx%d → %dx%d）", m->w, m->h, w, h);
        return -1;
    }

    const VSAPI *api = m->api;
    int64_t t0 = (int64_t)GetTickCount64();

    /* 窗口右移只在"这一对的 a 真的是上一对留下的 b"时才成立。
       worker 是抢任务，实例拿到的帧对可能跳号，跳了就退化成"没有前帧"：
       frame0 复制 a（FlowInter 的遮挡回退变成 a↔b 线性混合），
       至少不会拿错帧做运动估计——那正是画面闪过半张的根因。 */
    uint64_t ha = getenv("MH_MVT_ASSUME_CONT") ? m->last_b_hash
                                                : rgb_hash(a, w, h, stride);
    if (m->have_prev && ha == m->last_b_hash) {
        uint8_t *tmp[3];
        for (int p = 0; p < 3; p++) tmp[p] = m->p[0][p];
        for (int p = 0; p < 3; p++) { m->p[0][p] = m->p[1][p]; m->p[1][p] = m->p[2][p]; m->p[2][p] = tmp[p]; }
    } else {
        if (m->have_prev)
            m->hop_pairs++;
        rgb_to_planes(a, w, h, stride, m->bps, m->p[0][0], m->p[0][1], m->p[0][2]);
        for (int p = 0; p < 3; p++)
            memcpy(m->p[1][p], m->p[0][p], (size_t)m->stride * m->h);
    }
    rgb_to_planes(b, w, h, stride, m->bps, m->p[2][0], m->p[2][1], m->p[2][2]);
    m->last_b_hash = rgb_hash(b, w, h, stride);

    if (!m->n_fi) {
        snprintf(err, cap, "图未建立");
        return -1;
    }

    char ferr[256] = {0};
    const VSFrame *f = api->getFrame(1, m->n_fi, ferr, sizeof(ferr));
    if (!f) {
        snprintf(err, cap, "取中间帧失败：%s", ferr);
        m->have_prev = 1;
        return -1;
    }
    const uint8_t *q[3]; int qs[3];
    for (int p = 0; p < 3; p++) {
        q[p] = api->getReadPtr(f, p);
        qs[p] = (int)api->getStride(f, p);
    }
    planes_to_rgb(q[0], q[1], q[2], qs[0], qs[1], qs[2], w, h, m->bps, out, stride);
    api->freeFrame(f);

    const char *dumpdir = getenv("MH_MVT_DUMPDIR");
    if (dumpdir) {
        uint64_t gid = __atomic_add_fetch(&g_dumpseq, 1, __ATOMIC_RELAXED);
        if (gid >= 8 && gid < 32) {
            dump_bmp(dumpdir, "a", (int)gid, a, w, h, stride);
            dump_bmp(dumpdir, "b", (int)gid, b, w, h, stride);
            dump_bmp(dumpdir, "m", (int)gid, out, w, h, stride);
        }
    }

    m->have_prev = 1;
    m->calls++;
    m->last_ms = (double)((int64_t)GetTickCount64() - t0);
    return 0;
}

/* 诊断：把某一对的 a/b/中间帧写成 24 位 BMP（只在 MH_MVT_DUMPDIR 打开时用） */
static void dump_bmp(const char *dir, const char *tag, int idx,
                     const uint8_t *rgb, int w, int h, int stride)
{
    char path[512];
    snprintf(path, sizeof(path), "%s\\%s%02d.bmp", dir, tag, idx);
    FILE *fp = fopen(path, "wb");
    if (!fp)
        return;
    int rowsz = ((w * 3 + 3) / 4) * 4;
    int off = 54, size = off + rowsz * h;
    uint8_t hdr[54] = {0};
    hdr[0] = 'B'; hdr[1] = 'M';
    *(int *)(hdr + 2) = size;
    *(int *)(hdr + 10) = off;
    *(int *)(hdr + 14) = 40;
    *(int *)(hdr + 18) = w;
    *(int *)(hdr + 22) = h;
    *(short *)(hdr + 26) = 1;
    *(short *)(hdr + 28) = 24;
    *(int *)(hdr + 34) = rowsz * h;
    fwrite(hdr, 1, 54, fp);
    uint8_t *row = (uint8_t *)calloc(1, rowsz);
    for (int y = h - 1; y >= 0; y--) {
        const uint8_t *s = rgb + (size_t)y * stride;
        for (int x = 0; x < w; x++) {
            row[x * 3 + 0] = s[x * 3 + 2];
            row[x * 3 + 1] = s[x * 3 + 1];
            row[x * 3 + 2] = s[x * 3 + 0];
        }
        fwrite(row, 1, rowsz, fp);
    }
    free(row);
    fclose(fp);
}

extern "C" int mh_rife_info(MhRife *r, char *buf, int cap)
{
    MhMvt *m = (MhMvt *)r;
    if (!m) return 0;
    VSCoreInfo info = {0};
    m->api->getCoreInfo(m->core, &info);
    int n = snprintf(buf, cap,
                     "{\"backend\":\"mvt\",\"model\":\"mvtools(no-python)\","
                     "\"vs\":\"%s\",\"depth\":%d,\"threads\":%d,"
                     "\"pel\":%d,\"blk\":\"%dx%d\",\"ovl\":\"%dx%d\","
                     "\"search\":%d,\"param\":%d,"
                     "\"last_ms\":%.1f,\"calls\":%ld,\"hops\":%d}",
                     info.versionString ? info.versionString : "?",
                     m->depth, m->threads, m->pel, m->blk_w, m->blk_h,
                     m->ovl_w, m->ovl_h, m->search, m->param,
                     m->last_ms, m->calls, m->hop_pairs);
    return n;
}


