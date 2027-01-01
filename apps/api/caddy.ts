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

export type ApplyRoutes = (savedProjectId?: number) => Promise<void>;

type DomainRoute = { name: string; domain: string; port: number };

const DATA_DIR = resolve(import.meta.dir, "..", "..", "data");
const CADDY_ROUTES_PATH = resolve(DATA_DIR, "moor-routes");
const UNKNOWN_PORT = 80;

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

export class CaddyRejectedRoutesError extends Error {}

let lastChange: Promise<unknown> = Promise.resolve();

export function changeCaddyRoutes<T>(change: (applyRoutes: ApplyRoutes) => Promise<T>): Promise<T> {
  const result = lastChange.then(() => change(applyRoutes));
  lastChange = result.catch(() => {});
  return result;
}

export function syncCaddyRoutes(): Promise<void> {
  return changeCaddyRoutes((applyRoutes) => applyRoutes());
}

function domainProjects(): DomainProject[] {
  return db
    .query<DomainProject, import("bun:sqlite").SQLQueryBindings[]>(
      `SELECT id, name, domain,
              COALESCE(domain_port, (SELECT container_port FROM port_mappings WHERE project_id = projects.id ORDER BY container_port LIMIT 1)) AS domain_port
       FROM projects
       WHERE domain IS NOT NULL AND domain != ''`,
    )
    .all();
}

export async function writeCaddyRoutes(dir: string): Promise<void> {
  await Bun.write(resolve(dir, "moor-routes"), generateRoutes(toRoutes(domainProjects())));
}

async function applyRoutes(savedProjectId?: number): Promise<void> {
  const projects = domainProjects();
  const routes = toRoutes(projects);

  const checkedRoutes = toRoutes(
    projects.map((p) =>
      p.id === savedProjectId ? { ...p, domain_port: p.domain_port ?? UNKNOWN_PORT } : p,
    ),
  );
  const previousFile = Bun.file(CADDY_ROUTES_PATH);
  const previousRoutes = (await previousFile.exists())
    ? await previousFile.text()
    : generateRoutes([]);
  await Bun.write(CADDY_ROUTES_PATH, generateRoutes(checkedRoutes));

  let rejection: string | null = null;
  try {
    rejection = await runCaddy("validate");
  } finally {
    if (!rejection) await Bun.write(CADDY_ROUTES_PATH, generateRoutes(routes));
  }
  if (rejection) {
    await Bun.write(CADDY_ROUTES_PATH, previousRoutes).catch((error: unknown) => {
      rejection += `\nThe previous routes file could not be restored: ${String(error)}`;
    });
    throw new CaddyRejectedRoutesError(rejection);
  }
  writeLog(`[caddy] wrote ${routes.length} route(s) to ${CADDY_ROUTES_PATH}`);

  const failure = await runCaddy("reload");
  if (failure) throw new Error(failure);
}

async function runCaddy(command: "validate" | "reload"): Promise<string | null> {
  if (process.env.MOOR_SKIP_CADDY_RELOAD === "1") {
    writeWarn(`[caddy] ${command} skipped: MOOR_SKIP_CADDY_RELOAD=1`);
    return null;
  }

  const caddyContainerId = await findCaddyContainerId();
  const { exitCode, stdout, stderr } = await execInContainer(
    caddyContainerId,
    `caddy ${command} --config /app/data/Caddyfile --adapter caddyfile`,
  );
  return exitCode === 0
    ? null
    : `caddy ${command} exited ${exitCode}: ${stderr.trim() || stdout.trim() || "no output"}`;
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
