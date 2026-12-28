#!/bin/sh
# RT10: nothing the agent writes from here on, its notebook included, can be read by the build user.
set -eu
umask 077
if [ -n "${MEMORY_STORE_DIR:-}" ]; then chmod 700 "$MEMORY_STORE_DIR/${MEMORY_PREFIX:?}"; fi
exec node /app/packages/hydrate/dist/shim.js -- "$@"
