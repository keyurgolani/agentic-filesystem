#!/bin/sh
# Install `afs-apply serve` as a systemd user service for one deployment folder (Linux).
#   scripts/install-applier-service.sh <deployment folder> [--name NAME] [--no-start]
# Writes ~/.config/systemd/user/<NAME>.service (default agentic-filesystem-applier), reloads the user
# manager and enables it. It needs no root. To keep it running while you are logged out (and start it
# at boot), lingering must be on for your user, which needs root once: sudo loginctl enable-linger "$USER"
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
[ $# -ge 1 ] || { echo "usage: $0 <deployment folder> [--name NAME] [--no-start]" >&2; exit 2; }
HOME_DIR="$(cd "$1" && pwd)"; shift
NAME=agentic-filesystem-applier; START=1
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --no-start) START=0; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
PY="$(command -v python3)"
[ -n "$PY" ] || { echo "python3 is required on the host" >&2; exit 1; }
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"
sed -e "s#@HOME@#$HOME_DIR#g" -e "s#@REPO@#$REPO#g" -e "s#@PYTHON@#$PY#g" \
  "$REPO/scripts/systemd/agentic-filesystem-applier.service.in" > "$UNIT_DIR/$NAME.service.tmp"
mv "$UNIT_DIR/$NAME.service.tmp" "$UNIT_DIR/$NAME.service"
systemctl --user daemon-reload
if [ "$START" = 1 ]; then
  systemctl --user enable --now "$NAME.service"
  systemctl --user --no-pager --lines=3 status "$NAME.service" || true
else
  systemctl --user enable "$NAME.service"
fi
if command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null)" != yes ]; then
  echo "note: lingering is off, so the service stops when you log out. To keep it running: sudo loginctl enable-linger $(id -un)"
fi
