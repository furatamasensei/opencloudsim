#!/bin/sh
# OpenCloudSim host installer for macOS. Safe to re-run: updates the node in place
# while keeping the sign-in and node identity in Application Support.
set -eu

REPO="furatamasensei/opencloudsim"
XCODES_REPO="XcodesOrg/xcodes"
INSTALL_DIR="$HOME/.opencloudsim"
APP_SUPPORT="$HOME/Library/Application Support/OpenCloudSim"
CREDENTIALS="$APP_SUPPORT/credentials.json"
LOCAL_BIN="$HOME/.local/bin"

TMP_DIR=""
BACKUP_DIR=""

info() { printf '==> %s\n' "$*"; }
fail() { printf 'opencloudsim install: error: %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    if [ ! -e "$INSTALL_DIR" ]; then
      mv "$BACKUP_DIR" "$INSTALL_DIR" 2>/dev/null || true
    else
      rm -rf "$BACKUP_DIR" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

retry() {
  retry_step=$1
  shift
  retry_attempt=0
  while :; do
    if "$@"; then
      return 0
    fi
    if [ "$retry_attempt" -ge 5 ]; then
      printf 'opencloudsim install: error: %s failed after 5 retries\n' "$retry_step" >&2
      return 1
    fi
    retry_attempt=$((retry_attempt + 1))
    case $retry_attempt in
      1) retry_wait=2 ;;
      2) retry_wait=4 ;;
      3) retry_wait=8 ;;
      4) retry_wait=16 ;;
      *) retry_wait=30 ;;
    esac
    printf 'retrying (%s/5) in %ss: %s\n' "$retry_attempt" "$retry_wait" "$retry_step"
    sleep "$retry_wait"
  done
}

download() {
  download_url=$1
  download_dest=$2
  curl -fsSL --retry 5 --retry-all-errors --continue-at - -o "$download_dest" "$download_url"
}

fetch_json() {
  fetch_url=$1
  fetch_dest=$2
  curl -fsSL --retry 5 --retry-all-errors -o "$fetch_dest" "$fetch_url"
}

file_sha256() {
  shasum -a 256 "$1" | awk '{print $1}'
}

verify_sha256() {
  verify_file=$1
  verify_expected=$2
  verify_label=$3
  verify_actual="$(file_sha256 "$verify_file")"
  if [ "$verify_actual" != "$verify_expected" ]; then
    fail "Checksum mismatch for $verify_label (expected $verify_expected, got $verify_actual)."
  fi
}

find_xcode() {
  XCODE_APP=""
  xcode_selected="$(xcode-select -p 2>/dev/null || true)"
  case "$xcode_selected" in
    */Contents/Developer)
      xcode_candidate="${xcode_selected%/Contents/Developer}"
      if [ -d "$xcode_candidate/Contents/Developer" ]; then
        XCODE_APP="$xcode_candidate"
      fi
      ;;
  esac
  if [ -z "$XCODE_APP" ]; then
    for xcode_candidate in /Applications/Xcode*.app; do
      if [ -d "$xcode_candidate/Contents/Developer" ]; then
        XCODE_APP="$xcode_candidate"
      fi
    done
  fi
}

link_children_except() {
  link_dest=$1
  link_src=$2
  link_skip=$3
  for link_child in "$link_src"/* "$link_src"/.[!.]* "$link_src"/..?*; do
    [ -e "$link_child" ] || [ -L "$link_child" ] || continue
    link_name=${link_child##*/}
    if [ "$link_name" = "$link_skip" ]; then
      continue
    fi
    ln -s "$link_child" "$link_dest/$link_name"
  done
}

# --- Platform check -----------------------------------------------------------
[ "$(uname -s)" = "Darwin" ] || fail "OpenCloudSim only supports macOS."

TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
TMP_DIR="$(mktemp -d "$TMP_ROOT/opencloudsim.XXXXXX")"

# --- Xcode --------------------------------------------------------------------
info "Checking for Xcode"
find_xcode
if [ -z "$XCODE_APP" ]; then
  AVAIL_GB="$(df -g /Applications | awk 'NR == 2 { print $4 }')"
  case "$AVAIL_GB" in
    ''|*[!0-9]*) fail "Could not determine free disk space for /Applications." ;;
  esac
  if [ "$AVAIL_GB" -lt 45 ]; then
    fail "Not enough disk space: Xcode and the iOS runtime need at least 45 GB free (only ${AVAIL_GB} GB available)."
  fi

  info "Downloading xcodes"
  retry "xcodes release metadata" fetch_json "https://api.github.com/repos/$XCODES_REPO/releases/latest" "$TMP_DIR/xcodes-release.json"
  XCODES_TAG="$(sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$TMP_DIR/xcodes-release.json" | head -n 1)"
  [ -n "$XCODES_TAG" ] || fail "Could not determine the latest xcodes release."
  XCODES_SHA="$(awk '/"name"[[:space:]]*:[[:space:]]*"xcodes\.zip"/ { found = 1; next } found && /"digest"[[:space:]]*:[[:space:]]*"sha256:[0-9a-f]+"/ { sub(/.*sha256:/, ""); sub(/".*/, ""); print; exit }' "$TMP_DIR/xcodes-release.json")"
  [ -n "$XCODES_SHA" ] || fail "Could not find the xcodes.zip checksum in the xcodes release."
  mkdir -p "$TMP_DIR/xcodes"
  retry "xcodes download" download "https://github.com/$XCODES_REPO/releases/download/$XCODES_TAG/xcodes.zip" "$TMP_DIR/xcodes.zip"
  verify_sha256 "$TMP_DIR/xcodes.zip" "$XCODES_SHA" "xcodes.zip"
  unzip -q "$TMP_DIR/xcodes.zip" -d "$TMP_DIR/xcodes" || fail "Could not unpack xcodes.zip."
  if [ ! -x "$TMP_DIR/xcodes/xcodes" ]; then
    chmod +x "$TMP_DIR/xcodes/xcodes" 2>/dev/null || fail "The xcodes download did not contain an xcodes binary."
  fi

  info "Installing Xcode (Apple ID sign-in is required by Apple)"
  retry "Xcode install" "$TMP_DIR/xcodes/xcodes" install --latest --experimental-unxip </dev/tty
  find_xcode
  [ -n "$XCODE_APP" ] || fail "Xcode was not found in /Applications after installation."
fi

DEVELOPER_DIR="$XCODE_APP/Contents/Developer"
export DEVELOPER_DIR
info "Using Xcode at $XCODE_APP"

NEED_XCODE_LICENSE=0
if ! xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1; then
  NEED_XCODE_LICENSE=1
fi

IS_ADMIN=0
if [ "$(id -u)" -eq 0 ]; then
  IS_ADMIN=1
elif id -Gn 2>/dev/null | tr ' ' '\n' | grep -qx admin; then
  IS_ADMIN=1
fi
HOST_USER="$(id -un)"
BUILD_USER="_ocsbuild"
BUILD_SHARED_DIR="/Users/Shared/OpenCloudSim"
BUILDS_DIR="$BUILD_SHARED_DIR/builds"
SUDOERS_FILE="/etc/sudoers.d/opencloudsim"

if [ "$IS_ADMIN" -eq 1 ]; then
  info "Preparing the build account ($BUILD_USER) with one administrator prompt"
  cat > "$TMP_DIR/root-setup.sh" <<'OCS_ROOT_SETUP'
#!/bin/sh
set -eu
if [ -z "$OCS_ROOT_USER" ] || [ -z "$OCS_ROOT_BIN" ] || [ -z "$OCS_ROOT_DEVELOPER_DIR" ] || [ -z "$OCS_ROOT_NEED_LICENSE" ]; then
  printf 'opencloudsim install: error: missing root setup environment\n' >&2
  exit 1
fi
case "$OCS_ROOT_USER" in
  ''|*[!A-Za-z0-9._-]*)
    printf 'opencloudsim install: error: unsupported host user name: %s\n' "$OCS_ROOT_USER" >&2
    exit 1
    ;;
esac
BUILD_USER="_ocsbuild"
BUILD_SHARED_DIR="/Users/Shared/OpenCloudSim"
BUILDS_DIR="$BUILD_SHARED_DIR/builds"
SUDOERS_FILE="/etc/sudoers.d/opencloudsim"

if [ "$OCS_ROOT_NEED_LICENSE" = "1" ]; then
  printf '==> Accepting the Xcode license\n'
  env DEVELOPER_DIR="$OCS_ROOT_DEVELOPER_DIR" xcodebuild -license accept
fi

if ! dscl . -read "/Users/$BUILD_USER" UniqueID >/dev/null 2>&1; then
  printf '==> Creating the hidden build account %s\n' "$BUILD_USER"
  build_uid=""
  candidate=200
  while [ "$candidate" -le 400 ]; do
    if dscl . -list /Users UniqueID | awk -v uid="$candidate" '$2 == uid { found = 1 } END { exit found ? 0 : 1 }'; then
      candidate=$((candidate + 1))
      continue
    fi
    build_uid="$candidate"
    break
  done
  if [ -z "$build_uid" ]; then
    printf 'opencloudsim install: error: no free UID in 200-400 for %s\n' "$BUILD_USER" >&2
    exit 1
  fi
  if ! sysadminctl -addUser "$BUILD_USER" -roleAccount -UID "$build_uid" >/dev/null 2>&1; then
    if ! dscl . -read "/Users/$BUILD_USER" UniqueID >/dev/null 2>&1; then
      dscl . -create "/Users/$BUILD_USER"
      dscl . -create "/Users/$BUILD_USER" UserShell /usr/bin/false
      dscl . -create "/Users/$BUILD_USER" RealName "OpenCloudSim Build"
      dscl . -create "/Users/$BUILD_USER" UniqueID "$build_uid"
      dscl . -create "/Users/$BUILD_USER" PrimaryGroupID 20
      dscl . -create "/Users/$BUILD_USER" NFSHomeDirectory /var/empty
      dscl . -create "/Users/$BUILD_USER" IsHidden 1
      dscl . -passwd "/Users/$BUILD_USER" '*'
    fi
  fi
  if ! dscl . -read "/Users/$BUILD_USER" UniqueID >/dev/null 2>&1; then
    printf 'opencloudsim install: error: could not create the build account %s\n' "$BUILD_USER" >&2
    exit 1
  fi
fi

if [ ! -d "$BUILD_SHARED_DIR" ]; then
  mkdir -p "$BUILD_SHARED_DIR"
  chown root:wheel "$BUILD_SHARED_DIR"
  chmod 755 "$BUILD_SHARED_DIR"
fi
mkdir -p "$BUILDS_DIR"
chown "$BUILD_USER:staff" "$BUILDS_DIR"
chmod 2750 "$BUILDS_DIR"

sudoers_tmp="$(mktemp /tmp/opencloudsim.sudoers.XXXXXX)"
cleanup_sudoers() { rm -f "$sudoers_tmp"; }
trap cleanup_sudoers EXIT
escaped_bin="$(printf '%s' "$OCS_ROOT_BIN" | sed 's/ /\\ /g')"
printf '%s ALL=(%s) NOPASSWD: %s build-runner *\n' "$OCS_ROOT_USER" "$BUILD_USER" "$escaped_bin" > "$sudoers_tmp"
chmod 0440 "$sudoers_tmp"
if ! /usr/sbin/visudo -cf "$sudoers_tmp" >/dev/null; then
  printf 'opencloudsim install: error: generated sudoers rule is invalid\n' >&2
  exit 1
fi
mkdir -p /etc/sudoers.d
install -m 0440 -o root -g wheel "$sudoers_tmp" "$SUDOERS_FILE"
printf '==> Build account %s ready (workspace %s)\n' "$BUILD_USER" "$BUILDS_DIR"
OCS_ROOT_SETUP
  chmod 700 "$TMP_DIR/root-setup.sh"
  sudo env OCS_ROOT_USER="$HOST_USER" OCS_ROOT_BIN="$INSTALL_DIR/bin/opencloudsim" OCS_ROOT_DEVELOPER_DIR="$DEVELOPER_DIR" OCS_ROOT_NEED_LICENSE="$NEED_XCODE_LICENSE" sh "$TMP_DIR/root-setup.sh" </dev/tty || fail "Could not prepare the build account or accept the Xcode license."
else
  info "Builds stay off on this Mac: administrator access is required to create the $BUILD_USER build account."
  if [ "$NEED_XCODE_LICENSE" -eq 1 ]; then
    info "Accepting the Xcode license"
    sudo env DEVELOPER_DIR="$DEVELOPER_DIR" xcodebuild -license accept </dev/tty || fail "Could not accept the Xcode license."
  fi
fi

if [ "$NEED_XCODE_LICENSE" -eq 1 ]; then
  info "Running Xcode first-launch setup"
  xcodebuild -runFirstLaunch </dev/tty || fail "Xcode first-launch setup failed."
fi

# --- iOS runtime and simulator device ----------------------------------------
info "Checking the iOS Simulator runtime"
if ! xcrun simctl list runtimes 2>/dev/null | grep -q '^[[:space:]]*iOS[[:space:]]'; then
  info "Downloading the iOS Simulator runtime (this can take a while)"
  retry "iOS runtime download" xcodebuild -downloadPlatform iOS
fi

if ! xcrun simctl list devices available 2>/dev/null | grep -q 'iPhone'; then
  info "Creating an iPhone simulator device"
  RUNTIME_ID="$(xcrun simctl list runtimes | awk '
    /^[[:space:]]*iOS[[:space:]]/ {
      for (i = 1; i <= NF; i++) {
        tok = $i
        gsub(/[()]/, "", tok)
        if (tok ~ /^com\.apple\.CoreSimulator\.SimRuntime\.iOS/) id = tok
      }
    }
    END { if (id) print id }
  ')"
  DEVICE_TYPE_ID="$(xcrun simctl list devicetypes | awk '
    /iPhone/ {
      line = $0
      id = ""
      for (i = 1; i <= NF; i++) {
        tok = $i
        gsub(/[()]/, "", tok)
        if (tok ~ /^com\.apple\.CoreSimulator\.SimDeviceType\.iPhone/) id = tok
      }
      if (!id) next
      name = line
      sub(/^[[:space:]]*/, "", name)
      sub(/ \(com\.apple.*/, "", name)
      if (match(name, /iPhone [0-9]+/)) {
        model = substr(name, RSTART + 7, RLENGTH - 7) + 0
        if (model >= best) { best = model; chosen = id }
      } else if (chosen == "") {
        chosen = id
      }
    }
    END { if (chosen) print chosen }
  ')"
  [ -n "$RUNTIME_ID" ] || fail "No iOS Simulator runtime is installed."
  [ -n "$DEVICE_TYPE_ID" ] || fail "No iPhone simulator device type is available."
  xcrun simctl create "OpenCloudSim iPhone" "$DEVICE_TYPE_ID" "$RUNTIME_ID" >/dev/null || fail "Could not create an iPhone simulator device."
fi

# --- Release download ---------------------------------------------------------
info "Checking CPU architecture"
case "$(uname -m)" in
  arm64) ARCH_TARGET="darwin-arm64" ;;
  x86_64) ARCH_TARGET="darwin-x64" ;;
  *) fail "Unsupported CPU architecture: $(uname -m)." ;;
esac
TARBALL_NAME="opencloudsim-$ARCH_TARGET.tar.gz"

if [ -n "${OCS_TARBALL:-}" ]; then
  [ -f "$OCS_TARBALL" ] || fail "OCS_TARBALL does not point to a file: $OCS_TARBALL"
  TARBALL="$OCS_TARBALL"
  info "Using local tarball $TARBALL"
else
  if [ -n "${OCS_VERSION:-}" ]; then
    RELEASE_TAG="$OCS_VERSION"
  else
    info "Looking up the latest OpenCloudSim release"
    retry "release lookup" fetch_json "https://api.github.com/repos/$REPO/releases?per_page=30" "$TMP_DIR/releases.json"
    RELEASE_TAG="$(sed -n 's/.*"tag_name": *"\(node-v[^"]*\)".*/\1/p' "$TMP_DIR/releases.json" | head -n 1)"
    [ -n "$RELEASE_TAG" ] || fail "No node-v release found. Set OCS_VERSION to an existing node-v tag."
  fi
  RELEASE_URL="https://github.com/$REPO/releases/download/$RELEASE_TAG"
  info "Downloading OpenCloudSim $RELEASE_TAG ($ARCH_TARGET)"
  TARBALL="$TMP_DIR/$TARBALL_NAME"
  retry "tarball download" download "$RELEASE_URL/$TARBALL_NAME" "$TARBALL"
  retry "SHA256SUMS download" download "$RELEASE_URL/SHA256SUMS" "$TMP_DIR/SHA256SUMS"
  EXPECTED_SHA="$(awk -v file="$TARBALL_NAME" '{ name = $2; sub(/^\*/, "", name); if (name == file) { print $1; exit } }' "$TMP_DIR/SHA256SUMS")"
  [ -n "$EXPECTED_SHA" ] || fail "No checksum for $TARBALL_NAME found in SHA256SUMS."
  verify_sha256 "$TARBALL" "$EXPECTED_SHA" "$TARBALL_NAME"
fi

# --- Install files ------------------------------------------------------------
info "Installing into $INSTALL_DIR"
mkdir -p "$TMP_DIR/extract"
tar -xzf "$TARBALL" -C "$TMP_DIR/extract" || fail "Could not extract $TARBALL_NAME (is it a valid release tarball?)."
for required in bin/opencloudsim bin/opencloudsim-capture idb-companion/bin/idb_companion VERSION; do
  [ -e "$TMP_DIR/extract/$required" ] || fail "Release tarball is missing $required."
done
chmod 755 "$TMP_DIR/extract/bin/opencloudsim" "$TMP_DIR/extract/bin/opencloudsim-capture" "$TMP_DIR/extract/idb-companion/bin/idb_companion"

if [ -e "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  BACKUP_DIR="$HOME/.opencloudsim.backup.$$"
  rm -rf "$BACKUP_DIR"
  mv "$INSTALL_DIR" "$BACKUP_DIR"
fi
if ! mv "$TMP_DIR/extract" "$INSTALL_DIR"; then
  if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
    mv "$BACKUP_DIR" "$INSTALL_DIR" || true
    BACKUP_DIR=""
  fi
  fail "Could not move the new install into $INSTALL_DIR."
fi
if [ -n "$BACKUP_DIR" ]; then
  rm -rf "$BACKUP_DIR"
  BACKUP_DIR=""
fi

# --- Python venv with fb-idb --------------------------------------------------
info "Installing fb-idb into $INSTALL_DIR/venv"
PYTHON3="$(command -v python3 2>/dev/null || true)"
if [ -z "$PYTHON3" ] || ! "$PYTHON3" --version >/dev/null 2>&1; then
  PYTHON3="$(xcrun --find python3 2>/dev/null || true)"
fi
[ -n "$PYTHON3" ] || fail "python3 is required; install the Xcode Command Line Tools and re-run."
"$PYTHON3" -m venv "$INSTALL_DIR/venv" || fail "Could not create the Python virtual environment."
retry "pip install fb-idb" "$INSTALL_DIR/venv/bin/python" -m pip install fb-idb
[ -x "$INSTALL_DIR/venv/bin/idb" ] || fail "fb-idb installed but $INSTALL_DIR/venv/bin/idb is missing."

# --- Xcode framework mirror ---------------------------------------------------
if [ ! -e "$DEVELOPER_DIR/Library/PrivateFrameworks/SimulatorKit.framework" ] && \
   [ -e "$DEVELOPER_DIR/../SharedFrameworks/SimulatorKit.framework" ]; then
  info "Adapting the Xcode framework layout for idb_companion"
  XCODE_CONTENTS="$(cd "$DEVELOPER_DIR/.." && pwd -P)"
  MIRROR_CONTENTS="$INSTALL_DIR/xcode/Xcode.app/Contents"
  rm -rf "$INSTALL_DIR/xcode"
  mkdir -p "$MIRROR_CONTENTS/Developer/Library/PrivateFrameworks"
  link_children_except "$MIRROR_CONTENTS" "$XCODE_CONTENTS" Developer
  link_children_except "$MIRROR_CONTENTS/Developer" "$XCODE_CONTENTS/Developer" Library
  link_children_except "$MIRROR_CONTENTS/Developer/Library" "$XCODE_CONTENTS/Developer/Library" PrivateFrameworks
  link_children_except "$MIRROR_CONTENTS/Developer/Library/PrivateFrameworks" "$XCODE_CONTENTS/Developer/Library/PrivateFrameworks" ""
  ln -s "$XCODE_CONTENTS/SharedFrameworks/SimulatorKit.framework" \
    "$MIRROR_CONTENTS/Developer/Library/PrivateFrameworks/SimulatorKit.framework"
fi

# --- CLI symlink --------------------------------------------------------------
mkdir -p "$LOCAL_BIN"
ln -sfn "$INSTALL_DIR/bin/opencloudsim" "$LOCAL_BIN/opencloudsim"
case ":$PATH:" in
  *":$LOCAL_BIN:"*) ;;
  *)
    printf 'Note: %s is not on your PATH. Add it with:\n  export PATH="%s:$PATH"\n' "$LOCAL_BIN" "$LOCAL_BIN"
    ;;
esac

OPENCLOUDSIM="$INSTALL_DIR/bin/opencloudsim"

if [ ! -s "$CREDENTIALS" ]; then
  info "Signing in to OpenCloudSim"
  if [ -n "${OCS_SERVER:-}" ]; then
    "$OPENCLOUDSIM" login --server "$OCS_SERVER" </dev/tty || fail "Sign-in failed. Run the install command again to retry."
  else
    "$OPENCLOUDSIM" login </dev/tty || fail "Sign-in failed. Run the install command again to retry."
  fi
fi

info "Starting the OpenCloudSim node service"
"$OPENCLOUDSIM" start || fail "Could not start the OpenCloudSim node service."

info "OpenCloudSim status"
"$OPENCLOUDSIM" status
