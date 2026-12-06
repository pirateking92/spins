import {
  kvGet, kvSet, kvDel, importFiles, aggregate, topN, monthSeries, discoveries, artistDetail, genreTotals, genreTrend,
  yearsIn, bounds, rangeToSpan, fmtDuration, fmtInt, fmtDate, fmtMonth, MONTHS, HOUR, MIN_PLAY_MS,
} from './data.js';
import { h, esc, card, barList, columnChart, divergingBars, heatmap, segmented, legend, tipHTML, SERIES } from './charts.js';
import * as spotify from './spotify.js';

/* ---------------- State ---------------- */
const state = {
  lib: null,
  genres: {},           // artist name -> { id, g: [], img }
  range: 'all',
  top: { type: 'artists', metric: 'ms', n: 25 },
  cmp: { a: null, b: null, kind: 'artists' },
  genreJob: null,       // { done, total, abort }
};
const VIEWS = ['overview', 'top', 'compare', 'genres', 'data'];
const DAY_NAMES = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: 'short' }));
const $view = document.getElementById('view');
const $filter = document.getElementById('filterbar');
const $range = document.getElementById('range');
const $rangeNote = document.getElementById('range-note');

const pct = (x) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
const hoursAxis = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}K` : `${+v.toFixed(1)}`);

function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), ms);
}
const currentView = () => { const v = location.hash.slice(1); return VIEWS.includes(v) ? v : 'overview'; };

/* ---------------- Boot ---------------- */
async function boot() {
  const redirect = await spotify.handleRedirect();
  try {
    state.lib = (await kvGet('lib')) || null;
    state.genres = (await kvGet('genres')) || {};
    const prefs = (await kvGet('prefs')) || {};
    if (prefs.range) state.range = prefs.range;
    Object.assign(state.top, prefs.top || {});
  } catch (e) { console.error(e); toast('Could not open local storage in this browser.'); }
  if (redirect) {
    toast(redirect.ok ? 'Connected to Spotify.' : redirect.error);
    if (redirect.ok && currentView() === 'genres' && state.lib?.source === 'export') setTimeout(() => startGenreLookup(), 300);
  }
  addEventListener('hashchange', render);
  $range.addEventListener('change', () => { state.range = $range.value; savePrefs(); render(); });
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
const savePrefs = () => kvSet('prefs', { range: state.range, top: state.top }).catch(() => {});

/* ---------------- Render shell ---------------- */
function render() {
  const view = currentView();
  document.querySelectorAll('.tabs a').forEach((a) => (a.dataset.view === view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  $view.textContent = '';
  const lib = state.lib;
  const usesRange = lib && ['overview', 'top', 'genres'].includes(view);
  $filter.hidden = !usesRange;
  if (usesRange) fillRange();
  if (!lib && view !== 'data') { $view.append(welcome()); return; }
  ({ overview: viewOverview, top: viewTop, compare: viewCompare, genres: viewGenres, data: viewData })[view]();
}

function fillRange() {
  const years = yearsIn(state.lib);
  const opts = [['all', 'All time'], ['last12', 'Last 12 months'], ...years.map((y) => [`y${y}`, String(y)])];
  if (!opts.some(([v]) => v === state.range)) state.range = 'all';
  $range.textContent = '';
  for (const [v, t] of opts) $range.append(h('option', { value: v, selected: v === state.range }, t));
  const [a, z] = rangeToSpan(state.lib, state.range);
  const [da, dz] = bounds(state.lib);
  $rangeNote.textContent = `${fmtDate(Math.max(a, da))} – ${fmtDate(Math.min(z - 1, dz))}${state.lib.source === 'sample' ? ' · sample data' : ''}`;
}

function welcome() {
  return h('div', { class: 'empty' },
    h('img', { src: 'icons/icon.svg', alt: '', width: 72, height: 72, style: { marginBottom: '12px' } }),
    h('h1', {}, 'Your listening, charted'),
    h('p', {}, 'Spins reads the listening history you download from Spotify and turns it into charts: top artists and tracks, year-by-year comparisons, genre trends and when you listen. Everything stays on this device.'),
    h('div', { class: 'actions' },
      h('a', { class: 'btn primary', href: '#data' }, 'Import my Spotify data'),
      h('button', { class: 'btn', type: 'button', onclick: loadSample }, 'Explore with sample data')));
}

/* ---------------- Shared builders ---------------- */
function tile(label, value, delta) {
  return h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), delta || null);
}
function deltaEl(a, b, fmt = (x) => x, { upIsGood = true, label } = {}) {
  if (!a && !b) return h('div', { class: 'delta' }, '—');
  if (!a) return h('div', { class: 'delta' }, `new ${label || ''}`.trim());
  const d = (b - a) / a;
  const up = d > 0.005, down = d < -0.005;
  const cls = up ? (upIsGood ? 'up' : 'down') : down ? (upIsGood ? 'down' : 'up') : '';
  return h('div', { class: `delta ${cls}` }, `${up ? '▲' : down ? '▼' : '='} ${Math.abs(d * 100).toFixed(0)}% vs ${fmt(a)}`);
}

function itemsFor(type, agg, metric, n) {
  const lib = state.lib;
  const val = (ms, plays) => (metric === 'ms' ? ms : plays);
  const disp = (ms, plays) => (metric === 'ms' ? fmtDuration(ms) : fmtInt(plays));
  if (type === 'artists') {
    const arr = metric === 'ms' ? agg.A.ms : agg.A.plays;
    return topN(arr, n).map((a) => ({
      id: a, label: lib.artists[a], value: val(agg.A.ms[a], agg.A.plays[a]), display: disp(agg.A.ms[a], agg.A.plays[a]),
      sub: state.genres[lib.artists[a]]?.g?.slice(0, 2).join(', ') || '',
      tip: tipHTML(lib.artists[a], [['Listening', fmtDuration(agg.A.ms[a])], ['Plays', fmtInt(agg.A.plays[a])], ['Skip rate', pct(agg.A.skips[a] / Math.max(1, agg.A.plays[a] + agg.A.skips[a]))], ['First play in range', fmtDate(agg.A.first[a])]]),
      onClick: () => openArtist(a),
      table: [lib.artists[a], fmtDuration(agg.A.ms[a]), fmtInt(agg.A.plays[a])],
    }));
  }
  if (type === 'tracks') {
    const arr = metric === 'ms' ? agg.T.ms : agg.T.plays;
    return topN(arr, n).map((t) => {
      const tr = lib.tracks[t];
      return {
        id: t, label: tr.n, sub: lib.artists[tr.a], value: val(agg.T.ms[t], agg.T.plays[t]), display: disp(agg.T.ms[t], agg.T.plays[t]),
        tip: tipHTML(tr.n, [['Artist', lib.artists[tr.a]], ['Album', lib.albums[tr.al] || '—'], ['Listening', fmtDuration(agg.T.ms[t])], ['Plays', fmtInt(agg.T.plays[t])], ['Skipped', fmtInt(agg.T.skips[t])], ['First play in range', fmtDate(agg.T.first[t])]]),
        onClick: () => openArtist(tr.a),
        table: [tr.n, lib.artists[tr.a], fmtDuration(agg.T.ms[t]), fmtInt(agg.T.plays[t])],
      };
    });
  }
  if (type === 'albums') {
    const arr = metric === 'ms' ? agg.Al.ms : agg.Al.plays;
    return topN(arr, n, (i) => lib.albums[i] !== '').map((al) => ({
      id: al, label: lib.albums[al], sub: lib.artists[lib.albumArtist[al]], value: val(agg.Al.ms[al], agg.Al.plays[al]), display: disp(agg.Al.ms[al], agg.Al.plays[al]),
      tip: tipHTML(lib.albums[al], [['Artist', lib.artists[lib.albumArtist[al]]], ['Listening', fmtDuration(agg.Al.ms[al])], ['Plays', fmtInt(agg.Al.plays[al])]]),
      onClick: () => openArtist(lib.albumArtist[al]),
      table: [lib.albums[al], lib.artists[lib.albumArtist[al]], fmtDuration(agg.Al.ms[al]), fmtInt(agg.Al.plays[al])],
    }));
  }
  // podcasts
  const arr = metric === 'ms' ? agg.S.ms : agg.S.plays;
  return topN(arr, n).map((sh) => ({
    id: sh, label: lib.shows[sh], value: val(agg.S.ms[sh], agg.S.plays[sh]), display: disp(agg.S.ms[sh], agg.S.plays[sh]),
    tip: tipHTML(lib.shows[sh], [['Listening', fmtDuration(agg.S.ms[sh])], ['Episodes played', fmtInt(agg.S.plays[sh])]]),
    table: [lib.shows[sh], fmtDuration(agg.S.ms[sh]), fmtInt(agg.S.plays[sh])],
  }));
}
const TABLE_COLS = {
  artists: [{ label: 'Artist' }, { label: 'Listening', num: true }, { label: 'Plays', num: true }],
  tracks: [{ label: 'Track' }, { label: 'Artist' }, { label: 'Listening', num: true }, { label: 'Plays', num: true }],
  albums: [{ label: 'Album' }, { label: 'Artist' }, { label: 'Listening', num: true }, { label: 'Plays', num: true }],
  podcasts: [{ label: 'Show' }, { label: 'Listening', num: true }, { label: 'Episodes', num: true }],
};
const tableFor = (type, items) => () => ({ columns: [{ label: '#', num: true }, ...TABLE_COLS[type]], rows: items.map((it, i) => [i + 1, ...it.table]) });

// Monthly listening card body (single series).
function monthlyChart(agg, { singleYear }) {
  const months = monthSeries(agg, state.lib);
  const buckets = months.map((m) => ({
    label: singleYear ? MONTHS[m.month] : m.month === 0 || months.length <= 14 ? (months.length <= 14 ? MONTHS[m.month] : String(m.year)) : '',
    values: [m.ms / HOUR],
    aria: `${fmtMonth(m.key)}: ${fmtDuration(m.ms)}`,
    tip: tipHTML(fmtMonth(m.key), [['Listening', fmtDuration(m.ms)], ['Per day', fmtDuration(m.ms / new Date(m.year, m.month + 1, 0).getDate())]]),
  }));
  // When spanning several years and the first month isn't January, label it too.
  if (!singleYear && months.length > 14 && buckets.length && !buckets[0].label) buckets[0].label = String(months[0].year);
  return {
    chart: (el) => { el.dataset.label = 'Hours of music per month'; columnChart(el, { buckets, series: [{ name: 'Hours', color: SERIES[0] }], yFormat: hoursAxis }); },
    table: () => ({ columns: [{ label: 'Month' }, { label: 'Hours', num: true }], rows: months.map((m) => [fmtMonth(m.key), (m.ms / HOUR).toFixed(1)]) }),
  };
}

/* ---------------- Overview ---------------- */
function viewOverview() {
  const lib = state.lib;
  const span = rangeToSpan(lib, state.range);
  const agg = aggregate(lib, span);
  const realDays = Math.max(1, Math.round((Math.min(span[1], bounds(lib)[1] + 1) - Math.max(span[0], bounds(lib)[0])) / 86_400_000));
  const disc = discoveries(lib, agg);
  const rangeLabel = $range.selectedOptions[0]?.textContent || '';

  $view.append(
    h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Overview'), h('p', {}, rangeLabel === 'All time' ? 'Everything in your history.' : rangeLabel))),
    h('div', { class: 'stack' },
      h('section', { class: 'card' },
        h('div', { class: 'hero' }, h('span', { class: 'value' }, fmtInt(agg.musicMs / HOUR)), h('span', { class: 'label' }, `hours of music · about ${fmtDuration(agg.musicMs / realDays)} a day`))),
      h('div', { class: 'tiles' },
        tile('Plays', fmtInt(agg.plays)),
        tile('Artists', fmtInt(agg.nArtists)),
        tile('Tracks', fmtInt(agg.nTracks)),
        tile('New artists', fmtInt(disc.length)),
        tile('Days listened', fmtInt(agg.days)),
        tile('Skip rate', agg.counted ? pct(agg.skips / agg.counted) : '—'),
        agg.podMs > 0 ? tile('Podcasts', fmtDuration(agg.podMs)) : null),
      card({ title: 'Music per month', sub: 'Hours listened', ...monthlyChart(agg, { singleYear: state.range.startsWith('y') }) }),
      h('div', { class: 'grid two' },
        topCard('artists', agg, 'Top artists'),
        topCard('tracks', agg, 'Top tracks')),
      card({
        title: 'When you listen', sub: 'Music by weekday and hour (your local time)',
        chart: (el) => heatmap(el, agg.heat, { fmt: fmtDuration, dayNames: DAY_NAMES }),
        table: () => ({ columns: [{ label: 'Day' }, ...Array.from({ length: 24 }, (_, i) => ({ label: String(i).padStart(2, '0'), num: true }))], rows: agg.heat.map((r, d) => [DAY_NAMES[d], ...[...r].map((v) => (v / HOUR).toFixed(1))]) }),
      })));
}
function topCard(type, agg, title) {
  const items = itemsFor(type, agg, 'ms', 8);
  return card({
    title, sub: 'By listening time',
    tools: h('a', { class: 'link-btn', href: '#top', onclick: () => { state.top.type = type; savePrefs(); } }, 'See all'),
    chart: (el) => barList(el, items),
    table: tableFor(type, items),
  });
}

/* ---------------- Top ---------------- */
function viewTop() {
  const lib = state.lib;
  const agg = aggregate(lib, rangeToSpan(lib, state.range));
  const T = state.top;
  const set = (k) => (v) => { T[k] = v; savePrefs(); render(); };
  const types = [['artists', 'Artists'], ['tracks', 'Tracks'], ['albums', 'Albums']];
  if (agg.podMs > 0) types.push(['podcasts', 'Podcasts']);
  if (!types.some(([v]) => v === T.type)) T.type = 'artists';
  const items = itemsFor(T.type, agg, T.metric, T.n);
  const title = types.find(([v]) => v === T.type)[1];
  $view.append(
    h('div', { class: 'view-head' },
      h('div', {}, h('h1', {}, `Top ${title.toLowerCase()}`), h('p', {}, T.metric === 'ms' ? 'Ranked by listening time' : `Ranked by plays (${MIN_PLAY_MS / 1000}s or more)`)),
      segmented(types, T.type, set('type'), 'What to rank')),
    card({
      title: `Top ${T.n} ${title.toLowerCase()}`,
      sub: T.type === 'artists' || T.type === 'tracks' || T.type === 'albums' ? 'Tap a row for the artist’s history' : '',
      tools: [segmented([['ms', 'Time'], ['plays', 'Plays']], T.metric, set('metric'), 'Measure'), segmented([[10, '10'], [25, '25'], [50, '50'], [100, '100']], T.n, set('n'), 'How many')],
      chart: (el) => barList(el, items),
      table: tableFor(T.type, items),
    }));
}

/* ---------------- Artist sheet ---------------- */
function openArtist(a) {
  const lib = state.lib;
  const name = lib.artists[a];
  const d = artistDetail(lib, a);
  const info = state.genres[name] || {};
  const close = () => { back.remove(); sheet.remove(); removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const back = h('div', { class: 'sheet-backdrop', onclick: close });
  const mk = [...d.months.keys()];
  const start = Math.min(...mk), end = Math.max(...mk);
  const buckets = [];
  for (let k = start; k <= end; k++) {
    const ms = d.months.get(k) || 0;
    buckets.push({ label: end - start <= 14 ? MONTHS[k % 12] : k % 12 === 0 || k === start ? String(Math.floor(k / 12)) : '', values: [ms / HOUR], tip: tipHTML(fmtMonth(k), [['Listening', fmtDuration(ms)]]), aria: `${fmtMonth(k)}: ${fmtDuration(ms)}` });
  }
  const topTracks = [...d.tracks.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10);
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': name },
    h('div', { class: 'sheet-head' },
      info.img ? h('img', { src: info.img, alt: '' }) : null,
      h('div', {}, h('h1', {}, name), h('div', { class: 'muted' }, info.g?.length ? info.g.join(' · ') : '')),
      h('button', { class: 'btn close', type: 'button', onclick: close, 'aria-label': 'Close' }, 'Close')),
    h('div', { class: 'stack' },
      h('div', { class: 'tiles' },
        tile('All-time listening', fmtDuration(d.ms)), tile('Plays', fmtInt(d.plays)),
        tile('First played', fmtDate(d.first)), tile('Last played', fmtDate(d.last))),
      card({ title: 'Listening over time', sub: 'Hours per month', chart: (el) => columnChart(el, { buckets, series: [{ name: 'Hours', color: SERIES[0] }], height: 180, yFormat: hoursAxis }) }),
      card({
        title: 'Most played tracks', sub: 'All time, by listening time',
        chart: (el) => barList(el, topTracks.map(([t, ms]) => ({ label: lib.tracks[t].n, sub: lib.albums[lib.tracks[t].al], value: ms, display: fmtDuration(ms) }))),
      })));
  document.body.append(back, sheet);
  addEventListener('keydown', onKey);
  sheet.querySelector('.close').focus();
}

/* ---------------- Compare years ---------------- */
function viewCompare() {
  const lib = state.lib;
  const years = yearsIn(lib);
  if (years.length < 2) {
    $view.append(h('div', { class: 'empty' }, h('h1', {}, 'Compare years'), h('p', {}, 'Your history covers only one calendar year so far. Once it spans two or more, you can compare them here.')));
    return;
  }
  const C = state.cmp;
  if (!years.includes(C.b)) C.b = years[0];
  if (!years.includes(C.a) || C.a === C.b) C.a = years.find((y) => y !== C.b);
  const spanA = rangeToSpan(lib, `y${C.a}`), spanB = rangeToSpan(lib, `y${C.b}`);
  const A = aggregate(lib, spanA), B = aggregate(lib, spanB);
  const discA = discoveries(lib, A).length, discB = discoveries(lib, B).length;
  const [, last] = bounds(lib);
  const [first] = bounds(lib);
  const partial = (y) => {
    if (y === years[0] && new Date(last).getMonth() < 11) return ` (to ${fmtDate(last)})`;
    if (y === years.at(-1) && new Date(first).getMonth() > 0) return ` (from ${fmtDate(first)})`;
    return '';
  };
  const yearSelect = (val, onChange, label) => h('label', { class: 'select' }, h('span', { class: 'visually-hidden' }, label),
    h('select', { onchange: (e) => { onChange(+e.target.value); render(); } }, years.map((y) => h('option', { value: y, selected: y === val }, String(y)))));

  const colA = SERIES[0], colB = SERIES[1];
  const monthBuckets = MONTHS.map((mName, m) => {
    const a = A.months.get(C.a * 12 + m) || 0, b = B.months.get(C.b * 12 + m) || 0;
    return { label: mName, values: [a / HOUR, b / HOUR], aria: `${mName}: ${C.a} ${fmtDuration(a)}, ${C.b} ${fmtDuration(b)}`, tip: tipHTML(mName, [[String(C.a), fmtDuration(a), colA], [String(C.b), fmtDuration(b), colB]]) };
  });

  // Side-by-side top lists with rank movement.
  const kind = C.kind;
  const field = kind === 'artists' ? 'A' : 'T';
  const rankOf = (agg) => { const r = new Map(); topN(agg[field].ms, 1e9).forEach((id, i) => r.set(id, i + 1)); return r; };
  const ranksA = rankOf(A);
  const listA = itemsFor(kind, A, 'ms', 10);
  const listB = itemsFor(kind, B, 'ms', 10).map((it, i) => {
    const prev = ranksA.get(it.id);
    const tag = !prev ? { text: 'new', cls: 'up' } : prev === i + 1 ? { text: '=' } : prev > i + 1 ? { text: `▲ ${prev - (i + 1)}`, cls: 'up' } : { text: `▼ ${i + 1 - prev}`, cls: 'down' };
    return { ...it, tag, color: colB };
  });

  // Biggest shifts (artists): change in hours.
  const shifts = [];
  for (let a = 0; a < lib.artists.length; a++) { const d = B.A.ms[a] - A.A.ms[a]; if (d) shifts.push([a, d]); }
  shifts.sort((x, y) => y[1] - x[1]);
  const risers = shifts.slice(0, 6).filter(([, d]) => d > 0);
  const fallers = shifts.slice(-6).filter(([, d]) => d < 0);
  const shiftItems = [...risers, ...fallers].map(([a, d]) => ({
    label: lib.artists[a], value: d / HOUR, display: `${d > 0 ? '+' : '−'}${fmtDuration(Math.abs(d))}`,
    tip: tipHTML(lib.artists[a], [[String(C.a), fmtDuration(A.A.ms[a])], [String(C.b), fmtDuration(B.A.ms[a])]]),
  }));

  $view.append(
    h('div', { class: 'view-head' },
      h('div', {}, h('h1', {}, 'Compare years'), h('p', {}, 'Each change is shown relative to the first year.')),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, yearSelect(C.a, (v) => (C.a = v), 'First year'), h('span', { class: 'muted' }, 'vs'), yearSelect(C.b, (v) => (C.b = v), 'Second year'))),
    h('div', { class: 'stack' },
      (partial(C.a) || partial(C.b)) ? h('p', { class: 'notice' }, `Partial year: ${[partial(C.a) && C.a + partial(C.a), partial(C.b) && C.b + partial(C.b)].filter(Boolean).join(', ')}. Totals cover only the months in your history.`) : null,
      h('div', { class: 'tiles' },
        tile(`Hours in ${C.b}`, fmtInt(B.musicMs / HOUR), deltaEl(A.musicMs / HOUR, B.musicMs / HOUR, (x) => `${fmtInt(x)} h`)),
        tile(`Plays in ${C.b}`, fmtInt(B.plays), deltaEl(A.plays, B.plays, fmtInt)),
        tile(`Artists in ${C.b}`, fmtInt(B.nArtists), deltaEl(A.nArtists, B.nArtists, fmtInt)),
        tile(`New artists in ${C.b}`, fmtInt(discB), deltaEl(discA, discB, fmtInt)),
        tile(`Skip rate in ${C.b}`, B.counted ? pct(B.skips / B.counted) : '—', deltaEl(A.counted ? A.skips / A.counted : 0, B.counted ? B.skips / B.counted : 0, pct, { upIsGood: false }))),
      card({
        title: 'Month by month', sub: 'Hours of music',
        chart: (el) => { el.before(legend([[String(C.a), colA], [String(C.b), colB]])); el.dataset.label = 'Monthly hours by year'; columnChart(el, { buckets: monthBuckets, series: [{ name: String(C.a), color: colA }, { name: String(C.b), color: colB }], yFormat: hoursAxis }); },
        table: () => ({ columns: [{ label: 'Month' }, { label: String(C.a), num: true }, { label: String(C.b), num: true }], rows: monthBuckets.map((b) => [b.label, b.values[0].toFixed(1), b.values[1].toFixed(1)]) }),
      }),
      h('div', { class: 'view-head', style: { margin: '8px 0 -4px' } }, h('h2', {}, `Top 10 ${kind}`), segmented([['artists', 'Artists'], ['tracks', 'Tracks']], kind, (v) => { C.kind = v; render(); }, 'Compare what')),
      h('div', { class: 'grid two' },
        card({ title: String(C.a), sub: 'By listening time', chart: (el) => barList(el, listA, { color: colA }), table: tableFor(kind, listA) }),
        card({ title: String(C.b), sub: `Arrows show the change in rank since ${C.a}`, chart: (el) => barList(el, listB, { color: colB }), table: tableFor(kind, listB) })),
      card({
        title: 'Biggest shifts', sub: `Artists you played more or less in ${C.b} than in ${C.a}`,
        chart: (el) => { el.before(legend([['Played more', 'var(--div-pos)'], ['Played less', 'var(--div-neg)']])); divergingBars(el, shiftItems); },
        table: () => ({ columns: [{ label: 'Artist' }, { label: String(C.a), num: true }, { label: String(C.b), num: true }, { label: 'Change', num: true }], rows: [...risers, ...fallers].map(([a, d]) => [lib.artists[a], fmtDuration(A.A.ms[a]), fmtDuration(B.A.ms[a]), `${d > 0 ? '+' : '−'}${fmtDuration(Math.abs(d))}`]) }),
      })));
}

/* ---------------- Genres ---------------- */
const GENRE_LOOKUP_LIMIT = 400;

function genreTodo() {
  const lib = state.lib;
  const all = aggregate(lib, [-Infinity, Infinity]);
  return topN(all.A.ms, GENRE_LOOKUP_LIMIT).map((a) => {
    // a representative track with a Spotify ID
    let trackId = '';
    for (let t = 0; t < lib.tracks.length && !trackId; t++) if (lib.tracks[t].a === a && lib.tracks[t].u) trackId = lib.tracks[t].u;
    return { name: lib.artists[a], trackId };
  });
}

async function startGenreLookup() {
  if (state.genreJob) return;
  const todo = genreTodo().filter((x) => !state.genres[x.name] || state.genres[x.name].err);
  todo.forEach((x) => { if (state.genres[x.name]?.err) delete state.genres[x.name]; });
  if (!todo.length) { toast('Genres are already up to date.'); return; }
  const ctrl = new AbortController();
  state.genreJob = { done: 0, total: todo.length, abort: () => ctrl.abort() };
  render();
  try {
    await spotify.resolveGenres(todo, state.genres, {
      signal: ctrl.signal,
      onProgress: (done, total) => {
        state.genreJob.done = done;
        const bar = document.getElementById('genre-progress'), txt = document.getElementById('genre-progress-text');
        if (bar) bar.style.width = `${(done / total) * 100}%`;
        if (txt) txt.textContent = `Looked up ${done} of ${total} artists…`;
      },
      onSave: () => kvSet('genres', state.genres).catch(() => {}),
    });
    toast(ctrl.signal.aborted ? 'Genre lookup paused.' : 'Genre lookup finished.');
  } catch (e) {
    if (e.status === 401) spotify.logout();
    toast(e.status === 403 ? 'Spotify refused the request (403). Check that your account is added under User Management in your Spotify app.' : e.message, 7000);
  } finally {
    state.genreJob = null;
    if (currentView() === 'genres') render();
  }
}

function viewGenres() {
  const lib = state.lib;
  const isSample = lib.source === 'sample';
  const head = h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Genres'), h('p', {}, 'Genres come from Spotify’s artist tags. Each artist’s time is split evenly across their genres.')));
  $view.append(head);
  const stack = h('div', { class: 'stack' });
  $view.append(stack);

  // Connection / lookup panel (real data only)
  if (!isSample) {
    const known = genreTodo().filter((x) => state.genres[x.name] && !state.genres[x.name].err).length;
    const panel = h('section', { class: 'card' });
    if (!spotify.getClientId()) {
      panel.append(h('h2', {}, 'Connect Spotify to see genres'), h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, 'Your export doesn’t include genres, so Spins looks them up from Spotify. That needs a free Spotify developer app (a one-off, 5-minute setup).'),
        h('a', { class: 'btn primary', href: '#data' }, 'Set up Spotify connection'));
    } else if (state.genreJob) {
      panel.append(h('h2', {}, 'Looking up genres'), h('div', { class: 'progress' }, h('div', { id: 'genre-progress', style: { width: `${(state.genreJob.done / state.genreJob.total) * 100}%` } })),
        h('p', { class: 'muted', id: 'genre-progress-text' }, `Looked up ${state.genreJob.done} of ${state.genreJob.total} artists…`),
        h('button', { class: 'btn', type: 'button', style: { marginTop: '10px' }, onclick: () => state.genreJob?.abort() }, 'Pause'));
    } else if (!spotify.isLoggedIn()) {
      panel.append(h('h2', {}, 'Sign in to Spotify'), h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, `Genres are known for ${known} of your top ${Math.min(GENRE_LOOKUP_LIMIT, lib.artists.length)} artists. Sign in to look up the rest.`),
        h('button', { class: 'btn primary', type: 'button', onclick: () => spotify.login().catch((e) => toast(e.message)) }, 'Sign in with Spotify'));
    } else {
      const total = Math.min(GENRE_LOOKUP_LIMIT, lib.artists.length);
      panel.append(h('h2', {}, known >= total ? 'Genres up to date' : 'Look up genres'),
        h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, `Genres are known for ${known} of your top ${total} artists.${known < total ? ' A lookup takes a few minutes and can be paused.' : ''}`),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          known < total ? h('button', { class: 'btn primary', type: 'button', onclick: startGenreLookup }, known ? 'Continue lookup' : 'Look up genres') : null,
          h('button', { class: 'btn', type: 'button', onclick: () => { spotify.logout(); render(); } }, 'Sign out')));
    }
    stack.append(panel);
  }

  const span = rangeToSpan(lib, state.range);
  const agg = aggregate(lib, span);
  const { totals, covered } = genreTotals(lib, agg, state.genres);
  if (!totals.size) {
    if (!isSample && Object.keys(state.genres).length) stack.append(h('p', { class: 'notice' }, 'Spotify returned no genre tags for the artists looked up so far. Spotify has been phasing out genre data for some apps, so it may not be available for yours.'));
    return;
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 20);
  const coverage = agg.musicMs ? covered / agg.musicMs : 0;

  if (coverage < 0.97) stack.append(h('p', { class: 'notice' }, `Genre data covers ${pct(coverage)} of your music time in this range. Artists without Spotify genre tags are left out.`));
  stack.append(
    card({
      title: 'Top genres', sub: 'Listening time',
      chart: (el) => barList(el, top.map(([g, ms]) => ({ label: g, value: ms, display: fmtDuration(ms), tip: tipHTML(g, [['Listening', fmtDuration(ms)], ['Share of tagged time', pct(ms / covered)]]) }))),
      table: () => ({ columns: [{ label: '#', num: true }, { label: 'Genre' }, { label: 'Listening', num: true }, { label: 'Share', num: true }], rows: top.map(([g, ms], i) => [i + 1, g, fmtDuration(ms), pct(ms / covered)]) }),
    }));

  // Trend: share of time among the top 8 genres, per period. (Spotify genres are very fragmented,
  // so an "Other" slice would dominate and hide the trend.)
  const G = sorted.slice(0, 8).map(([g]) => g);
  const [da, dz] = bounds(lib);
  const months = (Math.min(span[1], dz) - Math.max(span[0], da)) / (30.4 * 86_400_000);
  const byMonth = months <= 26;
  const rows = genreTrend(lib, span, state.genres, G, byMonth);
  if (rows.length >= 2) {
    const series = G.map((g, i) => ({ name: g, color: SERIES[i] }));
    const trimmed = rows.map(([key, vals]) => [key, vals.slice(0, G.length)]).filter(([, v]) => v.some((x) => x > 0));
    rows.length = 0; rows.push(...trimmed);
    const buckets = rows.map(([key, vals]) => {
      const total = vals.reduce((a, b) => a + b, 0) || 1;
      const label = byMonth ? (rows.length <= 14 || key % 12 === 0 ? (rows.length <= 14 ? MONTHS[key % 12] : String(Math.floor(key / 12))) : '') : String(key);
      const title = byMonth ? fmtMonth(key) : String(key);
      return {
        label, values: [...vals], aria: title,
        tip: tipHTML(title, series.map((s, i) => [s.name, pct(vals[i] / total), s.color]).filter((_, i) => vals[i] > 0).reverse()),
      };
    });
    stack.append(card({
      title: 'Genre mix over time', sub: `How your time splits across your top ${G.length} genres, per ${byMonth ? 'month' : 'year'}`,
      chart: (el) => { el.before(legend(series.map((s) => [s.name, s.color]))); el.dataset.label = 'Genre share over time'; columnChart(el, { buckets, series, stacked: true, height: 240 }); },
      table: () => ({ columns: [{ label: byMonth ? 'Month' : 'Year' }, ...series.map((s) => ({ label: s.name, num: true }))], rows: rows.map(([key, vals]) => { const t = vals.reduce((a, b) => a + b, 0) || 1; return [byMonth ? fmtMonth(key) : key, ...[...vals].map((v) => pct(v / t))]; }) }),
    }));
  }
}

/* ---------------- Data / settings ---------------- */
function viewData() {
  const lib = state.lib;
  const input = h('input', { type: 'file', accept: '.zip,.json,application/zip,application/json', multiple: true, hidden: true });
  const drop = h('div', { class: 'drop', role: 'button', tabindex: '0' },
    h('strong', {}, 'Drop your Spotify export here'),
    h('span', { class: 'muted' }, 'The .zip file, or the Streaming_History JSON files inside it. Tap to choose files.'));
  const pick = () => input.click();
  drop.addEventListener('click', pick);
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); handleFiles(e.dataTransfer.files); });
  input.addEventListener('change', () => handleFiles(input.files));

  const [a, z] = lib ? bounds(lib) : [0, 0];
  const status = lib ? h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, lib.source === 'sample' ? 'Sample data loaded' : 'Your data'), h('div', { class: 'sub' }, lib.source === 'sample' ? 'Fictional listening history for trying the app out.' : `Imported ${fmtDate(lib.importedAt)}`))),
    h('dl', { class: 'kv' },
      h('dt', {}, 'Covers'), h('dd', {}, `${fmtDate(a)} – ${fmtDate(z)}`),
      h('dt', {}, 'Plays'), h('dd', {}, fmtInt(lib.plays.t.length)),
      h('dt', {}, 'Artists'), h('dd', {}, fmtInt(lib.artists.length)),
      lib.files?.length ? [h('dt', {}, 'Files'), h('dd', {}, `${lib.files.length} (${lib.files.slice(0, 3).join(', ')}${lib.files.length > 3 ? '…' : ''})`)] : null),
    h('div', { style: { marginTop: '14px', display: 'flex', gap: '8px', flexWrap: 'wrap' } },
      h('button', { class: 'btn danger', type: 'button', onclick: (e) => clearData(e.currentTarget) }, lib.source === 'sample' ? 'Remove sample data' : 'Delete imported data'))) : null;

  const clientInput = h('input', { type: 'text', value: spotify.getClientId(), placeholder: 'Client ID (32 characters)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Spotify Client ID' });
  const redirect = spotify.redirectUri();
  const insecure = location.protocol !== 'https:' && !/^(127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  $view.append(
    h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Data & settings'), h('p', {}, 'Your listening history is stored only in this browser.'))),
    h('div', { class: 'stack' },
      status,
      h('section', { class: 'card' },
        h('h2', { style: { marginBottom: '12px' } }, lib?.source === 'export' ? 'Add more files' : 'Import your history'),
        drop, input,
        h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '10px' } }, 'Importing again adds to what’s here and skips duplicates, so you can add files from a newer export later.')),
      h('section', { class: 'card' },
        h('h2', { style: { marginBottom: '10px' } }, 'How to get your Spotify data'),
        h('ol', { class: 'steps' },
          h('li', {}, 'Open ', h('a', { href: 'https://www.spotify.com/account/privacy/', target: '_blank', rel: 'noopener' }, 'spotify.com/account/privacy'), ' and sign in.'),
          h('li', {}, 'Under “Download your data”, tick ', h('b', {}, 'Extended streaming history'), ' (this one has every play since you joined).'),
          h('li', {}, 'Confirm the email Spotify sends you. The download is usually ready within a few days, though Spotify says it can take up to 30.'),
          h('li', {}, 'Download the .zip and drop it above. On iPhone, tap the box and pick the file from the Files app.')),
        !lib ? h('div', { style: { marginTop: '14px' } }, h('button', { class: 'btn', type: 'button', onclick: loadSample }, 'Explore with sample data meanwhile')) : null),
      h('section', { class: 'card' },
        h('h2', { style: { marginBottom: '10px' } }, 'Spotify connection (for genres and artist photos)'),
        insecure ? h('p', { class: 'notice', style: { marginBottom: '10px' } }, 'Spotify sign-in needs this app to be served over https (or from 127.0.0.1). It will work once the app is hosted, for example on GitHub Pages.') : null,
        h('ol', { class: 'steps' },
          h('li', {}, 'Go to ', h('a', { href: 'https://developer.spotify.com/dashboard', target: '_blank', rel: 'noopener' }, 'developer.spotify.com/dashboard'), ' and create an app (any name). Spotify requires the app owner to have Premium.'),
          h('li', {}, 'Choose “Web API”, and add this Redirect URI exactly: ', h('code', {}, redirect)),
          h('li', {}, 'In the app’s settings under User Management, add the email address of your Spotify account.'),
          h('li', {}, 'Copy the app’s Client ID and paste it here:')),
        h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, clientInput,
          h('button', { class: 'btn primary', type: 'button', onclick: () => { spotify.setClientId(clientInput.value); toast('Client ID saved.'); render(); } }, 'Save')),
        spotify.getClientId() ? h('div', { style: { marginTop: '12px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          spotify.isLoggedIn()
            ? [h('span', { class: 'muted' }, 'Signed in to Spotify.'), h('button', { class: 'btn', type: 'button', onclick: () => { spotify.logout(); render(); } }, 'Sign out')]
            : h('button', { class: 'btn', type: 'button', onclick: () => spotify.login().catch((e) => toast(e.message)) }, 'Sign in with Spotify')) : null,
        Object.keys(state.genres).length && lib?.source === 'export' ? h('div', { style: { marginTop: '12px' } },
          h('button', { class: 'link-btn', type: 'button', onclick: async () => { state.genres = {}; await kvDel('genres'); toast('Genre cache cleared.'); render(); } }, `Clear cached genres (${Object.keys(state.genres).length} artists)`)) : null),
      h('p', { class: 'muted', style: { fontSize: '13px', textAlign: 'center' } }, 'Spins is not affiliated with Spotify. Your files are read in this browser and never uploaded.')));
}

async function handleFiles(files) {
  if (!files?.length) return;
  toast('Reading files…', 60_000);
  try {
    const existing = state.lib?.source === 'export' ? state.lib : null;
    const { lib, added, used, errors } = await importFiles([...files], existing);
    if (!used) { toast(errors[0] || 'No Spotify streaming history found in those files. Look for files named Streaming_History… or StreamingHistory….', 8000); return; }
    if (state.lib?.source === 'sample') { state.genres = {}; await kvDel('genres'); }
    state.lib = lib;
    await kvSet('lib', lib);
    toast(`Imported ${fmtInt(added)} new play${added === 1 ? "" : "s"}${errors.length ? ` (${errors.length} file${errors.length > 1 ? 's' : ''} skipped)` : ''}.`, 5000);
    location.hash = '#overview';
    render();
  } catch (e) { console.error(e); toast(`Import failed: ${e.message}`, 8000); }
}

async function loadSample() {
  const { generateSample } = await import('./sample.js');
  const { lib, genreMap } = generateSample();
  state.lib = lib; state.genres = genreMap;
  await Promise.all([kvSet('lib', lib), kvSet('genres', genreMap)]).catch(() => {});
  location.hash = '#overview';
  render();
  toast('Loaded sample data. Import your own anytime from Data.');
}

async function clearData(btn) {
  // Two-tap confirmation (native confirm() dialogs are blocked in some embedded viewers).
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    const label = btn.textContent;
    btn.textContent = 'Tap again to confirm';
    setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = label; } }, 4000);
    return;
  }
  const wasSample = state.lib?.source === 'sample';
  state.lib = null;
  await kvDel('lib');
  if (wasSample) { state.genres = {}; await kvDel('genres'); }
  render();
}

boot();
