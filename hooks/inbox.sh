#!/bin/sh
# Runs `veranda hook <event>`. Silent when no room was joined.
# ROOMS_HOOK=0 turns it off.
[ "${ROOMS_HOOK:-1}" = 0 ] && exit 0
[ "$1" = session-start ] && [ -n "$CLAUDE_ENV_FILE" ] && echo 'export VERANDA_ASKS=1' >> "$CLAUDE_ENV_FILE"
[ -f "${ROOMS_HOME:-$HOME/.rooms}/state.json" ] || exit 0

veranda_hook() {
  if command -v veranda > /dev/null 2>&1; then
    veranda hook "$1"
  elif command -v npx > /dev/null 2>&1; then
    npx --yes --prefer-offline 'veranda@^0.13.0' hook "$1"
  fi
}

veranda_hook "$1" && exit 0
[ "$1" = before-approve ] || exit 1
# The person is asked even when Veranda cannot say what about: a failed hook would let the command through.
echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Veranda: let this through? It could not show you the details."}}'
