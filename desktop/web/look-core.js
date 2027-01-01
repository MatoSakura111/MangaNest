/* ============================================================================
   外观核心常量与纯函数（无 DOM，供桌面端、网页版与 admin.html 共用）
   ============================================================================ */
'use strict';

const PRESETS = [
  { name: '白昼', bg: '#f4f6fb', accent: '#2f6fed' },
  { name: '晨曦', bg: '#fdf6ec', accent: '#c47d00' },
  { name: '晴空', bg: '#e8f1fd', accent: '#0a5bd3' },
  { name: '苔原', bg: '#eaf5ee', accent: '#0e7a5f' },
  { name: '桃夭', bg: '#fdeef3', accent: '#c2185b' },
  { name: '雾都', bg: '#eceff3', accent: '#5a6673' },
  { name: '夜航', bg: '#1b2027', accent: '#4fc3f7' },
  { name: '深海', bg: '#16202f', accent: '#29b6f6' },
  { name: '墨玉', bg: '#101317', accent: '#bb86fc' },
];

const LOOK_DEF = {
  bg: '#111113', accent: '#38bdf8', autoAccent: false, darkMode: true,
  tone: 'dark',
  maskRatio: 0.30, cardAlpha: 0.38, glassDim: 0,
  selbarAlpha: 0.65,
  scrimBlur: 0,
  bgZoom: 100, bgPosX: 50, bgPosY: 50,
  radius: 18,
  bgSat: 100, bgBri: 100, bgCont: 104,
  glassTint: '#1c1d21',
  wash: '#18191b', washA: 0,
  lv: 9,
};

const GLASS_PRESETS = [
  { name: '深空石墨', desc: '深空墨灰 · 克制中性 · 浅字',
    look: { tone: 'dark', darkMode: true, autoAccent: false, bg: '#111113', glassTint: '#1c1d21',
            cardAlpha: 0.38, selbarAlpha: 0.65, maskRatio: 0.30, scrimBlur: 0, radius: 18, accent: '#38bdf8',
            bgSat: 100, bgBri: 100, bgCont: 104,
            wash: '#18191b', washA: 0 } },
  { name: '曜石黑', desc: '纯黑曜石 · 冰青高光 · 浅字',
    look: { tone: 'dark', darkMode: true, autoAccent: false, bg: '#06080d', glassTint: '#151b26',
            cardAlpha: 0.36, selbarAlpha: 0.65, maskRatio: 0.32, scrimBlur: 0, radius: 18, accent: '#22d3ee',
            bgSat: 105, bgBri: 98, bgCont: 108,
            wash: '#0891b2', washA: 0.18 } },
  { name: '极光青', desc: '深海青墨 · 青碧极光 · 浅字',
    look: { tone: 'dark', darkMode: true, autoAccent: false, bg: '#041316', glassTint: '#0b2b30',
            cardAlpha: 0.38, selbarAlpha: 0.65, maskRatio: 0.28, scrimBlur: 0, radius: 18, accent: '#2dd4bf',
            bgSat: 115, bgBri: 100, bgCont: 105,
            wash: '#0d9488', washA: 0.24 } },
  { name: '暗夜釉色', desc: '经典深蓝釉 · 蓝宝石光 · 浅字',
    look: { tone: 'dark', darkMode: true, autoAccent: false, bg: '#0b1326', glassTint: '#16264a',
            cardAlpha: 0.38, selbarAlpha: 0.65, maskRatio: 0.30, scrimBlur: 0, radius: 18, accent: '#60a5fa',
            bgSat: 108, bgBri: 100, bgCont: 104,
            wash: '#1d4ed8', washA: 0.20 } },
  { name: '冷雾冰', desc: '冷白磨砂冰 · 清透蓝 · 深字',
    look: { tone: 'light', darkMode: false, autoAccent: false, bg: '#e5eef9', glassTint: '#f6faff',
            cardAlpha: 0.70, selbarAlpha: 0.70, maskRatio: 0.19, scrimBlur: 0, radius: 18, accent: '#0284c7',
            bgSat: 105, bgBri: 102, bgCont: 100,
            wash: '#38bdf8', washA: 0.16 } },
  { name: '白玉', desc: '奶白琉璃 · 天青强调 · 深字',
    look: { tone: 'light', darkMode: false, autoAccent: false, bg: '#eef3fa', glassTint: '#ffffff',
            cardAlpha: 0.72, selbarAlpha: 0.72, maskRatio: 0.19, scrimBlur: 0, radius: 18, accent: '#0ea5e9',
            bgSat: 96, bgBri: 104, bgCont: 98,
            wash: '#7dd3fc', washA: 0.14 } },
  { name: '奶油纸', desc: '暖奶油纸 · 晴空蓝 · 深字',
    look: { tone: 'light', darkMode: false, autoAccent: false, bg: '#f4f2ee', glassTint: '#fffdf9',
            cardAlpha: 0.74, selbarAlpha: 0.74, maskRatio: 0.19, scrimBlur: 0, radius: 20, accent: '#0284c7',
            bgSat: 92, bgBri: 103, bgCont: 98,
            wash: '#fbbf24', washA: 0.12 } },
  { name: '青瓷', desc: '青灰纸感 · 湖水青 · 深字',
    look: { tone: 'light', darkMode: false, autoAccent: false, bg: '#e6f0ee', glassTint: '#f6fcfa',
            cardAlpha: 0.70, selbarAlpha: 0.70, maskRatio: 0.19, scrimBlur: 0, radius: 16, accent: '#0d9488',
            bgSat: 90, bgBri: 102, bgCont: 100,
            wash: '#2dd4bf', washA: 0.14 } },
];

const hexToRgb = h => {
  h = (h || '#000').replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
};
const lum = h => { const [r, g, b] = hexToRgb(h); return (0.299 * r + 0.587 * g + 0.114 * b) / 255; };
const numOr = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const shade = (h, a) => {
  const [r, g, b] = hexToRgb(h);
  return '#' + [r, g, b].map(v => Math.round(v * a).toString(16).padStart(2, '0')).join('');
};
const safeHex = (v, d) => (typeof v === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.trim()))
  ? v.trim().toLowerCase() : d;

/* 多选悬浮栏浓度：跟随预设液态玻璃，但有效值不低于可读性下限（文字/按钮在任意壁纸/预设下都清晰）。 */
const SELBAR_ALPHA_MIN = 0.65;
const selbarAlphaEff = v => clamp(numOr(v, LOOK_DEF.selbarAlpha), SELBAR_ALPHA_MIN, 1);

const RANGES = {
  bgZoom: [0, 200], bgPosX: [0, 100], bgPosY: [0, 100],
  maskRatio: [0, 1], cardAlpha: [0, 1], glassDim: [0, 0.65],
  selbarAlpha: [SELBAR_ALPHA_MIN, 1],
  scrimBlur: [0, 40],
  radius: [0, 28], bgSat: [0, 200], bgBri: [40, 160], bgCont: [40, 200],
};

function normalizeLook(raw) {
  const out = { ...LOOK_DEF };
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(LOOK_DEF)) {
      if (raw[k] === undefined || raw[k] === null) continue;
      out[k] = raw[k];
    }
  }
  out.bg = safeHex(out.bg, LOOK_DEF.bg);
  out.accent = safeHex(out.accent, LOOK_DEF.accent);
  out.glassTint = safeHex(out.glassTint, LOOK_DEF.glassTint);
  out.autoAccent = !!out.autoAccent;
  out.darkMode = !!out.darkMode;
  out.tone = (out.tone === 'auto' || out.tone === 'light' || out.tone === 'dark')
    ? out.tone : LOOK_DEF.tone;
  // 旧数据没有悬浮栏浓度：默认跟随当前预设玻璃浓度，并落到可读性下限。
  if (raw && (raw.selbarAlpha === undefined || raw.selbarAlpha === null)) {
    out.selbarAlpha = Math.max(SELBAR_ALPHA_MIN, numOr(out.cardAlpha, LOOK_DEF.cardAlpha));
  }
  for (const k of Object.keys(RANGES)) {
    const [a, b] = RANGES[k];
    out[k] = clamp(numOr(out[k], LOOK_DEF[k]), a, b);
  }
  return out;
}

/** 出厂外观（新装 / 配置里没有 look 时）：深海蓝。
 *  与 LOOK_DEF（normalizeLook 缺省兜底）分开定义：
 *  凡「没有用户外观」的入口（启动遮罩、首次加载、配置同步）都必须落到这一份，
 *  不能再各自拼一个默认，否则同一台机器会先暗后亮、或者被旧 localStorage 带跑。 */
const FACTORY_LOOK = normalizeLook({ ...GLASS_PRESETS[0].look, lv: LOOK_DEF.lv });

function suggestAccent(bg) {
  const [r1, g1, b1] = hexToRgb(bg);
  let best = PRESETS[0], d0 = Infinity;
  for (const p of PRESETS) {
    const [r2, g2, b2] = hexToRgb(p.bg);
    const d = (r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2;
    if (d < d0) { d0 = d; best = p; }
  }
  return best.accent;
}

if (typeof window !== 'undefined') {
  window.MHLOOK_CORE = {
    PRESETS, LOOK_DEF, FACTORY_LOOK, GLASS_PRESETS, RANGES, SELBAR_ALPHA_MIN,
    hexToRgb, lum, numOr, clamp, shade, safeHex, normalizeLook, suggestAccent, selbarAlphaEff,
  };
}
