#!/bin/sh
# Runs Offbeat as PUID:PGID so files in the config volume match the host user.
# Only the config volume ever changes owner. The music and downloads folders
# belong to the user and to other apps, so their ownership is never touched.
set -e

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$CONFIG_DIR"
  # Only fix ownership when it is wrong, so large image caches do not slow boot.
  if [ "$(stat -c %u:%g "$CONFIG_DIR")" != "$PUID:$PGID" ]; then
    echo "Setting ownership of $CONFIG_DIR to $PUID:$PGID"
    # -h: a link in here (to a music folder, say) changes owner itself, not what it points to.
    chown -hR "$PUID:$PGID" "$CONFIG_DIR"
  fi
  exec su-exec "$PUID:$PGID" "$@"
fi

# Already started as a non-root user (for example `docker run --user`).
exec "$@"
