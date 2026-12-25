#!/bin/sh
# Hands the session what arrived in its rooms. Silent when no room was joined.
# ROOMS_HOOK=0 turns it off.
[ "${ROOMS_HOOK:-1}" = 0 ] && exit 0
[ -f "${ROOMS_HOME:-$HOME/.rooms}/state.json" ] || exit 0
command -v veranda > /dev/null 2>&1 && exec veranda hook "$1"
command -v npx > /dev/null 2>&1 || exit 0
exec npx --yes --prefer-offline 'veranda@^0.10.0' hook "$1"
