/*
 * mh_rife_ov.cpp — 插帧引擎的 OpenVINO GPU 实现（MangaNest）
 *
 * 契约与 mh_rife_ncnn.cpp 完全一致（见 mh_rife.h）：4 个 C 函数。
 * 运行期不依赖 Python；只依赖同目录的 OpenVINO 运行库：
 *   openvino_c.dll / openvino.dll / openvino_intel_gpu_plugin.dll /
 *   openvino_ir_frontend.dll / tbb12.dll / VC 运行库
 *
 * 模型：<model_dir>/rife-<w>x<h>.xml + .bin（IR，FP16）。
 * 线程：一个 MhRife 实例只被一个线程调用；compiled model 进程内共享，
 *       每个实例一个 infer_request（与现有 worker 模型一致）。
 */

#include "mh_rife.h"

#include <windows.h>
#include <openvino/c/openvino.h>

#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

namespace {

struct SharedModel {
    ov_compiled_model_t* compiled = nullptr;
    int refs = 0;
    int w = 0, h = 0;
    std::string path;
};

std::mutex g_mu;
std::vector<SharedModel*> g_models;
ov_core_t* g_core = nullptr;
bool g_core_failed = false;

struct MhRifeImpl {
    SharedModel* shared = nullptr;
    ov_infer_request_t* req = nullptr;
    std::vector<float> in0, in1;
    int w = 0, h = 0;
    double last_ms = 0;
    std::string model_name;
};

void set_err(char* err, int cap, const char* fmt, ...)
{
    if (!err || cap <= 0)
        return;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, cap, fmt, ap);
    va_end(ap);
}

bool file_exists(const std::string& p)
{
#if _WIN32
    /* 路径可能含中文（解压到「动画版」这类目录）：fopen 按 ANSI 解释会直接失败。 */
    int n = MultiByteToWideChar(CP_UTF8, 0, p.c_str(), (int)p.size(), nullptr, 0);
    if (n <= 0)
        return false;
    std::wstring w(n, 0);
    MultiByteToWideChar(CP_UTF8, 0, p.c_str(), (int)p.size(), &w[0], n);
    return GetFileAttributesW(w.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    FILE* f = fopen(p.c_str(), "rb");
    if (!f)
        return false;
    fclose(f);
    return true;
#endif
}

const char* last_err()
{
    const char* m = ov_get_last_err_msg();
    return m ? m : "";
}

bool ensure_core(char* err, int cap)
{
    if (g_core)
        return true;
    if (g_core_failed) {
        set_err(err, cap, "OpenVINO core 初始化失败（同目录缺少 openvino_c.dll？）");
        return false;
    }
    ov_status_e st = ov_core_create(&g_core);
    if (st != OK || !g_core) {
        g_core_failed = true;
        g_core = nullptr;
        set_err(err, cap, "ov_core_create 失败（status=%d）", (int)st);
        return false;
    }
    return true;
}

std::string pick_model(const std::string& dir, int w, int h)
{
    char buf[512];
    snprintf(buf, sizeof(buf), "%s/rife-%dx%d.xml", dir.c_str(), w, h);
    if (file_exists(buf))
        return buf;
    snprintf(buf, sizeof(buf), "%s/rife.xml", dir.c_str());
    if (file_exists(buf))
        return buf;
    snprintf(buf, sizeof(buf), "%s/rife46_%dx%d.xml", dir.c_str(), w, h);
    if (file_exists(buf))
        return buf;
    /* 任意尺寸：拿目录里第一个 rife*.xml 当模板，acquire 时 reshape 到工作域。
       Intel 卡不应因为 1440x1080/720p 没有专用 IR 就掉回 ncnn。 */
    WIN32_FIND_DATAA fd;
    HANDLE hf = FindFirstFileA((dir + "/*.xml").c_str(), &fd);
    if (hf != INVALID_HANDLE_VALUE) {
        do {
            std::string name(fd.cFileName);
            if (name.size() > 4 && name.compare(0, 4, "rife") == 0) {
                FindClose(hf);
                return dir + "/" + name;
            }
        } while (FindNextFileA(hf, &fd));
        FindClose(hf);
    }
    return std::string();
}

SharedModel* acquire_model(const std::string& path, int w, int h, char* err, int cap)
{
    std::lock_guard<std::mutex> lk(g_mu);
    for (auto* m : g_models) {
        if (m->path == path && m->w == w && m->h == h) {
            m->refs++;
            return m;
        }
    }

    std::string bin = path.substr(0, path.size() - 4) + ".bin";
    if (!file_exists(bin)) {
        set_err(err, cap, "缺少 IR 权重文件：%s", bin.c_str());
        return nullptr;
    }

    // 精度/性能提示只对 GPU 有意义；失败不阻断（用默认值继续）
    ov_core_set_property(g_core, "GPU", "INFERENCE_PRECISION_HINT", "f16",
                         (const char*)nullptr);
    ov_core_set_property(g_core, "GPU", "PERFORMANCE_HINT", "THROUGHPUT",
                         (const char*)nullptr);

    /* 内核编译缓存：首次开播编译 ~1.2s，之后直接加载缓存。
       放在模型目录下，随插帧包一起走；目录不可写时 OpenVINO 会忽略。 */
    std::string dir = path.substr(0, path.find_last_of("/\\"));
    if (!dir.empty()) {
        std::string cache = dir + "/ov-cache";
        ov_core_set_property(g_core, "GPU", "CACHE_DIR", cache.c_str(),
                             (const char*)nullptr);
    }

    ov_model_t* model = nullptr;
    ov_status_e st = ov_core_read_model(g_core, path.c_str(), bin.c_str(), &model);
    if (st != OK || !model) {
        set_err(err, cap, "ov_core_read_model 失败（status=%d）：%s（%s）", (int)st,
                last_err(), path.c_str());
        return nullptr;
    }

    /* 一个 IR 适配所有工作域：按输入名 reshape 到 {1,3,h,w}。
       RIFE 是全卷积网络，静态 IR 也能 reshape；这样 1440x1080/720p 都留在 OpenVINO。 */
    {
        int64_t dims[4] = {1, 3, h, w};
        ov_partial_shape_t ps;
        if (ov_partial_shape_create_static(4, dims, &ps) == OK) {
            const char* names[2] = {"img0", "img1"};
            ov_partial_shape_t pss[2] = {ps, ps};
            st = ov_model_reshape(model, names, pss, 2);
            if (st != OK)
                st = ov_model_reshape_single_input(model, ps);
            ov_partial_shape_free(&ps);
            if (st != OK) {
                set_err(err, cap, "IR reshape 到 %dx%d 失败（status=%d）", w, h, (int)st);
                ov_model_free(model);
                return nullptr;
            }
        }
    }

    ov_compiled_model_t* compiled = nullptr;
    st = ov_core_compile_model(g_core, model, "GPU", 0, &compiled);
    ov_model_free(model);
    if (st != OK || !compiled) {
        set_err(err, cap, "OpenVINO GPU 编译失败（status=%d）：%s", (int)st, last_err());
        return nullptr;
    }

    auto* m = new SharedModel();
    m->compiled = compiled;
    m->refs = 1;
    m->w = w;
    m->h = h;
    m->path = path;
    g_models.push_back(m);
    return m;
}

void release_model(SharedModel* m)
{
    if (!m)
        return;
    std::lock_guard<std::mutex> lk(g_mu);
    if (--m->refs > 0)
        return;
    for (size_t i = 0; i < g_models.size(); i++) {
        if (g_models[i] == m) {
            g_models.erase(g_models.begin() + i);
            break;
        }
    }
    ov_compiled_model_free(m->compiled);
    delete m;
}

// RGB24（可能带 stride）→ NCHW float [0,1]
void rgb_to_nchw(const uint8_t* src, int w, int h, int stride, float* dst)
{
    const float inv = 1.0f / 255.0f;
    const size_t plane = (size_t)w * h;
    for (int y = 0; y < h; y++) {
        const uint8_t* s = src + (size_t)y * stride;
        float* r = dst + (size_t)y * w;
        float* g = r + plane;
        float* b = g + plane;
        for (int x = 0; x < w; x++) {
            r[x] = s[0] * inv;
            g[x] = s[1] * inv;
            b[x] = s[2] * inv;
            s += 3;
        }
    }
}

// NCHW float [0,1] → RGB24（带 stride）
void nchw_to_rgb(const float* src, int w, int h, uint8_t* dst, int stride)
{
    const size_t plane = (size_t)w * h;
    for (int y = 0; y < h; y++) {
        const float* r = src + (size_t)y * w;
        const float* g = r + plane;
        const float* b = g + plane;
        uint8_t* d = dst + (size_t)y * stride;
        for (int x = 0; x < w; x++) {
            float rv = r[x] * 255.0f + 0.5f;
            float gv = g[x] * 255.0f + 0.5f;
            float bv = b[x] * 255.0f + 0.5f;
            d[0] = (uint8_t)(rv < 0 ? 0 : (rv > 255 ? 255 : rv));
            d[1] = (uint8_t)(gv < 0 ? 0 : (gv > 255 ? 255 : gv));
            d[2] = (uint8_t)(bv < 0 ? 0 : (bv > 255 ? 255 : bv));
            d += 3;
        }
    }
}

uint64_t now_ms()
{
    LARGE_INTEGER f, c;
    QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&c);
    return (uint64_t)(c.QuadPart * 1000 / f.QuadPart);
}

} // namespace

MhRife* mh_rife_open(const char* model_dir, const MhRifeCfg* cfg, char* err, int cap)
{
    if (!cfg || cfg->abi_version != MH_RIFE_ABI_VERSION) {
        set_err(err, cap, "引擎 ABI 版本不匹配（滤镜 %d，引擎 %d）",
                cfg ? cfg->abi_version : -1, MH_RIFE_ABI_VERSION);
        return nullptr;
    }
    if (!model_dir || !model_dir[0]) {
        set_err(err, cap, "模型目录为空");
        return nullptr;
    }
    if (cfg->work_w <= 0 || cfg->work_h <= 0) {
        set_err(err, cap, "工作分辨率非法 %dx%d", cfg->work_w, cfg->work_h);
        return nullptr;
    }

    if (!ensure_core(err, cap))
        return nullptr;

    std::string path = pick_model(model_dir, cfg->work_w, cfg->work_h);
    if (path.empty()) {
        set_err(err, cap, "模型目录没有 rife-<w>x<h>.xml / rife.xml：%s", model_dir);
        return nullptr;
    }

    SharedModel* shared = acquire_model(path, cfg->work_w, cfg->work_h, err, cap);
    if (!shared)
        return nullptr;

    auto* r = new MhRifeImpl();
    r->shared = shared;
    r->w = cfg->work_w;
    r->h = cfg->work_h;
    r->model_name = path;
    r->in0.resize((size_t)3 * r->w * r->h);
    r->in1.resize((size_t)3 * r->w * r->h);

    ov_status_e st = ov_compiled_model_create_infer_request(shared->compiled, &r->req);
    if (st != OK || !r->req) {
        set_err(err, cap, "创建 infer request 失败（status=%d）", (int)st);
        release_model(shared);
        delete r;
        return nullptr;
    }
    return (MhRife*)r;
}

void mh_rife_close(MhRife* h)
{
    auto* r = (MhRifeImpl*)h;
    if (!r)
        return;
    if (r->req)
        ov_infer_request_free(r->req);
    release_model(r->shared);
    delete r;
}

int mh_rife_interp(MhRife* h, const uint8_t* a, const uint8_t* b,
                   int w, int hh, int stride, uint8_t* out, char* err, int cap)
{
    auto* r = (MhRifeImpl*)h;
    if (!r || !r->req || !a || !b || !out) {
        set_err(err, cap, "参数为空");
        return -1;
    }
    if (w != r->w || hh != r->h) {
        set_err(err, cap, "尺寸不匹配：引擎 %dx%d，调用 %dx%d", r->w, r->h, w, hh);
        return -1;
    }

    uint64_t t0 = now_ms();
    rgb_to_nchw(a, w, hh, stride, r->in0.data());
    rgb_to_nchw(b, w, hh, stride, r->in1.data());

    int64_t dims[4] = {1, 3, hh, w};
    ov_shape_t shape = {4, dims};
    ov_tensor_t* t0t = nullptr;
    ov_tensor_t* t1t = nullptr;
    ov_status_e st = ov_tensor_create_from_host_ptr(F32, shape, r->in0.data(), &t0t);
    if (st == OK)
        st = ov_tensor_create_from_host_ptr(F32, shape, r->in1.data(), &t1t);
    if (st != OK || !t0t || !t1t) {
        set_err(err, cap, "创建输入 tensor 失败（status=%d）", (int)st);
        if (t0t) ov_tensor_free(t0t);
        if (t1t) ov_tensor_free(t1t);
        return -1;
    }

    st = ov_infer_request_set_input_tensor_by_index(r->req, 0, t0t);
    if (st == OK)
        st = ov_infer_request_set_input_tensor_by_index(r->req, 1, t1t);
    ov_tensor_free(t0t);
    ov_tensor_free(t1t);
    if (st != OK) {
        set_err(err, cap, "设置输入 tensor 失败（status=%d）", (int)st);
        return -1;
    }

    st = ov_infer_request_infer(r->req);
    if (st != OK) {
        set_err(err, cap, "OpenVINO 推理失败（status=%d）", (int)st);
        return -1;
    }

    ov_tensor_t* ot = nullptr;
    st = ov_infer_request_get_output_tensor_by_index(r->req, 0, &ot);
    if (st != OK || !ot) {
        set_err(err, cap, "取输出 tensor 失败（status=%d）", (int)st);
        return -1;
    }
    void* data = nullptr;
    st = ov_tensor_data(ot, &data);
    if (st != OK || !data) {
        set_err(err, cap, "读输出 tensor 失败（status=%d）", (int)st);
        ov_tensor_free(ot);
        return -1;
    }
    nchw_to_rgb((const float*)data, w, hh, out, stride);
    ov_tensor_free(ot);

    r->last_ms = (double)(now_ms() - t0);
    return 0;
}

int mh_rife_info(MhRife* h, char* buf, int cap)
{
    auto* r = (MhRifeImpl*)h;
    if (!buf || cap <= 0)
        return 0;
    int n = snprintf(buf, cap,
                     "{\"backend\":\"openvino\",\"model\":\"%s\",\"fp16\":1,"
                     "\"w\":%d,\"h\":%d,\"last_ms\":%.2f}",
                     r ? r->model_name.c_str() : "", r ? r->w : 0, r ? r->h : 0,
                     r ? r->last_ms : 0.0);
    return n > 0 ? (n < cap ? n : cap - 1) : 0;
}
