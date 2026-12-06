// Small dependency-free chart kit: horizontal bars, columns (grouped / 100% stacked),
// diverging bars, heatmap, tooltips and table views.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const SERIES = Array.from({ length: 8 }, (_, i) => `var(--series-${i + 1})`);
const SVGNS = 'http://www.w3.org/2000/svg';

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
function s(tag, attrs = {}) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  return el;
}

/* ---------------- Tooltip ---------------- */
let tipEl, tipOwner = null;
function tipNode() {
  if (!tipEl) { tipEl = h('div', { class: 'tooltip', role: 'tooltip', hidden: true }); document.body.append(tipEl); }
  return tipEl;
}
function placeTip(x, y) {
  const t = tipNode();
  const r = t.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  if (left < 8) left = 8;
  if (top + r.height > innerHeight - 8) top = y - r.height - 14;
  if (top < 8) top = 8;
  t.style.left = `${left}px`; t.style.top = `${top}px`;
}
export function showTip(html, x, y, owner) { const t = tipNode(); t.innerHTML = html; t.hidden = false; tipOwner = owner; placeTip(x, y); }
export function hideTip(owner) { if (!owner || owner === tipOwner) { tipNode().hidden = true; tipOwner = null; } }
document.addEventListener('pointerdown', (e) => { if (tipOwner && !tipOwner.contains?.(e.target)) hideTip(); }, true);
addEventListener('scroll', () => hideTip(), { passive: true });

export function bindTip(el, htmlFn, { focusable = true } = {}) {
  if (focusable && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
  el.addEventListener('pointermove', (e) => showTip(htmlFn(), e.clientX, e.clientY, el));
  el.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') hideTip(el); });
  el.addEventListener('focus', () => { const r = el.getBoundingClientRect(); showTip(htmlFn(), r.left + r.width / 2, r.top, el); });
  el.addEventListener('blur', () => hideTip(el));
}
export const tipHTML = (title, rows = []) =>
  `<div class="t-title">${esc(title)}</div>` +
  rows.map(([k, v, color]) => `<div class="t-row"><span>${color ? `<i class="t-key" style="background:${color}"></i>` : ''}${esc(k)}</span><b>${esc(v)}</b></div>`).join('');

/* ---------------- Resize-aware rendering ---------------- */
const observers = new WeakMap();
function onResize(el, draw) {
  observers.get(el)?.disconnect();
  let w = -1;
  // Draws once the element has a real width (after it is attached), then on every resize.
  const ro = new ResizeObserver(() => { const nw = el.clientWidth; if (nw >= 120 && Math.abs(nw - w) > 1) { w = nw; draw(nw); } });
  ro.observe(el);
  observers.set(el, ro);
}

/* ---------------- Card with chart/table toggle ---------------- */
export function card({ title, sub, tools, chart, table, className }) {
  const body = h('div', { class: 'card-body' });
  const tableBox = h('div', { class: 'table-wrap', hidden: true });
  let showingTable = false;
  const toggle = table && h('button', { class: 'link-btn', type: 'button', 'aria-pressed': 'false' }, 'Table');
  if (toggle) toggle.addEventListener('click', () => {
    showingTable = !showingTable;
    toggle.setAttribute('aria-pressed', String(showingTable));
    toggle.textContent = showingTable ? 'Chart' : 'Table';
    body.hidden = showingTable; tableBox.hidden = !showingTable;
    if (showingTable && !tableBox.firstChild) tableBox.append(dataTable(table()));
  });
  const el = h('section', { class: `card ${className || ''}` },
    h('div', { class: 'card-head' },
      h('div', {}, h('h2', {}, title), sub ? h('div', { class: 'sub' }, sub) : null),
      h('div', { class: 'card-tools' }, tools || null, toggle || null)),
    body, tableBox);
  if (chart) chart(body);
  return el;
}

export function dataTable({ columns, rows }) {
  return h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.num ? 'n' : '' }, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((v, i) => h('td', { class: columns[i].num ? 'n' : '' }, v))))));
}

export function segmented(options, value, onChange, label) {
  const wrap = h('div', { class: 'seg', role: 'group', 'aria-label': label });
  for (const [v, text] of options) {
    wrap.append(h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => onChange(v) }, text));
  }
  return wrap;
}

export function legend(items) {
  return h('div', { class: 'legend' }, items.map(([name, color]) => h('span', {}, h('i', { style: { background: color } }), name)));
}

/* ---------------- Horizontal bar list ----------------
  items: [{ label, sub, value, display, tip: html, tag: {text, cls}, onClick }] */
export function barList(el, items, { color = SERIES[0], valueRoom = '4.8rem' } = {}) {
  el.textContent = '';
  if (!items.length) { el.append(h('p', { class: 'muted' }, 'Nothing in this range.')); return; }
  const max = Math.max(...items.map((i) => i.value)) || 1;
  const list = h('ol', { class: 'bars' });
  items.forEach((it, i) => {
    const pct = Math.max(0, it.value / max);
    const row = h('li', { class: `bar-row ${it.onClick ? 'clickable' : ''}` },
      h('span', { class: 'bar-rank' }, it.rank ?? i + 1),
      h('div', {},
        h('div', { class: 'bar-label' },
          h('span', { class: 'name' }, it.label),
          it.sub ? h('span', { class: 'sub' }, it.sub) : null,
          it.tag ? h('span', { class: `tag ${it.tag.cls || ''}` }, it.tag.text) : null),
        h('div', { class: 'bar-track' },
          h('div', { class: 'bar', style: { width: `calc((100% - ${valueRoom}) * ${pct.toFixed(4)})`, background: it.color || color } }),
          h('span', { class: 'bar-val' }, it.display))));
    if (it.tip) bindTip(row, () => it.tip);
    else row.setAttribute('tabindex', '0');
    if (it.onClick) {
      row.addEventListener('click', it.onClick);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); it.onClick(); } });
      row.setAttribute('role', 'button');
    }
    list.append(row);
  });
  el.append(list);
}

/* ---------------- Diverging bars ---------------- */
export function divergingBars(el, items) {
  el.textContent = '';
  if (!items.length) { el.append(h('p', { class: 'muted' }, 'Nothing to compare.')); return; }
  const max = Math.max(...items.map((i) => Math.abs(i.value))) || 1;
  const list = h('ul', { class: 'dbars' });
  for (const it of items) {
    const pct = (Math.abs(it.value) / max) * 38; // % of track width; leaves room for labels
    const pos = it.value >= 0;
    const bar = h('div', { class: `dbar ${pos ? 'pos' : 'neg'}`, style: { width: `${pct}%` } });
    const val = h('span', { class: 'dbar-val', style: pos ? { left: `calc(50% + ${pct}% + 6px)` } : { right: `calc(50% + ${pct}% + 6px)` } }, it.display);
    const row = h('li', { class: 'dbar-row' }, h('span', { class: 'name', title: it.label }, it.label), h('div', { class: 'dbar-track' }, bar, val));
    if (it.tip) bindTip(row, () => it.tip);
    list.append(row);
  }
  el.append(list);
}

/* ---------------- Column chart (1+ series grouped, or 100% stacked) ----------------
  buckets: [{ label (x label or ''), values: [..], tip: html }]
  series:  [{ name, color }] */
function niceStep(max, ticks = 4) {
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}
function colPath(x, y, w, hgt, rTop) {
  const r = Math.min(rTop, w / 2, hgt);
  if (hgt <= 0) return '';
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

export function columnChart(el, { buckets, series, stacked = false, height = 220, yFormat = (v) => v, onClick }) {
  el.classList.add('chart');
  onResize(el, (W) => {
    el.textContent = '';
    const narrow = W < 480;
    const m = { t: 10, r: 4, b: 22, l: stacked ? 36 : 40 };
    const H = height;
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    let max = stacked ? 1 : Math.max(0, ...buckets.flatMap((b) => b.values));
    const step = stacked ? 0.25 : niceStep(max || 1);
    max = stacked ? 1 : Math.ceil((max || 1) / step) * step;
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': el.dataset.label || 'Chart' });
    // grid + ticks
    for (let v = 0; v <= max + 1e-9; v += step) {
      const y = m.t + ih - (v / max) * ih;
      if (v > 0) svg.append(s('line', { class: 'gridline', x1: m.l, x2: W - m.r, y1: y, y2: y }));
      const t = s('text', { class: 'tick', x: m.l - 6, y: y + 4, 'text-anchor': 'end' });
      t.textContent = stacked ? `${Math.round(v * 100)}%` : yFormat(v);
      svg.append(t);
    }
    const n = buckets.length;
    const band = iw / Math.max(n, 1);
    const k = stacked ? 1 : series.length;
    const gap = 2;
    const groupW = Math.min(band * (n > 40 ? 0.86 : 0.72), k * 24 + (k - 1) * gap);
    const colW = Math.max(1, (groupW - (k - 1) * gap) / k);
    const marks = s('g');
    const hits = s('g');
    // x labels: only those provided, thinned so they never collide
    const minLabelGap = narrow ? 34 : 44;
    let lastX = -Infinity;
    buckets.forEach((b, i) => {
      const bx = m.l + i * band;
      const gx = bx + (band - groupW) / 2;
      if (stacked) {
        const total = b.values.reduce((a, c) => a + c, 0) || 1;
        let y = m.t + ih;
        const segs = b.values.map((v, si) => ({ v, si })).filter((d) => d.v > 0);
        segs.forEach(({ v, si }, j) => {
          const hh = (v / total) * ih;
          const top = j === segs.length - 1;
          const drawH = Math.max(0, hh - (top ? 0 : gap));
          const yTop = y - hh + (top ? 0 : gap);
          marks.append(s('path', { d: top ? colPath(gx, y - hh, colW, hh, 4) : `M${gx},${yTop}h${colW}v${drawH}h${-colW}Z`, fill: series[si].color }));
          y -= hh;
        });
      } else {
        b.values.forEach((v, si) => {
          const hh = (v / max) * ih;
          if (hh <= 0) return;
          marks.append(s('path', { d: colPath(gx + si * (colW + gap), m.t + ih - hh, colW, hh, 4), fill: series[si].color }));
        });
      }
      const hit = s('rect', { class: 'hit', x: bx, y: m.t, width: band, height: ih, tabindex: '0', role: 'img', 'aria-label': b.aria || b.label || '' });
      if (b.tip) bindTip(hit, () => b.tip, { focusable: false });
      if (onClick) { hit.style.cursor = 'pointer'; hit.addEventListener('click', () => onClick(b, i)); }
      hits.append(hit);
      if (b.label) {
        const cx = bx + band / 2;
        if (cx - lastX >= minLabelGap) {
          const t = s('text', { class: 'tick', x: cx, y: H - 6, 'text-anchor': 'middle' });
          t.textContent = b.label;
          svg.append(t);
          lastX = cx;
        }
      }
    });
    svg.append(hits, marks);
    marks.style.pointerEvents = 'none';
    svg.append(s('line', { class: 'baseline', x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih }));
    el.append(svg);
  });
}

/* ---------------- Weekday × hour heatmap ---------------- */
export function heatmap(el, grid, { fmt, dayNames }) {
  el.textContent = '';
  const flat = grid.flatMap((r) => [...r]);
  const nonzero = flat.filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p) => nonzero[Math.min(nonzero.length - 1, Math.floor(p * nonzero.length))] ?? 0;
  const cuts = [1, 2, 3, 4, 5, 6].map((i) => q(i / 7));
  const level = (v) => (v <= 0 ? 0 : 1 + cuts.filter((c) => v > c).length);
  const wrap = h('div', { class: 'heat', role: 'grid', 'aria-label': 'Listening by weekday and hour' });
  wrap.append(h('span'));
  for (let hr = 0; hr < 24; hr++) wrap.append(h('span', { class: 'collab' }, hr % 6 === 0 ? String(hr).padStart(2, '0') : ''));
  grid.forEach((row, d) => {
    wrap.append(h('span', { class: 'rowlab' }, dayNames[d]));
    row.forEach((v, hr) => {
      const cell = h('span', { class: 'cell', style: { background: `var(--seq-${level(v)})` }, 'aria-label': `${dayNames[d]} ${hr}:00 — ${fmt(v)}` });
      bindTip(cell, () => tipHTML(`${dayNames[d]}, ${String(hr).padStart(2, '0')}:00–${String((hr + 1) % 24).padStart(2, '0')}:00`, [['Listening', fmt(v)]]));
      wrap.append(cell);
    });
  });
  const scale = h('div', { class: 'heat-scale' }, 'Less', ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => h('i', { style: { background: `var(--seq-${i})` } })), 'More');
  el.append(wrap, scale);
}
