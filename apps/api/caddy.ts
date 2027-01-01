import { writeLog, writeWarn } from "./log";
import { promises as dns } from "node:dns";
import { resolve } from "node:path";
import db from "./db";
import { execInContainer, findCaddyContainerId } from "./docker";

type DomainProject = {
  id: number;
  name: string;
  domain: string;
  domain_port: number | null;
};

type DomainRoute = { name: string; domain: string; port: number };

const DATA_DIR = resolve(import.meta.dir, "..", "..", "data");

const DEFAULT_CADDYFILE = `\
:80 {
\trespond 421
}

# Domain routes managed by Moor - do not edit manually
import /app/data/moor-routes
`;

function toRoutes(projects: DomainProject[]): DomainRoute[] {
  return projects.flatMap((p) =>
    p.domain_port === null ? [] : [{ name: p.name, domain: p.domain, port: p.domain_port }],
  );
}

function generateRoutes(routes: DomainRoute[]): string {
  if (routes.length === 0) return "# No domain routes configured\n";

  return routes
    .map((r) => `${r.domain} {\n\treverse_proxy moor-${r.name}:${r.port}\n}`)
    .join("\n\n")
    .concat("\n");
}

export async function syncCaddyRoutes(): Promise<void> {
  await writeCaddyRoutes(DATA_DIR);
  await reloadCaddy();
}

export async function writeCaddyRoutes(dir: string): Promise<void> {
  const routesPath = resolve(dir, "moor-routes");
  const projects = db
    .query<DomainProject, import("bun:sqlite").SQLQueryBindings[]>(
      `SELECT id, name, domain,
              COALESCE(domain_port, (SELECT container_port FROM port_mappings WHERE project_id = projects.id ORDER BY container_port LIMIT 1)) AS domain_port
       FROM projects
       WHERE domain IS NOT NULL AND domain != ''`,
    )
    .all();

  const routes = toRoutes(projects);
  await Bun.write(routesPath, generateRoutes(routes));
  writeLog(`[caddy] wrote ${routes.length} route(s) to ${routesPath}`);
}

async function reloadCaddy(): Promise<void> {
  if (process.env.MOOR_SKIP_CADDY_RELOAD === "1") {
    writeWarn("[caddy] reload skipped: MOOR_SKIP_CADDY_RELOAD=1");
    return;
  }

  const caddyContainerId = await findCaddyContainerId();
  const { exitCode, stdout, stderr } = await execInContainer(
    caddyContainerId,
    "caddy reload --config /app/data/Caddyfile --adapter caddyfile",
  );

  if (exitCode !== 0) {
    const detail = stderr.trim() || stdout.trim() || "no output";
    throw new Error(`caddy reload exited ${exitCode}: ${detail}`);
  }
  writeLog("[caddy] reloaded successfully");
}

export async function ensureRoutesFile(dir = DATA_DIR): Promise<void> {
  const routesPath = resolve(dir, "moor-routes");
  const configPath = resolve(dir, "Caddyfile");
  const routesFile = Bun.file(routesPath);
  if (!(await routesFile.exists())) {
    await Bun.write(routesPath, "# No domain routes configured\n");
    writeLog("[caddy] created empty moor-routes file");
  }

  const caddyFile = Bun.file(configPath);
  if (!(await caddyFile.exists())) {
    await Bun.write(configPath, DEFAULT_CADDYFILE);
    writeLog("[caddy] created default Caddyfile");
  }
}

const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const DNS_TIMEOUT_MS = 3000;
const SERVER_IP_TIMEOUT_MS = 3000;

export async function lookupA(
  domain: string,
  resolve4: (host: string) => Promise<string[]> = (host) => dns.resolve4(host),
): Promise<string | null> {
  try {
    const addrs = await withTimeout(resolve4(domain), DNS_TIMEOUT_MS);
    const first = addrs?.find((a) => IPV4.test(a));
    return first ?? null;
  } catch {
    return null;
  }
}

type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export async function getServerIp(fetchFn: FetchFn = fetch): Promise<string | null> {
  try {
    const res = await fetchFn("https://api.ipify.org", {
      signal: AbortSignal.timeout(SERVER_IP_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    return IPV4.test(text) ? text : null;
  } catch {
    return null;
  }
}

export async function checkDns(
  domain: string,
): Promise<{ resolves: boolean; ip: string | null; serverIp: string | null }> {
  const [ip, serverIp] = await Promise.all([lookupA(domain), getServerIp()]);
  return { resolves: ip !== null, ip, serverIp };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)),
  ]);
}
