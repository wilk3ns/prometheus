#!/bin/sh
# clamav-updater (T8 P6-4): refreshes the signature volume once a day with `freshclam`. It runs on its own network (`clamav_out`), which no other service joins; clamd mounts the volume read-only and
# notices the new database by itself (SelfCheck). Offline it keeps trying once a day and the old signatures stay: `selfhost:status` shows their age and the core pages when they grow old.
set -eu
mirror="${CLAMAV_DATABASE_MIRROR:-database.clamav.net}"
case "$mirror" in
  *[!A-Za-z0-9._-]* | '')
    echo "clamav-updater: CLAMAV_DATABASE_MIRROR must be a host name" >&2
    exit 2
    ;;
esac
printf '%s\n' \
  'DatabaseDirectory /var/lib/clamav' \
  "DatabaseMirror $mirror" \
  'ScriptedUpdates yes' \
  'Checks 1' \
  'Foreground yes' > /tmp/freshclam.conf
exec freshclam --daemon --foreground --stdout --config-file=/tmp/freshclam.conf
