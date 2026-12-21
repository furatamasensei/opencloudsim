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

## Cloud relay (Cloudflare Worker)

`cloud/` is the central server: accounts (email + password), the node registry and one `NodeRelay` Durable Object
per node that relays video and input between the host's node and one developer. Nodes dial out, so hosts need no
port forwarding. It runs on the Workers Free plan.

```bash
cd cloud
bun install
bunx vitest run                      # Worker + Durable Object tests
cf d1 create --name opencloudsim     # once; then apply the schema:
cf d1 migrations apply <database-id>
(cd .. && bun run generate)          # web client, served as the Worker's static assets
cf deploy
```

HTTP: `POST /api/auth/signup|login|logout`, `GET /api/me`, `GET /api/market/nodes?model=&ios=` (public),
`GET|PATCH /api/my/nodes[/:id]`, `GET /api/my/nodes/:id/sessions`, `GET /api/my/sessions`, `GET /api/my/usage`,
`GET /api/nodes/:id`. Metering: billable ms = connected time minus node outages, price snapshotted at session start,
cost and the 40% host share stored in micro-credits per session (`/?usage=1` shows totals).
Credits: prepaid ledger (`credit_entries`, balance = sum of entries), top-up packs 10/25/50/100 through Dodo Payments
(test mode, brand iOSRent). `GET /api/credits`, `POST /api/credits/checkout`, `POST /api/webhooks/dodo` (signed,
credited once). A balance of 0 is refused (4402); a session ends when the balance runs out (`credits_exhausted`).
Deploy with the Dodo secrets: `cf deploy --secrets-file <json with DODO_PAYMENTS_API_KEY, DODO_PAYMENTS_WEBHOOK_KEY>`.
Web views: `/` marketplace, `/?mine=1` host's nodes, `/?node=<id>` session. Prices: `device_prices` (micro-credits/hour, `*` = default).
Sockets: `/relay/node?nodeId=<id>` (Bearer host token) and `/relay/dev/<nodeId>` (`ocs_session` cookie).
Protocol details: `specs/002-node-relay/contracts/`.

### Host quickstart

On a Mac, one command installs the node, its background service and any missing prerequisites (Xcode, iOS runtime, idb). Re-running it updates in place and keeps your sign-in and node identity.

```bash
curl -fsSL https://opencloudsim.pratamatama1024.workers.dev/install.sh | sh
```

| Command | Behavior |
|---|---|
| `opencloudsim login [--email E] [--server URL]` | Prompts for email and hidden password, stores credentials (mode 0600) |
| `opencloudsim logout` | Stops the node and deletes stored sign-in |
| `opencloudsim start` | Starts the node as a login background service |
| `opencloudsim stop` | Stops the node and keeps it off across logins |
| `opencloudsim run [--device NAME]` | Runs the relay node in the foreground (used by the service) |
| `opencloudsim status` | Prints account, server, node id, service state, version and log path |
| `opencloudsim uninstall` | Removes the service, binaries, credentials, node id and logs |
| `opencloudsim --version`, `opencloudsim help` | Prints the version or usage |

### Developer quickstart

Open `https://<your-worker-host>/?node=<nodeId>`, sign in, and the page connects through the relay.
One developer per node: a second one gets "busy" (4409); an offline node gives 4404.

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

