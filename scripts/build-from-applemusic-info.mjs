/**
 * 🛠️ Track resolver — applemusic.info edition.
 *
 * Source of truth: applemusic.info ("The definitive list of music used by
 * Apple Inc."). Its full table (~2,830 rows) is parsed from the Wayback
 * Machine snapshot, which serves the raw original page without Cloudflare.
 *
 * Two phases, both resumable via caches:
 *   resolve  — for each unique song not already resolved: one YouTube search
 *              (top result -> videoId) + one Deezer lookup (cover, duration).
 *   assemble — merge everything into src/data/tracks.json (no network):
 *              playlist tracks + ami rows + caches.
 *
 * Caches (scripts/yt-cache.json, scripts/cover-cache.json) are keyed by
 * search query, so reruns are incremental and safe to interrupt.
 *
 * Run:    node scripts/build-from-applemusic-info.mjs [--phase=resolve|assemble|all] [--limit=N] [--force]
 * Needs:  /tmp/ami.html (the archived page) — re-download with:
 *   curl -sL 'https://web.archive.org/web/20260108094807id_/http://www.applemusic.info/' -o /tmp/ami.html
 * Output: src/data/tracks.json (assemble phase)
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cachePath = join(root, 'scripts', 'yt-cache.json');
const coverCachePath = join(root, 'scripts', 'cover-cache.json');
const amiPath = process.env.AMI_HTML ?? '/tmp/ami.html';
const CONCURRENCY = 6;
const DELAY_MS = 150;
const phaseArg = process.argv.find((a) => a.startsWith('--phase='));
const phase = phaseArg ? phaseArg.split('=')[1] : 'all';
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.split('=')[1]) : Infinity;
const force = process.argv.includes('--force');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* ------------------------------------------------------- ami html parse */

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function parseAmiRows(html) {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
  const out = [];
  for (const row of rows) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length < 4) continue; // header / filler rows
    const text = (i) => decodeEntities((cells[i] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const date = text(0);
    const where = text(1);
    const title = text(2);
    const artistRaw = text(3);
    const artist = artistRaw && !/please help identify/i.test(artistRaw) ? artistRaw : null;
    if (!title || (!date && !where)) continue;
    // YouTube links in the page point at Apple's *videos* (where the song was
    // used), not at song audio — kept as extra "where used" context only.
    const ytLink = decodeEntities((cells[1].match(/href="([^"]+)"/) || [])[1] ?? '');
    out.push({ date, where, title, artist, ytLink });
  }
  return out;
}

const norm = (s) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Existing tracks.json — reuse videoIds / covers / spotify ids / durations. */
async function loadExisting() {
  const p = join(root, 'src', 'data', 'tracks.json');
  if (!existsSync(p)) return [];
  const j = JSON.parse(await readFile(p, 'utf8'));
  return Array.isArray(j?.tracks) ? j.tracks : [];
}

/* ------------------------------------------------------ online helpers */

/** Top-result YouTube videoId for a search query (streamed, early-abort). */
async function resolveYouTubeId(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+cb' },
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
      buf = buf.slice(-200); // keep a tail in case a match straddles chunks
      if (buf.length > 2_000_000) throw new Error('page too large');
    }
  } finally {
    reader.releaseLock?.();
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!best) throw new Error('no videoId');
  return best;
}

/** Album cover + duration from Deezer's keyless public API. */
async function fetchDeezerMeta(title, artist) {
  const q = encodeURIComponent(`${artist ?? ''} ${title}`.trim());
  const res = await fetch(`https://api.deezer.com/search?q=${q}&limit=1`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`deezer ${res.status}`);
  const j = await res.json();
  const hit = j?.data?.[0];
  if (!hit) return null;
  return {
    cover: hit.album?.cover_big ?? hit.album?.cover_medium ?? null,
    durationSec: typeof hit.duration === 'number' ? hit.duration : null,
  };
}

/* --------------------------------------------------------------- parse */

const html = await readFile(amiPath, 'utf8');
const rows = parseAmiRows(html);
console.log(`parsed ${rows.length} rows from applemusic.info`);

// Group rows by normalized (title, artist).
const groups = new Map(); // key -> { title, artist, uses[], ytLinks:Set }
for (const r of rows) {
  const key = `${norm(r.title)}::${norm(r.artist ?? '')}`;
  let g = groups.get(key);
  if (!g) {
    g = { title: r.title, artist: r.artist, uses: [], ytLinks: new Set() };
    groups.set(key, g);
  }
  g.uses.push({ date: r.date, where: r.where });
  if (r.ytLink) g.ytLinks.add(r.ytLink);
}
console.log(`unique songs: ${groups.size}`);

/* ------------------------------------------------------ phase: resolve */

if (phase === 'resolve' || phase === 'all') {
  const existing = await loadExisting();
  const existingByKey = new Map(existing.map((t) => [`${norm(t.title)}::${norm(t.artist ?? '')}`, t]));
  const ytCache = existsSync(cachePath) ? JSON.parse(await readFile(cachePath, 'utf8')) : {};
  const coverCache = existsSync(coverCachePath) ? JSON.parse(await readFile(coverCachePath, 'utf8')) : {};

  const tasks = [...groups.values()].map((g) => ({
    title: g.title,
    artist: g.artist,
    query: `${g.title} ${g.artist ?? ''}`.trim(),
  }));

  const pending = tasks.filter((t) => {
    if (force) return true;
    const ex = existingByKey.get(`${norm(t.title)}::${norm(t.artist ?? '')}`);
    if (ex?.videoId && ex?.cover) return false; // fully resolved already
    return !(ytCache[t.query] && coverCache[t.query]);
  });

  console.log(
    `${tasks.length} unique songs · ${tasks.length - pending.length} already resolved · ${pending.length} to resolve`,
  );

  const queue = pending.slice(0, Number.isFinite(limit) ? limit : pending.length);
  if (queue.length) {
    const failed = [];
    let done = 0;

    async function worker(q) {
      while (q.length) {
        const t = q.shift();
        try {
          if (!ytCache[t.query]) {
            ytCache[t.query] = await resolveYouTubeId(t.query);
          }
          if (!coverCache[t.query]) {
            const meta = await fetchDeezerMeta(t.title, t.artist);
            coverCache[t.query] = meta ?? { cover: null, durationSec: null };
          }
        } catch (err) {
          failed.push({ query: t.query, reason: String(err?.message ?? err) });
        }
        done++;
        if (done % 25 === 0) {
          console.log(`  ${done}/${queue.length}… (${failed.length} failed)`);
          await writeFile(cachePath, JSON.stringify(ytCache, null, 2));
          await writeFile(coverCachePath, JSON.stringify(coverCache, null, 2));
        }
        await new Promise((r) => setTimeout(r, DELAY_MS));
      }
    }

    const q = [...queue];
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(q)));

    await writeFile(cachePath, JSON.stringify(ytCache, null, 2));
    await writeFile(coverCachePath, JSON.stringify(coverCache, null, 2));

    console.log(`resolve phase done: ${done} processed, ${failed.length} failed`);
    if (failed.length) {
      console.warn('failed (rerun retries them):');
      for (const f of failed.slice(0, 10)) console.warn(`  - ${f.query}: ${f.reason}`);
    }
  }
}

/* ---------------------------------------------------- phase: assemble */

if (phase === 'assemble' || phase === 'all') {
  const existing = await loadExisting();
  const existingByKey = new Map(existing.map((t) => [`${norm(t.title)}::${norm(t.artist ?? '')}`, t]));
  const ytCache = existsSync(cachePath) ? JSON.parse(await readFile(cachePath, 'utf8')) : {};
  const coverCache = existsSync(coverCachePath) ? JSON.parse(await readFile(coverCachePath, 'utf8')) : {};

  const tracks = [];
  let missingVideo = 0;
  for (const g of groups.values()) {
    const query = `${g.title} ${g.artist ?? ''}`.trim();
    const ex = existingByKey.get(`${norm(g.title)}::${norm(g.artist ?? '')}`);
    const videoId = ex?.videoId ?? ytCache[query] ?? null;
    if (!videoId) {
      missingVideo++;
      continue; // skip songs we couldn't resolve to a video
    }
    const cov = coverCache[query];
    tracks.push({
      title: g.title,
      artist: g.artist ?? 'Unknown artist',
      spotifyId: ex?.spotifyId ?? null,
      videoId,
      durationSec: ex?.durationSec ?? cov?.durationSec ?? null,
      cover: ex?.cover ?? cov?.cover ?? null,
      used: g.uses,
    });
  }

  tracks.sort(
    (a, b) =>
      a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) ||
      a.artist.localeCompare(b.artist, 'en', { sensitivity: 'base' }),
  );

  const outDir = join(root, 'src', 'data');
  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, 'tracks.json'),
    JSON.stringify(
      {
        source: {
          playlist: 'https://open.spotify.com/playlist/5K6m6q0bHdhQFoWV5Gr2rT',
          name: 'Heard in Apple Ads',
          catalog: 'applemusic.info — the definitive list of music used by Apple Inc.',
          catalogUrl: 'https://applemusic.info/',
          scrapedAt: new Date().toISOString(),
        },
        tracks,
      },
      null,
      2,
    ),
  );

  const noCover = tracks.filter((t) => !t.cover).length;
  console.log(
    `assemble done: ${tracks.length} tracks (${missingVideo} unresolvable skipped, ${noCover} without cover) -> src/data/tracks.json`,
  );
}
