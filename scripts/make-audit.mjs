/**
 * 🔬 Catalog auditor — bakes a page that tests EVERY video in the real embed player.
 *
 * ⚠️ FINDING: batch verdicts are UNRELIABLE. YouTube throttles mass embed
 * sessions — a full run returned 93% "bad" (1,837× code 150, 619 timeouts) for
 * a catalog that demonstrably plays fine in normal use. Do NOT prune on batch
 * results. The trusted ground truth is the runtime blacklist accumulated by
 * the real radio during real listening:
 *
 *   1. Listen for a while (hours/days of normal use).
 *   2. In the radio page's console:  copy(JSON.stringify({ bad: getBadVideos() }))
 *   3. Save to scripts/audit-result.json, then:  node scripts/prune-videos.mjs
 *
 * This script remains useful for spot-checking individual videos or diagnosing
 * specific codes, not for full-catalog verdicts.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = join(root, 'src', 'data', 'tracks.json');
const outPath = join(root, 'dist', 'audit.html');

const data = JSON.parse(await readFile(dataPath, 'utf8'));
const ids = [...new Set(data.tracks.map((t) => t.videoId))];
console.log(`baking auditor for ${ids.length} unique videos (${data.tracks.length} tracks)…`);

const page = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Sounds of Cupertino — embed audit</title></head>
<body style="background:#111;color:#9f9;font:13px/1.5 monospace;padding:16px">
  <div id="stat">booting…</div>
  <pre id="log" style="color:#777"></pre>
  <script src="https://www.youtube.com/iframe_api"><\/script>
  <script>
  (() => {
    const IDS = ${JSON.stringify(ids)};
    const TOTAL = IDS.length;
    const PLAYERS = 16;            // parallel hidden players
    const PLAY_GRACE_MS = 8000;    // must reach PLAYING within this
    const RETRY_LIMIT = 2;         // slow starts get this many reloads (same video)
    const STORE_KEY = 'audit-results-v2';

    const stat = document.getElementById('stat');
    const log = document.getElementById('log');
    const say = (m) => { log.textContent = m + '\\n' + log.textContent; };

    // Resume support: results + cursor survive a page reload.
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{"results":{}}');
    const results = saved.results;   // id -> { verdict: 'ok' } | { verdict: 'bad', code }
    let cursor = Math.max(saved.cursor || 0, 0);
    let done = Object.keys(results).length;
    const t0 = Date.now();
    let lastProgress = Date.now();
    let States;

    const persist = () => localStorage.setItem(STORE_KEY, JSON.stringify({ results, cursor }));
    setInterval(persist, 10000);

    const bump = () => {
      const pct = ((done / TOTAL) * 100).toFixed(1);
      const rate = done / ((Date.now() - t0) / 60000);
      const eta = rate > 0 ? Math.round((TOTAL - done) / rate) + ' min left' : '…';
      stat.textContent = 'AUDIT ' + done + '/' + TOTAL + ' (' + pct + '%) · ' + eta;
      if (Date.now() - lastProgress > 60000) say('⚠ no progress for 60s — stalled?');
    };

    const record = (id, r) => {
      if (results[id]) return;
      results[id] = r;
      done++;
      lastProgress = Date.now();
      bump();
      if (done % 200 === 0) { say(done + ' tested'); persist(); }
    };

    const finish = () => {
      const bad = [], codes = {};
      for (const [id, r] of Object.entries(results)) {
        if (r.verdict === 'bad') { bad.push(id); codes[r.code] = (codes[r.code] || 0) + 1; }
      }
      window.AUDIT_RESULT = { bad, codes, ok: done - bad.length, total: TOTAL };
      stat.textContent = 'DONE ' + done + '/' + TOTAL + ' · bad: ' + bad.length +
        ' · codes: ' + JSON.stringify(codes) + ' · copy window.AUDIT_RESULT';
      say('FINISHED — ' + bad.length + ' unplayable of ' + TOTAL);
      persist();
    };

    const pick = () => {
      while (cursor < TOTAL) { const id = IDS[cursor++]; if (!results[id]) return id; }
      return null;
    };

    window.onYouTubeIframeAPIReady = () => {
      States = YT.PlayerState;
      bump();
      for (let i = 0; i < PLAYERS; i++) spawn();
      setInterval(bump, 1000);
    };

    function spawn() {
      const slot = document.createElement('div');
      slot.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:200px;height:150px;overflow:hidden';
      document.body.appendChild(slot);
      const el = document.createElement('div');
      slot.appendChild(el);

      let p, current = null, timer = 0, attempts = 0;

      const clear = () => { clearTimeout(timer); timer = 0; };

      const advance = () => {
        clear();
        current = null;
        try { p.destroy(); } catch {}
        slot.remove();
        setTimeout(spawn, 250);
      };

      const load = () => {
        if (current === null) {
          current = pick();
          if (!current) { window.__AUDIT_DONE_CHECK__ = true; advance(); return; }
          attempts = 0;
        }
        p.loadVideoById(current);
        clear();
        timer = setTimeout(() => {
          attempts++;
          if (attempts <= RETRY_LIMIT) load(); // retry the SAME video
          else { record(current, { verdict: 'bad', code: 'timeout' }); advance(); }
        }, PLAY_GRACE_MS);
      };

      p = new YT.Player(el, {
        host: 'https://www.youtube-nocookie.com',
        playerVars: { autoplay: 1, mute: 1, controls: 0, disablekb: 1, playsinline: 1, rel: 0 },
        events: {
          onReady: () => { p.mute(); load(); },
          onError: (e) => {
            if (current) { record(current, { verdict: 'bad', code: e.data }); advance(); }
          },
          onStateChange: (e) => {
            if (e.data === States.PLAYING && current) {
              clear();
              record(current, { verdict: 'ok' });
              setTimeout(advance, 1200); // brief breath, then next video
            }
          },
        },
      });
    }

    setTimeout(() => { if (done === 0) say('⚠ YT iframe API still not ready after 15s'); }, 15000);
  })();
  <\/script>
</body>
</html>`;

await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, page);
console.log(`wrote ${outPath}`);
console.log('next: open it in the preview, wait for "DONE", then run: node scripts/prune-videos.mjs');
