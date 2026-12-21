# Contract: CLI, installer and release

## CLI `opencloudsim <command>`
| Command | Behavior | Exit |
|---|---|---|
| `login [--email E] [--server URL]` | prompts email (unless given) and hidden password on the TTY; `POST /api/auth/login`; stores credentials 0600; 3 attempts | 0 ok, 1 failed |
| `logout` | `stop`, then deletes credentials | 0 |
| `start` | requires credentials; writes the LaunchAgent and bootstraps it (restarts if loaded) | 0 / 1 not signed in |
| `stop` | boots out and removes the LaunchAgent (stays off across logins) | 0 |
| `run [--device NAME]` | foreground relay node with defaults (used by the LaunchAgent); 401 from server → logs "sign-in expired, run opencloudsim login" and exits 0 | 0 expired, 1 error |
| `status` | prints account email, server, node id, service running yes/no, version, log path | 0 |
| `uninstall` | `stop`, removes `~/.opencloudsim`, `~/.local/bin/opencloudsim`, credentials, node.json, logs | 0 |
| `--relay <url>` | unchanged (GUI) | |
| `--version`, `help` | | 0 |

LaunchAgent: `Label org.opencloudsim.node`, `ProgramArguments [<bin>, run]`, `RunAtLoad true`,
`KeepAlive { SuccessfulExit: false }`, `ThrottleInterval 10`, `StandardOutPath/StandardErrorPath` = node.log.
Sign-in expiry exits 0 so launchd does not loop.

## Installer `curl -fsSL https://opencloudsim.pratamatama1024.workers.dev/install.sh | sh`
Env overrides: `OCS_VERSION` (tag, default latest), `OCS_TARBALL` (local file, for testing), `OCS_SERVER`.
Order: macOS check → Xcode: find `/Applications/Xcode*.app` (or `xcode-select -p` when it is a full Xcode); none → free-space check (≥ 45 GB) → download `xcodes` release binary + checksum → `xcodes install --latest --experimental-unxip` (Apple ID + 2FA on `/dev/tty`) → `sudo xcodebuild -license accept` → `xcodebuild -runFirstLaunch` → iOS runtime: none in `xcrun simctl list runtimes` → `xcodebuild -downloadPlatform iOS` → ensure an iPhone device exists (`simctl create` from the newest iPhone type when none) → arch → download tarball + SHA256SUMS
→ verify → extract to temp → move into `~/.opencloudsim` (keeping credentials/node id) → venv + `pip install fb-idb`
→ Xcode mirror if `$DEVELOPER_DIR/Library/PrivateFrameworks/SimulatorKit.framework` missing and
`../SharedFrameworks/SimulatorKit.framework` exists → symlink → if not signed in: `opencloudsim login < /dev/tty` →
`opencloudsim start` → print status. Retry: a `retry <n> <cmd…>` helper wraps every network step (tarball, SHA256SUMS, xcodes binary, `xcodes install`, `xcodebuild -downloadPlatform iOS`, `pip install`, the login request on network errors): 5 attempts, waits 2, 4, 8, 16, 30 s, printing `retrying (k/5) in Ns: <step>`; curl uses `--retry 5 --retry-all-errors --continue-at -`. Not retried: wrong password (asked again, 3 tries), Apple ID refused, disk space, unsupported macOS. Any final failure: message + non-zero exit, no partial `~/.opencloudsim` swap.
Runtime: `run` keeps the existing relay reconnect backoff; a simulator that dies is rebooted (same device, never a second one); launchd restarts a crashed node after 10 s.

## Release (tag `node-v<semver>`)
Assets: `opencloudsim-darwin-arm64.tar.gz`, `opencloudsim-darwin-x64.tar.gz` (each: `bin/opencloudsim`,
`bin/opencloudsim-capture`, `idb-companion/…`, `VERSION`), `SHA256SUMS`.
