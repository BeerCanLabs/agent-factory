#!/bin/sh
# Stands in for as-builder where no second user exists: the same commands, run as the test's own user.
case "$1" in
  --hold) echo held; exec cat >/dev/null ;;
  --stop) exit 0 ;;
  *) exec "$@" ;;
esac
