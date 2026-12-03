/**
 * 📻 Audio-only radio engine with a cinematic ambient-video background.
 *
 * A hidden YouTube IFrame-API player plus a self-hosted background:
 *  - bg    — the macOS "Macintosh" screensaver, self-hosted at /bg/*.mp4,
 *            full-bleed behind everything via a plain muted looping <video>
 *            (no YouTube overlay/buffering chrome to fight; poster-first).
 *  - music — the audio engine: 2,674 songs heard in Apple ads/keynotes,
 *            resolved to video IDs by scripts/build-from-applemusic-info.mjs.
 *
 * The page's own UI is a super-minimal bottom bar; no YouTube chrome anywhere.
 *
 * Unplayable videos (embed-blocked label uploads, dead IDs) are auto-skipped,
 * blacklisted after two failures (persisted in localStorage), and the queue
 * reshuffles itself out of rough patches — playback never dead-ends.
 */

/** "2018/06" → "Jun 2018" · "2024/09/09" → "Sep 2024" · "2013" → "2013" */
function fmtWhen(date: string): string {
  const m = /((?:19|20)\d{2})\/(\d{1,2})/.exec(date);
  if (!m) return date;
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m[2] - 1];
  return mo ? `${mo} ${m[1]}` : m[1];
}

/* ------------------------------------------- minimal IFrame API typings */

export interface YTPlayer {
  playVideo(): void;
  pauseVideo(): void;
  mute(): void;
  unMute(): void;
  setVolume(v: number): void;
  loadVideoById(id: string): void;
  cueVideoById(id: string): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getDuration(): number;
  getCurrentTime(): number;
  destroy(): void;
}

interface YTPlayerCtor {
  new (
    el: HTMLElement,
    opts: {
      videoId?: string;
      host?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: () => void;
        onStateChange?: (e: { data: number }) => void;
        onError?: (e: { data: number }) => void;
      };
    },
  ): YTPlayer;
}

interface YTStates {
  UNSTARTED: number;
  ENDED: number;
  PLAYING: number;
  PAUSED: number;
  BUFFERING: number;
  CUED: number;
}

declare global {
  interface Window {
    YT?: { Player: YTPlayerCtor; PlayerState: YTStates };
    onYouTubeIframeAPIReady?: () => void;
  }
}

/* --------------------------------------------------------- track types */

export interface Track {
  title: string;
  artist: string;
  spotifyId: string | null;
  videoId: string;
  durationSec: number | null;
  cover: string | null;
  /** Every place Apple is documented to have used this song. */
  used?: { date: string; where: string }[];
}

/* -------------------------------------------------------- UI contract */

export interface UiElements {
  toggleBtn: HTMLButtonElement | null;
  skipBtn: HTMLButtonElement | null;
  prevBtn: HTMLButtonElement | null;
  shuffleBtn: HTMLButtonElement | null;
  volume: HTMLInputElement | null;
  progress: HTMLElement | null;
  timeNow: HTMLElement | null;
  timeTotal: HTMLElement | null;
  title: HTMLElement | null;
  artist: HTMLElement | null;
  used: HTMLElement | null;
  artwork: HTMLImageElement | null;
  status: HTMLElement | null;
  attribution: HTMLAnchorElement | null;
  playerMount: HTMLElement | null;
  bgMount: HTMLElement | null;
  toast: HTMLElement | null;
  toastText: HTMLElement | null;
}

/* ----------------------------------------------------------- helpers */

const fmt = (s: number) => {
  if (!Number.isFinite(s) || s <= 0) return '0:00';
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${r.toString().padStart(2, '0')}`;
};

export function setStatus(ui: UiElements, msg: string) {
  if (ui.status) ui.status.textContent = msg;
}

let toastTimer = 0;
export function showToast(ui: UiElements, msg: string, ms = 3000) {
  if (!ui.toast || !ui.toastText) return;
  ui.toastText.textContent = msg;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => ui.toast!.classList.remove('show'), ms);
}

function setPlaying(playing: boolean) {
  document.body.classList.toggle('is-playing', playing);
}

/**
 * Build the background's poster layer from the video's real thumbnail
 * (maxres → fallbacks). Cropped to match the zoomed iframe exactly, it is the
 * visible first frame until the player reports PLAYING — so the page opens on
 * artwork, not on a black rect or YouTube chrome.
 */
export function importPoster(videoId: string): HTMLDivElement | null {
  if (typeof document === 'undefined') return null;
  const div = document.createElement('div');
  div.className = 'bg-poster';
  div.setAttribute('aria-hidden', 'true');
  const thumb = (q: string) => `https://i.ytimg.com/vi/${videoId}/${q}.jpg`;
  div.style.backgroundImage = `url("${thumb('maxresdefault')}")`;
  const probe = new Image();
  probe.onerror = () => {
    // maxres is a 404 for many uploads — fall back, then give up gracefully.
    div.style.backgroundImage = `url("${thumb('hqdefault')}")`;
    const probe2 = new Image();
    probe2.onerror = () => {
      div.remove();
      if (!document.querySelector('.bg-poster')) document.body.classList.add('bg-dead-all');
    };
    probe2.src = thumb('hqdefault');
  };
  probe.src = thumb('maxresdefault');
  return div;
}

export function shuffleQueue<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ------------------------------------------------------------ engine */

export class RadioEngine {
  private player: YTPlayer | null = null;
  /** Second hidden player: the outgoing song during a crossfade. */
  private fadePlayer: YTPlayer | null = null;
  private bgPlayer: YTPlayer | null = null;
  private bgVideo: HTMLVideoElement | null = null;
  private queue: Track[];
  private pos = -1;
  private raf = 0;
  private bgStarted = false;
  private bgRevealTimer = 0;
  /** True while a crossfade runs; the outgoing video plays on fadePlayer. */
  private fading = false;
  private fadeWatchdog: number | null = null;

  /** Safety net: if the incoming track never reports PLAYING (stalled, blocked
   *  silently), finish the fade anyway so the engine doesn't wedge. */
  private armFadeWatchdog() {
    this.armFadeWatchdogClear();
    this.fadeWatchdog = window.setTimeout(() => {
      if (this.fading) this.finishFade();
    }, 8000);
  }
  private armFadeWatchdogClear() {
    if (this.fadeWatchdog !== null) {
      clearTimeout(this.fadeWatchdog);
      this.fadeWatchdog = null;
    }
  }
  /** Interval handle for the two-sided fade ramp. */
  private fadeTimer = 0;
  /** Videos that errored twice this session (or ever, persisted) — never played again. */
  private blacklist: Set<string>;
  private errorCount = new Map<string, number>();

  private static BLACKLIST_KEY = 'aar-bad-videos';
  private static CROSSFADE_KEY = 'aar-crossfade';

  /** Optional hook fired whenever the now-playing track changes. */
  onTrackChange: (() => void) | null = null;

  /** Optional hook fired when playback starts/stops (for UI chrome fading). */
  onPlayState: ((playing: boolean) => void) | null = null;

  /** Whether track changes crossfade instead of hard-cutting. Toggled with C. */
  crossfadeOn = false;

  constructor(
    private ui: UiElements,
    tracks: Track[],
  ) {
    this.queue = shuffleQueue(tracks);
    this.blacklist = RadioEngine.loadBlacklist();
    this.crossfadeOn = RadioEngine.loadCrossfade();
  }

  /** Crossfade preference persists across visits (toggle with C). */
  private static loadCrossfade(): boolean {
    try {
      return localStorage.getItem(RadioEngine.CROSSFADE_KEY) === '1';
    } catch {
      return false;
    }
  }

  private saveCrossfade(on: boolean) {
    try {
      localStorage.setItem(RadioEngine.CROSSFADE_KEY, on ? '1' : '0');
    } catch {
      /* private mode etc. — the preference just won't persist */
    }
  }

  private static loadBlacklist(): Set<string> {
    try {
      return new Set(JSON.parse(localStorage.getItem(RadioEngine.BLACKLIST_KEY) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  }

  private saveBlacklist() {
    try {
      const recent = [...this.blacklist].slice(-500); // cap growth
      localStorage.setItem(RadioEngine.BLACKLIST_KEY, JSON.stringify(recent));
    } catch {
      /* private mode etc. — blacklist just won't persist */
    }
  }

  /** Shared boot path for both hidden players. */
  private whenApiReady(fn: () => void) {
    if (window.YT?.Player) return fn();
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      fn();
    };
    if (!document.querySelector('script[data-yt-api]')) {
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.dataset.ytApi = '1';
      document.head.appendChild(s);
    }
  }

  /** Mount the full-bleed ambient background (muted, looped, posterized). */
  mountBackground(videoId: string) {
    const stage = this.ui.bgMount;
    if (!stage) return;
    stage.innerHTML = '';
    // Chrome-free first frame: the video's own poster, visible the instant the
    // page paints. It lives as a *sibling underneath* the iframe layer (which
    // starts hidden): covered once the video renders, re-exposed whenever the
    // video is covered (overlay window, pause, ended).
    const poster = importPoster(videoId);
    const layer = stage.parentElement ?? stage;
    if (poster) layer.insertBefore(poster, stage);
    const el = document.createElement('div');
    stage.appendChild(el);

    this.whenApiReady(() => {
      this.bgPlayer = new window.YT!.Player(el, {
        videoId, // loaded directly — no `playlist` (it paints prev/pause/next center UI)
        host: 'https://www.youtube-nocookie.com',
        playerVars: {
          autoplay: 1,
          mute: 1,
          controls: 0,
          disablekb: 1,
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          iv_load_policy: 3,
          origin: window.location.origin,
          // NOTE: deliberately NO `loop`/`playlist` — a playlist embed makes
          // YouTube paint prev/pause/next buttons dead-center. Looping is
          // handled manually on ENDED below.
        },
        events: {
          onReady: () => {
            this.bgPlayer?.mute();
            this.bgPlayer?.setVolume(0);
            this.bgPlayer?.playVideo();
            // NOTE: still no `bg-live` on ready. The poster <div> above already
            // shows the same frame, so there is nothing to reveal yet — and
            // flipping early could flash YouTube's chrome before frames render.
          },
          onStateChange: (e) => {
            const S = window.YT!.PlayerState;
            if (e.data === S.ENDED) {
              // Manual loop. Cover the player first: ENDED makes YouTube paint
              // a big replay button before the seek completes.
              this.coverBg();
              this.bgPlayer?.seekTo(0, true);
              this.bgPlayer?.playVideo(); // autoplay policies can stall a seek
            }
            if (e.data === S.PAUSED && this.bgStarted) {
              // Self-paused embed: cover (YouTube shows its center play button
              // while paused), then snap back.
              this.coverBg();
              this.bgPlayer?.seekTo(0, true);
              this.bgPlayer?.playVideo();
            }
            if (e.data === S.PLAYING) {
              if (!this.bgStarted) {
                this.bgStarted = true;
                // YouTube keeps its center overlay up for a few seconds after
                // PLAYING — keep the identical poster frame up instead, and
                // reveal the video only once that overlay has faded itself.
                this.coverBg();
                this.scheduleBgReveal(4500);
              } else if (document.body.classList.contains('bg-under')) {
                // Resumed/buffered past a cover — brief blur-free fade back.
                this.scheduleBgReveal(1200);
              }
            }
          },
          onError: () => {
            // Video failed — drop only the iframe; the poster keeps a frame up.
            this.bgPlayer?.destroy();
            this.bgPlayer = null;
          },
        },
      });
    });
  }

  /**
   * Mount the ambient background from a self-hosted video file instead of a
   * YouTube embed. Same visual contract as mountBackground(): a full-bleed,
   * muted, seamlessly looping screensaver with a chrome-free poster first
   * frame — but a plain <video> element has no overlays, watermarks or
   * buffering spinners to cover, so no poster-swap machinery is needed.
   */
  mountLocalBackground(videoSrc: string, posterSrc?: string) {
    const stage = this.ui.bgMount;
    if (!stage) return;
    stage.innerHTML = '';
    // The poster's 3.7% zoom compensates the YouTube path's 140% iframe
    // oversize; the plain <video> crops 1:1 with the poster, so drop it.
    document.body.classList.add('bg-local');
    const layer = stage.parentElement ?? stage;
    const poster = posterSrc ? this.importLocalPoster(posterSrc) : null;
    if (poster) layer.insertBefore(poster, stage);

    const video = document.createElement('video');
    video.className = 'bg-video';
    video.muted = true; // property first: muting must not count as user-gesture-gated
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    video.disablePictureInPicture = true;
    video.setAttribute('disablepictureinpicture', '');
    video.setAttribute('aria-hidden', 'true');
    if (posterSrc) {
      video.poster = posterSrc;
      video.preload = 'auto';
    }
    video.src = videoSrc;
    stage.appendChild(video);
    this.bgVideo = video;

    // The <video> layer starts hidden; reveal it only once frames are really
    // rendering (playing + decoded) so the poster covers the entire load.
    video.addEventListener('playing', () => {
      this.scheduleBgReveal(120);
      video.play().catch(() => {});
    });
    video.addEventListener('stalled', () => this.coverBg());
    video.addEventListener('waiting', () => this.coverBg());
    video.addEventListener('pause', () => {
      if (this.bgVideo === video) void video.play().catch(() => {});
    });
    video.addEventListener('error', () => {
      // File missing or undecodable — keep the poster up (or the gradient).
      this.bgVideo = null;
      video.remove();
    });

    // Autoplay policies: muted + playsInline autoplay is allowed everywhere,
    // but retry once on the first user gesture if the browser stalled it.
    void video.play().catch(() => {
      const kick = () => {
        void video.play().catch(() => {});
      };
      document.addEventListener('pointerdown', kick, { once: true });
      document.addEventListener('keydown', kick, { once: true });
    });
  }

  /** Poster layer for the self-hosted background: always the local file. */
  private importLocalPoster(src: string): HTMLDivElement | null {
    if (typeof document === 'undefined') return null;
    const div = document.createElement('div');
    div.className = 'bg-poster';
    div.setAttribute('aria-hidden', 'true');
    div.style.backgroundImage = `url("${src}")`;
    const probe = new Image();
    probe.onerror = () => {
      div.remove();
      if (!document.querySelector('.bg-poster')) document.body.classList.add('bg-dead-all');
    };
    probe.src = src;
    return div;
  }

  /**
   * Swap the live video for its static poster twin. Used whenever YouTube
   * would paint something on top of the video (initial overlay, pause,
   * ended/replay, buffering): the poster is the same frame, so the swap is
   * invisible — the overlay ends up rendered where no one can see it.
   */
  private coverBg() {
    clearTimeout(this.bgRevealTimer);
    document.body.classList.add('bg-under');
  }

  private scheduleBgReveal(delayMs: number) {
    clearTimeout(this.bgRevealTimer);
    this.bgRevealTimer = window.setTimeout(() => {
      document.body.classList.remove('bg-under');
      document.body.classList.add('bg-live');
    }, delayMs);
  }

  mount() {
    const stage = this.ui.playerMount;
    if (!stage) return;
    stage.innerHTML = '';
    const el = document.createElement('div');
    stage.appendChild(el);

    this.whenApiReady(() => {
      this.player = this.createPlayer(el);
    });
  }

  /**
   * Second hidden player for crossfades. It idles silent until a transition
   * fades: the outgoing song keeps playing here while the next one loads into
   * the primary, then the two trade volume and swap roles.
   */
  private mountFader() {
    const stage = this.ui.playerMount;
    if (!stage || this.fadePlayer) return;
    const el = document.createElement('div');
    stage.appendChild(el);

    this.whenApiReady(() => {
      this.fadePlayer = this.createPlayer(el);
    });
  }

  /** Build one hidden audio player; primary and fader share this path so
   *  either can be promoted to the other role mid-session. */
  private createPlayer(el: HTMLElement): YTPlayer {
    const player = new window.YT!.Player(el, {
      host: 'https://www.youtube-nocookie.com',
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        playsinline: 1,
        rel: 0,
        origin: window.location.origin,
      },
      events: {
        onReady: () => {
          // Don't bump the muted incoming player back to full volume if onReady
          // lands late, mid-fade.
          if (player !== this.player || !this.fading) player.setVolume(this.volume);
          if (player === this.player && !this.fading) setStatus(this.ui, 'Ready');
        },
        onStateChange: (e) => this.handleState(player, e.data),
        onError: (e) => this.handleError(player, e?.data),
      },
    });
    return player;
  }

  get current(): Track | null {
    return this.queue[this.pos] ?? null;
  }

  /** The audible player right now: the outgoing one during a crossfade. */
  private get active(): YTPlayer | null {
    return this.fading ? this.fadePlayer : this.player;
  }

  /** Volume the engine applies to every player (the UI slider, or 80). */
  private get volume(): number {
    return Number(this.ui.volume?.value ?? 80);
  }

  /** Videos blacklisted in this browser (ground truth from real playback). */
  get badVideos(): string[] {
    return [...this.blacklist];
  }

  /** The next n tracks in the (shuffled) queue, wrapping around. */
  upcoming(n: number): Track[] {
    const len = this.queue.length;
    const out: Track[] = [];
    for (let k = 1; out.length < n && k <= len; k++) {
      const idx = (((this.pos + k) % len) + len) % len;
      out.push(this.queue[idx]);
    }
    return out;
  }

  /* ------------------------------------------------- state & errors */

  private handleState(src: YTPlayer, state: number) {
    const S = window.YT!.PlayerState;
    if (src === this.fadePlayer) {
      // The outgoing player during a fade: if its track ends early, stop the
      // fade where it is — the incoming track is already audible.
      if (state === S.ENDED && this.fading) this.finishFade();
      return;
    }
    if (state === S.PLAYING) {
      if (this.fading) {
        // The incoming track is up — start the two-sided blend. runFade ramps
        // it from 0; don't snap it to full volume here (that's a blip).
        this.armFadeWatchdogClear();
        this.runFade();
      }
      setPlaying(true);
      this.onPlayState?.(true);
      setStatus(this.ui, '');
      this.updateNowPlaying();
      this.startProgress();
    } else if (state === S.PAUSED) {
      if (this.fading) return; // incoming buffering mid-fade — don't flip the UI
      setPlaying(false);
      this.onPlayState?.(false);
      setStatus(this.ui, 'Paused');
    } else if (state === S.ENDED) {
      this.next();
    }
  }

  /**
   * A track failed to play. The catalog is pre-audited (scripts/make-audit.mjs),
   * so errors should be rare: permanent ones (100 removed · 101/150 embedding
   * disabled) ban the video instantly, anything else gets two strikes — then we
   * just move on. Recovery is completely silent.
   */
  private handleError(src: YTPlayer, code?: number) {
    if (src !== this.player) {
      // The outgoing player failed mid-fade — just finish the fade.
      this.finishFade();
      return;
    }
    const bad = this.current;
    if (bad) {
      const n = (this.errorCount.get(bad.videoId) ?? 0) + 1;
      this.errorCount.set(bad.videoId, n);
      const permanent = code === 100 || code === 101 || code === 150;
      if (permanent || n >= 2) {
        this.blacklist.add(bad.videoId);
        this.saveBlacklist();
      }
    }
    if (this.fading) this.finishFade(); // clean slate before the hard cut
    this.playIndex(this.pos + 1);
  }

  private updateNowPlaying() {
    if (this.fading) return; // mid-fade: keep the outgoing track's UI stable
    const t = this.current;
    if (!t) return;
    if (this.ui.title) this.ui.title.textContent = t.title;
    if (this.ui.artist) this.ui.artist.textContent = t.artist;
    if (this.ui.used) {
      const uses = (t.used ?? []).filter((u) => u.where || u.date);
      this.ui.used.replaceChildren(
        ...uses.slice(0, 3).map((u, i) => {
          const row = document.createElement('span');
          row.className = 'used-row';
          const where = document.createElement('b');
          where.textContent = u.where || u.date;
          row.appendChild(where);
          if (u.where && u.date) {
            const when = fmtWhen(u.date);
            // skip the chip when the label already carries the same year
            if (!u.where.includes(when)) {
              const whenEl = document.createElement('span');
              whenEl.className = 'used-when';
              whenEl.textContent = when;
              row.appendChild(whenEl);
            }
          }
          if (i === 2 && uses.length > 3) {
            const more = document.createElement('span');
            more.className = 'used-more';
            more.textContent = `+${uses.length - 3} more`;
            row.appendChild(more);
          }
          return row;
        })
      );
    }
    document.title = `${t.title} — ${t.artist} · Sounds of Cupertino`;
    this.onTrackChange?.();
    if (this.ui.artwork && t.cover) {
      const img = new Image();
      img.onload = () => {
        if (this.current === t && this.ui.artwork) this.ui.artwork.src = img.src;
      };
      img.src = t.cover;
    }
  }

  private startProgress() {
    cancelAnimationFrame(this.raf);
    const loop = () => {
      const p = this.active;
      if (p) {
        const dur = p.getDuration();
        const cur = p.getCurrentTime();
        if (dur > 0 && this.ui.progress) {
          this.ui.progress.style.width = `${Math.min(100, (cur / dur) * 100)}%`;
        }
        if (this.ui.timeNow) this.ui.timeNow.textContent = fmt(cur);
        if (this.ui.timeTotal) {
          this.ui.timeTotal.textContent = fmt(dur || this.current?.durationSec || 0);
        }
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /* ------------------------------------------------------ transport */

  private playIndex(start: number) {
    if (!this.player || this.queue.length === 0) return;
    const len = this.queue.length;
    for (let step = 0; step < len; step++) {
      const i = (((start + step) % len) + len) % len;
      const t = this.queue[i];
      if (this.blacklist.has(t.videoId)) continue;
      this.pos = i;
      setStatus(this.ui, '…');
      this.player.loadVideoById(t.videoId);
      return;
    }
    // Paranoid fallback: everything blacklisted — reset and try the queue again.
    this.blacklist.clear();
    this.errorCount.clear();
    this.saveBlacklist();
    this.playIndex(start);
  }

  toggle() {
    const p = this.active;
    if (!p) return;
    // Flip the UI immediately — the icon must respond instantly, and YT's
    // state event (which fires later, after buffering) confirms or corrects it.
    const wasPlaying = document.body.classList.contains('is-playing');
    setPlaying(!wasPlaying);
    if (wasPlaying) {
      p.pauseVideo();
      if (this.fading) this.player?.pauseVideo(); // pause both sides of a fade
    } else if (this.pos === -1) {
      this.playIndex(0);
    } else {
      p.playVideo();
      if (this.fading) this.player?.playVideo();
    }
  }

  next() {
    if (
      this.crossfadeOn &&
      !this.fading &&
      this.player &&
      document.body.classList.contains('is-playing')
    ) {
      // the next track loads into the (now incoming) primary player at volume
      // 0. When the new track reports PLAYING, runFade() blends both sides.
      this.mountFader();
      const idle = this.fadePlayer;
      if (!idle) {
        this.playIndex(this.pos + 1); // fader still booting — hard cut this once
        return;
      }
      this.fadePlayer = this.player;
      this.player = idle;
      this.fading = true;
      idle.setVolume(0);
      this.armFadeWatchdog();
      this.playIndex(this.pos + 1);
      return;
    }
    // Fallback path (crossfade off, paused, or fader not ready). If a fade is
    // somehow still in flight, end it cleanly first so volumes reset.
    if (this.fading) this.finishFade();
    this.playIndex(this.pos + 1);
  }

  prev() {
    const p = this.active;
    const cur = p?.getCurrentTime?.() ?? 0;
    if (cur > 3) {
      p?.seekTo(0, true);
      return;
    }
    this.playIndex(this.pos - 1);
  }

  /** Turn crossfading on/off (C). Turning it off mid-fade ends it instantly. */
  setCrossfade(on: boolean) {
    this.crossfadeOn = on;
    this.saveCrossfade(on);
    if (!on && this.fading) this.finishFade();
  }

  /**
   * The crossfade itself: one 50ms interval drives both sides for 3.5 seconds —
   * the outgoing song full -> 0, the incoming song 0 -> full — so loudness
   * stays even through the blend.
   */
  private runFade() {
    const old = this.fadePlayer;
    const cur = this.player;
    if (!old || !cur) {
      this.finishFade();
      return;
    }
    const DUR = 3500;
    const vol = this.volume;
    const t0 = Date.now();
    clearInterval(this.fadeTimer);
    this.fadeTimer = window.setInterval(() => {
      const k = Math.min(1, (Date.now() - t0) / DUR);
      old.setVolume(Math.round(vol * (1 - k)));
      cur.setVolume(Math.round(vol * k));
      if (k >= 1) this.finishFade();
    }, 50);
  }

  /** End the fade: pin the incoming player at full volume, park the outgoing
   *  one (paused, volume restored for its next role), refresh the readout. */
  private finishFade() {
    clearInterval(this.fadeTimer);
    this.armFadeWatchdogClear();
    const old = this.fadePlayer;
    this.fading = false;
    this.player?.setVolume(this.volume); // never leave the new track quiet
    old?.pauseVideo();
    old?.setVolume(this.volume);
    this.updateNowPlaying();
  }

  reshuffle(opts: { silent?: boolean } = {}) {
    const first = this.current ? [this.current] : [];
    const survivors = this.queue.filter((t) => t !== this.current && !this.blacklist.has(t.videoId));
    // If purging blacklisted videos would empty the queue, keep everything.
    const rest = survivors.length > 0 ? survivors : this.queue.filter((t) => t !== this.current);
    this.queue = [...first, ...shuffleQueue(rest)];
    this.pos = first.length ? 0 : -1;
    if (!opts.silent) showToast(this.ui, 'Reshuffled 🔀');
  }

  setVolume(v: number) {
    this.player?.setVolume(v);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.bgRevealTimer);
    clearInterval(this.fadeTimer);
    this.armFadeWatchdogClear();
    this.fadePlayer?.destroy();
    this.fadePlayer = null;
    this.player?.destroy();
    this.player = null;
    this.bgPlayer?.destroy();
    this.bgPlayer = null;
    this.bgVideo?.pause();
    this.bgVideo?.remove();
    this.bgVideo = null;
  }
}

/* -------------------------------------------------------- UI wiring */

export function bindCommonUi(
  ui: UiElements,
  actions: {
    toggle: () => void;
    skip: () => void;
    prev: () => void;
    shuffle: () => void;
    volume: (v: number) => void;
    crossfade?: () => void;
  },
) {
  ui.toggleBtn?.addEventListener('click', actions.toggle);
  ui.skipBtn?.addEventListener('click', actions.skip);
  ui.prevBtn?.addEventListener('click', actions.prev);
  ui.shuffleBtn?.addEventListener('click', actions.shuffle);
  ui.volume?.addEventListener('input', () => actions.volume(Number(ui.volume!.value)));

  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.code === 'Space') {
      e.preventDefault();
      actions.toggle();
    } else if (e.code === 'ArrowRight' && e.shiftKey) {
      actions.skip();
    } else if (e.code === 'ArrowLeft' && e.shiftKey) {
      actions.prev();
    } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
      actions.shuffle();
    } else if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      actions.crossfade?.();
    }
  });
}
