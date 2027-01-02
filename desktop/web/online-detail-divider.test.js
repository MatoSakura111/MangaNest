'use strict';
/* 在线源搜索页（.anosrcp.osslim）简介区与选集区唯一分隔线。
 * 历史双线根因：.osmain 的 border-bottom 与 .osepssec .shelfcap 的 border-top 叠加。
 * 本测试按 style.css @import 顺序、选择器优先级与媒体查询解析真实层叠，
 * 验证桌面 / 停靠分屏(.pd-split) / 窄窗(<=760px) 都只有一条线且上下间距均衡；
 * .ostags 自己的 border-top 是标签区分隔，保持不动。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = __dirname;

function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitValues(v) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of v.trim()) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (cur) { out.push(cur); cur = ''; }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function splitCommas(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseDecls(body) {
  const out = [];
  let depth = 0;
  let cur = '';
  const push = (chunk) => {
    const i = chunk.indexOf(':');
    if (i < 0) return;
    const prop = chunk.slice(0, i).trim().toLowerCase();
    const value = chunk.slice(i + 1).trim().toLowerCase().replace(/\s+/g, ' ');
    if (!prop || !value) return;
    if (prop === 'border') {
      for (const side of ['border-top', 'border-right', 'border-bottom', 'border-left']) out.push([side, value]);
    } else if (prop === 'padding' || prop === 'margin') {
      const a = splitValues(value);
      const [t, r = t, b = t, l = r] = a;
      out.push([prop + '-top', t], [prop + '-right', r], [prop + '-bottom', b], [prop + '-left', l]);
    } else {
      out.push([prop, value]);
    }
  };
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ';' && depth === 0) { push(cur); cur = ''; } else cur += ch;
  }
  push(cur);
  return out;
}

function parseCss(text) {
  const src = stripComments(text).replace(/@import[^;]*;/gi, '');
  const rules = [];
  const walk = (chunk, media) => {
    let idx = 0;
    for (;;) {
      const open = chunk.indexOf('{', idx);
      if (open < 0) return;
      const prelude = chunk.slice(idx, open).trim().replace(/\s+/g, ' ');
      let depth = 1;
      let j = open + 1;
      for (; j < chunk.length && depth > 0; j++) {
        if (chunk[j] === '{') depth++;
        else if (chunk[j] === '}') depth--;
      }
      const body = chunk.slice(open + 1, j - 1);
      if (prelude.startsWith('@')) {
        const kw = (prelude.slice(1).match(/^[\w-]+/) || [''])[0].toLowerCase();
        if (kw === 'media') walk(body, media.concat([prelude.replace(/^@media\s*/i, '')]));
        else if (kw === 'supports' || kw === 'layer') walk(body, media);
      } else if (prelude) {
        rules.push({ sels: splitCommas(prelude), decls: parseDecls(body), media });
      }
      idx = j;
    }
  };
  walk(src, []);
  return rules;
}

/* style.css 的 @import 顺序 = 真实层叠顺序 */
const RULES = (() => {
  const entry = stripComments(fs.readFileSync(path.join(WEB, 'style.css'), 'utf8'));
  const files = [...entry.matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.length > 10, 'style.css @import 列表缺失');
  const all = [];
  let order = 0;
  for (const rel of files) {
    for (const r of parseCss(fs.readFileSync(path.join(WEB, rel), 'utf8'))) {
      all.push({ ...r, order: order++ });
    }
  }
  return all;
})();

function mediaActive(media, width) {
  for (const q of media) {
    for (const cond of q.split(/\band\b/i)) {
      let m = /max-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(cond);
      if (m && width > Number(m[1])) return false;
      m = /min-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(cond);
      if (m && width < Number(m[1])) return false;
    }
  }
  return true;
}

function splitSelector(sel) {
  return sel.trim().replace(/\s*>\s*/g, ' > ').replace(/\s+/g, ' ').split(' ');
}

function specOf(sel) {
  let spec = 0;
  for (const part of splitSelector(sel)) {
    if (part === '>') continue;
    const bare = part.replace(/:(?:not|has|is|where)\([^)]*\)/g, '');
    spec += 100 * (bare.match(/#[\w-]+/g) || []).length;
    spec += 10 * (bare.match(/\.[\w-]+/g) || []).length;
    spec += 10 * (bare.match(/\[[^\]]*\]/g) || []).length;
    if (/^[a-zA-Z][\w-]*/.test(bare)) spec += 1;
  }
  return spec;
}

function matchCompound(el, compound) {
  if (!el) return false;
  for (const m of compound.matchAll(/:not\(([^)]*)\)/g)) {
    if (matchCompound(el, m[1])) return false;
  }
  let bare = compound.replace(/:(?:not|has|is|where)\([^)]*\)/g, '');
  if (/:/.test(bare)) return false; /* 状态伪类不命中静态元素 */
  for (const m of bare.matchAll(/\[([^\]]+)\]/g)) {
    const attr = m[1].replace(/[~|^$*]?=.*/, '').trim().toLowerCase();
    if (!(el.attrs || []).includes(attr)) return false;
  }
  bare = bare.replace(/\[[^\]]*\]/g, '');
  const tag = /^([a-zA-Z][\w-]*)/.exec(bare);
  if (tag && tag[1].toLowerCase() !== el.tag) return false;
  for (const m of bare.matchAll(/#([\w-]+)/g)) if (el.id !== m[1]) return false;
  for (const m of bare.matchAll(/\.([\w-]+)/g)) {
    if (!el.classes.includes(m[1])) return false;
  }
  return true;
}

function matchSelector(sel, chain, idx) {
  const parts = splitSelector(sel);
  if (!matchCompound(chain[idx], parts[parts.length - 1])) return false;
  let i = idx - 1;
  for (let p = parts.length - 2; p >= 0; p--) {
    if (parts[p] === '>') {
      if (i < 0 || !matchCompound(chain[i], parts[p - 1])) return false;
      i--;
      p--;
      continue;
    }
    let hit = false;
    for (; i >= 0; i--) {
      if (matchCompound(chain[i], parts[p])) { hit = true; i--; break; }
    }
    if (!hit) return false;
  }
  return true;
}

/** 按真实层叠（优先级 > 规则顺序 > 块内声明顺序）返胜出属性表。 */
function winnerMap(chain, idx, width) {
  const winners = new Map();
  for (const r of RULES) {
    if (!mediaActive(r.media, width)) continue;
    let spec = -1;
    for (const sel of r.sels) {
      if (matchSelector(sel, chain, idx)) spec = Math.max(spec, specOf(sel));
    }
    if (spec < 0) continue;
    r.decls.forEach(([prop, value], di) => {
      const prev = winners.get(prop);
      if (!prev || spec > prev.spec || (spec === prev.spec && (r.order > prev.order || (r.order === prev.order && di >= prev.di)))) {
        winners.set(prop, { spec, order: r.order, di, value });
      }
    });
  }
  const out = new Map();
  for (const [prop, w] of winners) out.set(prop, w.value);
  return out;
}

function px(map, prop) {
  const v = (map.get(prop) || '').trim();
  if (/^-?0(?:px)?$/.test(v)) return 0;
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(v);
  return m ? Number(m[1]) : NaN;
}

function hasBorder(map, side) {
  const v = (map.get('border-' + side) || '').trim();
  if (!v) return false;
  const tokens = splitValues(v);
  if (tokens.some((t) => t === 'none' || t === 'hidden')) return false;
  const styles = ['solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset'];
  let width = null;
  for (const t of tokens) {
    if (/^-?0(?:px)?$/.test(t)) width = 0;
    else if (/^\d+(?:\.\d+)?px$/.test(t)) width = Number(t.replace('px', ''));
  }
  return width !== null && width > 0 && tokens.some((t) => styles.includes(t));
}

function el(tag, classes) {
  return { tag, classes: classes ? classes.split(/\s+/).filter(Boolean) : [] };
}

function chainFor(pdSplit) {
  const modal = el('div', 'modal anifinder' + (pdSplit ? ' pd-split' : ''));
  const head = [
    el('body', ''), modal, el('div', 'mbody'), el('div', 'anosrchost'),
    el('div', 'anosrcp osslim'), el('div', 'osbody'),
  ];
  const right = head.concat([el('div', 'osright')]);
  return {
    osmain: right.concat([el('section', 'ossec osmain')]),
    epps: right.concat([el('section', 'ossec osepssec')]),
    shelfcap: right.concat([el('section', 'ossec osepssec'), el('div', 'shelfcap')]),
    ostags: head.concat([el('section', 'ossec oshead'), el('div', 'osinfo'), el('div', 'ostags')]),
  };
}

const BASE = chainFor(false);
const SPLIT = chainFor(true);

function stateOf(chains, width) {
  const osmain = winnerMap(chains.osmain, chains.osmain.length - 1, width);
  const epps = winnerMap(chains.epps, chains.epps.length - 1, width);
  const shelf = winnerMap(chains.shelfcap, chains.shelfcap.length - 1, width);
  const lines = [hasBorder(osmain, 'bottom'), hasBorder(shelf, 'top'), hasBorder(epps, 'top')];
  return {
    osmain, epps, shelf,
    lines,
    lineCount: lines.filter(Boolean).length,
    gapAbove: px(osmain, 'padding-bottom') + px(epps, 'margin-top') + px(shelf, 'margin-top'),
    gapBelow: px(shelf, 'padding-top'),
  };
}

function assertSingleBalancedLine(st, label) {
  assert.equal(st.lineCount, 1, `${label} 简介区与选集区之间必须恰好一条横线，实际 ${st.lineCount} 条`);
  assert.equal(st.lines[0], false, `${label} .osmain 不得再画 border-bottom（避免与 .shelfcap 双线）`);
  assert.equal(st.lines[1], true, `${label} 应保留 .osepssec .shelfcap 的 border-top 作为唯一分隔线`);
  assert.equal(st.lines[2], false, `${label} .osepssec 自身不得再画 border-top`);
  assert.ok(Number.isFinite(st.gapAbove) && st.gapAbove >= 8 && st.gapAbove <= 16,
    `${label} 简介文字到分隔线上方间距应均衡（8~16px），实际 ${st.gapAbove}px`);
  assert.ok(Number.isFinite(st.gapBelow) && st.gapBelow >= 8 && st.gapBelow <= 16,
    `${label} 分隔线到「选集」表头间距应均衡（8~16px），实际 ${st.gapBelow}px`);
}

test('桌面两栏：简介下方只保留一条分隔线（.osmain 不再画 border-bottom）', () => {
  assertSingleBalancedLine(stateOf(BASE, 1280), '桌面 .anosrcp.osslim');
});

test('停靠分屏（.modal.anifinder.pd-split）：覆写后仍只有一条线且间距不贴死', () => {
  assertSingleBalancedLine(stateOf(SPLIT, 1280), 'pd-split .anosrcp.osslim');
});

test('窄窗（<=760px）：媒体查询下不会重新出现双线', () => {
  assertSingleBalancedLine(stateOf(BASE, 760), '窄窗 .anosrcp.osslim');
  assertSingleBalancedLine(stateOf(SPLIT, 760), '窄窗 pd-split .anosrcp.osslim');
});

test('标签区 .ostags 自己的 border-top 保持不动（不是双线来源）', () => {
  for (const [chains, width, label] of [[BASE, 1280, '桌面'], [SPLIT, 1280, 'pd-split']]) {
    const tags = winnerMap(chains.ostags, chains.ostags.length - 1, width);
    assert.equal(hasBorder(tags, 'top'), true, `${label} .ostags 应保留自身 border-top`);
    assert.equal(tags.get('border-top'), '1px solid var(--hair)', `${label} .ostags border-top 值不变`);
  }
});
