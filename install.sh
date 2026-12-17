#!/bin/sh
# Vapecode standalone installer for macOS, Linux, and Windows (Git Bash/MSYS).
# Usage: curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
set -eu

REPO="bayusetiawan42/vapecode"
RELEASE_URL="${VAPECODE_RELEASE_URL:-https://github.com/${REPO}/releases/latest/download}"
RELEASE_URL="${RELEASE_URL%/}"
INSTALL_DIR="${VAPECODE_INSTALL_DIR:-$HOME/.vapecode}"
BIN_DIR="${VAPECODE_BIN_DIR:-$HOME/.local/bin}"

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then
  FETCH="curl -fsSL"
elif command -v wget >/dev/null 2>&1; then
  FETCH="wget -qO-"
else
  fail "curl or wget is required."
fi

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
  elif $FETCH "$NATIVE_URL" > "$NATIVE_STAGE" 2>/dev/null; then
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
  elif ! $FETCH "${RELEASE_URL}/vapecode.mjs" > "$BUNDLE_STAGE" 2>/dev/null; then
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
  fi
fi

if ! VERSION=$("$BIN_DIR/vapecode" --version 2>&1); then
  fail "Installed launcher failed to run: $VERSION"
fi
say "Installed: $VERSION"
say "Launcher:  $BIN_DIR/vapecode"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Add it to your PATH: echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.profile" ;;
esac
say "Run: vapecode"
