#!/bin/sh
# Runs the room tests against the Worker in local mode: `bun run test:worker`.
set -eu

port=${PORT:-8788}
log=$(mktemp)
bunx cf dev --port "$port" > "$log" 2>&1 &
dev=$!
trap 'kill "$dev" 2> /dev/null; wait "$dev" 2> /dev/null || true; rm -f "$log"' EXIT
tries=0
until curl -s -o /dev/null "http://127.0.0.1:$port/r"; do
	tries=$((tries + 1))
	if [ "$tries" -gt 60 ] || ! kill -0 "$dev" 2> /dev/null; then
		cat "$log" >&2
		exit 1
	fi
	sleep 1
done
ROOMS_ORIGIN="http://127.0.0.1:$port" bun test test/room.test.ts
