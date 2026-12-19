#!/bin/sh
# Vapecode self-updater for macOS, Linux, and Windows (Git Bash/MSYS).
# Fetched and executed by `vapecode update` from the latest release. Release
# assets are gzip-compressed and verified against SHA256SUMS.
set -eu

REPO="bayusetiawan42/vapecode"
RELEASE_URL="${VAPECODE_RELEASE_URL:-https://github.com/${REPO}/releases/latest/download}"
RELEASE_URL="${RELEASE_URL%/}"
RAW_OS=$(uname -s 2>/dev/null || echo unknown)
case "$RAW_OS" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1 ;;
  *) IS_WINDOWS=0 ;;
esac
if [ "$IS_WINDOWS" = "1" ]; then
  WIN_LOCALAPPDATA=${LOCALAPPDATA:-$HOME/AppData/Local}
  if command -v cygpath >/dev/null 2>&1; then
    DEFAULT_INSTALL_DIR="$(cygpath -u "$WIN_LOCALAPPDATA")/vapecode"
  else
    DEFAULT_INSTALL_DIR="$(printf '%s' "$WIN_LOCALAPPDATA" | sed -e 's|\\|/|g' -e 's|^\([a-zA-Z]\):|/\1|')/vapecode"
  fi
  DEFAULT_BIN_DIR="$DEFAULT_INSTALL_DIR/bin"
else
  DEFAULT_INSTALL_DIR="$HOME/.vapecode"
  DEFAULT_BIN_DIR="$HOME/.local/bin"
fi
INSTALL_DIR="${VAPECODE_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
BIN_DIR="${VAPECODE_BIN_DIR:-$DEFAULT_BIN_DIR}"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

if command -v curl >/dev/null 2>&1; then
  FETCH_TOOL="curl"
elif command -v wget >/dev/null 2>&1; then
  FETCH_TOOL="wget"
else
  fail "curl or wget is required."
fi

WORK_DIR=""
NATIVE_STAGE=""
BUNDLE_STAGE=""
PATH_INJECTED=0
TMP_GZ=""
SUMS_FETCHED=0
SUMS_FILE=""
cleanup() {
  if [ -n "$TMP_GZ" ]; then rm -f "$TMP_GZ" 2>/dev/null || true; fi
  if [ -n "$NATIVE_STAGE" ]; then rm -f "$NATIVE_STAGE" 2>/dev/null || true; fi
  if [ -n "$BUNDLE_STAGE" ]; then rm -f "$BUNDLE_STAGE" 2>/dev/null || true; fi
  if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR" 2>/dev/null || true; fi
}
trap cleanup EXIT HUP INT TERM

BAR_WIDTH=40
PB_NEXT=0

progress_bar() {
  pct=${1:-0}
  pct=$(printf '%s' "$pct" | sed 's/[^0-9].*$//; s/^0*//')
  if [ -z "$pct" ]; then pct=0; fi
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
  elif [ "$pct" -ge "$PB_NEXT" ]; then
    printf '%s\n' "$line"
    if [ "$pct" -ge 100 ]; then
      PB_NEXT=1000
    else
      PB_NEXT=$(( (pct / 25 + 1) * 25 ))
    fi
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
  if [ -z "${total:-}" ]; then total=0; fi
  case "$total" in
    ''|*[!0-9]*) total=0 ;;
  esac
  printf '%s' "$total"
}

download_with_progress() {
  url=$1
  dest=$2
  label=${3:-vapecode}
  total=$(content_length "$url")
  PB_NEXT=0
  progress_bar 0 "$label"
  fetch_stdout "$url" > "$dest" 2>/dev/null &
  pid=$!
  tick=0
  unknown_next=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ -f "$dest" ]; then
      size=$(wc -c < "$dest" 2>/dev/null | tr -d ' ') || size=0
    else
      size=0
    fi
    if [ -z "$size" ]; then size=0; fi
    if [ "${total:-0}" -gt 0 ] 2>/dev/null; then
      pct=$(( size * 100 / total ))
      if [ "$pct" -gt 99 ]; then pct=99; fi
      progress_bar "$pct" "$label"
    else
      if [ "$size" -ge 1048576 ]; then
        txt="$((size / 1048576)) MB"
      elif [ "$size" -ge 1024 ]; then
        txt="$((size / 1024)) KB"
      else
        txt="${size} B"
      fi
      if [ -t 1 ]; then
        case $((tick % 4)) in
          0) sp='|' ;;
          1) sp='/' ;;
          2) sp='-' ;;
          *) sp='\' ;;
        esac
        printf '\r[%s downloading] %s  %s\033[K' "$sp" "$txt" "$label"
      elif [ "$size" -ge "$unknown_next" ]; then
        printf 'downloading %s  %s\n' "$txt" "$label"
        if [ "$size" -lt 1048576 ]; then
          unknown_next=$((size + 262144))
        else
          unknown_next=$((size * 4))
        fi
      fi
    fi
    tick=$((tick + 1))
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

# Fetch and parse the release SHA256SUMS file once (best effort; silent).
load_release_sums() {
  if [ "$SUMS_FETCHED" = "1" ]; then return 0; fi
  SUMS_FETCHED=1
  SUMS_FILE=""
  if [ -z "$WORK_DIR" ]; then return 0; fi
  sums_tmp="$WORK_DIR/SHA256SUMS"
  if [ "$FETCH_TOOL" = "curl" ]; then
    if curl -fsSL --max-time 30 "$RELEASE_URL/SHA256SUMS" -o "$sums_tmp" 2>/dev/null; then
      SUMS_FILE="$sums_tmp"
    else
      rm -f "$sums_tmp" 2>/dev/null || true
    fi
  else
    if wget -q --timeout=30 -O "$sums_tmp" "$RELEASE_URL/SHA256SUMS" 2>/dev/null; then
      SUMS_FILE="$sums_tmp"
    else
      rm -f "$sums_tmp" 2>/dev/null || true
    fi
  fi
  return 0
}

sums_lookup() {
  sums_name=$1
  load_release_sums
  if [ -z "$SUMS_FILE" ] || [ ! -f "$SUMS_FILE" ]; then return 1; fi
  awk -v n="$sums_name" '
    {
      sub(/\r$/, "")
      if (NF < 2) next
      h = tolower($1)
      f = $2
      sub(/^\*/, "", f)
      sub(/^\.\//, "", f)
      if (length(h) == 64 && h ~ /^[0-9a-f]+$/ && f == n) { print h; found = 1; exit }
    }
    END { if (!found) exit 1 }
  ' "$SUMS_FILE"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" 2>/dev/null | awk '{ print tolower($1); exit }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" 2>/dev/null | awk '{ print tolower($1); exit }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" 2>/dev/null | awk '{ print tolower($NF); exit }'
  else
    return 1
  fi
}

verify_release_checksum() {
  verify_file=$1
  verify_name=$2
  load_release_sums
  verify_expected=$(sums_lookup "$verify_name" 2>/dev/null || true)
  if [ -z "$verify_expected" ]; then return 0; fi
  verify_actual=$(sha256_file "$verify_file" 2>/dev/null || true)
  if [ -z "$verify_actual" ]; then
    warn "No SHA-256 tool available; skipping checksum verification for $verify_name."
    return 0
  fi
  if [ "$verify_actual" = "$verify_expected" ]; then return 0; fi
  printf 'error: Checksum verification failed for %s (expected %s, got %s).\n' "$verify_name" "$verify_expected" "$verify_actual" >&2
  return 1
}

# Download a release asset (always gzip-compressed) with progress, verify it
# against SHA256SUMS, and decompress it to $asset_dest.
fetch_release_asset() {
  asset_name=$1
  asset_dest=$2
  asset_label=${3:-vapecode}
  asset_gz_name="${asset_name}.gz"
  TMP_GZ="${asset_dest}.gz"
  rm -f "$TMP_GZ" 2>/dev/null || true
  if download_with_progress "${RELEASE_URL}/${asset_gz_name}" "$TMP_GZ" "$asset_label"; then
    if ! verify_release_checksum "$TMP_GZ" "$asset_gz_name"; then
      rm -f "$TMP_GZ" "$asset_dest" 2>/dev/null || true
      TMP_GZ=""
      return 1
    fi
    if ! command -v gzip >/dev/null 2>&1; then
      printf 'error: gzip is required to decompress %s but was not found.\n' "$asset_gz_name" >&2
      rm -f "$TMP_GZ" "$asset_dest" 2>/dev/null || true
      TMP_GZ=""
      return 1
    fi
    if ! gzip -dc "$TMP_GZ" > "$asset_dest" 2>/dev/null; then
      printf 'error: Failed to decompress %s.\n' "$asset_gz_name" >&2
      rm -f "$TMP_GZ" "$asset_dest" 2>/dev/null || true
      TMP_GZ=""
      return 1
    fi
    rm -f "$TMP_GZ" 2>/dev/null || true
    TMP_GZ=""
    return 0
  fi
  rm -f "$TMP_GZ" "$asset_dest" 2>/dev/null || true
  TMP_GZ=""
  return 1
}

# Compare the first x.y.z in each version string; true when $1 >= $2.
version_number() {
  printf '%s' "$1" | sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1
}
version_ge() {
  a=$(version_number "$1")
  b=$(version_number "$2")
  if [ -z "$a" ] || [ -z "$b" ]; then return 1; fi
  if awk -v a="$a" -v b="$b" 'BEGIN {
    split(a, x, "."); split(b, y, ".");
    for (i = 1; i <= 3; i++) {
      if ((x[i] + 0) != (y[i] + 0)) exit (((x[i] + 0) > (y[i] + 0)) ? 0 : 1)
    }
    exit 0
  }'; then
    return 0
  fi
  return 1
}

# Locate a Bun executable: VAPECODE_BUN_BIN if executable, else `bun` on PATH.
resolve_bun() {
  if [ -n "${VAPECODE_BUN_BIN:-}" ] && [ -x "$VAPECODE_BUN_BIN" ]; then
    BUN_BIN="$VAPECODE_BUN_BIN"
    return 0
  fi
  BUN_BIN=$(command -v bun 2>/dev/null || true)
  if [ -n "$BUN_BIN" ] && [ -x "$BUN_BIN" ]; then return 0; fi
  BUN_BIN=""
  return 1
}

latest_release_version() {
  if [ -n "${VAPECODE_RELEASE_URL:-}" ] || [ "$FETCH_TOOL" != "curl" ]; then return 1; fi
  final=$(curl -fsSLI -o /dev/null -w '%{url_effective}' --max-time 15 "https://github.com/${REPO}/releases/latest" 2>/dev/null) || return 1
  tag=${final##*/}
  if [ -z "$tag" ]; then return 1; fi
  tag=$(version_number "$tag")
  if [ -z "$tag" ]; then return 1; fi
  printf '%s' "$tag"
}

# Repoint stale launchers left in the other known Windows bin dirs. Old
# node-based launchers are rewritten to the current bun/native launcher;
# already-migrated bun launchers are refreshed idempotently.
refresh_legacy_launchers() {
  if [ -n "${VAPECODE_BIN_DIR:-}" ] || [ -n "${VAPECODE_INSTALL_DIR:-}" ]; then return 0; fi
  cmd_exec=$1
  sh_exec=$2
  for d in "$HOME/.local/bin" "$HOME/AppData/Local/vapecode/bin"; do
    if [ ! -d "$d" ]; then continue; fi
    if [ "$d" = "$BIN_DIR" ]; then continue; fi
    if [ -f "$d/vapecode.cmd" ]; then
      printf '@echo off\r\n%s %%*\r\n' "$cmd_exec" > "$d/vapecode.cmd" 2>/dev/null || true
    fi
    if [ -f "$d/vapecode" ]; then
      printf '#!/bin/sh\nexec %s "$@"\n' "$sh_exec" > "$d/vapecode" 2>/dev/null || true
    fi
  done
}

write_launchers() {
  use_bun=$1
  target=$2
  if [ "$use_bun" = "1" ]; then
    if [ -z "$BUN_BIN" ]; then resolve_bun || true; fi
    if [ -z "$BUN_BIN" ]; then fail "Bun 1.5+ is required to run $target but was not found on PATH. Install Bun from https://bun.sh."; fi
    sh_exec="bun \"$target\""
  else
    sh_exec="\"$target\""
  fi
  printf '#!/bin/sh\nexec %s "$@"\n' "$sh_exec" > "$BIN_DIR/vapecode" || fail "Failed to write launcher $BIN_DIR/vapecode"
  chmod +x "$BIN_DIR/vapecode" 2>/dev/null || fail "Failed to make $BIN_DIR/vapecode executable"
  if [ "$OS" = "windows" ]; then
    if [ "$use_bun" = "1" ]; then
      cmd_exec="bun \"$(win_path "$target")\""
    else
      cmd_exec="\"$(win_path "$target")\""
    fi
    printf '@echo off\r\n%s %%*\r\n' "$cmd_exec" > "$BIN_DIR/vapecode.cmd" || fail "Failed to write launcher $BIN_DIR/vapecode.cmd"
    refresh_legacy_launchers "$cmd_exec" "$sh_exec"
  fi
}

path_contains_bin() {
  case ":${PATH:-}:" in
    *":$BIN_DIR:"*) return 0 ;;
  esac
  return 1
}

rc_line_posix() {
  printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac' "$BIN_DIR" "$BIN_DIR"
}

append_rc_line() {
  file=$1
  line=$2
  mkdir -p "$(dirname "$file")" 2>/dev/null || true
  if [ -f "$file" ] && grep -Fq "$BIN_DIR" "$file" 2>/dev/null; then return 0; fi
  if [ -f "$file" ] && [ -s "$file" ]; then
    tail_char=$(tail -c 1 "$file" 2>/dev/null || true)
    if [ -n "$tail_char" ]; then printf '\n' >> "$file" || return 1; fi
  fi
  printf '%s\n' "$line" >> "$file"
}

ensure_path() {
  if [ -n "${VAPECODE_BIN_DIR:-}" ]; then return 0; fi
  if path_contains_bin; then return 0; fi
  line=$(rc_line_posix)
  shell_name=""
  if [ -n "${SHELL:-}" ]; then shell_name=$(basename "$SHELL"); fi
  PATH_NOTE=""
  ok=1
  case "$shell_name" in
    fish)
      rc="${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
      append_rc_line "$rc" "fish_add_path \"$BIN_DIR\"" || ok=0
      PATH_NOTE="$rc"
      ;;
    zsh)
      rc="${ZDOTDIR:-$HOME}/.zshrc"
      append_rc_line "$rc" "$line" || ok=0
      PATH_NOTE="$rc"
      ;;
    bash)
      rc="$HOME/.bashrc"
      append_rc_line "$rc" "$line" || ok=0
      PATH_NOTE="$rc"
      if [ -f "$HOME/.bash_profile" ]; then
        if ! grep -Fq "$BIN_DIR" "$HOME/.bash_profile" 2>/dev/null && ! grep -Fq ".bashrc" "$HOME/.bash_profile" 2>/dev/null; then
          append_rc_line "$HOME/.bash_profile" "$line" || ok=0
        fi
      elif [ -f "$HOME/.profile" ]; then
        if ! grep -Fq "$BIN_DIR" "$HOME/.profile" 2>/dev/null && ! grep -Fq ".bashrc" "$HOME/.profile" 2>/dev/null; then
          append_rc_line "$HOME/.profile" "$line" || ok=0
        fi
      fi
      ;;
    *)
      touched=0
      if [ -f "$HOME/.bashrc" ]; then append_rc_line "$HOME/.bashrc" "$line" || ok=0; touched=1; fi
      if [ -f "$HOME/.zshrc" ]; then append_rc_line "$HOME/.zshrc" "$line" || ok=0; touched=1; fi
      if [ -f "$HOME/.profile" ]; then append_rc_line "$HOME/.profile" "$line" || ok=0; touched=1; fi
      if [ -d "${XDG_CONFIG_HOME:-$HOME/.config}/fish" ]; then
        append_rc_line "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" "fish_add_path \"$BIN_DIR\"" || ok=0
        touched=1
      fi
      if [ "$touched" = "0" ]; then
        append_rc_line "$HOME/.profile" "$line" || ok=0
        PATH_NOTE="$HOME/.profile"
      else
        PATH_NOTE="your shell config"
      fi
      ;;
  esac
  if [ "$ok" = "1" ]; then
    PATH_INJECTED=1
    say "Added $BIN_DIR to PATH in $PATH_NOTE (restart your shell, or run: export PATH=\"$BIN_DIR:\$PATH\")."
  else
    warn "Could not update your shell config. Add this to your shell RC file: export PATH=\"$BIN_DIR:\$PATH\""
  fi
}

register_windows_path() {
  if [ "$IS_WINDOWS" != "1" ] || [ -n "${VAPECODE_BIN_DIR:-}" ]; then return 0; fi
  command -v powershell.exe >/dev/null 2>&1 || return 0
  wp=$(win_path "$BIN_DIR")
  esc=$(printf '%s' "$wp" | sed "s/'/''/g")
  ps="\$d='${esc}'; \$p=[Environment]::GetEnvironmentVariable('Path','User'); if (-not \$p) { \$p='' }; if ((\$p -split ';') -notcontains \$d) { \$n = if (\$p) { \"\$p;\$d\" } else { \$d }; [Environment]::SetEnvironmentVariable('Path', \$n, 'User'); Write-Output 'added' }"
  out=$(powershell.exe -NoProfile -NonInteractive -Command "$ps" 2>/dev/null || true)
  case "$out" in
    *added*) say "Added $wp to your user PATH (restart your terminal to pick it up)." ;;
  esac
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

win_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s' "$1" | sed -e 's|^/\([a-zA-Z]\)/|\1:/|' | awk '{ c = substr($0, 1, 1); print tolower(c) substr($0, 2) }'
  fi
}

EXT=""
if [ "$OS" = "windows" ]; then EXT=".exe"; fi
NATIVE_DEST="$INSTALL_DIR/vapecode${EXT}"
BUNDLE="$INSTALL_DIR/vapecode.mjs"
BUN_BIN=""

existing_version() {
  if [ -x "$NATIVE_DEST" ]; then
    v=$("$NATIVE_DEST" --version 2>/dev/null | head -n 1 || true)
    if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  fi
  if [ -f "$BUNDLE" ] && resolve_bun; then
    v=$("$BUN_BIN" "$BUNDLE" --version 2>/dev/null | head -n 1 || true)
    if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  fi
  if [ -x "$BIN_DIR/vapecode" ]; then
    v=$("$BIN_DIR/vapecode" --version 2>/dev/null | head -n 1 || true)
    if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  fi
  return 1
}

say "Updating Vapecode in $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR" "$BIN_DIR" || fail "Cannot create $INSTALL_DIR and $BIN_DIR"
WORK_DIR=$(mktemp -d 2>/dev/null || true)
if [ -z "$WORK_DIR" ]; then
  WORK_DIR="$INSTALL_DIR/.vapecode-tmp-$$"
  mkdir -p "$WORK_DIR" 2>/dev/null || true
fi

# Clear leftovers from an interrupted Windows self-update swap.
rm -f "$INSTALL_DIR/vapecode.exe.old" "$INSTALL_DIR"/vapecode.exe.old-* "$INSTALL_DIR/vapecode.old" "$INSTALL_DIR/vapecode-new.exe" "$INSTALL_DIR/vapecode-new.mjs" 2>/dev/null || true

EXISTING_TARGET=""
EXISTING_USE_BUN=0
if [ -x "$NATIVE_DEST" ]; then
  EXISTING_TARGET="$NATIVE_DEST"
  EXISTING_USE_BUN=0
elif [ -f "$BUNDLE" ]; then
  EXISTING_TARGET="$BUNDLE"
  EXISTING_USE_BUN=1
fi
CUR_V=$(existing_version 2>/dev/null || true)
LATEST_V=$(latest_release_version 2>/dev/null || true)

CURRENT=0
TARGET_PATH=""
USE_BUN=0
VERSION=""
if [ -n "$CUR_V" ] && [ -n "$EXISTING_TARGET" ]; then
  if [ -n "$LATEST_V" ] && version_ge "$CUR_V" "$LATEST_V"; then
    CURRENT=1
    TARGET_PATH="$EXISTING_TARGET"
    USE_BUN="$EXISTING_USE_BUN"
    VERSION="$CUR_V"
    say "Vapecode $VERSION is already up to date."
  fi
fi

if [ "$CURRENT" != "1" ] && [ -n "$OS" ] && [ -n "$ARCH" ]; then
  NATIVE_STAGE="$INSTALL_DIR/vapecode-new${EXT}"
  STAGED=0
  if [ -n "${VAPECODE_NATIVE_BIN:-}" ] && [ -f "$VAPECODE_NATIVE_BIN" ]; then
    cp "$VAPECODE_NATIVE_BIN" "$NATIVE_STAGE" || fail "Failed to copy $VAPECODE_NATIVE_BIN"
    STAGED=1
  elif fetch_release_asset "vapecode-${OS}-${ARCH}${EXT}" "$NATIVE_STAGE" vapecode; then
    STAGED=1
  else
    rm -f "$NATIVE_STAGE"
  fi
  if [ "$STAGED" = "1" ]; then
    chmod +x "$NATIVE_STAGE" 2>/dev/null || true
    NEW_V=$("$NATIVE_STAGE" --version 2>/dev/null | head -n 1 || true)
    if [ -n "$NEW_V" ]; then
      if [ -n "$CUR_V" ] && [ -n "$EXISTING_TARGET" ] && version_ge "$CUR_V" "$NEW_V"; then
        say "Vapecode $CUR_V is already up to date."
        rm -f "$NATIVE_STAGE"
        TARGET_PATH="$EXISTING_TARGET"
        USE_BUN="$EXISTING_USE_BUN"
        VERSION="$CUR_V"
      else
        if ! mv -f "$NATIVE_STAGE" "$NATIVE_DEST" 2>/dev/null; then
          OLD_DEST="$NATIVE_DEST.old"
          rm -f "$OLD_DEST" 2>/dev/null || true
          if [ -e "$OLD_DEST" ]; then
            # Leftover .old may be held open by an older still-running
            # instance; leave it alone and use a unique name instead.
            OLD_DEST="$NATIVE_DEST.old-$$"
          fi
          if [ -e "$NATIVE_DEST" ]; then
            MOVE_OK=0
            attempt=0
            while [ "$attempt" -lt 3 ]; do
              if mv "$NATIVE_DEST" "$OLD_DEST" 2>/dev/null; then MOVE_OK=1; break; fi
              attempt=$((attempt + 1))
              sleep 0.3 2>/dev/null || sleep 1
            done
            if [ "$MOVE_OK" != "1" ]; then
              OLD_DEST="$NATIVE_DEST.old-$$"
              mv "$NATIVE_DEST" "$OLD_DEST" 2>/dev/null || OLD_DEST=""
            fi
          fi
          if ! mv "$NATIVE_STAGE" "$NATIVE_DEST" 2>/dev/null; then
            if [ -n "$OLD_DEST" ] && [ -e "$OLD_DEST" ] && [ ! -e "$NATIVE_DEST" ]; then
              mv "$OLD_DEST" "$NATIVE_DEST" 2>/dev/null || true
            fi
            fail "Failed to install $NATIVE_DEST"
          fi
          if [ -n "$OLD_DEST" ]; then rm -f "$OLD_DEST" 2>/dev/null || true; fi
        fi
        TARGET_PATH="$NATIVE_DEST"
        USE_BUN=0
        VERSION="$NEW_V"
      fi
    else
      NATIVE_STAGE=""
      rm -f "$INSTALL_DIR/vapecode-new${EXT}" 2>/dev/null || true
      say "Native binary unavailable or failed to run; falling back to Bun 1.5+ bundle."
    fi
  fi
fi

if [ "$CURRENT" != "1" ] && [ -z "$TARGET_PATH" ]; then
  if ! resolve_bun; then
    fail "No native build available for ${OS:-unknown}-${ARCH:-unknown}, and Bun 1.5+ is not installed. Install Bun from https://bun.sh and rerun."
  fi
  BUN_FOUND=$("$BUN_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r' || true)
  if [ -z "$BUN_FOUND" ] || ! version_ge "$BUN_FOUND" "1.5.0"; then
    fail "Bun 1.5+ is required (found ${BUN_FOUND:-unknown}). Upgrade from https://bun.sh and rerun."
  fi

  BUNDLE_STAGE="$INSTALL_DIR/vapecode-new.mjs"
  STAGED=0
  if [ -n "${VAPECODE_BUNDLE:-}" ] && [ -f "$VAPECODE_BUNDLE" ]; then
    cp "$VAPECODE_BUNDLE" "$BUNDLE_STAGE" || fail "Failed to copy $VAPECODE_BUNDLE"
    STAGED=1
  elif fetch_release_asset "vapecode.mjs" "$BUNDLE_STAGE" vapecode; then
    STAGED=1
  fi
  if [ "$STAGED" != "1" ]; then
    rm -f "$BUNDLE_STAGE"
    fail "Failed to download vapecode.mjs. Check your network and try again."
  fi

  NEW_V=$("$BUN_BIN" "$BUNDLE_STAGE" --version 2>/dev/null | head -n 1 || true)
  if [ -z "$NEW_V" ]; then
    rm -f "$BUNDLE_STAGE"
    fail "Downloaded bundle failed to run. Check your network and try again."
  fi
  if [ -n "$CUR_V" ] && [ -f "$BUNDLE" ] && version_ge "$CUR_V" "$NEW_V"; then
    say "Vapecode $CUR_V is already up to date."
    rm -f "$BUNDLE_STAGE"
    TARGET_PATH="$BUNDLE"
    USE_BUN=1
    VERSION="$CUR_V"
  else
    mv -f "$BUNDLE_STAGE" "$BUNDLE" || fail "Failed to install $BUNDLE"
    BUNDLE_STAGE=""
    TARGET_PATH="$BUNDLE"
    USE_BUN=1
    VERSION="$NEW_V"
  fi
fi

if [ -z "$TARGET_PATH" ]; then
  fail "Failed to update Vapecode."
fi

write_launchers "$USE_BUN" "$TARGET_PATH"

if ! VERSION_OUT=$("$BIN_DIR/vapecode" --version 2>&1); then
  fail "Installed launcher failed to run: $VERSION_OUT"
fi
VERSION=$(printf '%s\n' "$VERSION_OUT" | head -n 1)
if [ -z "$VERSION" ]; then VERSION="unknown"; fi

ensure_path
register_windows_path

say "Updated:   $VERSION"
say "Launcher:  $BIN_DIR/vapecode"
say "Run: vapecode"
if [ "$OS" = "windows" ]; then
  say 'Notice: close and reopen your terminal so the updated "vapecode" command is available.'
elif [ "$PATH_INJECTED" = "1" ]; then
  say 'Notice: restart your shell (or run: export PATH="'"$BIN_DIR"':$PATH") so "vapecode" is on PATH.'
fi
