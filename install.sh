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
SUDO=""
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

# Print the lowercase SHA-256 for <filename> from SHA256SUMS, or fail if absent.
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
  # Load in this shell (not in the command-substitution subshell) so the cache persists.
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

# Run a long command (package install, git clone) while showing a spinner.
run_task() {
  task_label=$1
  shift
  log="$WORK_DIR/task.log"
  : > "$log" 2>/dev/null || true
  # Interactive sudo prompts on /dev/tty, where the spinner would erase them.
  # Authenticate visibly first; the cached timestamp then covers the task.
  if [ "$SUDO" = "sudo" ]; then
    case "${1:-}" in
      run_root|sudo)
        if ! sudo -v; then
          warn "$task_label failed"
          return 1
        fi
        ;;
    esac
  fi
  "$@" > "$log" 2>&1 &
  task_pid=$!
  tick=0
  announced=0
  while kill -0 "$task_pid" 2>/dev/null; do
    if [ -t 1 ]; then
      case $((tick % 4)) in
        0) sp='|' ;;
        1) sp='/' ;;
        2) sp='-' ;;
        *) sp='\' ;;
      esac
      printf '\r[%s] %s ...\033[K' "$sp" "$task_label"
    elif [ "$announced" = "0" ]; then
      printf '... %s ...\n' "$task_label"
      announced=1
    fi
    tick=$((tick + 1))
    sleep 0.2 2>/dev/null || sleep 1
  done
  rc=0
  wait "$task_pid" || rc=$?
  if [ -t 1 ]; then
    printf '\r\033[K'
  fi
  if [ "$rc" -eq 0 ]; then
    say "done: $task_label"
  else
    warn "$task_label failed"
    if [ -s "$log" ]; then
      tail -n 5 "$log" 2>/dev/null | while IFS= read -r line; do printf '  %s\n' "$line"; done
    fi
  fi
  return "$rc"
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

# Resolve the release tag via GitHub's redirect; only when using the default URL.
latest_release_version() {
  if [ -n "${VAPECODE_RELEASE_URL:-}" ] || [ "$FETCH_TOOL" != "curl" ]; then return 1; fi
  final=$(curl -fsSLI -o /dev/null -w '%{url_effective}' --max-time 15 "https://github.com/${REPO}/releases/latest" 2>/dev/null) || return 1
  tag=${final##*/}
  if [ -z "$tag" ]; then return 1; fi
  tag=$(version_number "$tag")
  if [ -z "$tag" ]; then return 1; fi
  printf '%s' "$tag"
}

# Privileged command helper: root, cached sudo, or interactive sudo.
detect_sudo() {
  if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    SUDO="root"
    return 0
  fi
  SUDO=""
  command -v sudo >/dev/null 2>&1 || return 1
  if sudo -n true >/dev/null 2>&1; then
    SUDO="sudo-n"
    return 0
  fi
  if [ -e /dev/tty ] || [ -t 0 ]; then
    SUDO="sudo"
    return 0
  fi
  return 1
}
run_root() {
  case "$SUDO" in
    root) "$@" ;;
    sudo-n) sudo -n "$@" ;;
    sudo) sudo "$@" ;;
    *) return 1 ;;
  esac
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

# Write POSIX (and on Windows, .cmd) launchers pointing at `target`.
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

# Inject BIN_DIR into the user's shell RC file so `vapecode` works in new shells.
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
      # Cover login shells too when their profile doesn't delegate to .bashrc.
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

# Git Bash / MSYS on Windows: also register the bin dir in the persistent user PATH.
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

# cmd.exe cannot open MSYS paths like /c/Users/...; convert for .cmd launchers.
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

say "Installing Vapecode into $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR" "$BIN_DIR" || fail "Cannot create $INSTALL_DIR and $BIN_DIR"
WORK_DIR=$(mktemp -d 2>/dev/null || true)
if [ -z "$WORK_DIR" ]; then
  WORK_DIR="$INSTALL_DIR/.vapecode-tmp-$$"
  mkdir -p "$WORK_DIR" 2>/dev/null || true
fi

# Clear leftovers from an interrupted Windows self-update swap.
rm -f "$INSTALL_DIR/vapecode.exe.old" "$INSTALL_DIR"/vapecode.exe.old-* "$INSTALL_DIR/vapecode.old" "$INSTALL_DIR/vapecode-new.exe" "$INSTALL_DIR/vapecode-new.mjs" 2>/dev/null || true

# Detect an existing install and whether the remote release is already current.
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

NATIVE_OK=0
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
        # A running binary (Windows) is locked, but it may be renamed.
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
        NATIVE_OK=1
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
  fail "Failed to install Vapecode."
fi

write_launchers "$USE_BUN" "$TARGET_PATH"

if ! VERSION_OUT=$("$BIN_DIR/vapecode" --version 2>&1); then
  fail "Installed launcher failed to run: $VERSION_OUT"
fi
VERSION=$(printf '%s\n' "$VERSION_OUT" | head -n 1)
if [ -z "$VERSION" ]; then VERSION="unknown"; fi

ensure_path
register_windows_path

# Cloudflare WARP is required; only an explicit override skips it.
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
  if command -v warp-cli >/dev/null 2>&1; then
    command -v warp-cli
    return 0
  fi
  return 1
}
warp_status_text() {
  cli=$1
  out=$("$cli" --accept-tos status 2>&1 || true)
  if [ -z "$out" ]; then out=$("$cli" status 2>&1 || true); fi
  printf '%s' "$out"
}
warp_connected() {
  cli=$1
  st=$(warp_status_text "$cli")
  st=$(printf '%s' "$st" | tr '[:upper:]' '[:lower:]')
  case "$st" in
    *connected*)
      case "$st" in
        *disconnected*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
  esac
  return 1
}
warp_run() {
  cli=$1; shift
  if "$cli" --accept-tos "$@" >/dev/null 2>&1; then return 0; fi
  if "$cli" "$@" >/dev/null 2>&1; then return 0; fi
  if [ -n "$SUDO" ]; then
    if run_root "$cli" --accept-tos "$@" >/dev/null 2>&1; then return 0; fi
    if run_root "$cli" "$@" >/dev/null 2>&1; then return 0; fi
  fi
  return 1
}
install_warp() {
  detect_sudo || return 1
  if command -v apt-get >/dev/null 2>&1; then
    run_task "Updating apt package lists" run_root apt-get update -qq || return 1
    run_task "Installing apt prerequisites" run_root apt-get install -y -qq curl gnupg ca-certificates lsb-release || return 1
    tmp="$WORK_DIR/warp-apt"
    mkdir -p "$tmp" || return 1
    download_with_progress https://pkg.cloudflareclient.com/pubkey.gpg "$tmp/key.gpg" "warp-key" || return 1
    if [ ! -s "$tmp/key.gpg" ]; then return 1; fi
    run_root gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg "$tmp/key.gpg" >/dev/null 2>&1 || return 1
    codename=$(sed -n 's/^VERSION_CODENAME=//p' /etc/os-release 2>/dev/null | head -n 1 | tr -d '"' | tr -d "'") || codename=""
    if [ -z "$codename" ] && command -v lsb_release >/dev/null 2>&1; then
      codename=$(lsb_release -cs 2>/dev/null || true)
    fi
    if [ -z "$codename" ]; then return 1; fi
    printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' "$codename" > "$tmp/cloudflare-client.list"
    run_root install -m 0644 "$tmp/cloudflare-client.list" /etc/apt/sources.list.d/cloudflare-client.list >/dev/null 2>&1 || return 1
    run_task "Updating apt package lists" run_root apt-get update -qq || return 1
    run_task "Installing Cloudflare WARP package" run_root apt-get install -y -qq cloudflare-warp || return 1
    return 0
  fi
  if command -v dnf >/dev/null 2>&1; then
    if run_task "Installing Cloudflare WARP package" run_root dnf -y install cloudflare-warp; then return 0; fi
    case "$ARCH" in
      x64) rpm_arch="x86_64" ;;
      arm64) rpm_arch="aarch64" ;;
      *) rpm_arch="" ;;
    esac
    if [ -z "$rpm_arch" ]; then return 1; fi
    mkdir -p "$WORK_DIR" 2>/dev/null || true
    api_file="$WORK_DIR/warp-rpm-release.json"
    download_with_progress https://api.github.com/repos/cloudflare-warp/cloudflare-warp-rpm/releases/latest "$api_file" "warp-rpm-info" || return 1
    api_json=$(cat "$api_file" 2>/dev/null || true)
    rpm_url=$(printf '%s' "$api_json" | grep -o "https://[^\"]*${rpm_arch}\.rpm" | head -n 1 || true)
    if [ -z "$rpm_url" ]; then return 1; fi
    tmp="$WORK_DIR/warp.rpm"
    download_with_progress "$rpm_url" "$tmp" "warp-rpm" || return 1
    if [ ! -s "$tmp" ]; then return 1; fi
    run_task "Installing Cloudflare WARP package" run_root dnf -y install "$tmp" || return 1
    return 0
  fi
  if command -v pacman >/dev/null 2>&1; then
    helper=""
    if command -v yay >/dev/null 2>&1; then helper=yay; elif command -v paru >/dev/null 2>&1; then helper=paru; fi
    if [ -n "$helper" ]; then
      run_task "Installing Cloudflare WARP package" "$helper" -S --noconfirm cloudflare-warp-bin || return 1
      return 0
    fi
    if command -v git >/dev/null 2>&1 && command -v makepkg >/dev/null 2>&1; then
      tmp="$WORK_DIR/cloudflare-warp-bin"
      if run_task "Downloading Cloudflare WARP AUR repository" git clone --depth 1 https://aur.archlinux.org/cloudflare-warp-bin.git "$tmp"; then
        if run_task "Building Cloudflare WARP package" sh -c 'cd "$1" && makepkg -si --noconfirm' sh "$tmp"; then return 0; fi
      fi
    fi
    return 1
  fi
  if command -v zypper >/dev/null 2>&1; then
    run_task "Installing Cloudflare WARP package" run_root zypper --non-interactive install cloudflare-warp || return 1
    return 0
  fi
  if command -v brew >/dev/null 2>&1; then
    run_task "Installing Cloudflare WARP package" brew install --cask cloudflare-warp || return 1
    return 0
  fi
  return 1
}
setup_warp() {
  skip_warp=$(printf '%s' "${VAPECODE_SKIP_WARP:-}" | tr '[:upper:]' '[:lower:]')
  case "$skip_warp" in
    1|true|yes) return 0 ;;
  esac
  say "Checking Cloudflare WARP ..."
  WARP_CLI_BIN=$(warp_cli_path 2>/dev/null || true)
  if [ -z "$WARP_CLI_BIN" ]; then
    say "Installing Cloudflare WARP ..."
    if install_warp; then
      WARP_CLI_BIN=$(warp_cli_path 2>/dev/null || true)
      if [ -n "$WARP_CLI_BIN" ]; then say "Cloudflare WARP installed."; fi
    fi
  fi
  if [ -z "$WARP_CLI_BIN" ]; then
    fail "Cloudflare WARP is required but could not be installed automatically. Install it from https://1.1.1.1/ and rerun (or set VAPECODE_SKIP_WARP=1 to skip)."
  fi

  detect_sudo || true
  if ! warp_run "$WARP_CLI_BIN" registration show; then
    if ! warp_run "$WARP_CLI_BIN" registration new; then
      if ! warp_run "$WARP_CLI_BIN" register; then
        fail "Failed to register Cloudflare WARP."
      fi
    fi
  fi
  if ! warp_run "$WARP_CLI_BIN" mode proxy; then
    warn "Could not confirm Cloudflare WARP proxy mode."
  fi
  if ! warp_run "$WARP_CLI_BIN" proxy port 40000; then
    warn "Could not confirm Cloudflare WARP proxy port 40000."
  fi
  if ! warp_connected "$WARP_CLI_BIN"; then
    warp_run "$WARP_CLI_BIN" connect || true
    waited=0
    while [ "$waited" -lt 20 ]; do
      if warp_connected "$WARP_CLI_BIN"; then break; fi
      sleep 1
      waited=$((waited + 1))
    done
  fi
  if ! warp_connected "$WARP_CLI_BIN"; then
    fail "Cloudflare WARP is installed but not connected. Check \"warp-cli status\" and rerun (or set VAPECODE_SKIP_WARP=1 to skip)."
  fi
  say "Cloudflare WARP connected (proxy port 40000)."
}
setup_warp

say "Installed: $VERSION"
say "Launcher:  $BIN_DIR/vapecode"
say "Run: vapecode"
if [ "$OS" = "windows" ]; then
  say 'Notice: close and reopen your terminal so the new "vapecode" command is available.'
elif [ "$PATH_INJECTED" = "1" ]; then
  say 'Notice: restart your shell (or run: export PATH="'"$BIN_DIR"':$PATH") so "vapecode" is on PATH.'
fi
