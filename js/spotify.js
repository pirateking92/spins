// Spotify sign-in (Authorization Code + PKCE, no server needed) and genre lookup.
// Tokens stay in this browser's localStorage.

const AUTH = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const LS_CLIENT = 'spins.clientId', LS_TOKEN = 'spins.token';
const SCOPES = 'user-top-read user-read-recently-played user-read-currently-playing';
const COLLECTOR_SCOPES = 'user-read-recently-played';

export const redirectUri = () => location.origin + location.pathname;
export const getClientId = () => localStorage.getItem(LS_CLIENT) || '';
export const setClientId = (id) => localStorage.setItem(LS_CLIENT, id.trim());
const getToken = () => { try { return JSON.parse(localStorage.getItem(LS_TOKEN)); } catch { return null; } };
const saveToken = (t) => localStorage.setItem(LS_TOKEN, JSON.stringify(t));
export const isLoggedIn = () => !!getToken()?.refresh_token || (getToken()?.expires_at > Date.now());
export const logout = () => localStorage.removeItem(LS_TOKEN);
export const hasScope = (sc) => (getToken()?.scope || '').split(' ').includes(sc);

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

// purpose 'collector' creates a separate refresh token for the hourly GitHub collector;
// it is shown once for copying and never used by this app.
export async function login({ purpose = 'app' } = {}) {
  const clientId = getClientId();
  if (!clientId) throw new Error('Add your Spotify Client ID first.');
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = randomString(16);
  sessionStorage.setItem('spins.pkce', JSON.stringify({ verifier, state, hash: location.hash, purpose }));
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri(),
    code_challenge_method: 'S256', code_challenge: challenge, state, scope: purpose === 'collector' ? COLLECTOR_SCOPES : SCOPES,
    ...(purpose === 'collector' ? { show_dialog: 'true' } : {}),
  });
  location.assign(`${AUTH}?${q}`);
}

async function tokenRequest(body) {
  const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error_description || j.error || `Token request failed (${r.status})`);
  return j;
}
function store(j, prev) {
  const t = { access_token: j.access_token, refresh_token: j.refresh_token || prev?.refresh_token, expires_at: Date.now() + (j.expires_in - 60) * 1000, scope: j.scope ?? prev?.scope ?? '' };
  saveToken(t);
  return t;
}

// Call on page load. Returns {ok, error, hash} if this load is a redirect back from Spotify.
export async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  const saved = JSON.parse(sessionStorage.getItem('spins.pkce') || 'null');
  sessionStorage.removeItem('spins.pkce');
  const hash = saved?.hash || '#genres';
  history.replaceState(null, '', redirectUri() + hash);
  if (q.has('error')) return { ok: false, error: q.get('error') === 'access_denied' ? 'Spotify sign-in was cancelled.' : q.get('error'), hash };
  if (!saved || saved.state !== q.get('state')) return { ok: false, error: 'Sign-in state did not match. Please try again.', hash };
  try {
    const j = await tokenRequest({ client_id: getClientId(), grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(), code_verifier: saved.verifier });
    if (saved.purpose === 'collector') return { ok: true, hash, collectorToken: j.refresh_token };
    store(j);
    return { ok: true, hash };
  } catch (e) { return { ok: false, error: e.message, hash }; }
}

async function accessToken() {
  let t = getToken();
  if (!t) throw new ApiError('Not signed in to Spotify.', 401);
  if (t.expires_at <= Date.now()) {
    if (!t.refresh_token) { logout(); throw new ApiError('Spotify session expired. Sign in again.', 401); }
    try { t = store(await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: getClientId() }), t); }
    catch (e) { logout(); throw new ApiError('Spotify session expired. Sign in again.', 401); }
  }
  return t.access_token;
}

export class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(path, { signal } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${await accessToken()}` }, signal });
    if (r.status === 429) { await sleep((+r.headers.get('Retry-After') || 2) * 1000 + 250); continue; }
    if (r.status === 401 && attempt === 0) { const t = getToken(); if (t) { t.expires_at = 0; saveToken(t); } continue; }
    if (r.status === 404 || r.status === 204) return null;
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new ApiError(j.error?.message || `Spotify API error ${r.status}`, r.status);
    }
    return r.json();
  }
  throw new ApiError('Spotify is rate-limiting requests. Try again in a few minutes.', 429);
}

const norm = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').trim();

/* Look up genres for artists (most-listened first).
   todo: [{ name, trackId }]; cache: { [artistName]: { id, g: [genres], img } } (mutated). */
export async function resolveGenres(todo, cache, { onProgress, onSave, signal } = {}) {
  let done = 0, sinceSave = 0;
  for (const { name, trackId } of todo) {
    if (signal?.aborted) break;
    if (cache[name]) { done++; continue; }
    let artistId = null;
    try {
      if (trackId) {
        const tr = await api(`/tracks/${trackId}`, { signal });
        const arts = tr?.artists || [];
        artistId = (arts.find((a) => norm(a.name) === norm(name)) || arts[0])?.id || null;
      }
      if (!artistId) {
        const res = await api(`/search?${new URLSearchParams({ q: name, type: 'artist', limit: '5' })}`, { signal });
        const items = res?.artists?.items || [];
        artistId = (items.find((a) => norm(a.name) === norm(name)) || null)?.id || null;
      }
      if (artistId) {
        const a = await api(`/artists/${artistId}`, { signal });
        cache[name] = { id: artistId, g: a?.genres || [], img: a?.images?.at(-1)?.url || a?.images?.[0]?.url || '' };
      } else cache[name] = { id: null, g: [], img: '' };
    } catch (e) {
      if (e.name === 'AbortError') break;
      if (e.status === 401 || e.status === 403 || e.status === 429) { await onSave?.(); throw e; }
      cache[name] = { id: artistId, g: [], img: '', err: true };
    }
    done++; sinceSave++;
    onProgress?.(done, todo.length);
    if (sinceSave >= 15) { sinceSave = 0; await onSave?.(); }
    await sleep(120);
  }
  await onSave?.();
  return done;
}

/* ---------------- Live listening ---------------- */
// Recently played (Spotify keeps the last 50), converted to the export's entry format.
export async function recentlyPlayed({ after } = {}) {
  const q = new URLSearchParams({ limit: '50', ...(after ? { after: String(after) } : {}) });
  const j = await api(`/me/player/recently-played?${q}`);
  return (j?.items || []).filter((it) => it.track && it.played_at).map((it) => {
    const ms = Date.parse(it.played_at);
    return {
      ts: new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
      ms_played: it.track.duration_ms || 0,
      master_metadata_track_name: it.track.name,
      master_metadata_album_artist_name: it.track.artists?.[0]?.name || null,
      master_metadata_album_album_name: it.track.album?.name || null,
      spotify_track_uri: it.track.uri,
      source: 'spins-app',
    };
  });
}

export async function nowPlaying() {
  if (!hasScope('user-read-currently-playing')) return null;
  const j = await api('/me/player/currently-playing?additional_types=episode');
  const it = j?.item;
  if (!it || !j.is_playing) return null;
  const isEp = it.type === 'episode';
  const imgs = (isEp ? it.images : it.album?.images) || [];
  return {
    track: it.name,
    artist: isEp ? it.show?.name || '' : (it.artists || []).map((a) => a.name).join(', '),
    album: isEp ? '' : it.album?.name || '',
    image: (imgs.find((i) => i.width && i.width <= 300) || imgs.at(-1) || {}).url || '',
    progress: j.progress_ms, duration: it.duration_ms,
  };
}
