#!/bin/sh
# Runs QuickIMS as an unprivileged user. PUID/PGID choose which user owns the data folder
# (handy with a bind mount like ./data:/data).
# EXTRA_GIDS: numeric group IDs (comma-separated, e.g. "7" or "7,20") the app keeps as
# supplementary groups - for example the group of a USB printer passed in with `devices:`
# (/dev/usb/lp0). Without it all supplementary groups are dropped, so compose `group_add`
# would not reach the app.
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
EXTRA_GIDS="${EXTRA_GIDS:-}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u "$DATA_DIR")" != "$PUID" ]; then
    echo "Setting owner of $DATA_DIR to $PUID:$PGID"
    chown -R "$PUID:$PGID" "$DATA_DIR"
  fi
  if [ -n "$EXTRA_GIDS" ]; then
    case "$EXTRA_GIDS" in
      *[!0-9,]* | ,* | *, | *,,*)
        echo "EXTRA_GIDS must be numeric group IDs separated by commas (for example 7 or 7,20), not '$EXTRA_GIDS'" >&2
        exit 1
        ;;
    esac
    exec setpriv --reuid="$PUID" --regid="$PGID" --groups="$EXTRA_GIDS" -- "$@"
  fi
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$@"
fi
exec "$@"
