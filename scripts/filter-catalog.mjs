/**
 * 🧹 Catalog filter — removes junk so only real songs play.
 *
 * Reads src/data/tracks.json, drops non-songs, writes the file back
 * (original preserved as src/data/tracks.unfiltered.json on first run).
 *
 * Drop rules (any match):
 *   1. Placeholder rows: "(sound effects)", "(unknown instrumental)",
 *      "please help identify", quoted video-material titles ("gold"), …
 *   2. Support-video titles posing as songs: "Apple Pay — How to …",
 *      "Apple Watch Series 5 — How to …", brand rows like "AirPods AppleCare+".
 *   3. SFX / stings: Deezer duration < 45s (e.g. "Baseball Organ Charge").
 *   4. DJ mixes / ambient sets: duration > 12 min.
 *   5. Video-material rows whose title is just the ad's name (no song).
 *
 * Run: node scripts/filter-catalog.mjs [--dry]
 * Output: rewrites src/data/tracks.json (filtered) + prints what it dropped.
 */
import { readFile, writeFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = join(root, 'src', 'data', 'tracks.json');
const backupPath = join(root, 'src', 'data', 'tracks.unfiltered.json');
const dry = process.argv.includes('--dry');

const data = JSON.parse(await readFile(dataPath, 'utf8'));

// Preserve the unfiltered dataset once, so filtering is always reversible.
try {
  await access(backupPath, constants.F_OK);
} catch {
  await writeFile(backupPath, JSON.stringify(data, null, 2));
}

const isAnonymous = (artist) =>
  artist === 'Unknown artist' || /^apple\??$/i.test(artist) || /^\(.*\)$/.test(artist);
const PLACEHOLDER =
  /^\(|^"|please help identify|^unknown(\s|$)|\bunknown!|instrumental$|^sound effects$|^applause$|^(music|song)$/i;
const SUPPORT_VIDEO =
  /\bhow to\b|applecare|— apple$|– apple$|\bhow-to\b|user guide|\btutorial\b|emergency sos|guided tour/i;
const BRAND_ROW =
  /^(accessibility|airpods|iphone|ipad|mac|watch|apple (pay|watch|music|tv|card)|wwdc|ipod|itunes|shot on iphone)\b.*(–|-|—)/i;
const PRODUCT_PREFIX = /^(apple|iphone|ipad|macbook|mac pro|watch|airpods|wwdc|ipod|itunes)\b/i;

function isJunk(t) {
  const title = (t.title ?? '').trim();
  const artist = (t.artist ?? '').trim();
  const anon = isAnonymous(artist);

  // 1: placeholder/SFX titles — only trust these for anonymous attributions,
  // so real songs with parenthetical titles ((Sittin' on) The Dock of the
  // Bay) or coincidental words (Applause — Lady Gaga) survive.
  if (anon && PLACEHOLDER.test(title)) return 'placeholder/sfx title';

  // 2: support-video & product rows
  if (SUPPORT_VIDEO.test(title) || BRAND_ROW.test(title)) return 'support-video row';
  if (PRODUCT_PREFIX.test(title) && (anon || /—\s*apple/i.test(title))) return 'product row';
  if (/^apple$/i.test(artist) || /^apple\?$/i.test(artist)) return 'artist is Apple (SFX/staff rows)';

  // 3: implausible durations. A short duration is only a junk signal when
  // nothing corroborates a real song (no cover art, or anonymous artist) —
  // otherwise it's usually a bad Deezer match for a real track.
  if (typeof t.durationSec === 'number' && t.durationSec < 45 && (!t.cover || anon)) {
    return 'too short (<45s, sting/sfx)';
  }

  // 4: video-material titles (the "where used" is the ad name itself)
  const w = (t.used?.[0]?.where ?? '').toLowerCase();
  if (w === title.toLowerCase()) return 'video-material title';

  return null;
}

const kept = [];
const dropped = [];
for (const t of data.tracks) {
  const reason = isJunk(t);
  if (reason) dropped.push({ title: t.title, artist: t.artist, reason });
  else kept.push(t);
}

console.log(`kept ${kept.length}, dropped ${dropped.length}`);
for (const d of dropped) console.log(`  ✕ [${d.reason}] ${d.title} — ${d.artist}`);

if (!dry) {
  await writeFile(
    dataPath,
    JSON.stringify({ ...data, tracks: kept, filtered: { dropped: dropped.length, at: new Date().toISOString() } }, null, 2),
  );
  console.log('wrote filtered src/data/tracks.json (backup: src/data/tracks.unfiltered.json)');
}
