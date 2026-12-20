#!/bin/sh
# Put the CLI on your PATH for one deployment folder: ~/.local/bin/{afs,agentic-fs,afs-listen,afs-apply}
# are small wrappers that set AFS_HOME and run the repo's tools.
#   scripts/install-cli.sh <deployment folder> [--bin DIR]
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
[ $# -ge 1 ] || { echo "usage: $0 <deployment folder> [--bin DIR]" >&2; exit 2; }
HOME_DIR="$(cd "$1" && pwd)"; shift
BIN="$HOME/.local/bin"
[ "${1:-}" = "--bin" ] && BIN="$2"
mkdir -p "$BIN"
w() { # name, interpreter, script
  printf '#!/bin/sh\nexport AFS_HOME="${AFS_HOME:-%s}"\nexec %s %s "$@"\n' "$HOME_DIR" "$2" "$3" > "$BIN/$1"
  chmod 755 "$BIN/$1"
  echo "installed $BIN/$1"
}
w afs node "$REPO/cli/bin/afs"
w agentic-fs node "$REPO/cli/bin/afs"
w afs-listen node "$REPO/cli/bin/afs-listen"
w afs-apply python3 "$REPO/applier/bin/afs-apply"
