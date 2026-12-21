# OpenCloudSim

Fullstack **Nuxt 4 + Nitro** app that runs a **native Apple iOS Simulator** (`xcrun simctl`) on macOS and streams its real screen to a blank page with one iPhone in the middle.

No fake simulator: every frame is a real screenshot from a booted Simulator, and taps/swipes are injected into it.

## Structure

```
app/
  app.vue                      root page -> <SimulatorStage />
  components/SimulatorStage.vue  UI only: phone frame + pointer -> normalized coordinates
  stores/simulator.ts          Pinia store: WebSocket lifecycle, state, frames, tap/swipe actions
  assets/css/main.css          blank white page + centered iPhone frame
server/
  utils/ios-simulator.ts       simctl wrapper: list/boot/bootstatus/screenshot/install/input/shutdown
  utils/simulator-manager.ts   single-simulator session: boot, 400ms frame loop, subscribers, input, stop
  routes/ws.ts                 Nitro WebSocket route (/ws) via defineWebSocketHandler + crossws
  api/health.get.ts            GET  /api/health
  api/simulator/index.get.ts   GET  /api/simulator
  api/simulator/start.post.ts  POST /api/simulator/start
  api/simulator/stop.post.ts   POST /api/simulator/stop
  api/simulator/app.post.ts    POST /api/simulator/app  (multipart "file": .zip simulator .app)
tests/                         Bun tests with a stubbed simctl command runner
```

UI and business logic are separate: the component only renders store refs and converts pointer events to 0..1 coordinates; the Pinia store owns the socket, reconnect logic, server state, frame data and input events.

## Run

Needs **macOS with Xcode** and an installed iOS Simulator runtime for real devices. On Windows/Linux the app still builds and serves; the phone frame explains that a macOS host is required.

```bash
bun install
bun run dev        # http://localhost:3000
```

Production:

```bash
bun run build
bun run start      # node .output/server/index.mjs, default http://localhost:3000
```

Checks:

```bash
bun run test       # Bun tests (simctl wrapper + manager with stubbed runner)
bun run typecheck  # nuxt typecheck
bun run check      # both
```

## How real iOS works here

- **Frames**: `xcrun simctl io <udid> screenshot <file>` on a booted simulator (`simctl boot` + `bootstatus -b`), polled every 150 ms, downscaled to a ≤900 px JPEG with `sips` (PNG fallback) and only broadcast when the frame changes.
- **Input**: `simctl` cannot inject touches. The backend calls `idb` (`brew install idb-companion`) with `idb ui tap|swipe|text`. Without `idb`, frames and app install still work and taps produce a `notice` message that the store logs to the console.
- **Install**: `POST /api/simulator/app` accepts a `.zip` containing a **simulator** `.app` (for example `flutter build ios --simulator`, then zip `Runner.app`), extracts it with `ditto`, installs with `simctl install`, and launches it via the bundle id from `PlistBuddy`.
- **One simulator** per server process; choose a device with `IOS_SIM_DEVICE` (name or UDID), otherwise the first available iPhone is used.

## Realtime protocol

`WS /ws` (enabled with `nitro.experimental.websocket`, handled by `server/routes/ws.ts`):

- Server → browser: `{ type: "state", state, error, device, width, height }`, `{ type: "frame", mime: "image/png", data: base64, width, height }`, `{ type: "notice", level, message }`.
- Browser → server: `{ type: "input", event }` where event is `{ type: "touch", action: "tap", x, y }`, `{ type: "touch", action: "swipe", x, y, x2, y2, durationMs }`, or `{ type: "text", text }` with normalized coordinates.
- Connecting a browser subscriber to `/ws` boots the simulator automatically if it is stopped or errored.

## CI (GitHub Actions)

`.github/workflows/ci.yml` runs on every push and pull request:

- **check** (ubuntu-latest): `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build`.
- **ios-simulator** (macos-15, pinned because macOS 26 arm64 runners have intermittent `simctl io screenshot` timeouts — actions/runner-images#13830): prints Xcode/simulator runtimes, then `bun run test:ios` (`scripts/ios-smoke.ts`) boots a real iOS Simulator through `SimulatorManager`, asserts that a real PNG frame arrives, and uploads it as the `ios-simulator-smoke` workflow artifact (`artifacts/ios-simulator-smoke.jpg` or `.png`). On a public repository, standard macOS runner minutes are free; the job is a short CI check, not a hosted device node.

## Live session from GitHub Actions (no Mac at hand)

`.github/workflows/simulator.yml` is a manual, time-boxed workflow: the macOS runner boots the real iOS Simulator, serves this Nuxt app, and exposes it through a Cloudflare quick tunnel (HTTPS + WebSocket, no account needed).

```bash
gh workflow run simulator.yml -f minutes=20
gh run list --workflow simulator.yml --limit 1
gh run view <run-id> --web      # Summary tab shows the https://*.trycloudflare.com URL
```

Open the URL in any browser, including on Windows. The simulator is already booted when the URL appears, and the session ends automatically when the timer runs out (1-180 minutes). `idb` (touch/text input) is installed best-effort; frames and app install work without it.

Keep sessions short and for developing/testing this repo: GitHub-hosted runners are meant for CI, and using them for an always-on interactive service can get the account restricted.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Nuxt/Nitro server port |
| `IOS_SIM_DEVICE` | first available iPhone | Simulator name or UDID |
| `IOS_BOOT_TIMEOUT_MS` | `360000` | `simctl bootstatus` timeout |
| `IOS_FIRST_FRAME_TIMEOUT_MS` | `180000` | How long to keep retrying `simctl screenshot` for the first frame after boot |
| `IOS_FRAME_MAX_EDGE` | `900` | Longest edge of streamed JPEG frames |
| `IOS_JPEG_QUALITY` | `55` | `sips` JPEG quality (20-100) |
| `IOS_VIDEO` | on | Set to `0` to disable H.264 streaming and stay on JPEG frames |
| `IOS_VIDEO_FPS` | `15` | Video frame rate |
| `IOS_VIDEO_FORMAT` | `mjpeg` | `idb video-stream` format; `mjpeg` avoids H.264 encoder latency, `h264` uses less bandwidth |
| `IOS_VIDEO_SCALE` | `0.25` | Scale factor for streamed video (0-1) |
| `IOS_VIDEO_QUALITY` | `0.25` | Video compression quality (0-1) |
| `IOS_CAPTURE` | on | Set to `0` to skip the native Swift capture helper and use `idb video-stream` |
| `IOS_CAPTURE_BIN` | auto | Path to the native capture helper (defaults to `opencloudsim-capture` on PATH) |

## Limits / untested

- This was built on Windows, which has no `xcrun simctl`; the simctl wrapper, manager and frame loop are covered by tests with a stubbed runner, but have not yet run against a real Mac or real Simulator.
- `idb` coordinate units (pixels passed from screenshot dimensions) are unverified on a real Mac.
- No auth, multi-device pool, or video transport (screenshot polling at 150 ms; each idb input spawns the Python CLI).

## Node GUI (Flutter, mocked)

`gui/` is a Flutter desktop app for running a node from a window: an 800x800 window with a Start/Stop button and a
log panel. Node output is mocked for now (one sample line per second); wiring it to the real node and packaging it into
the dmg come next.

```bash
cd gui
flutter test
flutter run -d windows   # or -d macos
```

## Headless CLI node (local Mac)

Run the simulator as a headless node that prints logs to the terminal and exposes the
device API + WebSocket for remote browser clients (no UI is served by the node):

```bash
bun install
# macOS prerequisites: Xcode + iOS Simulator runtime, idb-companion, fb-idb
bun run node:mac          # dist/opencloudsim-node-darwin-arm64
./dist/opencloudsim-node-darwin-arm64 --port 3000 --bind 0.0.0.0
```

Endpoints: `/ws` (state + video + input), `/ws-input`, `/api/health`, `/api/simulator`,
`/api/simulator/start`, `/api/simulator/stats`.

`bun run node:mac` bundles `node/main.ts`, obfuscates the bundle with `javascript-obfuscator`, then compiles the
binary with `bun build --compile` (so the shipped node binary does not carry readable source).

To hand it to someone who just wants to double-click: run `bash scripts/package-node-macos.sh` on a Mac
(it builds `dist/opencloudsim-node-<arch>.dmg` containing the binary plus `OpenCloudSim Node.command`,
which opens Terminal and runs the node with live logs). First launch needs right-click -> Open once.

