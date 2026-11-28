#!/bin/sh
# Runs QuickIMS as an unprivileged user. PUID/PGID choose which user owns the data folder
# (handy with a bind mount like ./data:/data).
# EXTRA_GIDS: numeric group IDs (comma-separated, e.g. "7" or "7,20") the app keeps as
# supplementary groups - for example the group of a USB printer passed in with `devices:`
# (/dev/usb/lp0). Without it all supplementary groups are dropped, so compose `group_add`
# would not reach the app.
# USB_PRINTER: a USB printer on this server, /dev/usb/lp0 ... /dev/usb/lp15 (BIXOLON SRP "USB on
# the QuickIMS server"). If Docker did not pass that device in, it is created here (Linux usblp:
# character device 180, minor N for lpN), owned by PGID, so QuickIMS starts while the printer is
# switched off or unplugged and reaches it once it is on. The container may only use it with
#   device_cgroup_rules: ["c 180:0 rmw"]      (180:N for /dev/usb/lpN)
# in docker-compose.yml. A problem with the printer never stops QuickIMS from starting.
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
EXTRA_GIDS="${EXTRA_GIDS:-}"
USB_PRINTER="${USB_PRINTER:-}"

usb_printer() {
  case "$USB_PRINTER" in
    /dev/usb/lp[0-9] | /dev/usb/lp1[0-5]) ;;
    *)
      echo "USB_PRINTER must be /dev/usb/lp0 ... /dev/usb/lp15, not '$USB_PRINTER' - starting without the USB printer" >&2
      return 0
      ;;
  esac
  if [ -e "$USB_PRINTER" ]; then
    return 0 # passed in with `devices:` (then EXTRA_GIDS needs the device's group)
  fi
  if mkdir -p "$(dirname "$USB_PRINTER")" && mknod -m 0660 "$USB_PRINTER" c 180 "${USB_PRINTER#/dev/usb/lp}" \
    && chgrp "$PGID" "$USB_PRINTER"; then
    echo "USB printer: $USB_PRINTER is ready; QuickIMS reaches the printer while it is switched on and plugged in"
  else
    rm -f "$USB_PRINTER" 2>/dev/null || true
    echo "USB printer: could not create $USB_PRINTER - starting without it (see docs/printing.md, USB on the QuickIMS server)" >&2
  fi
}

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u "$DATA_DIR")" != "$PUID" ]; then
    echo "Setting owner of $DATA_DIR to $PUID:$PGID"
    chown -R "$PUID:$PGID" "$DATA_DIR"
  fi
  if [ -n "$USB_PRINTER" ]; then
    usb_printer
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
