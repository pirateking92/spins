// Storage, import (zip / JSON) and aggregation of Spotify streaming history.
// Everything stays in this browser (IndexedDB). Nothing is uploaded anywhere.

export const MIN_PLAY_MS = 30_000; // Spotify counts a stream once 30 s are played.

/* ---------------- IndexedDB key/value ---------------- */
const DB_NAME = 'spins', STORE = 'kv';
let dbp;
function db() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  });
}
export const kvGet = (k) => tx('readonly', (s) => s.get(k));
export const kvSet = (k, v) => tx('readwrite', (s) => s.put(v, k));
export const kvDel = (k) => tx('readwrite', (s) => s.delete(k));

/* ---------------- Library model ----------------
  lib = {
    source: 'export' | 'sample', importedAt, files: [names],
    artists: [name], albums: [name],
    tracks: [{ n, a (artist idx), al (album idx), u (track id or '') }],
    shows: [name],
    plays: { t: Float64Array (epoch ms, end of play), ms: Uint32Array,
             tr: Int32Array (track idx or -1), sh: Int32Array (show idx or -1),
             f: Uint8Array (bit0 skipped, bit1 shuffle, bit2 from Last.fm, bit3 live from Spotify API) }
  }
*/

class Builder {
  constructor() {
    this.artists = []; this.albums = []; this.albumArtist = []; this.tracks = []; this.shows = [];
    this.aIdx = new Map(); this.alIdx = new Map(); this.tIdx = new Map(); this.sIdx = new Map();
    this.rows = []; this.seen = new Set();
  }
  static from(lib) {
    const b = new Builder();
    if (!lib) return b;
    lib.artists.forEach((n) => b.artist(n));
    lib.albums.forEach((n, i) => b.album(n, lib.albumArtist[i]));
    lib.shows.forEach((n) => b.show(n));
    lib.tracks.forEach((t) => b.track(t.n, t.a, t.al, t.u));
    const p = lib.plays;
    for (let i = 0; i < p.t.length; i++) b.push(p.t[i], p.ms[i], p.tr[i], p.sh[i], p.f[i]);
    return b;
  }
  artist(n) { let i = this.aIdx.get(n); if (i === undefined) { i = this.artists.push(n) - 1; this.aIdx.set(n, i); } return i; }
  album(n, a) {
    const key = `${a}\u0000${n}`;
    let i = this.alIdx.get(key);
    if (i === undefined) { i = this.albums.push(n) - 1; this.albumArtist.push(a); this.alIdx.set(key, i); }
    return i;
  }
  show(n) { let i = this.sIdx.get(n); if (i === undefined) { i = this.shows.push(n) - 1; this.sIdx.set(n, i); } return i; }
  track(n, a, al, u = '') {
    const key = `${a}\u0000${n}\u0000${al}`;
    let i = this.tIdx.get(key);
    if (i === undefined) { i = this.tracks.push({ n, a, al, u }) - 1; this.tIdx.set(key, i); }
    else if (u && !this.tracks[i].u) this.tracks[i].u = u;
    return i;
  }
  push(t, ms, tr, sh, f) {
    const key = `${t}|${ms}|${tr}|${sh}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.rows.push([t, ms, tr, sh, f]);
    return true;
  }
  build(meta) {
    this.rows.sort((x, y) => x[0] - y[0]);
    const n = this.rows.length;
    const plays = { t: new Float64Array(n), ms: new Uint32Array(n), tr: new Int32Array(n), sh: new Int32Array(n), f: new Uint8Array(n) };
    this.rows.forEach((r, i) => { plays.t[i] = r[0]; plays.ms[i] = r[1]; plays.tr[i] = r[2]; plays.sh[i] = r[3]; plays.f[i] = r[4]; });
    return { ...meta, artists: this.artists, albums: this.albums, albumArtist: this.albumArtist, tracks: this.tracks, shows: this.shows, plays };
  }
}

/* ---------------- Parsing ---------------- */
const trackId = (uri) => (uri && uri.startsWith('spotify:track:') ? uri.slice(14) : '');

// Returns {added, skipped} counts.
function ingest(b, entries, extraFlag = 0) {
  let added = 0, skipped = 0;
  if (!Array.isArray(entries)) return { added, skipped };
  for (const e of entries) {
    if (!e || typeof e !== 'object') { skipped++; continue; }
    let t, ms, tr = -1, sh = -1, f = 0;
    if ('ts' in e) {
      // Extended streaming history
      t = Date.parse(e.ts);
      ms = e.ms_played | 0;
      if (e.master_metadata_track_name) {
        const a = b.artist(e.master_metadata_album_artist_name || 'Unknown artist');
        const al = b.album(e.master_metadata_album_album_name || 'Unknown album', a);
        tr = b.track(e.master_metadata_track_name, a, al, trackId(e.spotify_track_uri));
      } else if (e.episode_name || e.episode_show_name) {
        sh = b.show(e.episode_show_name || 'Unknown show');
      } else { skipped++; continue; }
      if (e.skipped) f |= 1;
      if (e.shuffle) f |= 2;
      f |= extraFlag;
    } else if ('endTime' in e) {
      // Basic "Account data" history: endTime is "YYYY-MM-DD HH:mm" in UTC
      t = Date.parse(e.endTime.replace(' ', 'T') + ':00Z');
      ms = e.msPlayed | 0;
      if (e.trackName) {
        const a = b.artist(e.artistName || 'Unknown artist');
        tr = b.track(e.trackName, a, b.album('', a), '');
      } else if (e.episodeName || e.podcastName) {
        sh = b.show(e.podcastName || 'Unknown show');
      } else { skipped++; continue; }
    } else { skipped++; continue; }
    if (!Number.isFinite(t) || ms <= 0) { skipped++; continue; }
    if (b.push(t, ms, tr, sh, f)) added++; else skipped++;
  }
  return { added, skipped };
}

const isHistoryName = (name) => /\.json$/i.test(name) && /(streaming_?history|endsong)/i.test(name.split('/').pop());

/* Minimal ZIP reader (stored + deflate) using the browser's DecompressionStream. */
async function readZip(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid zip file');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!isHistoryName(name)) continue;
    const lnlen = dv.getUint16(local + 26, true), lxlen = dv.getUint16(local + 28, true);
    const start = local + 30 + lnlen + lxlen;
    const data = buf.subarray(start, start + csize);
    let text;
    if (method === 0) text = dec.decode(data);
    else if (method === 8) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      text = await new Response(stream).text();
    } else continue;
    out.push({ name, text });
  }
  return out;
}

export async function importFiles(fileList, existing) {
  const b = Builder.from(existing && existing.source === 'export' ? existing : null);
  const names = new Set(existing?.source === 'export' ? existing.files : []);
  let added = 0, skipped = 0, used = 0;
  const errors = [];
  for (const file of fileList) {
    try {
      let docs = [];
      if (/\.zip$/i.test(file.name)) docs = await readZip(file);
      else if (/\.json$/i.test(file.name)) docs = [{ name: file.name, text: await file.text() }];
      else { errors.push(`${file.name}: not a .zip or .json file`); continue; }
      for (const d of docs) {
        let json;
        try { json = JSON.parse(d.text); } catch { errors.push(`${d.name}: not valid JSON`); continue; }
        const r = ingest(b, json);
        if (r.added + r.skipped > 0) { used++; names.add(d.name.split('/').pop()); }
        added += r.added; skipped += r.skipped;
      }
    } catch (e) { errors.push(`${file.name}: ${e.message}`); }
  }
  const lib = b.build({ source: 'export', importedAt: Date.now(), files: [...names] });
  return { lib, added, skipped, used, errors };
}

/* ---------------- Helpers ---------------- */
export const HOUR = 3_600_000;
export const yearOf = (t) => new Date(t).getFullYear();
export function yearsIn(lib) {
  const p = lib.plays.t;
  if (!p.length) return [];
  const a = yearOf(p[0]), z = yearOf(p[p.length - 1]);
  const ys = [];
  for (let y = z; y >= a; y--) ys.push(y);
  return ys;
}
export function bounds(lib) { const t = lib.plays.t; return t.length ? [t[0], t[t.length - 1]] : [0, 0]; }

// Range keys: 'all' | 'last12' | 'y2024'
export function rangeToSpan(lib, key) {
  const [a, z] = bounds(lib);
  if (key === 'all') return [a, z + 1];
  if (key === 'last12') { const d = new Date(z); d.setFullYear(d.getFullYear() - 1); return [d.getTime(), z + 1]; }
  const y = +key.slice(1);
  return [new Date(y, 0, 1).getTime(), new Date(y + 1, 0, 1).getTime()];
}

function lowerBound(arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; } return lo; }

const monthKey = (d) => d.getFullYear() * 12 + d.getMonth();

/* ---------------- Aggregation ---------------- */
export function aggregate(lib, [from, to]) {
  const p = lib.plays;
  const i0 = lowerBound(p.t, from), i1 = lowerBound(p.t, to);
  const nA = lib.artists.length, nT = lib.tracks.length, nAl = lib.albums.length, nS = lib.shows.length;
  const A = { ms: new Float64Array(nA), plays: new Uint32Array(nA), skips: new Uint32Array(nA), first: new Float64Array(nA).fill(Infinity) };
  const T = { ms: new Float64Array(nT), plays: new Uint32Array(nT), skips: new Uint32Array(nT), first: new Float64Array(nT).fill(Infinity) };
  const Al = { ms: new Float64Array(nAl), plays: new Uint32Array(nAl) };
  const S = { ms: new Float64Array(nS), plays: new Uint32Array(nS) };
  const heat = Array.from({ length: 7 }, () => new Float64Array(24)); // [weekday Mon=0][hour]
  const months = new Map(); // monthKey -> ms (music)
  const days = new Set();
  let musicMs = 0, podMs = 0, plays = 0, skips = 0, shuffles = 0, counted = 0;

  for (let i = i0; i < i1; i++) {
    const ms = p.ms[i], t = p.t[i] - ms; // start of play
    const d = new Date(t);
    const tr = p.tr[i];
    days.add(d.getFullYear() * 400 + d.getMonth() * 32 + d.getDate());
    if (tr >= 0) {
      const track = lib.tracks[tr];
      musicMs += ms;
      const full = ms >= MIN_PLAY_MS;
      const sk = (p.f[i] & 1) === 1;
      T.ms[tr] += ms; A.ms[track.a] += ms; Al.ms[track.al] += ms;
      if (full) { T.plays[tr]++; A.plays[track.a]++; Al.plays[track.al]++; plays++; }
      if (sk) { T.skips[tr]++; A.skips[track.a]++; skips++; }
      if (p.f[i] & 2) shuffles++;
      if (!(p.f[i] & 12)) counted++; // Last.fm / live plays carry no skip info
      if (t < A.first[track.a]) A.first[track.a] = t;
      if (t < T.first[tr]) T.first[tr] = t;
      heat[(d.getDay() + 6) % 7][d.getHours()] += ms;
      const mk = monthKey(d);
      months.set(mk, (months.get(mk) || 0) + ms);
    } else if (p.sh[i] >= 0) {
      podMs += ms; S.ms[p.sh[i]] += ms;
      if (ms >= MIN_PLAY_MS) S.plays[p.sh[i]]++;
    }
  }
  let nArtists = 0, nTracks = 0;
  for (let i = 0; i < nA; i++) if (A.ms[i] > 0) nArtists++;
  for (let i = 0; i < nT; i++) if (T.ms[i] > 0) nTracks++;
  return { from, to, i0, i1, A, T, Al, S, heat, months, days: days.size, musicMs, podMs, plays, skips, shuffles, counted, nArtists, nTracks };
}

export function topN(arr, n, filter) {
  const idx = [];
  for (let i = 0; i < arr.length; i++) if (arr[i] > 0 && (!filter || filter(i))) idx.push(i);
  idx.sort((x, y) => arr[y] - arr[x]);
  return idx.slice(0, n);
}

// Month buckets between from..to, filled with zeros where empty.
export function monthSeries(agg, lib) {
  const [a, z] = bounds(lib);
  const from = Math.max(agg.from, a), to = Math.min(agg.to - 1, z);
  const out = [];
  if (to < from) return out;
  let mk = monthKey(new Date(from));
  const end = monthKey(new Date(to));
  for (; mk <= end; mk++) out.push({ key: mk, year: Math.floor(mk / 12), month: mk % 12, ms: agg.months.get(mk) || 0 });
  return out;
}

// Artists first heard (ever) inside the span: "discoveries".
export function discoveries(lib, agg) {
  const firstEver = new Float64Array(lib.artists.length).fill(Infinity);
  const p = lib.plays;
  for (let i = 0; i < p.t.length; i++) {
    const tr = p.tr[i];
    if (tr < 0 || p.ms[i] < MIN_PLAY_MS) continue;
    const a = lib.tracks[tr].a;
    if (firstEver[a] === Infinity) firstEver[a] = p.t[i];
  }
  const out = [];
  for (let a = 0; a < firstEver.length; a++) if (firstEver[a] >= agg.from && firstEver[a] < agg.to) out.push(a);
  return out;
}

// Per-artist monthly listening (for the artist sheet).
export function artistDetail(lib, artistIdx) {
  const p = lib.plays;
  const months = new Map();
  const tracks = new Map();
  let ms = 0, plays = 0, first = Infinity, last = 0;
  for (let i = 0; i < p.t.length; i++) {
    const tr = p.tr[i];
    if (tr < 0 || lib.tracks[tr].a !== artistIdx) continue;
    const m = p.ms[i];
    const d = new Date(p.t[i] - m);
    const mk = monthKey(d);
    months.set(mk, (months.get(mk) || 0) + m);
    tracks.set(tr, (tracks.get(tr) || 0) + m);
    ms += m; if (m >= MIN_PLAY_MS) plays++;
    if (p.t[i] < first) first = p.t[i];
    if (p.t[i] > last) last = p.t[i];
  }
  return { months, tracks, ms, plays, first, last };
}

/* Genre weights: each artist's time split evenly across its genres. */
export function genreTotals(lib, agg, genreMap) {
  const g = new Map();
  let covered = 0;
  for (let a = 0; a < lib.artists.length; a++) {
    const ms = agg.A.ms[a];
    if (!ms) continue;
    const gs = genreMap[lib.artists[a]]?.g;
    if (!gs || !gs.length) continue;
    covered += ms;
    const share = ms / gs.length;
    for (const name of gs) g.set(name, (g.get(name) || 0) + share);
  }
  return { totals: g, covered };
}

// Genre share per period (year, or month when span ≤ ~2 years).
export function genreTrend(lib, span, genreMap, genres, byMonth) {
  const p = lib.plays;
  const i0 = lowerBound(p.t, span[0]), i1 = lowerBound(p.t, span[1]);
  const idx = new Map(genres.map((g, i) => [g, i]));
  const periods = new Map();
  for (let i = i0; i < i1; i++) {
    const tr = p.tr[i];
    if (tr < 0) continue;
    const gs = genreMap[lib.artists[lib.tracks[tr].a]]?.g;
    if (!gs || !gs.length) continue;
    const d = new Date(p.t[i] - p.ms[i]);
    const key = byMonth ? monthKey(d) : d.getFullYear();
    let row = periods.get(key);
    if (!row) { row = new Float64Array(genres.length + 1); periods.set(key, row); }
    const share = p.ms[i] / gs.length;
    for (const name of gs) {
      const k = idx.get(name);
      row[k === undefined ? genres.length : k] += share;
    }
  }
  return [...periods.entries()].sort((x, y) => x[0] - y[0]);
}

/* ---------------- Formatting ---------------- */
export function fmtDuration(ms) {
  const h = ms / HOUR;
  if (h >= 100) return `${Math.round(h).toLocaleString()} h`;
  if (h >= 10) return `${h.toFixed(0)} h`;
  if (h >= 1) return `${h.toFixed(1)} h`;
  const m = Math.round(ms / 60000);
  return `${m} min`;
}
export const fmtInt = (n) => Math.round(n).toLocaleString();
export const fmtCompact = (n) => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
export const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
export const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString(undefined, { month: 'short' }));
export const fmtMonth = (mk) => `${MONTHS[mk % 12]} ${Math.floor(mk / 12)}`;

/* ---------------- Merging Last.fm scrobbles ----------------
   The Spotify export is authoritative for the span it covers (it has exact play lengths and skips).
   Scrobbles before and after that span are added on top. Last.fm has no play length, so each
   scrobble gets the typical length of that track from the export, or of that artist, or 3.5 min. */
export const FLAG_LASTFM = 4;
const DEFAULT_TRACK_MS = 210_000;
const normKey = (s) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\s*[([].*?(remaster|feat|ft\.|with |version|edit|mix|live|mono|stereo).*?[)\]]/g, '')
  .replace(/\s+-\s+.*(remaster|version|edit|mix|live|mono).*$/, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();

export const FLAG_LIVE = 8;

/* Combine sources into one library:
   - base: the Spotify export (authoritative for the dates it covers)
   - live: entries in export format from the hourly collector / the app's own recently-played sync
   - lfm:  Last.fm scrobble store
   Live plays are used outside the export's span; Last.fm only fills what neither covers. */
export function mergeSources(base, { live = [], lfm = null } = {}) {
  const hasBase = base && base.source === 'export';
  const b = Builder.from(hasBase ? base : null);
  const [spanA, spanZ] = hasBase && base.plays.t.length ? [base.plays.t[0] - base.plays.ms[0], base.plays.t[base.plays.t.length - 1]] : [Infinity, -Infinity];

  let liveFirst = Infinity, liveAdded = 0;
  if (live.length) {
    const outside = live.filter((e) => { const t = Date.parse(e.ts); if (t < liveFirst) liveFirst = t; return !(t >= spanA && t <= spanZ); });
    liveAdded = ingest(b, outside, FLAG_LIVE).added;
  }
  const lib = lfm?.t.length ? addLastfm(b, base, hasBase, [spanA, spanZ], lfm, liveFirst) : null;
  const out = b.build({ source: hasBase ? 'export' : liveAdded ? 'live' : 'lastfm', importedAt: base?.importedAt || Date.now(), files: hasBase ? base.files : [] });
  out.sources = { export: !!hasBase, live: liveAdded, lastfm: lib?.added || 0, lastfmInSpan: lib?.inSpan || 0, exportSpan: hasBase ? [spanA, spanZ] : null };
  if (!hasBase && !liveAdded && !lib?.added) out.source = 'empty';
  return out;
}

function addLastfm(b, base, hasBase, [spanA, spanZ], store, liveFirst) {

  // Lookups from the export: normalized artist / track -> index, typical durations.
  const artistByKey = new Map(), trackByKey = new Map();
  const trackMs = new Map(), artistMs = new Map();
  if (hasBase) {
    base.artists.forEach((n, i) => artistByKey.set(normKey(n), i));
    base.tracks.forEach((t, i) => { const k = `${t.a}|${normKey(t.n)}`; if (!trackByKey.has(k)) trackByKey.set(k, i); });
    const p = base.plays, perTrack = new Map();
    for (let i = 0; i < p.t.length; i++) {
      const tr = p.tr[i];
      if (tr < 0 || p.ms[i] < 60_000 || (p.f[i] & 1)) continue; // full, unskipped plays only
      (perTrack.get(tr) || perTrack.set(tr, []).get(tr)).push(p.ms[i]);
    }
    const perArtist = new Map();
    for (const [tr, arr] of perTrack) {
      arr.sort((x, y) => x - y);
      const med = arr[arr.length >> 1];
      trackMs.set(tr, med);
      const a = base.tracks[tr].a;
      (perArtist.get(a) || perArtist.set(a, []).get(a)).push(med);
    }
    for (const [a, arr] of perArtist) artistMs.set(a, arr.reduce((x, y) => x + y, 0) / arr.length);
  }

  let added = 0, inSpan = 0;
  const s = store;
  for (let i = 0; i < s.t.length; i++) {
    const start = s.t[i] * 1000;
    if ((start >= spanA && start <= spanZ) || start >= liveFirst - 600_000) { inSpan++; continue; }
    const artistName = s.pool[s.a[i]], trackName = s.pool[s.tr[i]], albumName = s.pool[s.al[i]];
    const ak = normKey(artistName);
    let a = artistByKey.get(ak);
    if (a === undefined) { a = b.artist(artistName); artistByKey.set(ak, a); }
    const tk = `${a}|${normKey(trackName)}`;
    let tr = trackByKey.get(tk);
    if (tr === undefined) { tr = b.track(trackName, a, b.album(albumName, a), ''); trackByKey.set(tk, tr); }
    const ms = trackMs.get(tr) || artistMs.get(a) || DEFAULT_TRACK_MS;
    if (b.push(start + ms, Math.round(ms), tr, -1, FLAG_LASTFM)) added++;
  }
  return { added, inSpan };
}

// Stretches of at least `minDays` with no plays at all (e.g. a scrobbler that stopped).
export function findGaps(lib, minDays = 14) {
  const t = lib.plays.t, out = [];
  for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] >= minDays * 86_400_000) out.push([t[i - 1], t[i]]);
  return out;
}
