/* ============================ 读取 / 渲染 ============================ */

/** 上传壁纸前的预设底色（也存 localStorage lookPresetBg，跨重启恢复用） */
let _bgPresetBg = '';

/** 旧版本的 look 迁移到当前语义（lv 2 起）。
 *  为什么必须迁移：老版本 maskRatio 默认 0、cardAlpha 默认 0.72 ——
 *  那是「实心白卡片」时代的取值。新皮肤的玻璃只看 --glass-alpha 与 --scrim，
 *  沿用旧的 0 遮罩会让整页字压在壁纸上糊成一片（实测就是的
 *  「全透明也是默认糊的」）。所以这里给老数据补上遮罩与浓度，
 *  用户自己在滑块上调过的值只要不是 0 就原样保留。 */
/** 旧出厂值（lv<4 时代）：浅色底 + 白玻璃。两者同时成立才判定为
 *  "用户从没调过外观"，这时才把他升到新出厂（暗夜釉色）。
 *  只要有一项被改过就说明他在用这个外观，一律原样保留 ——
 *  升级绝不能把用户自己调好的样子冲掉。 */
function isOldFactoryLook(raw) {
  return String(raw.bg || '').toLowerCase() === '#f4f6fb'
    && raw.darkMode !== true
    && String(raw.glassTint || '').toLowerCase() === '#ffffff';
}

/* 老预设指纹 → 新预设下标。老预设根本没写底色，用户点过哪一套从数据里看不出来，
   只能靠 (浓度, 遮罩, 圆角) 三位小数反查。命中就换成同族新配方，
   这样"我之前存的推荐·通透"升级后不会停在半新半旧的混合态。 */
const OLD_PRESET_MAP = {
  '0.340|0.280|14.000': 4,   // 推荐·通透（白玻璃）→ 白玉
  '0.420|0.340|20.000': 5,   // 厚玻璃           → 霜蓝
  '0.550|0.400|16.000': 0,   // 暗夜釉色         → 暗夜釉色
  '0.620|0.520|12.000': 1,   // 黑客绿           → 黑客绿
  '0.300|0.460|12.000': 7,   // 可读优先         → 薄雾
  '0.400|0.220|10.000': 2,   // 原色直出         → 深海青
  '0.580|0.460|12.000': 0,   // 旧紫色心情已下线 → 暗夜釉色
  '0.080|0.300|14.000': 3,   // 全透明           → 纯透明
  /* —— 2026-10-26 高透重构**之前**那一套（lv7）——
     那会儿暗夜釉色是 .55/.584/.33、紫色是 .68/.632/.41 …… 全部比现在厚一截。
     用户点过某套之后 look 就停在那组数字上（lv 已经是 6，不会再走老分支），
     重算预设之后既不会自动变、也不会被认成任何一张卡。升级时按指纹换成同族新配方。 */
  '0.550|0.584|16.000': 0,   // 暗夜釉色（旧厚口径）→ 暗夜釉色
  '0.680|0.632|14.000': 0,   // 旧紫色心情已下线    → 暗夜釉色
  '0.640|0.600|12.000': 1,   // 黑客绿（旧）        → 黑客绿
  '0.600|0.568|14.000': 2,   // 深海青（旧）        → 深海青
  '0.640|0.140|14.000': 4,   // 白玉（旧）          → 白玉
  '0.620|0.136|14.000': 5,   // 霜蓝（旧）          → 霜蓝
  '0.620|0.140|14.000': 6,   // 暖砂（旧）          → 暖砂
  '0.000|0.158|14.000': 7,   // 薄雾（旧）          → 薄雾
};

/* v7（2.6.x）那八套的指纹 → v8 预设下标。
   四套浅色在 v7 里浓度/遮罩/圆角**完全一样**（.20/.18/14），只能把 bg 也算进来。 */
const OLD8_PRESET_MAP = {
  '#0d1524|0.14|0.54|16': 0,   // 暗夜釉色
  '#150a27|0.16|0.56|14': 0,   // 旧紫色心情已下线 → 暗夜釉色
  '#0a1c15|0.14|0.52|12': 1,   // 黑客绿
  '#081e26|0.12|0.5|14': 2,    // 深海青
  '#eef2f8|0.2|0.18|14': 4,    // 白玉
  '#dfe8f7|0.2|0.18|14': 5,    // 霜蓝
  '#f5eee2|0.2|0.18|14': 6,    // 暖砂
  '#cfd8e3|0.03|0.17|14': 7,   // 青瓷（旧薄雾位）
};

function migrateLook(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  /* 旧薄雾 → 青瓷：旧薄雾是全透档，可读性差，按用户要求整套换掉。
     这条放在版本闸门之前，已经是 lv8 的薄雾用户也能迁。 */
  if (String(raw.bg || '').toLowerCase() === '#cfd8e3' && Number(raw.cardAlpha) <= 0.09) {
    return { ...GLASS_PRESETS[7].look, lv: LOOK_DEF.lv };
  }
  /* 旧出厂深海蓝快照 → 深空石墨：只有底色与玻璃色都还是旧出厂值才整套换掉，
     手动调过或选过其它预设的不受影响。 */
  if (Number(raw.lv || 0) < 10
      && String(raw.bg || '').toLowerCase() === '#070c16'
      && String(raw.glassTint || '').toLowerCase() === '#132238') {
    return { ...LOOK_DEF };
  }
  const v = Number(raw.lv || 0);
  if (v >= LOOK_DEF.lv) return raw;
  // —— lv4：出厂默认改成「暗夜釉色」——
  // 判定成立说明这份数据是"没人动过的旧出厂快照"，整套换成新出厂值
  // （配色/质感/圆角要成套对得上，留半套只会是两套风格混着）。
  if (v < 4 && isOldFactoryLook(raw)) return { ...LOOK_DEF };
  const out = { ...raw };
  // —— lv6遮罩改双极 + 左栏浓度独立 ——
  // 旧口径 m（0 = 不动，往上加色）→ 新口径的等价取值：深色主题压暗侧、浅色主题提亮侧。
  // 这样升级后界面看到的画面不变，只是滑杆上的数字换了位置（20% 才是原图）。
  if (v < 6) {
    const m0 = clamp(Number(raw.maskRatio) || 0, 0, 1);
    const lightOld = (raw.tone === 'light') || (raw.tone !== 'dark' && raw.darkMode === false);
    if (m0 > 0) {
      out.maskRatio = lightOld
        ? SCRIM_NEUTRAL - SCRIM_NEUTRAL * m0
        : SCRIM_NEUTRAL + (1 - SCRIM_NEUTRAL) * m0;
    }
    }
  // ★ 指纹必须用 raw 算：下面两步会补默认值（maskRatio=0 → 0.48、cardAlpha 0.72 → 0.55），
  //   在补完之后再算，(0.62,0.52,12) 这种老预设就会变成 (0.55,0.52,12) 而永远查不到。
  const fp = [raw.cardAlpha, raw.maskRatio, raw.radius]
    .map(x => (Math.round(Number(x) * 1000) / 1000).toFixed(3)).join('|');
  // 0 遮罩 = 从没设置过 → 补默认遮罩；非 0 是用户自己调的，留着
  if (!Number(raw.maskRatio)) out.maskRatio = LOOK_DEF.maskRatio;
  // 老默认恰好是 0.72 的实心白卡 → 换成玻璃浓度。
  // 旧写法是 >= 0.6 一律重置：用户手动把浓度拉到 0.7 以上会被无声吃掉，
  // 而 v5 的白玉/霜蓝/暖砂浓度都在 0.62~0.64，那个口径已经不能再用。
  if (Math.abs(Number(raw.cardAlpha) - 0.72) < 1e-9) out.cardAlpha = LOOK_DEF.cardAlpha;
  // lv3：模糊只留一个旋钮，且**所有情况下默认 0**（ 夜的口径：
  // 「把玻璃模糊删了，同时所有情况下遮罩模糊默认数值为 0」）。
  // 老数据里调过的 imgBlur/cardBlur/scrimBlur 一律归零，旧字段丢掉（normalizeLook 只认 LOOK_DEF 的键）。
  out.scrimBlur = 0;
  // —— lv5（v5 字色引擎）——
  // tone='auto'：老数据里那种"白玻璃 + darkMode:true"一律自动落深字
  // （实测 1.41:1 → 11.36:1）—— 这是本次最关键的修复，用户什么都不用点。
  if (out.tone !== 'dark' && out.tone !== 'light') out.tone = 'auto';
  const hit = OLD_PRESET_MAP[fp];
  if (hit !== undefined && GLASS_PRESETS[hit]) {
    const n = GLASS_PRESETS[hit].look;
    out.glassTint = n.glassTint; out.cardAlpha = n.cardAlpha;
    out.maskRatio = n.maskRatio; out.radius = n.radius;
    out.bg = n.bg; out.accent = n.accent;
    out.bgSat = n.bgSat; out.bgBri = n.bgBri; out.bgCont = n.bgCont;
    out.tone = n.tone; out.darkMode = n.darkMode;

  }
  // —— lv8预设加了壁纸色调 ——
  // 老数据里没有 wash/washA。分两种：
  //  · 停下的是**某一套预设的旧配方**（用 bg+浓度+遮罩+圆角 四件套认，四套浅色
  //    的浓度/遮罩/圆角完全一样，只能靠 bg 区分）→ 整套换成新配方，色调一起生效；
  //  · 自己拖过滑块的（对不上任何一套）→ washA 设 0，**保持他现在的样子**。
  //    绝不能把出厂的深蓝 wash 硬塞给一个暖砂用户。
  if (v < 8) {
    const key = [String(raw.bg || '').toLowerCase(),
      Number(raw.cardAlpha), Number(raw.maskRatio), Number(raw.radius)]
      .map(x => (typeof x === 'number' ? Math.round(x * 1000) / 1000 : x)).join('|');
    const hit8 = OLD8_PRESET_MAP[key];
    if (hit8 !== undefined && GLASS_PRESETS[hit8]) {
      const n8 = GLASS_PRESETS[hit8].look;
      Object.keys(n8).forEach(k => { out[k] = n8[k]; });
    } else {
      out.washA = 0;
    }
  }
  // —— lv9 液态玻璃迁移 ——
  // 先按旧预设底色快照匹配，命中就整套换成对应的新预设；未命中的自定义配色
  // 保留用户配色，只把玻璃模糊/浓度/圆角抬进液态玻璃区间。
  const bg9 = String(raw.bg || '').toLowerCase();
  var map9 = { '#eef2f8': 5, '#dfe8f7': 4, '#f5eee2': 6, '#e6efe9': 7, '#0d1524': 0, '#061a21': 2 };
  if (v < 9) {
    if (map9[bg9] !== undefined) {
      const n9 = GLASS_PRESETS[map9[bg9]].look;
      Object.keys(n9).forEach(k => { out[k] = n9[k]; });
    } else {
      if (!out.wash || Number(out.washA) <= 0) { out.wash = out.accent || '#38bdf8'; out.washA = 0.12; }
      if (out.tone !== 'dark' && out.tone !== 'light') out.tone = (raw.darkMode === false ? 'light' : 'dark');
      out.darkMode = out.tone === 'dark';
      out.scrimBlur = Number(raw.scrimBlur) > 0 ? Number(raw.scrimBlur) : 26;
      if (out.tone === 'dark') out.cardAlpha = clamp(Math.max(Number(out.cardAlpha) || 0, 0.24), 0.2, 0.5);
      else out.cardAlpha = Number(raw.cardAlpha) > 0.2 ? clamp(Number(raw.cardAlpha), 0.4, 0.85) : 0.62;
      out.radius = Math.max(Number(out.radius) || 18, 16);
    }
  }
  out.lv = LOOK_DEF.lv;
  return out;
}

function loadLook() {
  // 旧数据没有 radius/bgSat/... 这些新字段 —— normalizeLook 用 LOOK_DEF 补齐，
  // 所以这里只需要吃掉 JSON 本身坏掉的情况。
  var saved = null;
  try { saved = localStorage.getItem('look'); } catch (e) { saved = null; }
  /* **config.json 里的 look 才是唯一真相**。
     桌面壳的 WebView 使用 private_mode，每次启动 localStorage 都是空的；
     而启动遮罩（/veil.js）读的是 config，所以这里也以 config 为准：
     config 有就照它（并把 localStorage 当缓存补上）；没有才看 localStorage；
     都没有才用出厂（深海蓝）。 */
  var mh = (typeof window !== 'undefined' && window.MH_LOOK && window.MH_LOOK.bg)
    ? window.MH_LOOK : null;
  if (mh) {
    try { look = normalizeLook(migrateLook(mh)); }
    catch (e) { look = Object.assign({}, FACTORY_LOOK); }
    try { localStorage.setItem('look', JSON.stringify(look)); } catch (e) { }
    return;
  }
  /* **新装**默认深海蓝 —— 只在一点 look 都没有时生效，老用户调过的样子一个字不动。 */
  if (!saved) {
    look = Object.assign({}, FACTORY_LOOK);
    return;
  }
  try { look = normalizeLook(migrateLook(JSON.parse(saved || '{}'))); }
  catch (e) { look = Object.assign({}, FACTORY_LOOK); }
}

function renderPresets() {
  const g = $('presetGrid');
  if (g) {
    g.innerHTML = '';
    for (const p of PRESETS) {
      const b = document.createElement('button');
      b.className = 'preset';
      b.textContent = p.name;
      b.style.background = p.bg;
      b.style.color = lum(p.bg) < 0.5 ? '#fff' : '#1a1a1a';
      b.onclick = () => {
        look.bg = p.bg;
        look.darkMode = lum(p.bg) < 0.5;
        if (look.autoAccent) look.accent = p.accent;
        // 注意：换配色**不动背景图**。以前这里会 post('/api/bg', {dataUrl:''})，
        // 把 data\bg.jpg 删掉，导致"一换配色自定义背景就失效"。
        // 背景图只由「移除背景图」按钮清除。
        syncLookControls();     // 顺手把 #darkMode / #autoAccent 的勾选状态同步回去
        saveLook(); applyLook(); syncBgUI();
      };
      g.appendChild(b);
    }
  }
  // 玻璃预设与配色预设同时渲染：init.js 只调 renderPresets() 一个入口，
  // 所以这里顺带把它带上，免得改 init.js（那个文件不归这次改造管）。
  renderGlassPresets();
  markGlassPreset();
}

/** 8 张玻璃预设卡：克制的「材质色板卡」。
 *  #glassPresets 由本文件独占渲染，点击挂卡片自身。
 *  每张 = 一枚 64px 色板（左下预设底色 / 右上壁纸色调斜切 + 底部强调色带 + 玻璃胶囊高光）
 *        + 一行预设名；选中走 --sel-edge 外扩环 + 右上对勾徽标。
 *  desc 只进 aria-label，不渲染卡内小字、不放 title/data-tip。
 *  DOM 契约：`#glassPresets .glasscard[data-i]` 与 .on / aria-pressed 由手机端 webapp shim 依赖；
 *  控件尺寸/选中态取自 Lucian #289 实时预览式色板、shadcn tabs 选中契约（去皮肤与过冲）。 */
function renderGlassPresets() {
  const g = $('glassPresets');
  if (!g) return;                       // HTML 还没加这一块：静默跳过，不影响老功能
  g.innerHTML = '';
  const SVGNS = 'http://www.w3.org/2000/svg';
  for (let i = 0; i < GLASS_PRESETS.length; i += 1) {
    const p = GLASS_PRESETS[i];
    const b = document.createElement('button');
    b.type = 'button';                // 在 <form> 里也不会误提交
    b.className = 'glasscard';
    b.dataset.i = String(i);
    b.setAttribute('aria-pressed', 'false');
    b.setAttribute('aria-label', p.name + '：' + p.desc);
    // 色板参数：--gc-* 内联变量（挂卡片根节点，手机 shim 也会读卡片根），供 CSS 组合斜切底色/强调带
    b.style.setProperty('--gc-bg', p.look.bg);
    b.style.setProperty('--gc-tint', p.look.glassTint);
    b.style.setProperty('--gc-acc', p.look.accent);
    b.style.setProperty('--gc-wash', p.look.wash || p.look.accent);
    b.style.setProperty('--gc-washA', String(p.look.washA == null ? 0 : p.look.washA));

    const plate = document.createElement('span');
    plate.className = 'gp-plate';
    plate.setAttribute('aria-hidden', 'true');
    const accbar = document.createElement('i');
    accbar.className = 'gp-accbar';
    const tick = document.createElement('span');
    tick.className = 'gp-tick';
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const cp = document.createElementNS(SVGNS, 'path');
    cp.setAttribute('d', 'M20 6 9 17l-5-5');
    svg.appendChild(cp);
    tick.appendChild(svg);
    plate.append(accbar, tick);

    const nm = document.createElement('b');
    nm.textContent = p.name;

    b.append(plate, nm);
    b.onclick = () => applyGlassPreset(i);
    g.appendChild(b);
  }
}

/** 套用第 i 套玻璃预设：**只把预设里写到的字段合进来**，其余保持原样。 */
/** 当前外观是否「就是这个预设」：预设里写到的字段逐项相等才算。
 *  为什么不用"记住上次点了哪个"：用户可能拖滑块把它改走样了，
 *  那时高亮必须消失，否则界面在说谎。 */
function glassPresetMatches(p) {
  if (!p || !p.look) return false;
  for (const k of Object.keys(p.look)) {
    // tone / darkMode 是派生量：用户把 tone 切成「自动」、或自动档恰好翻到另一边时，
    // 外观其实还是这一套，高亮不该掉。其余字段（底色/浓度/遮罩/圆角/强调色）逐项比。
    if (k === 'tone' || k === 'darkMode') continue;
    const a = p.look[k], b = look[k];
    if (typeof a === 'number') { if (Math.abs(Number(b) - a) > 1e-6) return false; }
    else if (String(a).toLowerCase() !== String(b).toLowerCase()) return false;
  }
  return true;
}

/** 给命中的那张玻璃预设卡加 .on（其它清掉）。出厂默认 = 深海蓝，
 *  所以**首次打开就已经有一张是选中的**，用户不用再点一次。 */
function markGlassPreset() {
  const g = $('glassPresets');
  if (!g) return;
  const cards = g.querySelectorAll('.glasscard');
  let hit = -1;
  GLASS_PRESETS.forEach((p, i) => { if (hit < 0 && glassPresetMatches(p)) hit = i; });
  cards.forEach((c, i) => {
    const on = i === hit;
    c.classList.toggle('on', on);
    if (c.setAttribute) c.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function applyGlassPreset(i) {
  const p = GLASS_PRESETS[i];
  if (!p) return;
  // ★ 整份替换，不再是 { ...look, ...p.look }。旧写法是"参数补丁"：
  //   预设没写的键沿用上一套 —— 这就是「可读优先」会套进上一个预设底色的原因，
  //   白玻璃叠白雾再配亮字，越压越糊。现在每套都是完整配方，从哪套点过去都一样。
  //   唯一保留的是与配色无关的本机取景设置（换预设永远不动壁纸）。
  look = normalizeLook({
    ...p.look,
    autoAccent: p.look.autoAccent !== undefined ? p.look.autoAccent : look.autoAccent,
    scrimBlur: p.look.scrimBlur !== undefined ? p.look.scrimBlur : look.scrimBlur,
    bgZoom: look.bgZoom, bgPosX: look.bgPosX, bgPosY: look.bgPosY,
    lv: LOOK_DEF.lv,
  });
  _bgPresetBg = look.bg;
  try { localStorage.setItem('lookPresetBg', _bgPresetBg); } catch (e) { }
  syncLookControls();
  saveLook(); applyLook(); syncBgUI();
  markGlassPreset();
  toast('已套用「' + p.name + '」');
}

/* ============================ 背景状态 ============================ */

/** 统一的背景状态刷新：滑块永远可见，只是提示会变 */
function syncBgUI() {
  const has = !!bgImage;
  const st = $('bgState');
  if (st) {
    st.textContent = has ? '背景图已生效' : '纯色底';
  }
  const rm = $('removeBg');
  if (rm) rm.style.display = has ? '' : 'none';
}

/* ============================ 滑块表 ============================ */
/* 一条滑块 = { 元素 id, 数值文本 id, look 字段, 显示值→存储值比例, 文案格式 }。
   7 条老滑块的 id 与语义原样保留（maskRatio / cardAlpha 在 look 里是 0-1，
   界面上是 0-100%），新增 4 条走同一张表 —— 加滑块只要加一行，
   绑定 / 回填 / 实时应用三条路径自动都有，不会出现"绑了但回填漏了"。
   为什么 maskRatio 上限是 0.9 而不是 1：全黑遮罩会把背景图彻底吃掉，
   壁纸引擎自己也是留一线的。 */
const SLIDERS = [
  // 取景三项：zoom <= 100 显示「铺满」（始终 cover，防止缩到小于窗口）
  { sid: 'sldBgZoom', vid: 'valBgZoom', key: 'bgZoom', fmt: v => (Number(v) === 100 ? '100% · 铺满' : v + '%') },
  { sid: 'sldBgPosX', vid: 'valBgPosX', key: 'bgPosX', fmt: v => v + '%' },
  { sid: 'sldBgPosY', vid: 'valBgPosY', key: 'bgPosY', fmt: v => v + '%' },
  { sid: 'sldMask', vid: 'valMask', key: 'maskRatio', scale: 0.01, fmt: v => v + '%' },
  { sid: 'sldCardAlpha', vid: 'valCardAlpha', key: 'cardAlpha', scale: 0.01, fmt: v => v + '%' },
  { sid: 'sldGlassDim', vid: 'valGlassDim', key: 'glassDim', scale: 0.01, fmt: v => v + '%' },

  // —— B 版新增 ——
  { sid: 'sldRadius', vid: 'valRadius', key: 'radius', fmt: v => v + 'px' },
  { sid: 'sldSat', vid: 'valSat', key: 'bgSat', fmt: v => v + '%' },
  { sid: 'sldBri', vid: 'valBri', key: 'bgBri', fmt: v => v + '%' },
  { sid: 'sldCont', vid: 'valCont', key: 'bgCont', fmt: v => v + '%' },
  // 唯一的模糊滑杆：驱动 --scrim-blur（壁纸层 + 各面板共用一个量）
  { sid: 'sldScrimBlur', vid: 'valScrimBlur', key: 'scrimBlur', fmt: v => v + 'px' },
];

/** 滑块的「显示值」（0-100 的百分比 / px），回填与该条 slider 的 value 都用它 */
const sliderDisplay = s => {
  const raw = numOr(look[s.key], LOOK_DEF[s.key]);
  const v = s.scale ? Math.round(raw / s.scale) : Math.round(raw);
  return s.key === 'bgZoom' ? Math.max(100, v) : v;
};

/* ============================ 绑定 ============================ */

function bindLook() {
  // 先把桌面外观页签绑定好（幂等；手机端不再做外观适配），再绑原控件事件
  try { bindLookNav(); } catch (e) { }
  /* ---- 背景图上传：压到 2560 宽、jpeg 0.92，再取主色 ---- */
  const fileEl = $('bgFile');
  if (fileEl) fileEl.onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';                 // 先清空：选同一个文件两次也要能触发 change
    if (!file) return;
    toast('正在处理背景图…');
    try {
      const dataUrl = await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.onerror = rej;
        fr.readAsDataURL(file);
      });
      const img = await new Promise((res, rej) => {
        const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl;
      });
      // 压到 2560 宽，避免 config/bg 文件过大
      let w = img.width, h = img.height, mx = 2560;
      if (w > mx) { h = Math.round(h * mx / w); w = mx; }
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      const comp = cv.toDataURL('image/jpeg', 0.92);

      // 壁纸底色不改写预设 look.bg，移除壁纸时直接回到原预设底色
      const res = await post('/api/bg', { dataUrl: comp });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || '保存失败');
      }
      if (!bgImage) {
        _bgPresetBg = look.bg;
        try { localStorage.setItem('lookPresetBg', _bgPresetBg); } catch (e) { }
      }
      if (look.autoAccent) look.accent = suggestAccent(look.bg);
      bgImage = comp;
      const kb = res.bytes ? Math.round(res.bytes / 1024) : Math.round(comp.length * 0.75 / 1024);
      toast('背景图已保存（' + kb + ' KB）');
      syncLookControls();
      saveLook(); applyLook(); syncBgUI();
    } catch (err) {
      toast('背景图处理失败：' + err.message, 4000);
    }
  };

  /* ---- 移除背景图 ---- */
  const rm = $('removeBg');
  if (rm) rm.onclick = async () => {
    bgImage = '';
    await post('/api/bg', { dataUrl: '' }).catch(() => { });
    var savedTint = '';
    try { savedTint = localStorage.getItem('lookPresetBg') || ''; } catch (e) { }
    var restoreBg = (typeof safeHex === 'function') ? safeHex(_bgPresetBg || savedTint, '') : (_bgPresetBg || savedTint);
    if (restoreBg) look.bg = restoreBg;
    syncLookControls();
    saveLook(); applyLook(); syncBgUI();
    toast('已移除背景图');
  };

  /* ---- 纯色当背景（顺带清掉图片，否则图片会盖住纯色）---- */
  const pbc = $('pickBgColor');
  if (pbc) pbc.onclick = async () => {
    const c = await appPickColor(look.bg);
    if (!c) return;
    look.bg = c;
    look.darkMode = lum(c) < 0.5;
    look.tone = lum(c) < 0.5 ? 'dark' : 'light';
    _bgPresetBg = c;
    try { localStorage.setItem('lookPresetBg', _bgPresetBg); } catch (e) { }
    if (look.autoAccent) look.accent = suggestAccent(c);
    bgImage = '';
    await post('/api/bg', { dataUrl: '' }).catch(() => { });
    syncLookControls();
    saveLook(); applyLook(); syncBgUI();
  };

  /* ---- 强调色：手选后必须关掉自动，否则下次换底色就被覆盖 ---- */
  const pa = $('pickAccent');
  if (pa) pa.onclick = async () => {
    const c = await appPickColor(look.accent);
    if (!c) return;
    look.accent = c; look.autoAccent = false;
    const aa = $('autoAccent');
    if (aa) aa.checked = false;
    saveLook(); applyLook();
  };

  /* ---- 玻璃底色 ---- */
  const pgc = $('pickGlassColor');
  if (pgc) pgc.onclick = async () => {
    const c = await appPickColor(look.glassTint);
    if (!c) return;
    look.glassTint = c;
    syncLookControls();          // 顺带刷新 #glassSwatch
    saveLook(); applyLook();
  };

  /* ---- 滑块：拖动时实时生效，松手才落盘 ----
     为什么不在 input 里也 saveLook()：range 一次拖动会连发几十个 input，
     每个都 JSON.stringify + 写 localStorage，主线程会明显发瑟；
     松手时 range 必然再发一个 change，那时存一次就够。 */
  for (const s of SLIDERS) {
    const el = $(s.sid);
    if (!el) continue;                    // HTML 里还没这一条：静默跳过
    const val = $(s.vid);
    el.oninput = e => {
      const disp = numOr(+e.target.value, sliderDisplay(s));
      look[s.key] = s.scale ? disp * s.scale : disp;
      applyLook();
      if (val) val.textContent = s.fmt(disp);
    };
    el.onchange = () => saveLook();
  }

  const aa2 = $('autoAccent');
  if (aa2) aa2.onchange = e => { look.autoAccent = e.target.checked; saveLook(); };

  /* ---- 字色：自动 / 深底浅字 / 浅底深字 ----
     三按钮而不是勾选框：旧勾选框只能表达"深色开/关"，可面板亮度是玻璃配方决定的，
     勾错了就是白玻璃配白字。'auto' 交给壁纸亮度去判（resolveTone）。 */
  const inkMode = $('inkMode');
  if (inkMode && inkMode.querySelectorAll) {
    inkMode.querySelectorAll('[data-tone]').forEach(btn => {
      btn.onclick = () => {
        const t = btn.dataset && btn.dataset.tone;
        if (t !== 'auto' && t !== 'dark' && t !== 'light') return;
        look.tone = t;
        applyLook();          // 先把 darkMode 镜像刷成派生值
        saveLook();
        syncLookControls();
      };
    });
  }

  /* ---- 恢复默认：会连背景图一起清掉，所以先确认 ---- */
  const rl = $('resetLook');
  if (rl) rl.onclick = async () => {
    const hasBg = !!bgImage;
    if (!await appConfirm(hasBg
      ? '恢复默认外观会同时移除当前背景图，确定继续？'
      : '恢复默认外观？')) return;
    look = { ...LOOK_DEF };
    bgImage = '';
    await post('/api/bg', { dataUrl: '' }).catch(() => { });
    saveLook(); syncLookControls(); applyLook(); syncBgUI();
    toast('已恢复默认外观');
  };
}

/* ============================ 回填控件 ============================ */

function syncLookControls() {
  // 逐条回填：缺元素就跳过。做成"能填多少填多少"而不是整体 return ——
  // 某个滑块被删/改名，不应该把深色模式勾选也一起冻住。
  for (const s of SLIDERS) {
    const el = $(s.sid);
    if (!el) continue;
    const disp = sliderDisplay(s);
    el.value = String(disp);
    const min = Number(el.min || 0), max = Number(el.max || 100);
    const ratio = max > min ? Math.max(0, Math.min(1, (Number(el.value) - min) / (max - min))) : 0;
    el.style.setProperty('--p', (ratio * 100).toFixed(2) + '%');
    el.style.setProperty('--p-num', ratio.toFixed(4));
    const val = $(s.vid);
    if (val) val.textContent = s.fmt(disp);
  }

  const aa = $('autoAccent');
  if (aa) aa.checked = !!look.autoAccent;
  // 字色三段按 look.tone 回填；'auto' 就显示「自动」，不显示它实际落到的明暗 ——
  // 否则用户会以为自己手选过。
  const inkMode = $('inkMode');
  if (inkMode && inkMode.querySelectorAll) {
    const cur = (look.tone === 'dark' || look.tone === 'light') ? look.tone : 'auto';
    inkMode.querySelectorAll('[data-tone]').forEach(btn => {
      const on = !!(btn.dataset && btn.dataset.tone === cur);
      if (btn.classList) btn.classList.toggle('on', on);
    });
    if (window.SEG && typeof SEG.sync === 'function') SEG.sync(inkMode);
  }

  // 玻璃底色色块：没有独立函数暴露给 init.js，就顺带在这里刷
  const gs = $('glassSwatch');
  if (gs) {
    gs.style.background = look.glassTint;
    if (gs.parentNode && gs.parentNode.setAttribute) {
      gs.parentNode.setAttribute('aria-label', '选择玻璃底色（当前 ' + look.glassTint + '）');
    }
  }

  markGlassPreset();
  syncBgUI();
}

/* ============================ 桌面外观页签 ============================ */

/** 桌面外观页：绑 #lookNav 三个胶囊页签的点击切换（幂等，bindLook 调用一次）。
 *  结构已在 index.html 静态落地；切页只改 .on / aria-selected / pane.hidden，
 *  再 SEG.sync + SEG.all 让新显示 pane 内 #inkMode/#pdBarTone 的 .seg thumb 重算。 */
function bindLookNav() {
  const nav = document.getElementById('lookNav');
  if (!nav || nav.getAttribute('data-nav-bound') === '1') return;
  nav.setAttribute('data-nav-bound', '1');
  Array.prototype.forEach.call(nav.querySelectorAll('[data-lk-tab]'), function (b) {
    b.onclick = function () { switchLookPane(b.getAttribute('data-lk-tab')); };
  });
  if (typeof window !== 'undefined') window.bindLookNav = bindLookNav;
}

/** 切到指定外观 pane（theme/wall/media）：按钮与 pane 状态单源切换，再重排 seg + 预览。 */
function switchLookPane(key) {
  const nav = document.getElementById('lookNav');
  const section = document.getElementById('tab-look');
  if (nav) {
    Array.prototype.forEach.call(nav.querySelectorAll('[data-lk-tab]'), function (b) {
      const on = b.getAttribute('data-lk-tab') === key;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  if (section) {
    Array.prototype.forEach.call(section.querySelectorAll('.lk-pane'), function (p) {
      const on = p.getAttribute('data-lk-pane') === key;
      p.classList.toggle('on', on);
      p.hidden = !on;
    });
  }
  try { if (window.SEG && typeof SEG.sync === 'function') SEG.sync(nav); } catch (e) { }
  try { if (window.SEG && typeof SEG.all === 'function') SEG.all(); } catch (e) { }
  if (typeof syncLookPreview === 'function') syncLookPreview();
}

/** 壁纸实时预览条：从 #bgLayer 的实时计算样式同步铺展/取景/滤镜，
 *  遮罩层复用 --scrim-rgb/--mask-alpha/--scrim-blur；无壁纸时露 --surface-1 底。 */
function syncLookPreview() {
  const img = document.getElementById('lookWallImg');
  const scrimEl = document.getElementById('lookWallScrim');
  const layer = document.getElementById('bgLayer');
  const has = (typeof bgImage !== 'undefined') && !!bgImage;
  if (img) {
    if (has && layer && window.getComputedStyle) {
      let cs = null; try { cs = window.getComputedStyle(layer); } catch (e) { cs = null; }
      if (cs) {
        img.style.backgroundImage = cs.backgroundImage;
        img.style.backgroundSize = cs.backgroundSize;
        img.style.backgroundPosition = cs.backgroundPosition;
        img.style.transform = cs.transform;
        img.style.transformOrigin = cs.transformOrigin;
        img.style.filter = cs.filter;
      }
    } else {
      const solid = (typeof look !== 'undefined' && look && look.bg) ? look.bg : '';
      img.style.backgroundImage = 'none';
      img.style.backgroundColor = solid;
      img.style.backgroundSize = '';
      img.style.backgroundPosition = '';
      img.style.transform = '';
      img.style.filter = '';
    }
  }
  if (scrimEl) {
    scrimEl.style.backgroundColor = 'rgba(var(--scrim-rgb,255,255,255), var(--mask-alpha,0))';
    scrimEl.style.backdropFilter = 'blur(var(--scrim-blur,0px))';
    if (scrimEl.style.setProperty) scrimEl.style.setProperty('-webkit-backdrop-filter', 'blur(var(--scrim-blur,0px))');
  }
  if (typeof syncBgUI === 'function') { try { syncBgUI(); } catch (e) { } }
}
if (typeof window !== 'undefined') {
  window.bindLookNav = bindLookNav;
  window.switchLookPane = switchLookPane;
  window.syncLookPreview = syncLookPreview;
}
