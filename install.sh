#!/bin/sh
# Vapecode standalone installer for macOS, Linux, and Windows (Git Bash/MSYS).
# Usage: curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
set -eu

REPO="bayusetiawan42/vapecode"
RELEASE_URL="${VAPECODE_RELEASE_URL:-https://github.com/${REPO}/releases/latest/download}"
RELEASE_URL="${RELEASE_URL%/}"
# Resolve OS early so Windows defaults match install.ps1 (%LOCALAPPDATA%\vapecode).
RAW_OS=$(uname -s 2>/dev/null || echo unknown)
case "$RAW_OS" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1 ;;
  *) IS_WINDOWS=0 ;;
esac
if [ "$IS_WINDOWS" = "1" ]; then
  WIN_LOCALAPPDATA=${LOCALAPPDATA:-$HOME/AppData/Local}
  # Convert C:\... to a POSIX path for MSYS tools.
  if command -v cygpath >/dev/null 2>&1; then
    DEFAULT_INSTALL_DIR="$(cygpath -u "$WIN_LOCALAPPDATA")/vapecode"
  else
    DEFAULT_INSTALL_DIR="$(printf '%s' "$WIN_LOCALAPPDATA" | sed -e 's|\\|/|g' -e 's|^\([a-zA-Z]\):|/\L\1|')/vapecode"
  fi
  DEFAULT_BIN_DIR="$DEFAULT_INSTALL_DIR/bin"
else
  DEFAULT_INSTALL_DIR="$HOME/.vapecode"
  DEFAULT_BIN_DIR="$HOME/.local/bin"
fi
INSTALL_DIR="${VAPECODE_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
BIN_DIR="${VAPECODE_BIN_DIR:-$DEFAULT_BIN_DIR}"

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then
  FETCH_TOOL="curl"
elif command -v wget >/dev/null 2>&1; then
  FETCH_TOOL="wget"
else
  fail "curl or wget is required."
fi

BAR_WIDTH=40
PB_NEXT=0

progress_bar() {
  pct=$(printf '%s' "$1" | sed 's/[^0-9-].*$//')
  [ -n "$pct" ] || pct=0
  if [ "$pct" -lt 0 ]; then pct=0; fi
  if [ "$pct" -gt 100 ]; then pct=100; fi
  label=${2:-vapecode}
  filled=$(( (pct * BAR_WIDTH + 50) / 100 ))
  empty=$(( BAR_WIDTH - filled ))
  hashes=$(printf '%*s' "$filled" '' | tr ' ' '#')
  spaces=$(printf '%*s' "$empty" '' | tr ' ' ' ')
  line="[${hashes}${spaces}] $(printf '%4d' "$pct")%  $label"
  if [ -t 1 ]; then
    printf '\r%s\033[K' "$line"
    if [ "$pct" -ge 100 ]; then printf '\n'; fi
  elif [ "$pct" -ge "$PB_NEXT" ] || [ "$pct" -ge 100 ]; then
    printf '%s\n' "$line"
    PB_NEXT=$(( (pct / 25 + 1) * 25 ))
  fi
  return 0
}

fetch_stdout() {
  if [ "$FETCH_TOOL" = "curl" ]; then
    curl -fsSL "$1"
  else
    wget -qO- "$1"
  fi
}

content_length() {
  total=0
  if [ "$FETCH_TOOL" = "curl" ]; then
    total=$(curl -fsIL --max-time 30 "$1" 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="content-length:" {v=$2} END {if (v ~ /^[0-9]+$/) print v}') || total=0
  else
    total=$(wget --server-response --spider "$1" 2>&1 | tr -d '\r' | awk 'tolower($1)=="content-length:" {v=$2} END {if (v ~ /^[0-9]+$/) print v}') || total=0
  fi
  printf '%s' "${total:-0}"
}

download_with_progress() {
  url=$1
  dest=$2
  label=${3:-vapecode}
  total=$(content_length "$url")
  progress_bar 0 "$label"
  fetch_stdout "$url" > "$dest" 2>/dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "${total:-0}" -gt 0 ] 2>/dev/null; then
      size=$(wc -c < "$dest" 2>/dev/null | tr -d ' ') || size=0
      size=${size:-0}
      pct=$(( size * 100 / total ))
      if [ "$pct" -gt 99 ]; then pct=99; fi
      progress_bar "$pct" "$label"
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done
  if wait "$pid"; then
    progress_bar 100 "$label"
    return 0
  fi
  if [ -t 1 ]; then printf '\r\033[K'; fi
  rm -f "$dest"
  return 1
}

# Repoint stale launchers left in the other known Windows bin dirs.
refresh_legacy_launchers() {
  [ -z "${VAPECODE_BIN_DIR:-}" ] && [ -z "${VAPECODE_INSTALL_DIR:-}" ] || return 0
  target=$1
  sh_target=$2
  for d in "$HOME/.local/bin" "$HOME/AppData/Local/vapecode/bin"; do
    [ -d "$d" ] || continue
    [ "$d" = "$BIN_DIR" ] && continue
    if [ -f "$d/vapecode.cmd" ]; then
      printf '@echo off\r\n%s %%*\r\n' "$target" > "$d/vapecode.cmd" 2>/dev/null || true
    fi
    if [ -f "$d/vapecode" ]; then
      printf '#!/bin/sh\nexec %s "$@"\n' "$sh_target" > "$d/vapecode" 2>/dev/null || true
    fi
  done
}

OS_NAME=$(uname -s 2>/dev/null || echo unknown)
case "$OS_NAME" in
  Darwin*) OS="darwin" ;;
  Linux*) OS="linux" ;;
  MINGW*|MSYS*|CYGWIN*) OS="windows" ;;
  *) OS="" ;;
esac

ARCH_NAME=$(uname -m 2>/dev/null || echo unknown)
case "$ARCH_NAME" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) ARCH="" ;;
esac

# cmd.exe cannot open MSYS paths like /c/Users/...; convert for .cmd launchers.
win_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s\n' "$1" | sed -e 's|^/\([a-zA-Z]\)/|\1:/|'
  fi
}

say "Installing Vapecode into $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR" "$BIN_DIR"

# Clear leftovers from an interrupted Windows self-update swap.
rm -f "$INSTALL_DIR/vapecode.exe.old" "$INSTALL_DIR/vapecode.old" "$INSTALL_DIR/vapecode-new.exe" "$INSTALL_DIR/vapecode-new.mjs" 2>/dev/null || true

NATIVE_OK=0
if [ -n "$OS" ] && [ -n "$ARCH" ]; then
  EXT=""
  [ "$OS" = "windows" ] && EXT=".exe"
  NATIVE_URL="${RELEASE_URL}/vapecode-${OS}-${ARCH}${EXT}"
  NATIVE_DEST="$INSTALL_DIR/vapecode${EXT}"
  NATIVE_STAGE="$INSTALL_DIR/vapecode-new${EXT}"
  if [ -n "${VAPECODE_NATIVE_BIN:-}" ] && [ -f "$VAPECODE_NATIVE_BIN" ]; then
    cp "$VAPECODE_NATIVE_BIN" "$NATIVE_STAGE"
    NATIVE_OK=1
  elif download_with_progress "$NATIVE_URL" "$NATIVE_STAGE" vapecode; then
    NATIVE_OK=1
  else
    rm -f "$NATIVE_STAGE"
  fi
  if [ "$NATIVE_OK" = "1" ]; then
    chmod +x "$NATIVE_STAGE" 2>/dev/null || true
    if "$NATIVE_STAGE" --version >/dev/null 2>&1; then
      # A running binary (Windows) is locked, but it may be renamed.
      if ! mv -f "$NATIVE_STAGE" "$NATIVE_DEST" 2>/dev/null; then
        rm -f "$NATIVE_DEST.old"
        mv "$NATIVE_DEST" "$NATIVE_DEST.old"
        mv "$NATIVE_STAGE" "$NATIVE_DEST"
        rm -f "$NATIVE_DEST.old"
      fi
      cat > "$BIN_DIR/vapecode" <<EOF
#!/bin/sh
exec "$NATIVE_DEST" "\$@"
EOF
      chmod +x "$BIN_DIR/vapecode"
      if [ "$OS" = "windows" ]; then
        cat > "$BIN_DIR/vapecode.cmd" <<EOF
@echo off
"$(win_path "$NATIVE_DEST")" %*
EOF
        refresh_legacy_launchers "\"$(win_path "$NATIVE_DEST")\"" "$NATIVE_DEST"
      fi
    else
      NATIVE_OK=0
      rm -f "$NATIVE_STAGE"
      say "Native binary unavailable or failed to run; falling back to Node.js bundle."
    fi
  fi
fi

if [ "$NATIVE_OK" != "1" ]; then
  if ! command -v node >/dev/null 2>&1; then
    fail "No native build available for ${OS:-unknown}-${ARCH:-unknown}, and Node.js 22.5+ is not installed. Install Node from https://nodejs.org and rerun."
  fi
  if ! NODE_OK=$(node -e 'const [a,b]=process.versions.node.split(".").map(Number); console.log(a>22||(a===22&&b>=5)?"yes":"no")' 2>/dev/null); then
    fail "Could not determine the Node.js version. Install Node.js 22.5+ and rerun."
  fi
  if [ "$NODE_OK" != "yes" ]; then
    fail "Node.js 22.5+ is required (found $(node -v)). Upgrade and rerun."
  fi

  BUNDLE="$INSTALL_DIR/vapecode.mjs"
  BUNDLE_STAGE="$INSTALL_DIR/vapecode-new.mjs"
  if [ -n "${VAPECODE_BUNDLE:-}" ] && [ -f "$VAPECODE_BUNDLE" ]; then
    cp "$VAPECODE_BUNDLE" "$BUNDLE_STAGE"
  elif ! download_with_progress "${RELEASE_URL}/vapecode.mjs" "$BUNDLE_STAGE" vapecode; then
    rm -f "$BUNDLE_STAGE"
    fail "Failed to download vapecode.mjs. Check your network and try again."
  fi

  if ! node "$BUNDLE_STAGE" --version >/dev/null 2>&1; then
    rm -f "$BUNDLE_STAGE"
    fail "Downloaded bundle failed to run. Check your network and try again."
  fi

  mv -f "$BUNDLE_STAGE" "$BUNDLE"

  cat > "$BIN_DIR/vapecode" <<EOF
#!/bin/sh
exec node "$BUNDLE" "\$@"
EOF
  chmod +x "$BIN_DIR/vapecode"
  if [ "$OS" = "windows" ]; then
    cat > "$BIN_DIR/vapecode.cmd" <<EOF
@echo off
node "$(win_path "$BUNDLE")" %*
EOF
    refresh_legacy_launchers "node \"$(win_path "$BUNDLE")\"" "node \"$BUNDLE\""
  fi
fi

if ! VERSION=$("$BIN_DIR/vapecode" --version 2>&1); then
  fail "Installed launcher failed to run: $VERSION"
fi

# Best-effort Cloudflare WARP setup; install still works without it.
WARP_MESSAGE=""
warp_cli_path() {
  if [ -n "${VAPECODE_WARP_CLI:-}" ] && [ -x "$VAPECODE_WARP_CLI" ]; then
    printf '%s\n' "$VAPECODE_WARP_CLI"; return 0
  fi
  if [ -n "${WARP_CLI:-}" ] && [ -x "$WARP_CLI" ]; then
    printf '%s\n' "$WARP_CLI"; return 0
  fi
  for candidate in \
    "/usr/bin/warp-cli" "/bin/warp-cli" "/usr/local/bin/warp-cli" \
    "/opt/cloudflare-warp/bin/warp-cli" "$HOME/.local/bin/warp-cli" \
    "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli" \
    "/opt/homebrew/bin/warp-cli"; do
    if [ -x "$candidate" ]; then printf '%s\n' "$candidate"; return 0; fi
  done
  command -v warp-cli 2>/dev/null && return 0
  return 1
}
warp_run() {
  cli=$1; shift
  if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    "$cli" --accept-tos "$@" >/dev/null 2>&1 || "$cli" "$@" >/dev/null 2>&1
  else
    "$cli" --accept-tos "$@" >/dev/null 2>&1 || "$cli" "$@" >/dev/null 2>&1 || \
      sudo -n "$cli" --accept-tos "$@" >/dev/null 2>&1 || sudo -n "$cli" "$@" >/dev/null 2>&1
  fi
}
install_warp() {
  if command -v apt-get >/dev/null 2>&1; then
    sudo -n apt-get update -qq >/dev/null 2>&1 || return 1
    sudo -n apt-get install -y -qq curl gpg lsb-release ca-certificates >/dev/null 2>&1 || return 1
    tmp=$(mktemp -d 2>/dev/null) || return 1
    if ! curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg -o "$tmp/key.gpg" >/dev/null 2>&1; then
      rm -rf "$tmp"; return 1
    fi
    sudo -n gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg "$tmp/key.gpg" >/dev/null 2>&1 || { rm -rf "$tmp"; return 1; }
    codename=$(sed -n 's/^VERSION_CODENAME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' /etc/os-release 2>/dev/null | head -n 1)
    [ -n "$codename" ] || codename=$(lsb_release -cs 2>/dev/null || true)
    [ -n "$codename" ] || { rm -rf "$tmp"; return 1; }
    printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' "$codename" > "$tmp/cloudflare-client.list"
    sudo -n cp "$tmp/cloudflare-client.list" /etc/apt/sources.list.d/cloudflare-client.list >/dev/null 2>&1 || { rm -rf "$tmp"; return 1; }
    rm -rf "$tmp"
    sudo -n apt-get update -qq >/dev/null 2>&1 || return 1
    sudo -n apt-get install -y -qq cloudflare-warp >/dev/null 2>&1 || return 1
    return 0
  fi
  if command -v dnf >/dev/null 2>&1; then
    if sudo -n dnf -y install cloudflare-warp >/dev/null 2>&1; then return 0; fi
    tmp=$(mktemp -d 2>/dev/null) || return 1
    if curl -fsSL https://api.github.com/repos/cloudflare-warp/cloudflare-warp-rpm/releases/latest 2>/dev/null | \
      grep -o 'https://[^"]*x86_64\.rpm' | head -n 1 | grep . >/dev/null 2>&1; then
      rpm_url=$(curl -fsSL https://api.github.com/repos/cloudflare-warp/cloudflare-warp-rpm/releases/latest 2>/dev/null | grep -o 'https://[^"]*x86_64\.rpm' | head -n 1)
      if [ -n "$rpm_url" ] && curl -fsSL "$rpm_url" -o "$tmp/warp.rpm" >/dev/null 2>&1; then
        sudo -n dnf -y install "$tmp/warp.rpm" >/dev/null 2>&1 && { rm -rf "$tmp"; return 0; }
      fi
    fi
    rm -rf "$tmp"; return 1
  fi
  if command -v pacman >/dev/null 2>&1; then
    helper=""
    if command -v yay >/dev/null 2>&1; then helper=yay; elif command -v paru >/dev/null 2>&1; then helper=paru; fi
    [ -n "$helper" ] || return 1
    "$helper" -S --noconfirm cloudflare-warp-bin >/dev/null 2>&1 && return 0
    return 1
  fi
  if command -v zypper >/dev/null 2>&1; then
    sudo -n zypper --non-interactive install cloudflare-warp >/dev/null 2>&1 && return 0
    return 1
  fi
  if command -v brew >/dev/null 2>&1; then
    brew install --cask cloudflare-warp >/dev/null 2>&1 && return 0
    return 1
  fi
  return 1
}
if [ "${VAPECODE_SKIP_WARP:-}" = "1" ] || [ "${VAPECODE_SKIP_WARP:-}" = "true" ] || [ "${VAPECODE_SKIP_WARP:-}" = "yes" ]; then
  :
else
  say "Checking Cloudflare WARP ..."
  WARP_CLI_BIN=$(warp_cli_path || true)
  if [ -z "$WARP_CLI_BIN" ]; then
    if install_warp; then
      WARP_CLI_BIN=$(warp_cli_path || true)
      [ -n "$WARP_CLI_BIN" ] && say "Cloudflare WARP installed."
    fi
  fi
  if [ -z "$WARP_CLI_BIN" ]; then
    WARP_MESSAGE="Cloudflare WARP was not installed automatically. Optional: install it from https://1.1.1.1/ to enable egress rotation."
  else
    warp_run "$WARP_CLI_BIN" registration new || true
    warp_run "$WARP_CLI_BIN" mode proxy || true
    warp_run "$WARP_CLI_BIN" proxy port 40000 || true
    warp_run "$WARP_CLI_BIN" connect || true
    warp_connected=0
    i=0
    while [ "$i" -lt 10 ]; do
      sleep 1
      status=$("$WARP_CLI_BIN" --accept-tos status 2>/dev/null || "$WARP_CLI_BIN" status 2>/dev/null || true)
      case "$status" in
        *Connected*) case "$status" in *Disconnected*) ;; *) warp_connected=1; break ;; esac ;;
      esac
      i=$((i + 1))
    done
    if [ "$warp_connected" = "1" ]; then
      WARP_MESSAGE="Cloudflare WARP connected (proxy port 40000)."
    else
      WARP_MESSAGE="Cloudflare WARP is installed and may still be connecting in the background."
    fi
  fi
  say "$WARP_MESSAGE"
fi

say "Installed: $VERSION"
say "Launcher:  $BIN_DIR/vapecode"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Add it to your PATH: echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.profile" ;;
esac
say "Run: vapecode"
if [ "$OS" = "windows" ]; then
  say 'Notice: close and reopen your terminal so the new "vapecode" command is available.'
fi
