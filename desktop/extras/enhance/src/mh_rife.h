/*
 * mh_rife.h — MangaNest 插帧引擎的 C ABI（引擎与 mpv 滤镜之间唯一的契约）
 *
 * 设计约束（P34 §3.3）：
 *   · 只暴露 4 个函数，纯 C，不依赖 mpv / C++ / Rust；
 *   · 引擎是一个可替换的 DLL：mh_rife_ncnn.dll / mh_rife_dml.dll / mh_rife_ov.dll；
 *   · 滤镜按名字加载，换引擎不改程序；
 *   · 所有错误走 err 缓冲区，绝不抛异常穿过 C 边界。
 *
 * 像素约定：紧凑 RGB，depth=8 时 3 字节/像素（R,G,B），depth=16 时
 * 6 字节/像素（uint16 LE，R,G,B）。stride 是「一行字节数」。
 *
 * 生命周期：open 一次 → interp 多次 → close 一次。interp 不保证线程安全，
 * 一个 MhRife 实例同一时刻只能被一个线程调用（滤镜侧按 worker 数各开一个）。
 */

#ifndef MH_RIFE_H
#define MH_RIFE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ABI 版本：引擎与滤镜不一致时滤镜拒绝加载，而不是崩在调用约定上 */
#define MH_RIFE_ABI_VERSION 1

typedef struct MhRife MhRife;

typedef struct MhRifeCfg {
    int abi_version;   /* 必须等于 MH_RIFE_ABI_VERSION */
    int gpu;           /* 显卡序号，-1 = 自动 */
    int threads;       /* 引擎内部线程数，默认 1（滤镜侧再开 worker） */
    int fp16;          /* 1 = 半精度（Vulkan/DML 都支持时更快） */
    int work_w;        /* 工作宽度（像素） */
    int work_h;        /* 工作高度（像素） */
    int depth;         /* 8 或 16：每通道字节宽度 */
    int cpu;           /* 1 = 强制 CPU（ncnn CPU 后端）；0 = Vulkan/OpenVINO */
} MhRifeCfg;

/*
 * 打开引擎。model_dir 指向一套模型（含 *.param / *.bin）。
 * 成功返回非 NULL；失败返回 NULL 并往 err 写原因（UTF-8）。
 */
MhRife *mh_rife_open(const char *model_dir, const MhRifeCfg *cfg,
                     char *err, int cap);

/* 关闭引擎。NULL 安全。 */
void mh_rife_close(MhRife *r);

/*
 * 插一帧：a、b 是前后两帧，out 是中间帧（调用方分配）。
 * 返回 0 成功，<0 失败（err 写原因）。失败后滤镜应转 passthrough。
 */
int mh_rife_interp(MhRife *r, const uint8_t *a, const uint8_t *b,
                   int w, int h, int stride, uint8_t *out,
                   char *err, int cap);

/*
 * 自报状态：JSON，至少含 backend / model / fp16 / last_ms。
 * 返回写入的字节数（不含结尾 0）。
 */
int mh_rife_info(MhRife *r, char *buf, int cap);

#ifdef __cplusplus
}
#endif

#endif /* MH_RIFE_H */
