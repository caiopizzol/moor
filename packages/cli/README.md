# @moor-sh/cli

Command-line interface for [moor](https://github.com/caiopizzol/moor), a self-hosted Docker control panel for a single server. It needs [Bun](https://bun.sh) on the machine running it.

## Install

Run it without installing as `bunx @moor-sh/cli status`, or put `moor` on your PATH:

```bash
bun add -g @moor-sh/cli
moor status
```

Don't use `bunx moor`: the `moor` package on npm is unrelated.

## Log in

The admin is private by default. On the server itself, log in at `http://127.0.0.1:3000`. From another machine, open an SSH tunnel first:

```bash
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8080:127.0.0.1:3000 your-server
```

In another terminal, log in with your admin password:

```bash
moor login http://127.0.0.1:8080
moor status
```

Moor saves a 30-day session in `~/.config/moor/config.json`, or under `$XDG_CONFIG_HOME` if you set it, readable only by your user. It gives full admin access to the server, so keep it out of synced folders. Each machine holds one login; run `moor logout` before switching servers.

To log in without a prompt, pipe the password to `moor login <url> --password-stdin`. For automation, set `MOOR_URL` and `MOOR_API_KEY` together. They override the saved login. An API key gives the same admin access; see the [self-hosting guide](https://github.com/caiopizzol/moor/blob/main/docs/self-hosting.md#api-keys).

## Commands

`moor --help` lists every command, and `moor <command> --help` explains one. For example:

```bash
moor project deploy api --github-url https://github.com/example/api
moor logs api -n 100
moor exec api -- 'printf "%s\n" "$PORT"'
moor project delete api --confirm api
```

To connect an AI agent over MCP, run `moor mcp config --client claude-code` or `--client codex`.

## Input files

Commands that take secrets or structured input read JSON from a file, or from stdin with `-`. Keep secrets out of command arguments.

| Option                                            | JSON                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `project deploy --env-file`, `env set --env-file` | `{"DATABASE_URL":"..."}`                                                                             |
| `project deploy --files`                          | `[{"path":"/etc/app/token","env_ref":"TOKEN","mode":"0600"}]`. Use `content` for inline text instead |
| `credential source create --file`                 | `{"hostname":"github.com","label":"work","username":"x-access-token","secret":"..."}`                |
| `credential registry create --file`               | `{"hostname":"ghcr.io","username":"...","secret":"..."}`                                             |
| `cron create --file`                              | `{"name":"daily","schedule":"0 3 * * *","command":"node job.js"}`                                    |
| `job start --file`                                | `{"command":"node task.js","timeout_ms":3600000}`                                                    |

## Private-source credentials

A deploy from a private repository needs the ID of a saved credential:

```bash
moor credential source create --file credential.json
moor credential source check --github-url https://github.com/acme/app --source-credential-id 8
moor project deploy app --github-url https://github.com/acme/app --source-credential-id 8
```

`create` and `credential source list` print the ID, and `check` confirms it can read the repository. After you rotate a rejected token with `credential source update`, run `check` again to make it usable. Registry credentials need no ID: Moor picks the one that matches the image's registry.

## Scripts and agents

- Add `--json` where a command's help lists it. Most commands print one JSON document. `project deploy` and `rebuild` print one `{"event","data"}` object per line.
- `moor exec` exits with the command's own exit code, or 1 if the request itself fails. For other commands, exit 0 means the request worked, not that the app is healthy or the job succeeded.
- `job start`, `cron run` and `server update apply` return an ID without waiting. Check the result with `job status`, `run get` and `server update audit`.
- Deletes never prompt. `project delete` and `credential <kind> delete` need `--confirm` with the exact name, label or hostname. `volume remove` always keeps volume data; `project delete` keeps it unless you pass `--purge-volumes`.
- If a request that changes something fails or loses its connection, check the current state before you retry. The change may have gone through.

## Links

- [moor](https://github.com/caiopizzol/moor) - install the server
- [Self-hosting guide](https://github.com/caiopizzol/moor/blob/main/docs/self-hosting.md) - password reset, API keys, admin domain, backups
- [`@moor-sh/mcp`](https://www.npmjs.com/package/@moor-sh/mcp) - MCP server for AI agents

## License

MIT.
