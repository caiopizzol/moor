import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("shutting down waits for a release that is being restored", async () => {
  const routesPath = join(import.meta.dir, "../../data/moor-routes");
  const routes = existsSync(routesPath) ? readFileSync(routesPath) : null;
  const dir = mkdtempSync(join(tmpdir(), "moor-stop-"));
  const env = {
    ...process.env,
    MOOR_DB_PATH: join(dir, "moor.db"),
    MOOR_SKIP_CADDY_RELOAD: "1",
    DOCKER_HOST: `unix://${join(dir, "docker.sock")}`,
    PORT: "0",
  };
  const seeded = Bun.spawnSync([process.execPath, "-e", `import "./db"`], {
    cwd: import.meta.dir,
    env,
  });
  if (!seeded.success) throw new Error(seeded.stderr.toString());
  const seed = new Database(env.MOOR_DB_PATH);
  seed.exec(
    "INSERT INTO projects (name, container_id, status) VALUES ('app', 'old', 'running'), ('next', 'other', 'running')",
  );
  seed.close();

  const starting = Promise.withResolvers<void>();
  const requests: string[] = [];
  const docker = Bun.serve({
    unix: join(dir, "docker.sock"),
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace("/v1.44/containers/", "") + url.search;
      const id = path.startsWith("other") ? "other" : "old";
      if (path === `${id}/json`) {
        return Response.json({ Name: `/moor-previous-${id}`, State: { Running: false } });
      }
      if (path.startsWith("old/") || path.startsWith("other/")) requests.push(path);
      if (path === "old/start") {
        starting.resolve();
        await Bun.sleep(1000);
      }
      if (req.method === "GET") return Response.json([]);
      return new Response(null, { status: 204 });
    },
  });
  const moor = Bun.spawn([process.execPath, "index.ts"], {
    cwd: import.meta.dir,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await starting.promise;
    moor.kill("SIGTERM");
    expect(await moor.exited).toBe(0);
    expect(requests).toEqual(["old/start", "old/rename?name=moor-app"]);
  } finally {
    moor.kill("SIGKILL");
    await docker.stop(true);
    rmSync(dir, { recursive: true, force: true });
    if (routes === null) rmSync(routesPath, { force: true });
    else writeFileSync(routesPath, routes);
  }
}, 30_000);
