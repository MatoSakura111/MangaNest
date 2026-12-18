/*
 * mh_rife_ncnn.cpp — 插帧引擎的 ncnn/Vulkan 实现（MangaNest P34）
 *
 * 复用 rife-ncnn-vulkan（nihui，MIT）的 RIFE 类，外面只包一层 C ABI（mh_rife.h）。
 * 之所以不自己写推理：RIFE 的 Vulkan 前/后处理、padding、fp16 存储都在那边调好了，
 * 重写一遍只会引入 bug；这里只负责「C 边界 + RGB24 打包 + 错误字符串」。
 *
 * 线程模型：一个 MhRife 实例只能被一个线程调用（滤镜侧按 worker 数各开一个），
 * 与 RIFE 类的内部假设一致。Vulkan 设备由 ncnn 全局管理，多实例共享。
 */

#include "mh_rife.h"

#include <cstdarg>
#ifdef _WIN32
#include <windows.h>
#endif
#include <cstdio>
#include <cstring>
#include <string>
#include <atomic>
#include <vector>
#include "gpu.h"

#include "net.h"
#include "benchmark.h"

#include "rife.h"

struct MhRife {
    RIFE *rife = nullptr;
    int w = 0, h = 0;
    int depth = 8;
    bool fp16 = true;
    bool is_v4 = false;
    bool is_v2 = false;
    bool cpu = false;
    double last_ms = 0;
    std::string model_name;
    std::vector<unsigned char> tmp_a, tmp_b, pack_a, pack_b, tmp_out;
};

/* 存活实例数：所有实例关闭后销毁 ncnn 的全局 Vulkan 设备，
   下次 open 重建干净设备，而不是复用上一个实例留下的状态。 */
static std::atomic<int> g_live{0};

static void set_err(char *err, int cap, const char *fmt, ...)
{
    if (!err || cap <= 0)
        return;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, cap, fmt, ap);
    va_end(ap);
}

// 16bit RGB（3×uint16）→ 8bit RGB。RIFE 网络本身是 8bit 训练的，
// 10bit 源在引擎入口降位不会丢结构信息（YUV→RGB 的精度损失已经发生在前一步）。
static void down16(const uint8_t *src, int w, int h, int stride, std::vector<unsigned char> &dst)
{
    dst.resize((size_t)w * h * 3);
    for (int y = 0; y < h; y++) {
        const uint16_t *s = (const uint16_t *)(src + (size_t)y * stride);
        unsigned char *d = dst.data() + (size_t)y * w * 3;
        for (int x = 0; x < w * 3; x++)
            d[x] = (unsigned char)(s[x] >> 8);
    }
}

#if _WIN32
// RIFE::load 在 Windows 上吃 wstring：UTF-8 → UTF-16（中文模型路径必须走这条）
static std::wstring to_wide(const std::string &s)
{
    if (s.empty())
        return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), NULL, 0);
    std::wstring w(n, 0);
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
    return w;
}
#endif

static bool file_exists(const std::string &p)
{
#if _WIN32
    /* 路径可能含中文（解压到「动画版」这类目录）：fopen 按 ANSI 解释会直接失败，
       哪怕文件就在那儿。统一走宽字符判断。 */
    return GetFileAttributesW(to_wide(p).c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    FILE *f = fopen(p.c_str(), "rb");
    if (!f)
        return false;
    fclose(f);
    return true;
#endif
}

MhRife *mh_rife_open(const char *model_dir, const MhRifeCfg *cfg, char *err, int cap)
{
    if (!cfg || cfg->abi_version != MH_RIFE_ABI_VERSION) {
        set_err(err, cap, "引擎 ABI 版本不匹配（滤镜 %d，引擎 %d）",
                cfg ? cfg->abi_version : -1, MH_RIFE_ABI_VERSION);
        return NULL;
    }
    if (!model_dir || !model_dir[0]) {
        set_err(err, cap, "模型目录为空");
        return NULL;
    }

    std::string dir(model_dir);
    std::string param = dir + "/flownet.param";
    if (!file_exists(param)) {
        set_err(err, cap, "模型目录里没有 flownet.param：%s", model_dir);
        return NULL;
    }

    // 模型代际按目录名判定（与 rife-ncnn-vulkan 的 main.cpp 同口径）
    bool v2 = false, v4 = false;
    if (dir.find("rife-v4") != std::string::npos)
        v4 = true;
    else if (dir.find("rife-v2") != std::string::npos ||
             dir.find("rife-v3") != std::string::npos)
        v2 = true;

    /* CPU 档由 ABI 的 cfg->cpu 传入。环境变量只保留给旧版工具兼容 ——
       宿主运行期 set_var 对滤镜的 CRT 不可见（2026-11-25 实测），不能作为主路径。 */
    bool cpu = cfg->cpu != 0;
    if (!cpu) {
        const char *cpu_env = getenv("MH_RIFE_CPU");
        cpu = cpu_env && cpu_env[0] && cpu_env[0] != '0';
    }
    if (cpu && !v4) {
        set_err(err, cap, "CPU 后端只支持 rife-v4 模型（当前目录：%s）", dir.c_str());
        return NULL;
    }

    /* gpu < 0 = 自动：优先离散显卡（type 0）。混合显卡笔记本上设备 0 常是核显，
       选错会慢 5–10 倍；没有离散卡时回退 0。 */
    int gpuid = cfg->gpu;
    if (gpuid < 0) {
        gpuid = 0;
        for (int i = 0; i < ncnn::get_gpu_count(); i++) {
            const ncnn::VulkanDevice *dev = ncnn::get_gpu_device(i);
            if (dev && dev->info.type() == 0) {
                gpuid = i;
                break;
            }
        }
    }
    if (!cpu) {
        if (cfg->gpu < 0 && ncnn::get_gpu_count() <= 0) {
            set_err(err, cap, "没有可用的 Vulkan 设备（检查显卡驱动）");
            return NULL;
        }
        if (gpuid >= ncnn::get_gpu_count()) {
            set_err(err, cap, "显卡序号 %d 不存在（共 %d 块）", gpuid, ncnn::get_gpu_count());
            return NULL;
        }
    }

    MhRife *r = new MhRife();
    r->cpu = cpu;
    r->w = cfg->work_w;
    r->h = cfg->work_h;
    r->depth = cfg->depth == 16 ? 16 : 8;
    r->fp16 = cfg->fp16 != 0;
    r->is_v2 = v2;
    r->is_v4 = v4;
    r->model_name = dir;

    try {
        r->rife = new RIFE(gpuid, false, false, false,
                           cfg->threads > 0 ? cfg->threads : 1, v2, v4);
#if _WIN32
        int lret = r->rife->load(to_wide(dir));
#else
        int lret = r->rife->load(dir);
#endif
        if (lret != 0) {
            set_err(err, cap, "模型加载失败：%s", model_dir);
            delete r->rife;
            delete r;
            return NULL;
        }
    } catch (...) {
        set_err(err, cap, "引擎初始化异常（Vulkan/模型）");
        delete r->rife;
        delete r;
        return NULL;
    }

    g_live.fetch_add(1);
    return r;
}

void mh_rife_close(MhRife *r)
{
    if (!r)
        return;
    delete r->rife;
    delete r;
    /* 最后一个实例关闭后销毁全局 Vulkan 设备：下次 open 重建干净设备，
       而不是复用旧实例留下的状态（切换后花、再切一次恢复的根因）。 */
    if (g_live.fetch_sub(1) == 1)
        ncnn::destroy_gpu_instance();
}

int mh_rife_interp(MhRife *r, const uint8_t *a, const uint8_t *b,
                   int w, int h, int stride, uint8_t *out, char *err, int cap)
{
    if (!r || !r->rife || !a || !b || !out) {
        set_err(err, cap, "参数为空");
        return -1;
    }
    if (w <= 0 || h <= 0) {
        set_err(err, cap, "尺寸非法 %dx%d", w, h);
        return -1;
    }

    const int64_t t0 = ncnn::get_current_time();

    // ⚠ 关键：RIFE 的 process_v4 直接把 in0image.data 当「交错 uint8 RGB」用，
    // 而新版 ncnn 的 Mat::from_pixels() 会转成 float32 平面格式 —— 用它会得到
    // 一堆彩色噪声。这里必须自己包一个 elemsize=3/elempack=1 的 uint8 Mat。
    const uint8_t *pa = a, *pb = b;

    if (r->depth == 16) {
        down16(a, w, h, stride, r->tmp_a);
        down16(b, w, h, stride, r->tmp_b);
        pa = r->tmp_a.data();
        pb = r->tmp_b.data();
        stride = w * 3;
    }

    if (stride != w * 3) {
        r->pack_a.resize((size_t)w * h * 3);
        r->pack_b.resize((size_t)w * h * 3);
        for (int y = 0; y < h; y++) {
            memcpy(r->pack_a.data() + (size_t)y * w * 3, pa + (size_t)y * stride,
                   (size_t)w * 3);
            memcpy(r->pack_b.data() + (size_t)y * w * 3, pb + (size_t)y * stride,
                   (size_t)w * 3);
        }
        pa = r->pack_a.data();
        pb = r->pack_b.data();
        stride = w * 3;
    }

    ncnn::Mat in0(w, h, (void *)pa, (size_t)3u, 1);
    ncnn::Mat in1(w, h, (void *)pb, (size_t)3u, 1);

    // 输出同样按上游 main.cpp 的形状：elemsize=3、elempack=3（交错 RGB）
    ncnn::Mat outmat(w, h, (size_t)3u, 3);

    int ret;
    if (r->is_v4 && r->cpu)
        ret = r->rife->process_v4_cpu(in0, in1, 0.5f, outmat);
    else if (r->is_v4)
        ret = r->rife->process_v4(in0, in1, 0.5f, outmat);
    else
        ret = r->rife->process(in0, in1, 0.5f, outmat);

    if (ret != 0) {
        set_err(err, cap, "推理失败（ret=%d）", ret);
        return -1;
    }

    const unsigned char *od = (const unsigned char *)outmat.data;
    for (int y = 0; y < h; y++)
        memcpy(out + (size_t)y * stride, od + (size_t)y * w * 3, (size_t)w * 3);

    r->last_ms = (ncnn::get_current_time() - t0);
    return 0;
}

int mh_rife_info(MhRife *r, char *buf, int cap)
{
    if (!buf || cap <= 0)
        return 0;
    const char *backend = r->cpu ? "cpu" : "vulkan";
    int n = snprintf(buf, cap,
                     "{\"backend\":\"%s\",\"model\":\"%s\",\"fp16\":%d,"
                     "\"v4\":%d,\"w\":%d,\"h\":%d,\"depth\":%d,\"last_ms\":%.2f}",
                     backend, r ? r->model_name.c_str() : "",
                     r && r->fp16 ? 1 : 0, r && r->is_v4 ? 1 : 0,
                     r ? r->w : 0, r ? r->h : 0, r ? r->depth : 0,
                     r ? r->last_ms : 0.0);
    return n > 0 ? (n < cap ? n : cap - 1) : 0;
}
