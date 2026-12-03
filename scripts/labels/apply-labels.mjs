/**
 * Join: copy the hand-written labels (scripts/labels/chunk-*.mjs) onto the
 * catalog's `used` entries. This script makes NO wording decisions — it only
 * matches exact raw strings to their hand-written labels and copies them.
 * It refuses to write anything if coverage is not 100%.
 *
 * Normalization for matching only (never for output):
 * - strip the Apple-logo private-use character (U+F8FF)
 * - fold curly/straight quotes and dashes
 * - collapse whitespace
 */
import fs from "node:fs";

const chunks = [
  "./chunk-1.mjs",
  "./chunk-2.mjs",
  "./chunk-3.mjs",
  "./chunk-4.mjs",
  "./chunk-5.mjs",
  "./chunk-6.mjs",
  "./chunk-7.mjs",
];

const LABELS = new Map();
for (const c of chunks) {
  const mod = await import(c);
  for (const [k, v] of Object.entries(mod.default)) {
    if (LABELS.has(norm(k))) {
      console.error(`DUPLICATE raw key in ${c}: ${k}`);
      process.exit(1);
    }
    LABELS.set(norm(k), v);
  }
}

const src = process.argv[2] ?? "./src/data/tracks.unfiltered.json";
const dst = process.argv[3] ?? "./src/data/tracks.json";
const data = JSON.parse(fs.readFileSync(src, "utf8"));

const MISSING = [];
let uses = 0;
for (const t of data.tracks) {
  if (!Array.isArray(t.used)) continue;
  for (const u of t.used) {
    uses++;
    const raw = String(u.where ?? "");
    if (!LABELS.has(norm(raw))) MISSING.push(raw);
  }
}

if (MISSING.length) {
  const uniq = [...new Set(MISSING)];
  console.error(`\nMISSING hand-written labels: ${uniq.length} raw strings\n`);
  for (const m of uniq) console.error(`  - ${JSON.stringify(m)}`);
  process.exit(1);
}

// Preserve a per-track original raws backup on first clean write.
const backup = "./src/data/tracks.raw-backup.json";
if (!fs.existsSync(backup)) fs.writeFileSync(backup, JSON.stringify(data, null, 2));

for (const t of data.tracks) {
  for (const u of t.used ?? []) {
    const label = LABELS.get(norm(String(u.where ?? "")));
    if (label !== undefined) u.where = label;
  }
}
fs.writeFileSync(dst, JSON.stringify(data, null, 2));
console.log(`OK — ${LABELS.size} hand-written labels applied to ${uses} uses across ${data.tracks.length} tracks.`);

function norm(s) {
  return String(s)
    .replace(/\uF8FF/g, "")
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}
