/**
 * 🛠️ Track resolver.
 *
 * 1. Reads the Spotify embed page for the "Heard in Apple Ads" playlist
 *    (public __NEXT_DATA__ JSON — no API key needed).
 * 2. For each track, searches YouTube once ("title artist song") and takes
 *    the top result's videoId. Reads only the first bytes of each results
 *    page (the top hit repeats dozens of times before the page ends), then
 *    aborts the download. Cached in scripts/yt-cache.json — reruns resume.
 *
 * Run:  node scripts/build-tracks.mjs [--force]
 * Output: src/data/tracks.json
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLAYLIST_ID = '5K6m6q0bHdhQFoWV5Gr2rT';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const cachePath = join(root, 'scripts', 'yt-cache.json');
const CONCURRENCY = 5;
const force = process.argv.includes('--force');

async function fetchSpotifyTracks() {
  const res = await fetch(`https://open.spotify.com/embed/playlist/${PLAYLIST_ID}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
  });
  if (!res.ok) throw new Error(`Spotify embed fetch failed: ${res.status}`);
  const html = await res.text();
  const m = html.match(
    /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
  );
  if (!m) throw new Error('Could not find __NEXT_DATA__ in the Spotify embed page');
  const data = JSON.parse(m[1]);
  const entity = data?.props?.pageProps?.state?.data?.entity;
  if (!entity?.trackList?.length) throw new Error('No trackList in Spotify embed data');
  return entity.trackList;
}

/**
 * Search YouTube and return the top videoId. Streams the response and aborts
 * once one id has repeated enough to be clearly the top result (~3 hits),
 * which saves ~1.2MB per search.
 */
async function resolveYouTubeId(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: 'CONSENT=YES+cb',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`search ${res.status}`);
  if (!res.body) throw new Error('no body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const counts = new Map();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const m of buf.matchAll(/"videoId":"([-_A-Za-z0-9]{11})"/g)) {
        counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
        if (counts.get(m[1]) >= 3) {
          await reader.cancel().catch(() => {});
          return m[1];
        }
      }
      buf = buf.slice(-200); // drop processed bytes, keep tail for split matches
      if (buf.length > 2_000_000) throw new Error('page too large');
    }
  } finally {
    reader.releaseLock?.();
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!best) throw new Error('no videoId');
  return best;
}

const tracksRawAll = await fetchSpotifyTracks();
// The embed data can repeat entries; keep unique songs in playlist order.
const seen = new Set();
const tracksRaw = tracksRawAll.filter((t) => {
  const key = `${t.title}::${t.subtitle}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});
console.log(`${tracksRawAll.length} entries → ${tracksRaw.length} unique tracks`);
const cache = existsSync(cachePath) ? JSON.parse(await readFile(cachePath, 'utf8')) : {};

const tasks = tracksRaw.map((t) => ({
  title: t.title,
  artist: t.subtitle,
  spotifyId: t.uri?.split(':').pop() ?? null,
  durationSec: t.duration ? Math.round(t.duration / 1000) : null,
  query: `${t.title} ${t.subtitle}`.trim(),
}));

const tracks = [];
const failed = [];
let done = 0;

async function worker(queue) {
  while (queue.length) {
    const t = queue.shift();
    try {
      t.videoId = force ? await resolveYouTubeId(t.query) : (cache[t.query] ?? (await resolveYouTubeId(t.query)));
      cache[t.query] = t.videoId;
      if (t.spotifyId) t.cover = await fetchCover(t.spotifyId);
      tracks.push(t);
    } catch (err) {
      failed.push({ query: t.query, reason: String(err.message ?? err) });
    }
    done++;
    if (done % 10 === 0) {
      console.log(`  ${done}/${tasks.length}…`);
      await writeFile(cachePath, JSON.stringify(cache, null, 2)); // resume-safe
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

/** Album cover via Spotify's public oEmbed (no key). */
async function fetchCover(spotifyId) {
  const res = await fetch(
    `https://open.spotify.com/oembed?url=https://open.spotify.com/track/${spotifyId}`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) },
  );
  if (!res.ok) throw new Error(`oembed ${res.status}`);
  const j = await res.json();
  return j.thumbnail_url ?? null;
}

const queue = [...tasks];
await Promise.all(
  Array.from({ length: CONCURRENCY }, () => worker(queue)),
);

await writeFile(cachePath, JSON.stringify(cache, null, 2));

tracks.sort(
  (a, b) =>
    tasks.findIndex((t) => t.query === a.query) - tasks.findIndex((t) => t.query === b.query),
);

const outDir = join(root, 'src', 'data');
await mkdir(outDir, { recursive: true });
await writeFile(
  join(outDir, 'tracks.json'),
  JSON.stringify(
    {
      source: {
        playlist: `https://open.spotify.com/playlist/${PLAYLIST_ID}`,
        name: 'Heard in Apple Ads',
        scrapedAt: new Date().toISOString(),
      },
      tracks,
    },
    null,
    2,
  ),
);

console.log(`✔ ${tracks.length} tracks resolved → src/data/tracks.json`);
if (failed.length) {
  console.warn(`⚠ ${failed.length} failed:`);
  for (const f of failed.slice(0, 10)) console.warn(`  - ${f.query}: ${f.reason}`);
}
