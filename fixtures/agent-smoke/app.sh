#!/bin/sh
set -eu

echo "agent-smoke started"

interval_seconds=${INTERVAL_SECONDS:-30}
case "$interval_seconds" in
  *[!0-9]*|0*|'') interval_seconds=30 ;;
esac

while :; do
  echo "agent-smoke heartbeat"
  sleep "$interval_seconds"
done
