/**
 * 🔎 Video verifier — kicks out talk videos AND videos YouTube won't play in embeds.
 *
 * The resolver picks the top YouTube search hit, which is sometimes an Apple
 * commentary/review/keynote-replay video instead of the song — and some uploads
 * are flat-out blocked from embedded playback (the runtime player then throws
 * ERROR 5 → our "Playback trouble" toast). This script:
 *
 *   0. checks every video's EMBED playability via the watch page's
 *      `playableInEmbed` field (exact ground truth for the embedded player).
 *      Probing is deliberately slow and 429-aware: a rate-limited response is
 *      "unknown", never "blocked".
 *   1. fetches each video's REAL title + channel via keyless oEmbed (cached),
 *   2. keeps videos whose title matches the song, or that look like audio
 *      uploads ("- Topic" artist channels, "Official Audio", "Lyrics", …),
 *   3. re-resolves flagged ones (bad title OR embed-blocked) with quoted
 *      exact-title searches — a replacement must pass BOTH checks,
 *   4. drops anything that still fails.
 *
 * Run:    node scripts/verify-videos.mjs [--dry] [--skip-embed]
 * Input:  src/data/tracks.json (filtered dataset)
 * Output: rewritten src/data/tracks.json + scripts/verify-cache.json
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = join(root, 'src', 'data', 'tracks.json');
const verifyCachePath = join(root, 'scripts', 'verify-cache.json');
const dry = process.argv.includes('--dry');
const skipEmbed = process.argv.includes('--skip-embed');
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* Watch pages are heavily rate-limited: few workers, long gaps. */
const CLASSIFY_CONCURRENCY = 8;
const CLASSIFY_DELAY_MS = 60;
const EMBED_CONCURRENCY = 3;
const EMBED_DELAY_MS = 400;
const EMBED_429_BACKOFF_MS = 20_000;
const EMBED_MAX_ATTEMPTS = 3;

const norm = (s) =>
  (s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const AUDIO_MARKERS =
  /official (audio|music )?video|lyric(s)? (video)?|audio only|\blyrics\b|\btopic\b|full song|hq|visualizer|feat\.?/i;
const TALK_PATTERNS =
  /\b(review|reviews|unbox(ing)?|hands[- ]on|reaction|explained|everything (new|announced)|announced|top \d+|tier list|ranked|ranking|history of|the story of|documentary|keynote|special event|apple event|wwdc|presentation|recap|highlights|first look|comparison|benchmark|speed test|drop test|teardown|tour\b|setup tour|what'?s (new|in the box)|is it worth|worth it\??|thoughts on|talks about|impressions)/i;
const APPLE_NOISE =
  /\b(apple|iphone|ipad|macbook|mac |imac|vision pro|airpods|watch(os)?|wwdc|keynote|tim cook|ios \d|macos|ipados|app store|arkit|swift)\b/i;

/* --------------------------------------------------- network helpers */

async function fetchOEmbed(videoId) {
  const res = await fetch(
    `https://www.youtube.com/oembed?url=https%3A//www.youtube.com/watch%3Fv%3D${videoId}&format=json`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) },
  );
  if (!res.ok) return null; // 401/404: gone private/dead → not embeddable either
  const j = await res.json();
  return { title: j.title ?? '', author: j.author_name ?? '' };
}

/**
 * Exact embeddability ground truth from the watch page (streamed early-abort).
 * Returns playableInEmbed: true | false | undefined (undefined = couldn't tell,
 * e.g. persistent 429 — the caller must treat that as "keep, don't drop").
 */
async function embedProbe(videoId) {
  for (let attempt = 1; attempt <= EMBED_MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetch(`https://www.youtube.com/watch?v=${videoId}&bpctr=9999999999&has_verified=1`, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+cb' },
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      if (attempt === EMBED_MAX_ATTEMPTS) return { playableInEmbed: undefined, videoStatus: 'FETCH_ERR' };
      await new Promise((r) => setTimeout(r, 5_000));
      continue;
    }
    if (res.status === 429) {
      if (attempt === EMBED_MAX_ATTEMPTS) return { playableInEmbed: undefined, videoStatus: 'HTTP_429' };
      await new Promise((r) => setTimeout(r, EMBED_429_BACKOFF_MS));
      continue;
    }
    if (!res.ok) return { playableInEmbed: undefined, videoStatus: 'HTTP_' + res.status };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const m = buf.match(/"playableInEmbed":(true|false)/);
        if (m) {
          await reader.cancel().catch(() => {});
          return { playableInEmbed: m[1] === 'true', videoStatus: 'OK' };
        }
        if (buf.length > 4_000_000) break;
      }
    } finally {
      reader.releaseLock?.();
    }
    // Full page, no field: trust the video (old page formats omit the flag).
    return { playableInEmbed: true, videoStatus: 'FIELD_ABSENT' };
  }
  return { playableInEmbed: undefined, videoStatus: 'EXHAUSTED' };
}

/** Top-result videoId for a query (streamed, early-abort) — same as resolver. */
async function resolveYouTubeId(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+cb' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`search ${res.status}`);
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
      buf = buf.slice(-200);
      if (buf.length > 2_000_000) throw new Error('page too large');
    }
  } finally {
    reader.releaseLock?.();
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!best) throw new Error('no videoId');
  return best;
}

/* ------------------------------------------------------- classification */

function verdict(track, meta) {
  if (!meta) return 'dead'; // video unavailable / gone private
  const vt = norm(meta.title);
  const va = norm(meta.author);
  const tt = norm(track.title);
  const ta = norm(track.artist);

  // 1. song title present in the video title (or title+artist both present)
  if (tt.length >= 3 && (vt.includes(tt) || (vt.includes(ta) && ta.length >= 3))) return 'match';
  // short numeric/symbol titles ("1:18", "1979", "DNA.") — need artist in title
  if (vt.includes(ta) && AUDIO_MARKERS.test(meta.title)) return 'match';

  // 2. clearly an audio upload even if the title wording differs (covers, live, edits)
  if (AUDIO_MARKERS.test(meta.title) || va.endsWith('topic')) return 'song-like';

  // 3. talk/review/event content
  if (TALK_PATTERNS.test(meta.title) || TALK_PATTERNS.test(meta.author)) return 'talking';
  if (APPLE_NOISE.test(meta.title) && !vt.includes(tt)) return 'apple-talk';

  // 4. unmatched, no signals — treat as suspect when artist is missing entirely
  if (!vt.includes(ta)) return 'suspect';
  return 'match';
}

/* ------------------------------------------------------------ main */

const data = JSON.parse(await readFile(dataPath, 'utf8'));
const verifyCache = existsSync(verifyCachePath)
  ? JSON.parse(await readFile(verifyCachePath, 'utf8'))
  : {};

const stats = {
  match: 0,
  'song-like': 0,
  dead: 0,
  talking: 0,
  'apple-talk': 0,
  suspect: 0,
  'embed-blocked': 0,
  'embed-unknown': 0,
  refixed: 0,
  dropped: 0,
};
const kept = [];
const dropped = [];
const requeue = [];

const saveCache = () => writeFile(verifyCachePath, JSON.stringify(verifyCache));

/* Pass 0: embeddability probe (cached, slow + 429-aware). */
if (!skipEmbed) {
  console.log(`pass 0: probing embed playability of ${data.tracks.length} videos (slow, rate-limit aware)…`);
  const eQueue = [...data.tracks];
  let eDone = 0;
  let last429 = 0;
  async function embedWorker(q) {
    while (q.length) {
      const t = q.shift();
      const entry = (verifyCache[t.videoId] ??= {});
      if (entry.embed === undefined || entry.embedStatus === 'HTTP_429' || entry.embedStatus === 'FETCH_ERR') {
        const p = await embedProbe(t.videoId);
        if (p.playableInEmbed === undefined) {
          entry.embedStatus = p.videoStatus; // stays "unknown" — no embed verdict cached
          delete entry.embed; // a prior poisoned verdict (e.g. HTTP_429/no) must not survive
          if (p.videoStatus === 'HTTP_429' && Date.now() - last429 > 60_000) {
            last429 = Date.now();
            console.log('  ⚠ hit YouTube rate limit — backing off automatically…');
          }
        } else {
          entry.embed = p.playableInEmbed ? 'yes' : 'no';
          entry.embedStatus = p.videoStatus;
        }
      }
      t.__embed = entry.embed === 'yes' ? true : entry.embed === 'no' ? false : undefined;
      eDone++;
      if (eDone % 100 === 0) {
        console.log(`  probed ${eDone}/${data.tracks.length}…`);
        await saveCache();
      }
      await new Promise((r) => setTimeout(r, EMBED_DELAY_MS));
    }
  }
  await Promise.all(Array.from({ length: EMBED_CONCURRENCY }, () => embedWorker(eQueue)));
  await saveCache();
  const yes = data.tracks.filter((t) => t.__embed === true).length;
  const no = data.tracks.filter((t) => t.__embed === false).length;
  const unk = data.tracks.filter((t) => t.__embed === undefined).length;
  console.log(`  → ${yes} embeddable, ${no} embed-blocked, ${unk} unknown (kept, checked leniently)`);
}

/* Pass 1: classify everything (cached oEmbed) — independent of embed verdict. */
const queue = [...data.tracks];
let done = 0;
async function classifier(q) {
  while (q.length) {
    const t = q.shift();
    if (!verifyCache[t.videoId]) verifyCache[t.videoId] = await fetchOEmbed(t.videoId);
    const v = verdict(t, verifyCache[t.videoId]);
    t.__verdict = v;
    stats[v] = (stats[v] ?? 0) + 1;
    const badTitle = v === 'dead' || v === 'talking' || v === 'apple-talk' || v === 'suspect';
    const embedBlocked = t.__embed === false;
    if (badTitle || embedBlocked) {
      if (embedBlocked && !badTitle) stats['embed-blocked']++;
      requeue.push(t);
    } else {
      if (t.__embed === undefined) stats['embed-unknown']++;
      kept.push(t);
    }
    done++;
    if (done % 200 === 0) {
      console.log(`  classified ${done}/${queue.length}…`);
      await saveCache();
    }
    await new Promise((r) => setTimeout(r, CLASSIFY_DELAY_MS));
  }
}
await Promise.all(Array.from({ length: CLASSIFY_CONCURRENCY }, () => classifier(queue)));
await saveCache();
console.log(
  `pass 1: ${kept.length} ok, ${requeue.length} flagged (${stats['embed-blocked']} embed-blocked, ${stats['embed-unknown']} embed-unknown)`,
);

/* Pass 2: re-resolve flagged tracks with exact-title queries; require both checks. */
async function refixer(q) {
  while (q.length) {
    const t = q.shift();
    const candidates = [
      `"${t.title}" ${t.artist} song`,
      `"${t.title}" ${t.artist} audio`,
      `${t.title} ${t.artist} official audio`,
    ];
    let fixed = false;
    for (const query of candidates) {
      try {
        const id = await resolveYouTubeId(query);
        if (id === t.videoId) continue; // same video, would fail again
        if (!verifyCache[id] || verifyCache[id].embed === undefined) {
          const [meta, embed] = await Promise.all([fetchOEmbed(id), embedProbe(id)]);
          verifyCache[id] = {
            ...(meta ?? verifyCache[id] ?? {}),
            embed: embed.playableInEmbed === false ? 'no' : embed.playableInEmbed === true ? 'yes' : verifyCache[id]?.embed,
            embedStatus: embed.videoStatus,
          };
        }
        const meta = verifyCache[id];
        const v = verdict(t, meta);
        const embedOk = skipEmbed || meta.embed !== 'no'; // unknown → lenient accept
        if (embedOk && (v === 'match' || v === 'song-like')) {
          t.videoId = id;
          t.__verdict = 'refixed';
          kept.push(t);
          stats.refixed++;
          fixed = true;
          break;
        }
      } catch {
        /* try next candidate */
      }
      await new Promise((r) => setTimeout(r, CLASSIFY_DELAY_MS));
    }
    if (!fixed) {
      dropped.push(t);
      stats.dropped++;
    }
    await new Promise((r) => setTimeout(r, CLASSIFY_DELAY_MS));
  }
}
if (requeue.length) {
  console.log(`pass 2: re-resolving ${requeue.length} flagged tracks…`);
  await Promise.all(Array.from({ length: Math.min(CLASSIFY_CONCURRENCY, requeue.length) }, () => refixer(requeue)));
}
await saveCache();

console.log(
  `done: ${kept.length} kept, ${stats.refixed} re-resolved, ${dropped.length} dropped (${stats['embed-blocked']} were embed-blocked)`,
);
for (const d of dropped.slice(0, 40)) {
  const was = verifyCache[d.videoId];
  console.log(
    `  ✕ ${d.title} — ${d.artist} [${d.__verdict}${d.__embed === false ? '/embed-blocked' : ''}] was: ${was?.title?.slice(0, 60) ?? '(no oEmbed)'}`,
  );
}

if (!dry) {
  kept.sort(
    (a, b) =>
      a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) ||
      a.artist.localeCompare(b.artist, 'en', { sensitivity: 'base' }),
  );
  await writeFile(
    dataPath,
    JSON.stringify(
      {
        ...data,
        tracks: kept.map(({ __verdict, __embed, ...rest }) => rest),
        verified: {
          kept: kept.length,
          refixed: stats.refixed,
          dropped: dropped.length,
          embedBlocked: stats['embed-blocked'],
          at: new Date().toISOString(),
        },
      },
      null,
      2,
    ),
  );
  console.log(`wrote ${kept.length} verified tracks → src/data/tracks.json`);
}
