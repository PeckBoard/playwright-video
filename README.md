# playwright-video

LogRocket-style replay for PeckBoard's browser tests, served as a Peckboard component plugin (component SDK / TypeScript).

PeckBoard core (>= 0.0.53) records every `browser_*` tool session as a test
run: each `browser_open` starts a run, every `browser_act` appends a
timestamped step with a server-side screenshot frame, and `browser_close`
finalizes it. **Plugin 1.0.0 requires Peckboard 0.2.0** (the component
plugin runtime); older cores stay on plugin 0.5.0 (core >= 0.1.90) or
<= 0.4.4. Frames are captured out of the agent's token budget — they
never enter model context.

Cores with the capture sidecar additionally record, per run:

- **Network traffic** — every request/response with method, URL, status,
  timing, headers, and JSON/text bodies.
- **Console output** — console lines and uncaught page errors.
- **Pointer activity** — throttled mousemove plus mousedown positions
  (Playwright's high-level click/hover drive the real mouse, so agent
  actions are included).
- **DOM** (core >= 0.1.90) — a continuous rrweb recording (`@rrweb/record`
  2.1.7). When a run has DOM events the player uses `@rrweb/replay` 2.1.7 as
  the clock (play, pause, speed, skip-inactivity). Network, console, and the
  event timeline follow real time. Runs without DOM stay on the screenshot
  player, cursor included. A run that hit the storage cap says so in Session
  details.

All captured strings are masked by core (`service/redact.rs`) **before they
are persisted**: sensitive headers (authorization, cookies, API keys),
sensitive JSON/form/query keys (passwords, tokens, secrets), and
secret-shaped values in free text (Bearer/Basic credentials, JWTs,
Luhn-valid card numbers) never reach disk — and therefore never reach this
plugin.

This plugin adds a **Playwright Tests** entry to the left rail (directly
below Sessions) that opens a full-page replay view:

- **Run list** — every recorded run with status, age, duration, step,
  request, and error counts; refreshes live while runs are recording.
- **Replay player** — continuous time-scaled playback with a *Skipping
  inactivity* toggle (gaps compressed LogRocket-style), 0.5–8× speeds, a
  scrubber with step ticks and error markers, and keyboard stepping.
- **Cursor replay** — a cursor dot travels over the frame along the
  recorded pointer path, with an expanding ripple on each click.
- **Network panel** — waterfall table (status, method, request, timing bar
  on the shared time axis) with a text filter and type chips
  (XHR/Doc/JS/CSS/Img/Font/…); rows light up as playback passes them; a
  detail drawer shows masked headers and pretty-printed masked bodies.
- **Console panel** — level-filtered console/pageerror entries with an
  error badge, click-to-seek.
- **Event timeline** — human-readable step list (navigation, clicks, typed
  text, rage-click detection) with click-to-seek, plus a **Session
  details** tab (session/project/card, duration, counts).
- **MP4 export** — the player bar's *⬇ MP4* button renders the replay
  (frames, cursor, click ripples, action captions) to an H.264 MP4 fully
  client-side — WebCodecs `VideoEncoder` plus a vendored
  [mp4-muxer](https://github.com/Vanilagy/mp4-muxer) build
  (`src/vendor/mp4-muxer.txt`, MIT) — and downloads it as
  `<run-name>.mp4`. Honors the *Skipping inactivity* toggle, 30 fps, capped
  at 1080p. Needs a browser with WebCodecs H.264 encoding (Chrome/Edge,
  recent Safari/Firefox) and a core newer than 0.0.132 (the plugin iframe
DOM replay loads styles from their original URLs; if the app under test is
down, the replay looks unstyled. Since 1.0.0, Peckboard's plugin-page
Content-Security-Policy (`img-src 'self' data: blob:`, `font-src 'self'
data:`) also applies to the replay frame, so images and web fonts loaded from
the recorded app's own URLs are blocked; text, layout and inlined styles
still replay. Canvas and cross-origin
iframes are not recorded. MP4 export stays on the screenshot frames even
when a DOM recording exists.

Runs recorded by older cores (no capture) still replay — the network and
console panels show an explanatory empty state.

## Architecture

- Host functions (capability `browser-runs`; `user-authority` serves the
  authed endpoints; see `manifest.json`):
  `peckboard_browser_runs`, `peckboard_browser_run`,
  `peckboard_browser_run_frame`, `peckboard_browser_run_dom`.
- The page is a sandboxed iframe; data flows through the parent-proxied
  `/api/plugin-ui/playwright-video/*` endpoints this plugin serves via the
  `http.request.authed` hook.
- The sandbox (no `allow-same-origin`) cannot read a nested iframe's
  document, so the vendored replayer (`src/vendor/rrweb-replay.txt`) mounts
  the rebuilt page in a shadow root instead. The shadow root keeps the
  recorded page's CSS and the player's CSS apart, and a sanitizer strips
  scripts, inline event handlers, and `javascript:` URLs before anything
  is attached.

## Build

```bash
npm ci            # also generates src/generated/vendor.ts (prepare)
npm test          # unit tests (page/manifest/http)
npm run test:e2e  # real-chromium export test: encodes an MP4, validates with ffprobe
npm run test:dom  # real-chromium DOM replay inside the production plugin sandbox
npm run build     # peck-plugin-build -> dist/playwright-video.wasm (needs `peck-plugin` on PATH or $PECK_PLUGIN)
```

`.github/workflows/release.yml` builds the component with the SDK's reusable
workflow; a tag `v<manifest version>` publishes `playwright-video.wasm`.
