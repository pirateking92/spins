// Deterministic, fictional listening history so the app can be explored before a real export arrives.
// All artists, albums and tracks here are invented.

function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const ARTISTS = [
  ['Velvet Static', ['indie rock', 'shoegaze']], ['Mara Lune', ['indie pop', 'bedroom pop']], ['The Paper Lanterns', ['indie folk']],
  ['Northbound Owls', ['indie folk', 'chamber pop']], ['Kilo Saint', ['hip hop', 'rap']], ['Juno Vale', ['r&b', 'neo soul']],
  ['Glass Harbour', ['dream pop', 'shoegaze']], ['Ottoline', ['art pop']], ['Desert Radio', ['psychedelic rock', 'indie rock']],
  ['Low Orbit', ['electronic', 'downtempo']], ['Pixel Monsoon', ['electronic', 'house']], ['Sable & Rye', ['alt country', 'americana']],
  ['Cassette Ghosts', ['synthwave', 'electronic']], ['Ivy Marlowe', ['singer-songwriter', 'indie folk']], ['Brass Atlas', ['jazz', 'nu jazz']],
  ['Tamsin Rook', ['pop']], ['Neon Prairie', ['pop', 'dance pop']], ['Hollow Coast', ['post-rock']], ['Ruby Okafor', ['afrobeats', 'r&b']],
  ['Saint Ember', ['alternative rock']], ['Moth Choir', ['ambient', 'post-rock']], ['Lucid Fern', ['lo-fi', 'chillhop']],
  ['Orchid District', ['k-pop', 'pop']], ['Felix Arden', ['classical', 'modern classical']], ['The Weather Rooms', ['indie rock', 'post-punk']],
  ['Coral Avenue', ['indie pop']], ['Grey Market', ['hip hop', 'trap']], ['Halcyon Drive', ['synthwave']], ['Pine & Polaroid', ['indie folk', 'singer-songwriter']],
  ['Dahlia Sound', ['neo soul', 'jazz']], ['Riot Hymnal', ['punk', 'post-punk']], ['Echo Lab', ['techno', 'electronic']],
  ['Vera Lumen', ['dream pop']], ['Copper Tides', ['funk', 'soul']], ['Kite Season', ['emo', 'indie rock']], ['Amber Quay', ['bossa nova', 'jazz']],
  ['Small Planets', ['bedroom pop', 'lo-fi']], ['Wolf Parlour', ['garage rock']], ['Selene Park', ['pop', 'r&b']], ['Fable Street', ['britpop', 'alternative rock']],
  ['Tidewater', ['ambient', 'electronic']], ['Ozzie Blume', ['country', 'americana']], ['Night Ferry', ['post-punk', 'darkwave']], ['Lumen Youth', ['house', 'dance pop']],
];
const WORDS = ['Afterglow', 'Paper Moon', 'Static', 'Harbour Lights', 'Slow Motion', 'Northern', 'Gold Rush', 'Weightless', 'Satellites', 'Undertow', 'Saltwater',
  'Midnight Drive', 'Cathedral', 'Small Hours', 'Neon', 'Wildflower', 'Telescope', 'Glasshouse', 'Echoes', 'Daydream', 'Ferris Wheel', 'Monsoon', 'Lanterns',
  'Polaroid', 'Undercurrent', 'Velvet', 'Paperweight', 'Comet', 'Hourglass', 'Cinnamon', 'Tidal', 'Feverdream', 'Postcards', 'Driftwood', 'Static Bloom',
  'Low Tide', 'Copper', 'Halo', 'Overpass', 'Quiet Riot', 'Gravity', 'Sundial', 'Blue Hour', 'Kerosene', 'Atlas', 'Orbit', 'Firefly', 'Wavelength'];
const SHOWS = ['The Long Read Aloud', 'Science, Slowly', 'Two Friends Talk Film'];

export function generateSample() {
  const r = rng(20240611);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const artists = [], albums = [], albumArtist = [], tracks = [], genreMap = {};
  ARTISTS.forEach(([name, g], ai) => {
    artists.push(name);
    genreMap[name] = { id: null, g, img: '' };
    const nAlb = 2 + Math.floor(r() * 3);
    for (let k = 0; k < nAlb; k++) {
      const al = albums.push(`${pick(WORDS)}${r() < 0.3 ? ' (Deluxe)' : ''}`) - 1;
      albumArtist.push(ai);
      const nTr = 6 + Math.floor(r() * 7);
      for (let j = 0; j < nTr; j++) tracks.push({ n: `${pick(WORDS)}${r() < 0.25 ? ` ${pick(WORDS)}` : ''}`, a: ai, al, u: '', w: 0.2 + r() ** 2 * 3 });
    }
  });
  // Each artist has a "phase" when they're in heavy rotation, plus a baseline.
  const start = new Date(2021, 2, 1).getTime(), end = new Date(2025, 10, 28).getTime();
  const span = end - start;
  const prof = artists.map(() => ({ peak: start + r() * span, width: span * (0.08 + r() * 0.35), base: 0.05 + r() ** 3 * 0.6, amp: 0.3 + r() * 2.5 }));
  const tracksBy = artists.map(() => []);
  tracks.forEach((t, i) => tracksBy[t.a].push(i));

  const T = [], MS = [], TR = [], SH = [], F = [];
  for (let day = start; day < end; day += 86_400_000) {
    const d = new Date(day);
    const wd = d.getDay();
    const yearBoost = 1 + (d.getFullYear() - 2021) * 0.12;
    const nSessions = Math.floor((wd === 0 || wd === 6 ? 2.4 : 3) * (0.5 + r()) * yearBoost);
    const weights = prof.map((p) => p.base + p.amp * Math.exp(-(((day - p.peak) / p.width) ** 2)));
    const wsum = weights.reduce((a, b) => a + b, 0);
    for (let sIdx = 0; sIdx < nSessions; sIdx++) {
      const hourPool = wd === 0 || wd === 6 ? [10, 11, 12, 14, 15, 16, 19, 20, 21, 22, 23] : [7, 8, 8, 9, 12, 13, 17, 18, 18, 19, 21, 22];
      let t = day + pick(hourPool) * 3_600_000 + Math.floor(r() * 3_600_000);
      if (r() < 0.06) { // podcast episode
        const ms = (20 + r() * 40) * 60_000;
        T.push(t + ms); MS.push(ms); TR.push(-1); SH.push(Math.floor(r() * SHOWS.length)); F.push(0);
        continue;
      }
      // a session focuses on 1–3 artists
      const focus = [];
      for (let k = 0; k < 1 + Math.floor(r() * 3); k++) {
        let x = r() * wsum, a = 0;
        while ((x -= weights[a]) > 0 && a < weights.length - 1) a++;
        focus.push(a);
      }
      const len = 4 + Math.floor(r() * 14);
      const shuffle = r() < 0.45;
      for (let k = 0; k < len; k++) {
        const pool = tracksBy[pick(focus)];
        let x = r() * pool.reduce((a, i) => a + tracks[i].w, 0), j = 0;
        while ((x -= tracks[pool[j]].w) > 0 && j < pool.length - 1) j++;
        const tr = pool[j];
        const full = 150_000 + Math.floor(r() * 120_000);
        const skipped = r() < 0.16;
        const ms = skipped ? Math.floor(2000 + r() * 40_000) : full;
        t += ms;
        T.push(t); MS.push(ms); TR.push(tr); SH.push(-1); F.push((skipped ? 1 : 0) | (shuffle ? 2 : 0));
        t += 1000;
      }
    }
  }
  const order = T.map((_, i) => i).sort((x, y) => T[x] - T[y]);
  const lib = {
    source: 'sample', importedAt: Date.now(), files: [],
    artists, albums, albumArtist, shows: SHOWS,
    tracks: tracks.map(({ n, a, al, u }) => ({ n, a, al, u })),
    plays: {
      t: Float64Array.from(order, (i) => T[i]), ms: Uint32Array.from(order, (i) => MS[i]),
      tr: Int32Array.from(order, (i) => TR[i]), sh: Int32Array.from(order, (i) => SH[i]), f: Uint8Array.from(order, (i) => F[i]),
    },
  };
  return { lib, genreMap };
}
