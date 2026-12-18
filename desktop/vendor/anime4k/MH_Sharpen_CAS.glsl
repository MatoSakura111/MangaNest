//!HOOK MAIN
//!BIND HOOKED
//!DESC MangaNest-iGPU-CAS
//!COMPONENTS 3

// Contrast Adaptive Sharpening（AMD CAS 的单 pass 版本）。
// 来源：i 卡（Arc）上 Anime4K UL 还原每帧约 41% 的 3D 占用，48fps 输出时物理上
// 吃满显卡；这里用 VL 还原打底、CAS 补回锐度，单 pass 成本约 2%。
vec4 hook() {
    vec4 c = HOOKED_tex(HOOKED_pos);
    vec4 n = HOOKED_texOff(vec2(0.0, -1.0));
    vec4 s = HOOKED_texOff(vec2(0.0,  1.0));
    vec4 w = HOOKED_texOff(vec2(-1.0, 0.0));
    vec4 e = HOOKED_texOff(vec2( 1.0, 0.0));

    vec4 mn = min(min(n, s), min(w, e));
    vec4 mx = max(max(n, s), max(w, e));
    // 平坦区不锐化（amp→0），细节/边缘处才给幅度上限，避免光晕与噪点放大
    vec4 amp = clamp(min(mn, vec4(1.0) - mx) / max(mx, vec4(1.0e-4)), 0.0, 1.0);
    // 0.6：比满幅 CAS 收敛一档，边缘能量落在 UL 之上一点，避免比 UL 还"脆"
    amp = sqrt(amp) * 0.6;
    vec4 a = -amp / (8.0 - 3.0 * amp);
    vec4 res = (c + a * (n + s + w + e)) / (1.0 + 4.0 * a);
    return vec4(clamp(res.rgb, 0.0, 1.0), 1.0);
}
