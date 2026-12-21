# Moor cleanup direction

Moor exists to let an agent build and operate small applications on one Docker host without requiring a platform-sized setup.

The product loop is short:

1. Build from a GitHub repository or use a Docker image.
2. Configure secrets and runtime settings.
3. Start, inspect, and debug the container.
4. Run scheduled work with cron.
5. Read logs and adjust the application.

That loop is the product boundary. New features should earn their place by making one of those steps easier for an agent.

## What to keep

- A single-server Docker runtime
- GitHub builds and registry image pulls
- Environment variables and injected files for secrets
- Container lifecycle controls
- Logs, terminal access, and execution results
- Cron jobs
- MCP and CLI access to the same API
- A small web console for visibility and human intervention
- Drain, backup, cleanup, and self-update when they protect unattended operation

## What to avoid

- A second high-level API that duplicates project deploy behavior
- A platform abstraction that hides Docker concepts agents need to inspect
- Broad capability manifests, workflow engines, or speculative operation models
- UI parity for every administrative feature
- Features added only to match larger self-hosting platforms
- New persistence models before an actual workflow needs them

## Code organization

Clean up incrementally around the existing product instead of rewriting it.

- Keep the HTTP API as the source of truth.
- Keep CLI and MCP thin. They should call the API and format results for their audience.
- Move shared business logic out of route files when a real feature needs reuse.
- Split large modules such as `apps/api/docker.ts` when changing one responsibility becomes difficult, not as a mechanical exercise.
- Keep compatibility endpoints while migrating callers. Delete an endpoint only after the replacement is used and documented.
- Treat the existing project, env, volume, file, cron, run, and credential records as the current domain model. Add a new model only when the current one cannot express a demonstrated use case.

## Agent-first quality bar

Every agent-facing mutation should have:

- one clear purpose
- explicit input validation
- a machine-readable success result
- a machine-readable failure with a useful next action
- safe retry behavior or a clear statement that retrying is unsafe
- enough read-back information for the agent to verify what happened

This is a quality bar for each feature. It is not a reason to create a new abstraction layer for the entire product.

## Near-term priorities

1. Make the GitHub deploy path reliable for public and private repositories.
2. Make secrets easy to configure without putting values in shell arguments or logs.
3. Make cron creation, triggering, inspection, and cancellation straightforward through MCP and CLI.
4. Make logs, run history, and container status sufficient for an agent to diagnose common failures.
5. Remove dead code and stale documentation as features stabilize.

The smallest useful change is the next missing step in one of these workflows. Build that step, test it at the API boundary, expose it through MCP and CLI when agents need it, and stop there until a real use case requires more.
