# Data model: host install layout

| Path | Content |
|---|---|
| `~/.opencloudsim/bin/opencloudsim` | compiled CLI |
| `~/.opencloudsim/bin/opencloudsim-capture` | native framebuffer helper (universal) |
| `~/.opencloudsim/idb-companion/bin/idb_companion` | bundled idb_companion |
| `~/.opencloudsim/venv/` | Python venv with fb-idb (`venv/bin/idb`) |
| `~/.opencloudsim/xcode/Xcode.app` | symlink mirror of Xcode, only when SimulatorKit moved |
| `~/.opencloudsim/VERSION` | installed release tag |
| `~/.local/bin/opencloudsim` | symlink to the CLI |
| `~/Library/Application Support/OpenCloudSim/node.json` | node id (existing) |
| `~/Library/Application Support/OpenCloudSim/credentials.json` | `{ server, email, token }`, mode 0600 |
| `~/Library/LaunchAgents/org.opencloudsim.node.plist` | background service (present = started) |
| `~/Library/Logs/OpenCloudSim/node.log` | service stdout/stderr |
