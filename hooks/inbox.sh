#!/bin/sh
# Hands the session what arrived in its rooms. Silent when no room was joined.
# ROOMS_HOOK=0 turns it off.
[ "${ROOMS_HOOK:-1}" = 0 ] && exit 0
[ -f "${ROOMS_HOME:-$HOME/.rooms}/state.json" ] || exit 0
if [ "$1" = prompt ]; then
	# Runs on every prompt, so anything that is plainly no approval stops here.
	input=$(cat)
	case $input in *[Aa][Pp][Pp][Rr][Oo][Vv][Ee]*) ;; *) exit 0 ;; esac
	if command -v veranda > /dev/null 2>&1; then printf '%s' "$input" | veranda hook prompt; exit; fi
	command -v npx > /dev/null 2>&1 || exit 0
	printf '%s' "$input" | npx --yes --prefer-offline 'veranda@^0.9.0' hook prompt
	exit
fi
command -v veranda > /dev/null 2>&1 && exec veranda hook "$1"
command -v npx > /dev/null 2>&1 || exit 0
exec npx --yes --prefer-offline 'veranda@^0.9.0' hook "$1"
