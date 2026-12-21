# Agent smoke fixture

Small Docker workload for local agent workflow checks. It has no external service dependencies.

```sh
docker build -t moor-agent-smoke ./fixtures/agent-smoke
docker run -d --name moor-agent-smoke \
  -e SMOKE_SECRET=example \
  -e INTERVAL_SECONDS=5 \
  moor-agent-smoke
docker logs --tail 20 moor-agent-smoke
docker exec moor-agent-smoke sh -lc 'printf "%s\\n" "$SMOKE_SECRET"'
docker rm -f moor-agent-smoke
```

Use it to verify the basic loop. Build, start, inject an environment value, inspect logs, execute a command, and remove the container. A Moor cron job can use `echo "$SMOKE_SECRET"` as its command when testing secret-backed scheduled work.
