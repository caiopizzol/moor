#!/bin/sh
set -eu

echo "agent-smoke started"

while :; do
  echo "agent-smoke heartbeat"
  sleep "${INTERVAL_SECONDS:-30}"
done
