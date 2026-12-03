# Sounds of Cupertino

> Every song Apple ever played, as a radio you can't skip.

A shuffle-only web radio built from Apple's entire musical history — the songs in the ads, the keynotes, the events, the promo films. 2,718 tracks, each one catalogued with its artist, cover art, duration and the moment it was used. Full tracks stream from YouTube behind a minimal dock, with the macOS *Macintosh* screensaver looping underneath.

No accounts. No API keys. No visible player chrome. Open it, press play, and let it run.

## What makes it a radio

- **Shuffle-only by design** — there's no library to browse and no queue to manage. It plays what it plays.
- **Crossfade** between tracks, so the station never breaks.
- **The dock is the whole UI** — now playing, artist, where the song was used, previous / skip, volume, and a toggle. Nothing else competes with the background.
- **Where-used context** — each track carries the ad, keynote or event it appeared in, so a song arrives with its history attached.
- **2,718 curated entries** — the catalogue was built and filtered from a public Apple-music archive, then verified track by track.

## Controls

| Input | Action |
|---|---|
| **Space** | Play / pause |
| **Shift + →** | Skip |
| **Shift + ←** | Previous track |
| **S** | Reshuffle |
| **C** | Toggle crossfade |
| Dock buttons | Same actions, for pointer and touch |

Keyboard shortcuts are ignored while you're typing in a field, so they never fight with the about panel.

## Run it

```bash
npm install
npm run dev        # → http://localhost:4321
```

```bash
npm run build      # static site → dist/
npm run preview    # serve the built site
npm run check      # astro check (types + templates)
```

Node 18+ required. Astro 5, TypeScript, zero other runtime dependencies.

## Project structure

```
src/
  pages/index.astro     the page shell: dock, now-playing text, about panel, intro
  layouts/Base.astro    document head, metadata, background mount
  scripts/radio.ts      playback, Fisher–Yates shuffle, crossfade, volume, shortcuts
  data/tracks.json      the catalogue — 2,718 entries
  styles/global.css     the whole visual system
public/
  bg/macintosh.mp4      background loop
  bg/poster.jpg         first-frame poster, so the page paints instantly
scripts/                catalogue build, filtering, labelling and audit tools
```

`tracks.json` is the source of truth. Each entry carries a title, artist, YouTube `videoId`, cover, duration and the usage history that the dock displays.

### A note on the video

The original background loop was a 125 MB, 1600×900 capture. It's re-encoded to **47 MB at 480×272** so the repo stays under GitHub's 100 MB per-file limit — the screensaver is a soft-focus background, so the lower resolution is invisible behind the dock. If you want the original, re-encode from your own capture rather than committing it.

## The catalogue pipeline

`scripts/` is a real toolchain, not scratch files:

| Script | What it does |
|---|---|
| `build-tracks.mjs` | Builds `tracks.json` from the source archive |
| `build-from-applemusic-info.mjs` | Rebuilds from an Apple Music info export |
| `filter-catalog.mjs` | Applies the inclusion rules — real songs, real Apple usage |
| `labels/apply-labels.mjs` + `chunk-*.mjs` | Batched labelling passes for where-used metadata |

The audit steps are deliberately kept: this catalogue is the product, and a wrong `videoId` is a dead track.

## Design notes

- **The background is the brand.** The Macintosh screensaver is the most recognisable thing Apple ever shipped on a screen, and it makes the station feel like it's running on hardware rather than in a browser tab.
- **No album art grid.** A grid would turn this into a music app. The dock keeps it a radio.
- **Shuffle is not a limitation, it's the concept** — the point is to hear something you'd never have chosen.

## Credits

- Catalogue and where-used metadata from [applemusic.info](https://applemusic.info/).
- Audio is streamed from YouTube; nothing is hosted here. Playback requires a network connection and is subject to YouTube's terms.
- Background: the macOS "Macintosh" screensaver.
- Not affiliated with Apple. A fan project about the music Apple chose.

## License

Personal project. The code is mine; the songs, covers and screensaver are not, and are referenced rather than redistributed.
