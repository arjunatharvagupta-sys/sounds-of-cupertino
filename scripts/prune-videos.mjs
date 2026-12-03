/**
 * ✂️ Prune unplayable videos from the catalog.
 *
 * Two sources of bad-video lists (both are ground truth from the REAL embed
 * player — server-side probes are all bot-gated):
 *
 *   1. Runtime blacklist (preferred): listen to the radio for a while; every
 *      video the player rejects is remembered. Export it in the Preview's
 *      console:   copy(JSON.stringify({ bad: getBadVideos() }))
 *      and save to scripts/audit-result.json.
 *   2. dist/audit.html batch runner — NO LONGER TRUSTED: YouTube throttles
 *      mass embed sessions and returns spurious 150s/timeouts, poisoning the
 *      verdicts (a run flagged 93% of a catalog we know plays fine).
 *
 *   node scripts/prune-videos.mjs [--dry]
 *
 * Backs up tracks.json → tracks.pre-audit.json (first run only), then drops
 * every track whose videoId is in the bad list.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = join(root, 'src', 'data', 'tracks.json');
const backupPath = join(root, 'src', 'data', 'tracks.pre-audit.json');
const resultPath = join(root, 'scripts', 'audit-result.json');
const dry = process.argv.includes('--dry');

if (!existsSync(resultPath)) {
  console.error(`missing ${resultPath}`);
  console.error('open dist/audit.html, wait for DONE, then save window.AUDIT_RESULT to that file:');
  console.error('  JSON.stringify(window.AUDIT_RESULT)  →  scripts/audit-result.json');
  process.exit(1);
}

const audit = JSON.parse(await readFile(resultPath, 'utf8'));
const bad = new Set(audit.bad ?? []);
if (bad.size === 0) {
  console.log('bad list is empty — nothing to prune.');
  process.exit(0);
}
console.log(`bad videos: ${bad.size}${audit.codes ? ` (codes: ${JSON.stringify(audit.codes)})` : ''}`);

const data = JSON.parse(await readFile(dataPath, 'utf8'));
const before = data.tracks.length;
const dropped = data.tracks.filter((t) => bad.has(t.videoId));
const kept = data.tracks.filter((t) => !bad.has(t.videoId));

console.log(`tracks: ${before} → ${kept.length} (dropping ${dropped.length})`);
for (const t of dropped.slice(0, 30)) console.log(`  ✕ ${t.title} — ${t.artist}`);
if (dropped.length > 30) console.log(`  … and ${dropped.length - 30} more`);

if (dry) {
  console.log('dry run — nothing written.');
  process.exit(0);
}

if (!existsSync(backupPath)) {
  await writeFile(backupPath, JSON.stringify(data, null, 2));
  console.log(`backup written → ${backupPath}`);
}

await writeFile(
  dataPath,
  JSON.stringify(
    {
      ...data,
      tracks: kept,
      audited: { kept: kept.length, dropped: dropped.length, at: new Date().toISOString() },
    },
    null,
    2,
  ),
);
console.log(`wrote ${kept.length} audited tracks → src/data/tracks.json`);
