import {
  kvGet, kvSet, kvDel, importFiles, aggregate, topN, monthSeries, discoveries, artistDetail, genreTotals, genreTrend,
  yearsIn, bounds, rangeToSpan, fmtDuration, fmtInt, fmtDate, fmtMonth, MONTHS, HOUR, MIN_PLAY_MS, mergeSources, findGaps,
} from './data.js';
import { h, esc, card, barList, columnChart, divergingBars, heatmap, segmented, legend, tipHTML, SERIES } from './charts.js';
import * as spotify from './spotify.js';
import * as lastfm from './lastfm.js';
import * as cloud from './cloud.js';

/* ---------------- State ---------------- */
const state = {
  base: null,           // Spotify export (or sample data), as stored
  lfm: null,            // Last.fm scrobble store
  lib: null,            // what the views show: base merged with Last.fm
  sync: null,           // running Last.fm sync { done, total, scrobbles, abort }
  now: null,            // "now playing" track (Spotify, or Last.fm)
  recent: [],           // plays pulled from Spotify's recently-played list by this app
  cloud: null,          // plays read from the private collector repo { files, state, checkedAt }
  live: null,           // running live sync (Promise)
  liveAt: 0,            // last live sync time
  collectorToken: null, // freshly created collector token, shown once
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
    state.base = (await kvGet('lib')) || null;
    state.lfm = (await kvGet('lastfm')) || null;
    state.recent = (await kvGet('recent')) || [];
    state.cloud = (await kvGet('cloud')) || null;
    rebuild();
    state.genres = (await kvGet('genres')) || {};
    const prefs = (await kvGet('prefs')) || {};
    if (prefs.range) state.range = prefs.range;
    Object.assign(state.top, prefs.top || {});
  } catch (e) { console.error(e); toast('Could not open local storage in this browser.'); }
  if (redirect?.collectorToken) {
    state.collectorToken = redirect.collectorToken;
    if (location.hash !== '#data') history.replaceState(null, '', '#data');
  } else if (redirect) {
    toast(redirect.ok ? 'Connected to Spotify.' : redirect.error);
    if (redirect.ok && currentView() === 'genres' && state.lib && state.lib.source !== 'sample') setTimeout(() => startGenreLookup(), 300);
  }
  addEventListener('hashchange', render);
  $range.addEventListener('change', () => { state.range = $range.value; savePrefs(); render(); });
  render();
  if (state.collectorToken) showCollectorToken(state.collectorToken);
  syncLive({ quiet: true });
  refreshNow();
  if (lastfm.isConfigured()) syncLastfm({ quiet: true });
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
  const synced = lastfm.isConfigured() && lastfm.getConfig().syncedAt ? ` · Last.fm synced ${ago(lastfm.getConfig().syncedAt)}` : '';
  $rangeNote.textContent = `${fmtDate(Math.max(a, da))} – ${fmtDate(Math.min(z - 1, dz))}${state.lib.source === 'sample' ? ' · sample data' : synced}`;
}

function welcome() {
  return h('div', { class: 'empty' },
    h('img', { src: 'icons/icon.svg', alt: '', width: 72, height: 72, style: { marginBottom: '12px' } }),
    h('h1', {}, 'Your listening, charted'),
    h('p', {}, 'Spins turns your Spotify history into charts: top artists and tracks, year-by-year comparisons, genre trends and when you listen, kept up to date from Spotify. Everything stays on your device and your own GitHub.'),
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
      h('section', { class: 'card now-card', id: 'now-playing', hidden: !state.now, 'aria-live': 'polite' }, nowCardContent()),
      gapNotice(lib, span),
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
function gapNotice(lib, [from, to]) {
  if (lib.source === 'sample') return null;
  const gaps = findGaps(lib).filter(([g0, g1]) => g1 > from && g0 < to);
  if (!gaps.length) return null;
  const [g0, g1] = gaps.at(-1);
  const fix = state.base?.source === 'export' ? '' : ' Importing your Spotify export will fill it in.';
  return h('p', { class: 'notice' }, `No plays recorded from ${fmtDate(g0)} to ${fmtDate(g1)}${gaps.length > 1 ? ` (and ${gaps.length - 1} other gap${gaps.length > 2 ? 's' : ''})` : ''}.${fix}`);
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
  const useLfm = lastfm.isConfigured();
  const todo = genreTodo().filter((x) => !state.genres[x.name] || state.genres[x.name].err);
  todo.forEach((x) => { if (state.genres[x.name]?.err) delete state.genres[x.name]; });
  if (!todo.length) { toast('Genres are already up to date.'); return; }
  const ctrl = new AbortController();
  state.genreJob = { done: 0, total: todo.length, abort: () => ctrl.abort() };
  render();
  const opts = {
    signal: ctrl.signal,
    onProgress: (done, total) => {
      state.genreJob.done = done;
      const bar = document.getElementById('genre-progress'), txt = document.getElementById('genre-progress-text');
      if (bar) bar.style.width = `${(done / total) * 100}%`;
      if (txt) txt.textContent = `Looked up ${done} of ${total} artists…`;
    },
    onSave: () => kvSet('genres', state.genres).catch(() => {}),
  };
  try {
    if (useLfm) await lastfm.resolveGenres(todo.map((x) => x.name), state.genres, opts);
    else await spotify.resolveGenres(todo, state.genres, opts);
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
  const useLfm = lastfm.isConfigured();
  const srcText = isSample ? 'Sample genres' : useLfm ? 'Genres come from Last.fm’s artist tags (the top few per artist).' : 'Genres come from Spotify’s artist genres.';
  $view.append(h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Genres'), h('p', {}, `${srcText} Each artist’s time is split evenly across their genres.`))));
  const stack = h('div', { class: 'stack' });
  $view.append(stack);

  if (!isSample) {
    const total = Math.min(GENRE_LOOKUP_LIMIT, lib.artists.length);
    const known = genreTodo().filter((x) => state.genres[x.name] && !state.genres[x.name].err).length;
    const panel = h('section', { class: 'card' });
    const lookupBtn = known < total ? h('button', { class: 'btn primary', type: 'button', onclick: startGenreLookup }, known ? 'Continue lookup' : 'Look up genres') : null;
    if (state.genreJob) {
      panel.append(h('h2', {}, 'Looking up genres'), h('div', { class: 'progress' }, h('div', { id: 'genre-progress', style: { width: `${(state.genreJob.done / state.genreJob.total) * 100}%` } })),
        h('p', { class: 'muted', id: 'genre-progress-text' }, `Looked up ${state.genreJob.done} of ${state.genreJob.total} artists…`),
        h('button', { class: 'btn', type: 'button', style: { marginTop: '10px' }, onclick: () => state.genreJob?.abort() }, 'Pause'));
    } else if (useLfm) {
      panel.append(h('h2', {}, known >= total ? 'Genres up to date' : 'Look up genres from Last.fm'),
        h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, `Genres are known for ${known} of your top ${total} artists.${known < total ? ' The lookup takes a minute or two and can be paused.' : ''}`),
        lookupBtn);
    } else if (!spotify.getClientId()) {
      panel.append(h('h2', {}, 'Connect Spotify to see genres'), h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, 'Your export doesn’t include genres, so Spins looks them up from Spotify. Set up the Spotify connection in the Data tab.'),
        h('a', { class: 'btn primary', href: '#data' }, 'Set up Spotify connection'));
    } else if (!spotify.isLoggedIn()) {
      panel.append(h('h2', {}, 'Sign in to Spotify'), h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, `Genres are known for ${known} of your top ${total} artists. Sign in to look up the rest.`),
        h('button', { class: 'btn primary', type: 'button', onclick: () => spotify.login().catch((e) => toast(e.message)) }, 'Sign in with Spotify'));
    } else {
      panel.append(h('h2', {}, known >= total ? 'Genres up to date' : 'Look up genres'),
        h('p', { class: 'muted', style: { margin: '6px 0 12px' } }, `Genres are known for ${known} of your top ${total} artists.${known < total ? ' A lookup takes a few minutes and can be paused.' : ''}`),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, lookupBtn,
          h('button', { class: 'btn', type: 'button', onclick: () => { spotify.logout(); render(); } }, 'Sign out')));
    }
    stack.append(panel);
  }
  const span = rangeToSpan(lib, state.range);
  const agg = aggregate(lib, span);
  const { totals, covered } = genreTotals(lib, agg, state.genres);
  if (!totals.size) {
    if (!isSample && Object.keys(state.genres).length) stack.append(h('p', { class: 'notice' }, lastfm.isConfigured() ? 'No genre tags found for the artists looked up so far.' : 'Spotify returned no genre tags for the artists looked up so far. Spotify has been phasing out genre data for some apps, so it may not be available for yours. '));
    return;
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 20);
  const coverage = agg.musicMs ? covered / agg.musicMs : 0;

  if (coverage < 0.97) stack.append(h('p', { class: 'notice' }, `Genre data covers ${pct(coverage)} of your music time in this range. Artists without genre tags are left out.`));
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

/* ---------------- Last.fm sync & now playing ---------------- */
function liveEntries() {
  const seen = new Set(), out = [];
  for (const e of [...cloud.allEntries(cloud.isConfigured() ? state.cloud : null), ...state.recent]) {
    const k = `${e.ts}|${e.spotify_track_uri}`;
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out;
}
function rebuild() {
  if (state.base?.source === 'sample') { state.lib = state.base; return; }
  const live = liveEntries();
  const lfm = lastfm.isConfigured() && state.lfm?.t.length ? state.lfm : null;
  if (!live.length && !lfm) { state.lib = state.base; return; }
  const lib = mergeSources(state.base, { live, lfm });
  state.lib = lib.source === 'empty' ? state.base : lib;
}

/* Live data from Spotify: the app's own recently-played catch-up and the hourly collector repo. */
async function syncLive({ quiet = true } = {}) {
  if (state.live) return state.live;
  const canSpotify = spotify.isLoggedIn() && state.base?.source !== 'sample';
  const canCloud = cloud.isConfigured();
  if (!canSpotify && !canCloud) return;
  state.live = (async () => {
    let added = 0;
    const errors = [];
    if (canSpotify) {
      try {
        const items = await spotify.recentlyPlayed();
        const have = new Set(state.recent.map((e) => `${e.ts}|${e.spotify_track_uri}`));
        for (const e of items) if (!have.has(`${e.ts}|${e.spotify_track_uri}`)) { state.recent.push(e); added++; }
        state.recent.sort((a, b) => a.ts.localeCompare(b.ts));
        state.recent = state.recent.slice(-2000);
        if (added) await kvSet('recent', state.recent).catch(() => {});
      } catch (e) { errors.push(`Spotify: ${e.message}`); if (e.status === 401) spotify.logout(); }
    }
    if (canCloud) {
      try {
        state.cloud ??= { files: {}, state: {}, checkedAt: 0 };
        const r = await cloud.sync(state.cloud);
        added += r.added;
        await kvSet('cloud', state.cloud).catch(() => {});
      } catch (e) { errors.push(`Collector: ${e.message}`); }
    }
    state.liveAt = Date.now();
    if (added) rebuild();
    if (errors.length && !quiet) toast(errors.join(' '), 8000);
    else if (!quiet) toast(added ? `Added ${fmtInt(added)} new play${added === 1 ? '' : 's'}.` : 'Already up to date.');
    if (added || !quiet || currentView() === 'data') render();
  })().finally(() => { state.live = null; });
  return state.live;
}
function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return fmtDate(t);
}
function updateSyncUI() {
  const s = state.sync;
  const bar = document.getElementById('lfm-progress'), txt = document.getElementById('lfm-progress-text');
  if (!s) return;
  if (bar) bar.style.width = s.total ? `${(s.done / s.total) * 100}%` : '2%';
  if (txt) txt.textContent = s.total > 1 ? `Fetched ${fmtInt(s.done)} of ${fmtInt(s.total)} pages (${fmtInt(s.scrobbles)} scrobbles)…` : 'Checking for new scrobbles…';
}

async function syncLastfm({ quiet = false } = {}) {
  if (state.sync || !lastfm.isConfigured()) return;
  const cfg = lastfm.getConfig();
  if (!state.lfm || state.lfm.user.toLowerCase() !== cfg.user.toLowerCase()) state.lfm = lastfm.emptyStore(cfg.user);
  const firstRun = !state.lfm.until;
  const ctrl = new AbortController();
  state.sync = { done: 0, total: 0, scrobbles: 0, abort: () => ctrl.abort() };
  if (currentView() === 'data') render();
  let added = 0, failed = false;
  try {
    added = await lastfm.sync(state.lfm, {
      signal: ctrl.signal,
      onProgress: (done, total, scrobbles) => { Object.assign(state.sync, { done, total, scrobbles }); updateSyncUI(); },
      onSave: () => kvSet('lastfm', state.lfm).catch(() => {}),
    });
    if (!ctrl.signal.aborted) lastfm.setConfig({ syncedAt: Date.now() });
    if (added) rebuild();
    if (ctrl.signal.aborted) toast('Last.fm sync paused. It picks up where it left off next time.');
    else if (firstRun) toast(`Imported ${fmtInt(added)} scrobbles from Last.fm.`, 5000);
    else if (added || !quiet) toast(added ? `Synced ${fmtInt(added)} new scrobble${added === 1 ? '' : 's'}.` : 'Already up to date.');
  } catch (e) {
    failed = true;
    if (!quiet || firstRun) toast(e.message, 8000); else console.warn('Last.fm sync failed', e);
    if (state.lfm.t.length) rebuild();
  } finally {
    state.sync = null;
    if (added || failed || !quiet || currentView() === 'data') render();
  }
}

function nowCardContent() {
  const n = state.now;
  if (!n) return [];
  return [h('div', { class: 'now' },
    n.image ? h('img', { src: n.image, alt: '', width: 56, height: 56 }) : h('div', { class: 'now-art' }),
    h('div', { class: 'now-text' },
      h('div', { class: 'now-label' }, h('span', { class: 'eq', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), 'Now playing'),
      h('div', { class: 'now-track' }, n.track),
      h('div', { class: 'muted now-artist' }, [n.artist, n.album].filter(Boolean).join(' · '))))];
}
function updateNowCard() {
  const slot = document.getElementById('now-playing');
  if (!slot) return;
  slot.replaceChildren(...nowCardContent());
  slot.hidden = !state.now;
}
async function refreshNow() {
  if (document.hidden) return;
  const useSpotify = spotify.isLoggedIn() && spotify.hasScope('user-read-currently-playing');
  if (!useSpotify && !lastfm.isConfigured()) return;
  try {
    const n = useSpotify ? await spotify.nowPlaying() : await lastfm.nowPlaying();
    if (JSON.stringify(n) !== JSON.stringify(state.now)) { state.now = n; updateNowCard(); }
  } catch { /* offline or rate-limited: ignore */ }
}
setInterval(refreshNow, 45_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  refreshNow();
  if (Date.now() - state.liveAt > 2 * 60_000) syncLive({ quiet: true });
  if (lastfm.isConfigured() && Date.now() - (lastfm.getConfig().syncedAt || 0) > 3 * 60_000) syncLastfm({ quiet: true });
});

async function connectLastfm(user, key) {
  user = user.trim(); key = key.trim();
  if (!user || !key) { toast('Enter your Last.fm username and API key.'); return; }
  const prev = lastfm.getConfig();
  lastfm.setConfig({ user, key, syncedAt: 0 });
  if (state.base?.source === 'sample') { state.base = null; state.genres = {}; await Promise.all([kvDel('lib'), kvDel('genres')]).catch(() => {}); }
  if (prev.user && prev.user.toLowerCase() !== user.toLowerCase()) { state.lfm = null; await kvDel('lastfm').catch(() => {}); }
  await syncLastfm();
  refreshNow();
}

async function disconnectLastfm(btn) {
  if (!armed(btn)) return;
  lastfm.clearConfig();
  state.lfm = null; state.now = null;
  await kvDel('lastfm').catch(() => {});
  rebuild();
  render();
  toast('Disconnected Last.fm and removed its scrobbles from this device.');
}

// Two-tap confirmation (native confirm() dialogs are blocked in some embedded viewers).
function armed(btn) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  const label = btn.textContent;
  btn.textContent = 'Tap again to confirm';
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = label; } }, 4000);
  return false;
}

/* ---------------- Live updates: Spotify + collector ---------------- */
function sourceSummary(lib, hasExport) {
  const s = lib.sources || {};
  const parts = [];
  if (hasExport) parts.push('your Spotify export');
  if (s.live) parts.push(hasExport ? 'live plays from Spotify since then' : 'live plays from Spotify');
  if (s.lastfm) parts.push('Last.fm scrobbles for the rest');
  if (!parts.length) return 'From your Spotify export.';
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return `Combines ${text}.`;
}

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }, text);
    document.body.append(ta); ta.select(); document.execCommand?.('copy'); ta.remove();
  }
  if (btn) { const t = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = t), 1500); }
}
const copyRow = (text, label = 'Copy') => h('div', { class: 'copy-row' }, h('code', {}, text), h('button', { class: 'btn', type: 'button', onclick: (e) => copyText(text, e.currentTarget) }, label));
const defaultDataRepo = () => (/\.github\.io$/.test(location.hostname) ? `${location.hostname.split('.')[0]}/spins-data` : '');
const httpsOk = () => location.protocol === 'https:' || /^(127\.0\.0\.1|\[::1\])$/.test(location.hostname);

function liveCard() {
  const clientInput = h('input', { type: 'text', value: spotify.getClientId(), placeholder: 'Client ID (32 characters)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Spotify Client ID' });
  const signedIn = spotify.isLoggedIn();
  const body = [];
  if (!httpsOk()) body.push(h('p', { class: 'notice', style: { marginBottom: '10px' } }, 'Spotify sign-in needs this app to be served over https, for example from GitHub Pages.'));
  if (signedIn) {
    const needsReauth = !spotify.hasScope('user-read-currently-playing');
    body.push(
      h('dl', { class: 'kv' },
        h('dt', {}, 'Status'), h('dd', {}, 'Signed in to Spotify'),
        h('dt', {}, 'Now playing'), h('dd', {}, needsReauth ? 'Sign in again to turn this on' : 'On'),
        h('dt', {}, 'Last checked'), h('dd', {}, state.liveAt ? ago(state.liveAt) : 'Not yet')),
      h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '10px' } }, 'Each time you open Spins it adds your last 50 Spotify plays. The background collector below catches everything in between.'),
      h('div', { class: 'btn-row' },
        needsReauth ? h('button', { class: 'btn primary', type: 'button', onclick: () => spotify.login().catch((e) => toast(e.message)) }, 'Sign in again') : null,
        h('button', { class: 'btn', type: 'button', onclick: () => syncLive({ quiet: false }) }, 'Check now'),
        h('button', { class: 'btn', type: 'button', onclick: () => { spotify.logout(); state.now = null; render(); } }, 'Sign out')));
  } else {
    body.push(
      h('p', { class: 'muted', style: { marginBottom: '10px' } }, 'Shows what you’re playing right now and adds your latest plays each time you open Spins. It’s also needed for the background collector.'),
      h('ol', { class: 'steps' },
        h('li', {}, 'Go to ', h('a', { href: 'https://developer.spotify.com/dashboard', target: '_blank', rel: 'noopener' }, 'developer.spotify.com/dashboard'), ' and create an app (any name, any description). Tick “Web API”.'),
        h('li', {}, 'Add this Redirect URI exactly:', copyRow(spotify.redirectUri())),
        h('li', {}, 'In the app’s settings under User Management, add the email address of your Spotify account.'),
        h('li', {}, 'Copy the app’s Client ID, paste it here and save, then sign in.')),
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, clientInput,
        h('button', { class: 'btn', type: 'button', onclick: () => { spotify.setClientId(clientInput.value); toast('Client ID saved.'); render(); } }, 'Save')),
      spotify.getClientId() ? h('div', { class: 'btn-row' }, h('button', { class: 'btn primary', type: 'button', disabled: !httpsOk(), onclick: () => spotify.login().catch((e) => toast(e.message)) }, 'Sign in with Spotify')) : null);
  }
  return h('section', { class: 'card' }, h('h2', { style: { marginBottom: '10px' } }, 'Spotify connection'), ...body);
}

function collectorCard() {
  const cfg = cloud.getConfig();
  const repoUrl = (r) => `https://github.com/${r}`;
  if (cloud.isConfigured()) {
    const st = state.cloud?.state || {};
    const n = cloud.allEntries(state.cloud).length;
    return h('section', { class: 'card' },
      h('h2', { style: { marginBottom: '10px' } }, 'Background collector'),
      h('dl', { class: 'kv' },
        h('dt', {}, 'Repository'), h('dd', {}, h('a', { href: repoUrl(cfg.repo), target: '_blank', rel: 'noopener' }, cfg.repo)),
        h('dt', {}, 'Plays collected'), h('dd', {}, fmtInt(n)),
        h('dt', {}, 'Latest play'), h('dd', {}, st.lastPlayAt ? `${fmtDate(Date.parse(st.lastPlayAt))} (${ago(Date.parse(st.lastPlayAt))})` : 'None yet: run the workflow once'),
        h('dt', {}, 'Last checked'), h('dd', {}, state.cloud?.checkedAt ? ago(state.cloud.checkedAt) : 'Not yet')),
      h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '10px' } }, 'Runs every hour on GitHub. If the latest play looks old while you’ve been listening, check the repository’s ',
        h('a', { href: `${repoUrl(cfg.repo)}/actions`, target: '_blank', rel: 'noopener' }, 'Actions tab'), ' (GitHub also emails you when a run fails).'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', onclick: () => syncLive({ quiet: false }) }, 'Check now'),
        h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
          if (!armed(e.currentTarget)) return;
          cloud.clearConfig(); state.cloud = null; await kvDel('cloud').catch(() => {}); rebuild(); render();
        } }, 'Disconnect')));
  }
  const repoIn = h('input', { type: 'text', value: cfg.repo || defaultDataRepo(), placeholder: 'username/spins-data', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Collector repository' });
  const tokenIn = h('input', { type: 'text', value: '', placeholder: 'github_pat_…', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'GitHub access token' });
  const repo = cfg.repo || defaultDataRepo() || 'username/spins-data';
  const keyBox = h('div');
  const ready = spotify.getClientId() && httpsOk();
  return h('section', { class: 'card' },
    h('h2', { style: { marginBottom: '6px' } }, 'Background collector'),
    h('p', { class: 'muted', style: { marginBottom: '12px' } }, 'Spotify only remembers your last 50 plays. A small job in your private spins-data repository saves them every hour, so nothing is missed even when Spins is closed.'),
    h('ol', { class: 'steps' },
      h('li', {}, h('b', {}, 'Collector token. '), 'Sign in once more to create a separate token just for the collector, then copy it.',
        h('div', { class: 'btn-row' }, h('button', { class: 'btn', type: 'button', disabled: !ready, onclick: () => spotify.login({ purpose: 'collector' }).catch((err) => toast(err.message)) }, 'Create collector token')),
        !ready ? h('div', { class: 'muted', style: { fontSize: '13px' } }, 'Set up the Spotify connection above first.') : null),
      h('li', {}, h('b', {}, 'Encryption key. '), 'The collector stores a refreshed Spotify token encrypted with this.',
        h('div', { class: 'btn-row' }, h('button', { class: 'btn', type: 'button', onclick: () => {
          const k = b64(crypto.getRandomValues(new Uint8Array(32)));
          keyBox.replaceChildren(copyRow(k));
        } }, 'Generate key')), keyBox),
      h('li', {}, h('b', {}, 'Secrets. '), 'In ', h('a', { href: `${repoUrl(repo)}/settings/secrets/actions`, target: '_blank', rel: 'noopener' }, 'the repository’s Actions secrets'),
        ', add three secrets: ', h('code', {}, 'SPOTIFY_CLIENT_ID'), ' (', spotify.getClientId() ? h('code', {}, spotify.getClientId()) : 'your Client ID', '), ',
        h('code', {}, 'SPOTIFY_REFRESH_TOKEN'), ' (the collector token) and ', h('code', {}, 'STATE_KEY'), ' (the key).'),
      h('li', {}, h('b', {}, 'First run. '), 'Open ', h('a', { href: `${repoUrl(repo)}/actions`, target: '_blank', rel: 'noopener' }, 'Actions'), ', choose “Collect Spotify plays” and press Run workflow. After that it runs every hour by itself.'),
      h('li', {}, h('b', {}, 'Read access for Spins. '), 'Create a ', h('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noopener' }, 'fine-grained token'),
        ' with access to only the spins-data repository, and under Repository permissions set Contents to Read-only. Paste it below.')),
    h('div', { class: 'stack', style: { gap: '8px', marginTop: '12px' } }, repoIn, tokenIn,
      h('div', {}, h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        const r = repoIn.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''), t = tokenIn.value.trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(r) || !t) { toast('Enter the repository as owner/name, and the token.'); return; }
        cloud.setConfig({ repo: r, token: t });
        state.cloud = { files: {}, state: {}, checkedAt: 0 };
        await syncLive({ quiet: false });
      } }, 'Connect'))));
}
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function showCollectorToken(token) {
  const close = () => { back.remove(); sheet.remove(); state.collectorToken = null; };
  const back = h('div', { class: 'sheet-backdrop', onclick: close });
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Collector token' },
    h('div', { class: 'sheet-head' }, h('h1', {}, 'Your collector token'), h('button', { class: 'btn close', type: 'button', onclick: close }, 'Done')),
    h('div', { class: 'stack' },
      h('p', {}, 'Copy this and save it as the ', h('code', {}, 'SPOTIFY_REFRESH_TOKEN'), ' secret in your spins-data repository. Spins doesn’t keep it, so if you lose it, just create another.'),
      copyRow(token),
      h('p', { class: 'notice' }, 'Treat it like a password: it lets the collector read what you’ve played on Spotify. You can revoke it any time under Spotify account → Apps.')));
  document.body.append(back, sheet);
}

/* ---------------- Data / settings ---------------- */
function viewData() {
  const lib = state.lib, base = state.base;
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

  // --- Overall status
  let status = null;
  if (lib) {
    const [a, z] = bounds(lib);
    const gaps = lib.source === 'sample' ? [] : findGaps(lib);
    const hasExport = base?.source === 'export';
    status = h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {},
        h('h2', {}, lib.source === 'sample' ? 'Sample data loaded' : 'Your listening history'),
        h('div', { class: 'sub' }, lib.source === 'sample' ? 'Fictional listening history for trying the app out.'
          : sourceSummary(lib, hasExport)))),
      h('dl', { class: 'kv' },
        h('dt', {}, 'Covers'), h('dd', {}, `${fmtDate(a)} – ${fmtDate(z)}`),
        h('dt', {}, 'Plays'), h('dd', {}, fmtInt(lib.plays.t.length)),
        h('dt', {}, 'Artists'), h('dd', {}, fmtInt(lib.artists.length)),
        hasExport ? [h('dt', {}, 'Spotify export'), h('dd', {}, `${fmtDate(bounds(base)[0])} – ${fmtDate(bounds(base)[1])} · ${fmtInt(base.plays.t.length)} plays`)] : null,
        lib.sources?.live ? [h('dt', {}, 'Live from Spotify'), h('dd', {}, `${fmtInt(lib.sources.live)} plays since your export`)] : null,
        state.lfm?.t.length && lastfm.isConfigured() ? [h('dt', {}, 'Last.fm'), h('dd', {}, `${fmtInt(lib.sources?.lastfm || 0)} of ${fmtInt(state.lfm.t.length)} scrobbles used (the rest are covered by Spotify data)`)] : null),
      gaps.length ? h('div', { class: 'notice', style: { marginTop: '12px' } },
        h('b', {}, `${gaps.length === 1 ? 'A gap' : 'Gaps'} in your history: `),
        gaps.slice(-3).map(([g0, g1]) => `${fmtDate(g0)} – ${fmtDate(g1)} (${Math.round((g1 - g0) / 86_400_000)} days)`).join('; '),
        hasExport ? '. Nothing was recorded in this period.' : '. Your Spotify export will fill this in once you import it.') : null,
      base ? h('div', { style: { marginTop: '14px', display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('button', { class: 'btn danger', type: 'button', onclick: (e) => clearData(e.currentTarget) }, base.source === 'sample' ? 'Remove sample data' : 'Delete imported Spotify data')) : null);
  }

  // --- Last.fm
  const cfg = lastfm.getConfig();
  const userIn = h('input', { type: 'text', value: cfg.user || '', placeholder: 'Last.fm username', autocomplete: 'username', spellcheck: 'false', 'aria-label': 'Last.fm username' });
  const keyIn = h('input', { type: 'text', value: cfg.key || '', placeholder: 'API key (32 characters)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Last.fm API key' });
  let lfmBody;
  if (state.sync) {
    lfmBody = [h('div', { class: 'progress' }, h('div', { id: 'lfm-progress' })), h('p', { class: 'muted', id: 'lfm-progress-text' }, 'Connecting to Last.fm…'),
      h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '6px' } }, 'The first sync downloads your whole scrobble history (about 200 per page) and can take a few minutes. You can keep using the app.'),
      h('button', { class: 'btn', type: 'button', style: { marginTop: '10px' }, onclick: () => state.sync?.abort() }, 'Pause')];
    queueMicrotask(updateSyncUI);
  } else if (lastfm.isConfigured()) {
    const n = state.lfm?.t.length || 0;
    lfmBody = [
      h('dl', { class: 'kv' },
        h('dt', {}, 'Account'), h('dd', {}, h('a', { href: `https://www.last.fm/user/${encodeURIComponent(cfg.user)}`, target: '_blank', rel: 'noopener' }, cfg.user)),
        h('dt', {}, 'Scrobbles'), h('dd', {}, n ? `${fmtInt(n)} · ${fmtDate(state.lfm.t[0] * 1000)} – ${fmtDate(state.lfm.until * 1000)}` : 'None yet'),
        h('dt', {}, 'Last synced'), h('dd', {}, cfg.syncedAt ? ago(cfg.syncedAt) : 'Not finished yet')),
      h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '10px' } }, 'New scrobbles are pulled in automatically whenever you open Spins.'),
      h('div', { style: { marginTop: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('button', { class: 'btn primary', type: 'button', onclick: () => syncLastfm() }, cfg.syncedAt ? 'Sync now' : 'Resume sync'),
        h('button', { class: 'btn danger', type: 'button', onclick: (e) => disconnectLastfm(e.currentTarget) }, 'Disconnect'))];
  } else {
    lfmBody = [
      h('p', { class: 'muted', style: { marginBottom: '10px' } }, 'Keeps your stats live: Spins imports your full scrobble history once, then pulls in new plays each time you open it, and shows what you’re playing right now.'),
      h('ol', { class: 'steps' },
        h('li', {}, 'In Spotify, make sure Last.fm scrobbling is on (Settings → Apps → Last.fm).'),
        h('li', {}, 'Create a free API account at ', h('a', { href: 'https://www.last.fm/api/account/create', target: '_blank', rel: 'noopener' }, 'last.fm/api/account/create'), '. Any application name works; leave the callback URL blank.'),
        h('li', {}, 'Paste your username and the API key below (not the shared secret).')),
      h('div', { class: 'stack', style: { gap: '8px', marginTop: '12px' } }, userIn, keyIn,
        h('div', {}, h('button', { class: 'btn primary', type: 'button', onclick: () => connectLastfm(userIn.value, keyIn.value) }, 'Connect & import scrobbles')))];
  }
  const lfmCard = h('details', { class: 'card', open: lastfm.isConfigured() || !!state.sync },
    h('summary', {}, h('h2', { style: { display: 'inline' } }, 'Last.fm'), h('span', { class: 'muted', style: { fontSize: '13px', marginLeft: '8px' } }, 'needs a Last.fm Pro API key')),
    h('div', { style: { marginTop: '12px' } }, ...lfmBody));

  const hasExport = base?.source === 'export';

  $view.append(
    h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Data & settings'), h('p', {}, 'Your history is stored in this browser, plus your private collector repository if you set one up.'))),
    h('div', { class: 'stack' },
      status,
      liveCard(),
      collectorCard(),
      h('section', { class: 'card' },
        h('h2', { style: { marginBottom: '12px' } }, hasExport ? 'Add more Spotify files' : 'Import your Spotify export'),
        drop, input,
        h('p', { class: 'muted', style: { fontSize: '13px', marginTop: '10px' } }, 'The export has exact play lengths and skips back to the day you joined Spotify. Importing again adds to what’s here and skips duplicates.')),
      h('section', { class: 'card' },
        h('h2', { style: { marginBottom: '10px' } }, 'How to get your Spotify data'),
        h('ol', { class: 'steps' },
          h('li', {}, 'Open ', h('a', { href: 'https://www.spotify.com/account/privacy/', target: '_blank', rel: 'noopener' }, 'spotify.com/account/privacy'), ' and sign in.'),
          h('li', {}, 'Under “Download your data”, tick ', h('b', {}, 'Extended streaming history'), ' (this one has every play since you joined).'),
          h('li', {}, 'Confirm the email Spotify sends you. The download is usually ready within a few days, though Spotify says it can take up to 30.'),
          h('li', {}, 'Download the .zip and drop it above. On iPhone, tap the box and pick the file from the Files app.')),
        !lib ? h('div', { style: { marginTop: '14px' } }, h('button', { class: 'btn', type: 'button', onclick: loadSample }, 'Explore with sample data meanwhile')) : null),
      lfmCard,
      Object.keys(state.genres).length && lib && lib.source !== 'sample' ? h('div', { style: { textAlign: 'center' } },
        h('button', { class: 'link-btn', type: 'button', onclick: async () => { state.genres = {}; await kvDel('genres'); toast('Genre cache cleared.'); render(); } }, `Clear cached genres (${Object.keys(state.genres).length} artists)`)) : null,
      h('p', { class: 'muted', style: { fontSize: '13px', textAlign: 'center' } }, 'Spins is not affiliated with Spotify or Last.fm. Your data is read in this browser and never uploaded.')));
}

async function handleFiles(files) {
  if (!files?.length) return;
  toast('Reading files…', 60_000);
  try {
    const existing = state.base?.source === 'export' ? state.base : null;
    const { lib, added, used, errors } = await importFiles([...files], existing);
    if (!used) { toast(errors[0] || 'No Spotify streaming history found in those files. Look for files named Streaming_History… or StreamingHistory….', 8000); return; }
    if (state.base?.source === 'sample') { state.genres = {}; await kvDel('genres'); }
    state.base = lib;
    await kvSet('lib', lib);
    rebuild();
    toast(`Imported ${fmtInt(added)} new play${added === 1 ? '' : 's'}${errors.length ? ` (${errors.length} file${errors.length > 1 ? 's' : ''} skipped)` : ''}.`, 5000);
    location.hash = '#overview';
    render();
  } catch (e) { console.error(e); toast(`Import failed: ${e.message}`, 8000); }
}

async function loadSample() {
  const { generateSample } = await import('./sample.js');
  const { lib, genreMap } = generateSample();
  state.base = lib; state.genres = genreMap;
  rebuild();
  await Promise.all([kvSet('lib', lib), kvSet('genres', genreMap)]).catch(() => {});
  location.hash = '#overview';
  render();
  toast('Loaded sample data. Import your own anytime from Data.');
}

async function clearData(btn) {
  if (!armed(btn)) return;
  const wasSample = state.base?.source === 'sample';
  state.base = null;
  await kvDel('lib');
  if (wasSample) { state.genres = {}; await kvDel('genres'); }
  rebuild();
  render();
}

boot();
