// Reads the private "spins-data" GitHub repo filled by the hourly collector.
// Uses a fine-grained, read-only GitHub token that only this browser keeps.

const LS = 'spins.cloud'; // { repo: 'owner/name', token }
const API = 'https://api.github.com';

export const getConfig = () => { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch { return {}; } };
export const setConfig = (c) => localStorage.setItem(LS, JSON.stringify({ ...getConfig(), ...c }));
export const clearConfig = () => localStorage.removeItem(LS);
export const isConfigured = () => { const c = getConfig(); return !!(c.repo && c.token); };

export class CloudError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

async function gh(path, { raw = false } = {}) {
  const { repo, token } = getConfig();
  const r = await fetch(`${API}/repos/${repo}/contents/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    cache: 'no-store',
  });
  if (r.status === 401) throw new CloudError('GitHub rejected the access token. Check it hasn’t expired.', 401);
  if (r.status === 403) throw new CloudError('The GitHub token can’t read this repository. Give it Contents: Read-only access to it.', 403);
  if (r.status === 404) return null;
  if (!r.ok) throw new CloudError(`GitHub error ${r.status}`, r.status);
  return raw ? r.text() : r.json();
}

/* store = { files: { 'YYYY-MM.json': { sha, entries } }, state: {...}, checkedAt }
   Only files whose content changed (by git sha) are downloaded. Returns number of new plays. */
export async function sync(store) {
  const { repo } = getConfig();
  const list = await gh('history');
  if (list === null) {
    const root = await gh('');
    if (root === null) throw new CloudError(`Couldn’t find ${repo}, or the token has no access to it.`, 404);
    return { added: 0, empty: true };
  }
  let added = 0;
  const names = new Set();
  for (const f of list.filter((x) => x.type === 'file' && /^\d{4}-\d{2}\.json$/.test(x.name))) {
    names.add(f.name);
    if (store.files[f.name]?.sha === f.sha) continue;
    const text = await gh(`history/${f.name}`, { raw: true });
    let entries = [];
    try { entries = JSON.parse(text); } catch { continue; }
    added += Math.max(0, entries.length - (store.files[f.name]?.entries.length || 0));
    store.files[f.name] = { sha: f.sha, entries };
  }
  for (const n of Object.keys(store.files)) if (!names.has(n)) delete store.files[n];
  try { store.state = JSON.parse((await gh('state.json', { raw: true })) || '{}'); } catch { /* optional */ }
  delete store.state?.token;
  store.checkedAt = Date.now();
  return { added };
}

export const allEntries = (store) => Object.keys(store?.files || {}).sort().flatMap((k) => store.files[k].entries);
