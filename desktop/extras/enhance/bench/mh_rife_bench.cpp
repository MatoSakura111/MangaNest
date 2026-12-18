/*
 * mh_rife_bench — 引擎级基准（不依赖 mpv）
 *
 * 喂固定 RGB 帧对，测 mh_rife_interp 的单帧耗时与初始化时间。
 * 输出 CSV（P34 §6.2 A/B 组）：model,width,height,depth,fp16,init_ms,ms,iters
 *
 * 用法：
 *   mh_rife_bench.exe --model-dir=<dir> --w=2560 --h=1440 --iters=20 [--depth=8]
 *   mh_rife_bench.exe --sweep --models=<a,b,c> --heights=720,1080,1440,2160
 */

#include "mh_rife.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <string>
#include <vector>
#include <chrono>
#include <thread>
#include <atomic>

#ifdef _WIN32
#include <windows.h>
#include <psapi.h>
#endif

/// (私有字节, 工作集) MB。P34 内存排查：泄漏看私有字节，工作集会被系统压。
static void mem_mb(double &pv, double &ws)
{
#ifdef _WIN32
    PROCESS_MEMORY_COUNTERS c = {};
    c.cb = sizeof(c);
    if (GetProcessMemoryInfo(GetCurrentProcess(), &c, sizeof(c))) {
        pv = c.PagefileUsage / 1048576.0;
        ws = c.WorkingSetSize / 1048576.0;
        return;
    }
#endif
    pv = ws = 0;
}

static double now_ms()
{
    using namespace std::chrono;
    return duration_cast<duration<double, std::milli>>(
               steady_clock::now().time_since_epoch())
        .count();
}

struct Args {
    std::string model_dir;
    std::string models;     // 逗号分隔的模型目录
    std::string heights;    // 逗号分隔的高度
    int w = 0, h = 0;
    int iters = 10;
    int depth = 8;
    int fp16 = 1;
    int threads = 1;
    int gpu = 0;
    int instances = 1;
    bool sweep = false;
};

static std::vector<std::string> split(const std::string &s)
{
    std::vector<std::string> out;
    size_t p = 0;
    while (p <= s.size()) {
        size_t q = s.find(',', p);
        if (q == std::string::npos)
            q = s.size();
        if (q > p)
            out.push_back(s.substr(p, q - p));
        p = q + 1;
    }
    return out;
}

static bool run_one(const std::string &dir, int w, int h, const Args &a)
{
    MhRifeCfg cfg = {};
    cfg.abi_version = MH_RIFE_ABI_VERSION;
    cfg.gpu = a.gpu;
    cfg.threads = a.threads;
    cfg.fp16 = a.fp16;
    cfg.work_w = w;
    cfg.work_h = h;
    cfg.depth = a.depth;

    char err[512] = {0};
    double t0 = now_ms();
    MhRife *r = mh_rife_open(dir.c_str(), &cfg, err, sizeof(err));
    double init_ms = now_ms() - t0;
    if (!r) {
        printf("%s,%d,%d,%d,%d,%.1f,-1,0,open-failed:%s\n", dir.c_str(), w, h,
               a.depth, a.fp16, init_ms, err);
        return false;
    }

    const int stride = w * (a.depth == 16 ? 6 : 3);
    std::vector<uint8_t> fa((size_t)stride * h), fb((size_t)stride * h),
        fo((size_t)stride * h);
    // 造一点结构（纯噪声会让分支预测/缓存不真实，但 RIFE 是稠密卷积，影响很小）
    for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
            size_t o = (size_t)y * stride + (size_t)x * (a.depth == 16 ? 6 : 3);
            uint8_t v = (uint8_t)((x * 255 / (w > 1 ? w - 1 : 1) + y) & 0xFF);
            if (a.depth == 16) {
                uint16_t *p16 = (uint16_t *)(&fa[o]);
                uint16_t *q16 = (uint16_t *)(&fb[o]);
                p16[0] = p16[1] = p16[2] = (uint16_t)(v * 257);
                q16[0] = q16[1] = q16[2] = (uint16_t)((v + 8) * 257);
            } else {
                fa[o] = fa[o + 1] = fa[o + 2] = v;
                fb[o] = fb[o + 1] = fb[o + 2] = (uint8_t)(v + 8);
            }
        }
    }

    // 预热一次（Vulkan 管线编译、显存分配都在第一次）
    if (mh_rife_interp(r, fa.data(), fb.data(), w, h, stride, fo.data(), err,
                       sizeof(err)) != 0) {
        printf("%s,%d,%d,%d,%d,%.1f,-1,0,interp-failed:%s\n", dir.c_str(), w, h,
               a.depth, a.fp16, init_ms, err);
        mh_rife_close(r);
        return false;
    }

    double best = 1e9, total = 0;
    for (int i = 0; i < a.iters; i++) {
        double t = now_ms();
        if (mh_rife_interp(r, fa.data(), fb.data(), w, h, stride, fo.data(), err,
                           sizeof(err)) != 0) {
            printf("%s,%d,%d,%d,%d,%.1f,-1,0,fail:%s\n", dir.c_str(), w, h,
                   a.depth, a.fp16, init_ms, err);
            mh_rife_close(r);
            return false;
        }
        double ms = now_ms() - t;
        total += ms;
        if (ms < best)
            best = ms;
        /* 每 10 帧打一次内存：稳态应该是一条平线。涨就是引擎侧的池/引用漏。 */
        if ((i % 10) == 9) {
            double pv, ws;
            mem_mb(pv, ws);
            printf("# mem it=%d 私有=%.1f 工作集=%.1f MB\n", i + 1, pv, ws);
            fflush(stdout);
        }
    }

    // 正确性自检：中间帧应该既不等于 a 也不等于 b（否则说明引擎没真插帧）
    {
        double da = 0, db = 0, ab = 0;
        size_t n = (size_t)stride * h;
        for (size_t i = 0; i < n; i++) {
            da += abs((int)fo[i] - (int)fa[i]);
            db += abs((int)fo[i] - (int)fb[i]);
            ab += abs((int)fa[i] - (int)fb[i]);
        }
        printf("# check: |out-a|=%.1f |out-b|=%.1f |a-b|=%.1f (每像素均值)\n",
               da / n, db / n, ab / n);
        printf("# px0: a=%d,%d,%d b=%d,%d,%d out=%d,%d,%d\n",
               fa[0], fa[1], fa[2], fb[0], fb[1], fb[2], fo[0], fo[1], fo[2]);
        size_t mid = (size_t)(h / 2) * stride + (size_t)(w / 2) * 3;
        printf("# pxC: a=%d,%d,%d b=%d,%d,%d out=%d,%d,%d\n",
               fa[mid], fa[mid + 1], fa[mid + 2], fb[mid], fb[mid + 1], fb[mid + 2],
               fo[mid], fo[mid + 1], fo[mid + 2]);
    }

    double avg = total / a.iters;
    printf("%s,%d,%d,%d,%d,%.1f,%.2f,%.2f,%d\n", dir.c_str(), w, h, a.depth,
           a.fp16, init_ms, avg, best, a.iters);
    fflush(stdout);

    mh_rife_close(r);
    return true;
}

int main(int argc, char **argv)
{
    Args a;
    for (int i = 1; i < argc; i++) {
        const char *s = argv[i];
        if (!strncmp(s, "--model-dir=", 12)) a.model_dir = s + 12;
        else if (!strncmp(s, "--models=", 9)) a.models = s + 9;
        else if (!strncmp(s, "--heights=", 10)) a.heights = s + 10;
        else if (!strncmp(s, "--w=", 4)) a.w = atoi(s + 4);
        else if (!strncmp(s, "--h=", 4)) a.h = atoi(s + 4);
        else if (!strncmp(s, "--iters=", 8)) a.iters = atoi(s + 8);
        else if (!strncmp(s, "--depth=", 8)) a.depth = atoi(s + 8);
        else if (!strncmp(s, "--fp16=", 7)) a.fp16 = atoi(s + 7);
        else if (!strncmp(s, "--threads=", 10)) a.threads = atoi(s + 10);
        else if (!strncmp(s, "--gpu=", 6)) a.gpu = atoi(s + 6);
        else if (!strncmp(s, "--instances=", 12)) a.instances = atoi(s + 12);
        else if (!strcmp(s, "--sweep")) a.sweep = true;
    }

    printf("model,w,h,depth,fp16,init_ms,ms_avg,ms_best,iters\n");

    if (a.sweep) {
        std::vector<std::string> models = split(a.models);
        std::vector<std::string> hs = split(a.heights);
        for (auto &m : models) {
            for (auto &hh : hs) {
                int h = atoi(hh.c_str());
                if (h <= 0)
                    continue;
                int w = (h * 16 / 9 + 1) & ~1;
                run_one(m, w, h, a);
            }
        }
        return 0;
    }

    if (a.model_dir.empty() || a.w <= 0 || a.h <= 0) {
        fprintf(stderr, "用法：mh_rife_bench --model-dir=<dir> --w=<w> --h=<h> [--iters=10]\n");
        return 1;
    }
    // 多实例并发：验「N 个 worker 能不能线性叠吞吐」（GPU 是共享的，不能只看单实例）
    if (a.instances > 1) {
        std::atomic<int> ready{0};
        std::atomic<bool> go{false};
        std::vector<std::thread> th;
        std::vector<double> ms(a.instances, -1);
        for (int i = 0; i < a.instances; i++) {
            th.emplace_back([&, i]() {
                MhRifeCfg cfg = {};
                cfg.abi_version = MH_RIFE_ABI_VERSION;
                cfg.gpu = a.gpu;
                cfg.threads = a.threads;
                cfg.fp16 = a.fp16;
                cfg.work_w = a.w;
                cfg.work_h = a.h;
                cfg.depth = a.depth;
                char err[512] = {0};
                MhRife *r = mh_rife_open(a.model_dir.c_str(), &cfg, err, sizeof(err));
                if (!r) {
                    fprintf(stderr, "open failed: %s\n", err);
                    ready++;
                    return;
                }
                const int stride = a.w * (a.depth == 16 ? 6 : 3);
                std::vector<uint8_t> fa((size_t)stride * a.h, 10), fb((size_t)stride * a.h, 20),
                    fo((size_t)stride * a.h);
                mh_rife_interp(r, fa.data(), fb.data(), a.w, a.h, stride, fo.data(), err, sizeof(err));
                ready++;
                while (!go.load())
                    std::this_thread::sleep_for(std::chrono::milliseconds(1));
                double t = now_ms();
                for (int k = 0; k < a.iters; k++)
                    mh_rife_interp(r, fa.data(), fb.data(), a.w, a.h, stride, fo.data(), err, sizeof(err));
                ms[i] = (now_ms() - t) / a.iters;
                mh_rife_close(r);
            });
        }
        while (ready.load() < a.instances)
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        double wall0 = now_ms();
        go.store(true);
        for (auto &t : th)
            t.join();
        double wall = (now_ms() - wall0) / 1000.0;
        double frames = (double)a.iters * a.instances;
        printf("# instances=%d w=%d h=%d wall=%.2fs fps_agg=%.1f ms_per_instance=",
               a.instances, a.w, a.h, wall, frames / wall);
        for (int i = 0; i < a.instances; i++)
            printf("%.1f ", ms[i]);
        printf("\n");
        return 0;
    }

    return run_one(a.model_dir, a.w, a.h, a) ? 0 : 1;
}
