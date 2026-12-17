// Last.fm: read your scrobbles (full history, then incremental), what's playing now, and artist tags.
// Only read-only API methods are used, so an API key is enough (no Last.fm sign-in).

const API = 'https://ws.audioscrobbler.com/2.0/';
const LS = 'spins.lastfm'; // { user, key, syncedAt }

export const getConfig = () => { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch { return {}; } };
export const setConfig = (c) => localStorage.setItem(LS, JSON.stringify({ ...getConfig(), ...c }));
export const clearConfig = () => localStorage.removeItem(LS);
export const isConfigured = () => { const c = getConfig(); return !!(c.user && c.key); };

export class LastfmError extends Error { constructor(msg, code) { super(msg); this.code = code; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MESSAGES = {
  6: 'Last.fm couldn’t find that username.',
  10: 'That Last.fm API key isn’t valid.',
  17: 'This Last.fm profile hides its recent listening. Turn off “Hide recent listening” in Last.fm’s privacy settings.',
  26: 'This Last.fm API key has been suspended.',
};

async function call(params, { signal } = {}) {
  const { user, key } = getConfig();
  const q = new URLSearchParams({ ...params, api_key: key, format: 'json' });
  if (!('user' in params) && params.method.startsWith('user.')) q.set('user', user);
  for (let attempt = 0; attempt < 5; attempt++) {
    let r;
    try { r = await fetch(`${API}?${q}`, { signal }); }
    catch (e) { if (e.name === 'AbortError') throw e; await sleep(1500 * (attempt + 1)); continue; }
    const j = await r.json().catch(() => null);
    if (j && j.error) {
      if (j.error === 29 || j.error === 11 || j.error === 16 || j.error === 8) { await sleep(2000 * (attempt + 1)); continue; } // rate limit / temporary
      throw new LastfmError(MESSAGES[j.error] || j.message || `Last.fm error ${j.error}`, j.error);
    }
    if (!r.ok || !j) { await sleep(1500 * (attempt + 1)); continue; }
    return j;
  }
  throw new LastfmError('Last.fm isn’t responding right now. Try again in a few minutes.', 0);
}

/* Scrobble store (kept in IndexedDB by the caller):
   { user, pool: [strings], t: [unix seconds, start of play], a: [pool idx], tr: [pool idx], al: [pool idx], until: newest unix seconds } */
export function emptyStore(user) { return { user, pool: [], t: [], a: [], tr: [], al: [], until: 0 }; }

function adder(store) {
  const idx = new Map(store.pool.map((s, i) => [s, i]));
  const seen = new Set(store.t.map((t, i) => `${t}|${store.a[i]}|${store.tr[i]}`));
  const intern = (s) => { let i = idx.get(s); if (i === undefined) { i = store.pool.push(s) - 1; idx.set(s, i); } return i; };
  return (item) => {
    if (item['@attr']?.nowplaying || !item.date?.uts) return false;
    const t = +item.date.uts;
    const a = intern(item.artist?.['#text'] || item.artist?.name || 'Unknown artist');
    const tr = intern(item.name || 'Unknown track');
    const al = intern(item.album?.['#text'] || '');
    const k = `${t}|${a}|${tr}`;
    if (seen.has(k)) return false;
    seen.add(k);
    store.t.push(t); store.a.push(a); store.tr.push(tr); store.al.push(al);
    if (t > store.until) store.until = t;
    return true;
  };
}

/* Fetch everything newer than store.until. Pages are walked oldest-first so an interrupted
   sync can resume from `until` without leaving gaps. Returns number of new scrobbles. */
export async function sync(store, { onProgress, onSave, signal } = {}) {
  const add = adder(store);
  const from = store.until ? store.until + 1 : undefined;
  const base = { method: 'user.getrecenttracks', limit: '200', ...(from ? { from: String(from) } : {}) };
  const first = await call({ ...base, page: '1' }, { signal });
  const attr = first.recenttracks?.['@attr'] || {};
  const pages = Math.max(1, +attr.totalPages || 1);
  const total = +attr.total || 0;
  let added = 0, done = 0;
  const firstItems = [].concat(first.recenttracks?.track || []);
  for (let p = pages; p >= 1; p--) {
    if (signal?.aborted) break;
    const items = p === 1 ? firstItems : [].concat((await call({ ...base, page: String(p) }, { signal })).recenttracks?.track || []);
    // within a page items are newest-first; add oldest first
    for (let i = items.length - 1; i >= 0; i--) if (add(items[i])) added++;
    done++;
    onProgress?.(done, pages, total);
    if (done % 15 === 0) await onSave?.();
    if (p > 1) await sleep(220); // stay under Last.fm's ~5 requests/second
  }
  await onSave?.();
  return added;
}

// What's playing right now (or null).
export async function nowPlaying({ signal } = {}) {
  const j = await call({ method: 'user.getrecenttracks', limit: '1' }, { signal });
  const item = [].concat(j.recenttracks?.track || [])[0];
  if (!item?.['@attr']?.nowplaying) return null;
  return {
    track: item.name, artist: item.artist?.['#text'] || '', album: item.album?.['#text'] || '',
    image: (item.image || []).map((x) => x['#text']).filter(Boolean).at(-1) || '',
    url: item.url,
  };
}

/* Artist tags as genres. Last.fm tags are crowd-sourced, so non-genre tags are dropped. */
const NOT_GENRE = new Set(['seen live', 'favorites', 'favourite', 'favorite', 'favourites', 'favorite artists', 'love', 'loved', 'awesome', 'beautiful',
  'female vocalists', 'male vocalists', 'female vocalist', 'male vocalist', 'female', 'male', 'singer', 'vocalists', 'all', 'spotify',
  'british', 'american', 'canadian', 'australian', 'uk', 'usa', 'english', 'swedish', 'german', 'french', 'irish', 'scottish', 'japanese', 'korean',
  'icelandic', 'norwegian', 'danish', 'finnish', 'dutch', 'belgian', 'italian', 'spanish', 'brazilian', 'mexican', 'new zealand', 'welsh',
  'london', 'manchester', 'new york', 'los angeles', 'brooklyn', 'my music', 'under 2000 listeners', 'albums i own', 'check out', 'fip', 'bbc radio 1',
  'guitar', 'piano', 'chill', 'mellow', 'relax', 'sad', 'happy', 'party', 'sexy', 'cool', 'catchy', 'amazing', 'good', 'great', 'best']);
const tidy = (t) => t.toLowerCase().trim().replace(/\s+/g, ' ');
const isGenre = (t) => t.length > 1 && t.length <= 30 && !NOT_GENRE.has(t) && !/^\d{2,4}s?$/.test(t) && !/^(seen|my |i |best of|top )/.test(t);

export async function artistGenres(name, { signal } = {}) {
  const j = await call({ method: 'artist.gettoptags', artist: name, autocorrect: '1' }, { signal });
  const tags = [].concat(j.toptags?.tag || []);
  const top = +tags[0]?.count || 0;
  const out = [];
  for (const t of tags) {
    const g = tidy(t.name || '');
    if (+t.count < Math.max(10, top * 0.25)) break;
    if (isGenre(g) && !out.includes(g)) out.push(g);
    if (out.length === 3) break;
  }
  return out;
}

export async function resolveGenres(names, cache, { onProgress, onSave, signal } = {}) {
  let done = 0;
  for (const name of names) {
    if (signal?.aborted) break;
    try { cache[name] = { ...(cache[name] || {}), g: await artistGenres(name, { signal }), src: 'lastfm' }; }
    catch (e) {
      if (e.name === 'AbortError') break;
      if (e.code === 6) cache[name] = { ...(cache[name] || {}), g: [], src: 'lastfm' }; // artist unknown
      else { await onSave?.(); throw e; }
    }
    done++;
    onProgress?.(done, names.length);
    if (done % 20 === 0) await onSave?.();
    await sleep(220);
  }
  await onSave?.();
  return done;
}
