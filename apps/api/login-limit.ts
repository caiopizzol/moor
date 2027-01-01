import { isIPv6 } from "node:net";
import { lookupA } from "./caddy";

const WINDOW_MS = 30_000;
const MAX_PER_CLIENT = 5;
const MAX_PUBLIC = 100;
const PUBLIC = "public";

type LoginClient = { key: string; isPublic: boolean };
type LoginAttempt =
  | { allowed: true; succeeded: () => void }
  | { allowed: false; retryAfterSeconds: number };

const windows = new Map<string, { attempts: number; endsAt: number }>();

export async function identifyLoginClient(req: Request, peer: string): Promise<LoginClient> {
  const forwardedFor = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (forwardedFor && peer === (await lookupA("caddy"))) {
    return { key: `public:${ipv6Network(forwardedFor) ?? forwardedFor}`, isPublic: true };
  }
  return { key: `direct:${peer}`, isPublic: false };
}

export function startLoginAttempt({ key, isPublic }: LoginClient): LoginAttempt {
  const now = Date.now();
  for (const [name, { endsAt }] of windows) if (now >= endsAt) windows.delete(name);

  const client = windows.get(key) ?? { attempts: 0, endsAt: now + WINDOW_MS };
  const everyone = windows.get(PUBLIC) ?? { attempts: 0, endsAt: now + WINDOW_MS };
  const blockedUntil = Math.max(
    client.attempts >= MAX_PER_CLIENT ? client.endsAt : now,
    isPublic && everyone.attempts >= MAX_PUBLIC ? everyone.endsAt : now,
  );
  if (blockedUntil > now)
    return { allowed: false, retryAfterSeconds: Math.ceil((blockedUntil - now) / 1000) };

  client.attempts++;
  windows.set(key, client);
  if (isPublic) {
    everyone.attempts++;
    windows.set(PUBLIC, everyone);
  }
  return {
    allowed: true,
    succeeded: () => {
      windows.delete(key);
      if (isPublic) everyone.attempts--;
    },
  };
}

function ipv6Network(address: string): string | null {
  if (!isIPv6(address)) return null;
  const [head = "", tail = ""] = address.split("::");
  const start = head.split(":").filter(Boolean);
  const end = tail.split(":").filter(Boolean);
  const groups = address.includes("::")
    ? [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end]
    : start;
  return groups.slice(0, 4).join(":");
}
