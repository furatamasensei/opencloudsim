#!/bin/bash
# Builds a double-clickable macOS bundle: a .command file (opens Terminal, prints node logs)
# next to the node binary, packaged into a DMG. Run on macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="opencloudsim-node"
STAGE="$ROOT/dist/dmg-stage/$APP"
ARCH="${1:-arm64}"

bun run node:mac
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp "$ROOT/dist/opencloudsim-node-darwin-$ARCH" "$STAGE/$APP"
chmod +x "$STAGE/$APP"

cat > "$STAGE/OpenCloudSim Node.command" <<'EOF'
#!/bin/bash
# Double-click: runs the headless simulator node in this Terminal window.
cd "$(dirname "$0")"
./opencloudsim-node --port 3000 --bind 0.0.0.0
echo
echo "Node stopped. Press any key to close."
read -n 1 -s
EOF
chmod +x "$STAGE/OpenCloudSim Node.command"

cat > "$STAGE/README.txt" <<'EOF'
1. Double-click "OpenCloudSim Node.command".
2. If macOS blocks it: right-click -> Open, or run:
   xattr -dr com.apple.quarantine "/path/to/OpenCloudSim Node.command"
3. Keep the Terminal window open; it logs every session and prints the node address.
EOF

OUT="$ROOT/dist/$APP-$ARCH.dmg"
rm -f "$OUT"
hdiutil create -volname "OpenCloudSim Node" -srcfolder "$STAGE" -ov -format UDZO "$OUT"
echo "Built $OUT"
