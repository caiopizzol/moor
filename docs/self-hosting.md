# Self-hosting moor

Install Moor with the [README](../README.md) first. Run the commands below in the install directory on the server, with `sudo` if your user can't reach Docker. `moor` commands run wherever you use the [CLI](../packages/cli/README.md).

Moor mounts the Docker socket, so the admin password and `MOOR_API_KEY` each give full control of the host. Treat both like an SSH key. Project containers don't get the socket.

## Changing the Compose setup

Put changes in a `docker-compose.override.yml` next to `docker-compose.yml`. Rerunning the installer replaces the main file, and self-update refuses override files kept outside this directory.

Compose passes Moor only the variables listed under `environment`. Setting any other variable in `.env` does nothing until you list it there.

## Reset the admin password

1. In `.env`, replace the `MOOR_INITIAL_PASSWORD` line, if it's there, with `MOOR_RESET_PASSWORD='<new password>'`. Keep the single quotes, or Compose changes passwords that contain `$` or `#`. Moor refuses to start with both variables.
2. Pass it through in `docker-compose.override.yml`:

   ```yaml
   services:
     moor:
       environment:
         - MOOR_RESET_PASSWORD
   ```

3. Run `docker compose up -d` and log in.
4. Remove both changes and run `docker compose up -d` again. Otherwise every restart resets the password and signs everyone out.

## Admin on a custom domain

The admin listens only on `127.0.0.1:3000`. To serve it publicly over HTTPS, point the domain's DNS at the server and add it to Caddy:

```bash
docker compose exec -T moor sh -c 'cat > /app/data/Caddyfile' <<'EOF'
:80 {
  respond 421
}

moor.example.com {
  header {
    X-Content-Type-Options "nosniff"
    X-Frame-Options "DENY"
    Referrer-Policy "strict-origin-when-cross-origin"
  }
  reverse_proxy moor:3000
}

# Domain routes managed by Moor - do not edit manually
import /app/data/moor-routes
EOF

docker compose exec caddy caddy reload --config /app/data/Caddyfile --adapter caddyfile
```

Never expose port 3000 itself: Moor serves plain HTTP and expects a proxy to add TLS. If failed logins from other people block the public login, log in through the SSH tunnel, which has its own limit.

## API keys

Agents and automation use `MOOR_API_KEY`. The installer creates one with `--with-api-key`. To add or rotate it later:

```bash
chmod 600 .env
sed -i '/^MOOR_API_KEY=/d' .env
echo "MOOR_API_KEY=$(head -c 80 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40)" >> .env
docker compose up -d
```

The old key stops working when the container restarts. To turn API keys off, delete the line and run `docker compose up -d`. Browser and CLI logins are separate: they last 3 and 30 days, or until you reset the admin password.

To check a key:

```bash
KEY=$(grep '^MOOR_API_KEY=' .env | cut -d= -f2-)
curl -i -H "Authorization: Bearer $KEY" http://127.0.0.1:3000/api/projects
```

## Restarts, domains and ports

Moor and your apps start again when the server reboots, unless you stopped them or changed an app's restart policy from the default `unless-stopped`. Only Caddy, on ports 80 and 443, is public. Moor also maps the TCP ports an app's image exposes to ports on `127.0.0.1`, for use on the server itself; `moor status` lists them.

Point a domain's DNS at the server before you set it on a project. Caddy can't get a certificate until it resolves.

## Private repositories and images

Add tokens with [`moor credential`](../packages/cli/README.md#private-source-credentials):

- **GitHub repositories:** a fine-grained token with `Contents: read` and the username `x-access-token`. SSH keys, submodules and Git LFS aren't supported.
- **Registry images:** one credential per registry. For GHCR, use a classic token with `read:packages`. Private base images inside a Dockerfile aren't supported.

There is no auto-attach for repositories: without a credential ID, a build is an anonymous clone. `moor credential source list` shows the ID of each saved token. Run `moor credential source check --github-url <url> --source-credential-id <id>` first, then add `--source-credential-id <id>` to `moor project deploy`. After you replace a rejected token, run the check again; until it passes, deploys keep failing.

Tokens and environment variables are stored unencrypted in Moor's database, and so in its backups. The API never returns tokens.

## Updates and backups

`moor server update apply` backs up the database, updates Moor and returns to the previous image if the new version isn't healthy. It doesn't restore the database. To update by hand, take a backup first:

```bash
moor server backup
docker compose pull moor && docker compose up -d --no-deps --wait moor
```

Moor keeps seven verified database backups in `/app/data` on `moor-data`. Back up project volumes and your custom `Caddyfile` separately. To restore, stop both services and substitute a listed filename below. The restore command checks the snapshot, replaces the database and rebuilds managed routes. Run the commands one at a time and stop on any error. Check the printed domains and upstreams before restarting, then visit each domain to verify the destination.

```bash
docker compose stop caddy moor
docker compose run --rm --no-deps moor bun apps/api/restore.ts
docker compose run --rm --no-deps moor bun apps/api/restore.ts moor.db.backup-1700000000000
docker compose run --rm --no-deps caddy caddy validate --config /app/data/Caddyfile --adapter caddyfile
docker compose up -d --wait
```

## Optional settings

Set these in `.env`, then run `docker compose up -d`:

| Variable                               | Effect                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOOR_DB_BACKUP_INTERVAL_HOURS`        | Back up the database on a schedule. Off by default.                                                                                                                                |
| `MOOR_CLEANUP_DANGLING_INTERVAL_HOURS` | Delete dangling images on a schedule. Off by default.                                                                                                                              |
| `MOOR_HISTORY_RETENTION_DAYS`          | Days to keep samples, events, finished runs and async execs. Default 30, also used for values below 1. The last deploy per project stays. Set in the override under `environment`. |
| `MOOR_MONITORED_DISKS`                 | Show other host disks in Moor's stats. Each one also needs the read-only mount shown below.                                                                                        |

Moor runs in a container, so it can't see a separate data disk until you mount it:

```yaml
services:
  moor:
    volumes:
      - /mnt/data:/host/mnt/data:ro
```

Then set `MOOR_MONITORED_DISKS=/host/mnt/data|Project data`. Separate several disks with commas.

## Persistent tunnel

On your laptop, `autossh` keeps the tunnel to a private admin open when the network drops:

```bash
autossh -M 0 -fNL 127.0.0.1:8080:127.0.0.1:3000 \
  -o ServerAliveInterval=60 -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes your-server
```

To survive reboots too, run `ssh -N` with the same `-L` and `-o` options, but not `-M` or `-f`, from a launchd agent with `KeepAlive` on macOS, or a systemd user unit with `Restart=always` on Linux.
