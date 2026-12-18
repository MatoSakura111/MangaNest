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
  bg: '#0d1524', accent: '#4fc3f7', autoAccent: true, darkMode: true,
  tone: 'dark',
  maskRatio: 0.54, cardAlpha: 0.14,
  scrimBlur: 0,
  bgZoom: 100, bgPosX: 50, bgPosY: 50,
  radius: 16,
  bgSat: 100, bgBri: 100, bgCont: 100,
  glassTint: '#13233c',
  wash: '#1b3a6b', washA: 0.18,
  lv: 8,
};

const GLASS_PRESETS = [
  { name: '暗夜釉色', desc: '深蓝釉 · 浅字 · 出厂默认',
    look: { tone: 'dark', darkMode: true, bg: '#0d1524', glassTint: '#13233c',
            cardAlpha: 0.14, maskRatio: 0.54, radius: 16, accent: '#4fc3f7',
            bgSat: 100, bgBri: 100, bgCont: 100,
            wash: '#1b3a6b', washA: 0.18 } },
  { name: '黑客绿', desc: '终端绿 · 浅字',
    look: { tone: 'dark', darkMode: true, bg: '#08160f', glassTint: '#0f2a20',
            cardAlpha: 0.12, maskRatio: 0.60, radius: 10, accent: '#00e07a',
            bgSat: 118, bgBri: 96, bgCont: 116,
            wash: '#06402a', washA: 0.22 } },
  { name: '深海青', desc: '青底 · 浅字',
    look: { tone: 'dark', darkMode: true, bg: '#061a21', glassTint: '#0c2730',
            cardAlpha: 0.13, maskRatio: 0.52, radius: 14, accent: '#3ee0d0',
            bgSat: 104, bgBri: 98, bgCont: 104,
            wash: '#04414f', washA: 0.20 } },
  { name: '纯透明', desc: '零遮罩 · 浅字 · 通透',
    look: { tone: 'dark', darkMode: true, bg: '#0b0e14', glassTint: '#11161f',
            cardAlpha: 0.40, maskRatio: 0.20, radius: 16, accent: '#4fc3f7',
            bgSat: 100, bgBri: 100, bgCont: 100,
            wash: '#000000', washA: 0 } },
  { name: '白玉', desc: '厚白玻璃 · 深字',
    look: { tone: 'light', darkMode: false, bg: '#eef2f8', glassTint: '#fbfcff',
            cardAlpha: 0.05, maskRatio: 0.16, radius: 18, accent: '#1f6feb',
            bgSat: 90, bgBri: 106, bgCont: 96,
            wash: '#ffffff', washA: 0.16 } },
  { name: '霜蓝', desc: '冷蓝 · 薄玻璃 · 深字',
    look: { tone: 'light', darkMode: false, bg: '#dfe8f7', glassTint: '#e9f1ff',
            cardAlpha: 0.05, maskRatio: 0.16, radius: 14, accent: '#0a5bd3',
            bgSat: 112, bgBri: 102, bgCont: 104,
            wash: '#bcd8ff', washA: 0.18 } },
  { name: '暖砂', desc: '暖调 · 柔玻璃 · 深字',
    look: { tone: 'light', darkMode: false, bg: '#f5eee2', glassTint: '#fdf6ea',
            cardAlpha: 0.05, maskRatio: 0.16, radius: 20, accent: '#b26a00',
            bgSat: 86, bgBri: 104, bgCont: 96,
            wash: '#f3cf94', washA: 0.20 } },
  { name: '青瓷', desc: '青灰纸感 · 深字 · 硬边',
    look: { tone: 'light', darkMode: false, bg: '#e6efe9', glassTint: '#f3faf5',
            cardAlpha: 0.05, maskRatio: 0.16, radius: 12, accent: '#2f7d5a',
            bgSat: 78, bgBri: 98, bgCont: 108,
            wash: '#cfe8d8', washA: 0.22 } },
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

const RANGES = {
  bgZoom: [0, 200], bgPosX: [0, 100], bgPosY: [0, 100],
  maskRatio: [0, 1], cardAlpha: [0, 1],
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
  for (const k of Object.keys(RANGES)) {
    const [a, b] = RANGES[k];
    out[k] = clamp(numOr(out[k], LOOK_DEF[k]), a, b);
  }
  return out;
}

/** 出厂外观（新装 / 配置里没有 look 时）：白玉。
 *  与 LOOK_DEF（暗夜釉色，只是 normalizeLook 缺省兜底）不是一回事：
 *  凡「没有用户外观」的入口（启动遮罩、首次加载、配置同步）都必须落到这一份，
 *  不能再各自拼一个默认，否则同一台机器会先暗后亮、或者被旧 localStorage 带跑。 */
const FACTORY_LOOK = (() => {
  const jade = GLASS_PRESETS.filter(p => p.name === '白玉')[0];
  return normalizeLook({ ...LOOK_DEF, ...((jade && jade.look) || {}), lv: LOOK_DEF.lv });
})();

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
    PRESETS, LOOK_DEF, FACTORY_LOOK, GLASS_PRESETS, RANGES,
    hexToRgb, lum, numOr, clamp, shade, safeHex, normalizeLook, suggestAccent,
  };
}
