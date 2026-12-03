# Sounds of Cupertino

Every song Apple ever played — in ads, keynotes, events and promo videos — as a shuffle-only radio. Full tracks stream from YouTube behind a minimal dock, with the macOS Macintosh screensaver looping underneath.

- **Catalog:** 2,718 entries with title, artist, video ID, cover, duration and where-used history.
- **No accounts, no API keys, no visible player.** The queue, shuffle, crossfade and keyboard controls are all local.
- **Built with Astro and TypeScript.** The catalog pipeline lives in `scripts/`; the player is `src/scripts/radio.ts`.

## Run it

```bash
npm install
npm run dev      # http://localhost:4321
npm run build    # static site in dist/
```

## Layout

| Path | What it is |
| --- | --- |
| `src/pages/index.astro` | Page shell, dock, now-playing text, about panel |
| `src/scripts/radio.ts` | Playback, Fisher–Yates shuffle, crossfade, shortcuts |
| `src/data/tracks.json` | The catalog |
| `public/bg/macintosh.mp4` | Background loop, re-encoded to 47 MB at lower resolution to stay under GitHub's file limit |
| `scripts/` | Catalog build, filtering, verification and audit tools |

## Credits

Catalog from [applemusic.info](https://applemusic.info/). Audio streamed from YouTube. Background is the macOS "Macintosh" screensaver.
