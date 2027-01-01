process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

const { default: db } = await import("./db");
const caddy = await import("./caddy");
const { handleRequest } = await import("./request-handler");

const PASSWORD = "login-limit-password";
const CADDY = "172.18.0.3";
const TUNNEL = "172.18.0.1";
const OWNER = "198.51.100.7";
const ATTACKER = "203.0.113.9";

let now = Date.now();
let restore: () => void = () => {};

beforeEach(async () => {
  now += 31_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const lookup = spyOn(caddy, "lookupA").mockImplementation(async (host) =>
    host === "caddy" ? CADDY : null,
  );
  restore = () => {
    clock.mockRestore();
    lookup.mockRestore();
  };
  const hash = await Bun.password.hash(PASSWORD, { algorithm: "argon2id", memoryCost: 8 });
  db.query("INSERT INTO auth (id, password_hash) VALUES (1, ?)").run(hash);
});

afterEach(() => {
  restore();
  db.query("DELETE FROM sessions").run();
  db.query("DELETE FROM auth").run();
});

async function login(...attempt: Parameters<typeof sendLogin>): Promise<number> {
  return (await sendLogin(...attempt)).status;
}

async function sendLogin(peer: string, password: string, forwardedFor?: string): Promise<Response> {
  const response = await handleRequest(
    new Request("http://moor.example.com/api/auth/login", {
      method: "POST",
      headers: forwardedFor ? { "X-Forwarded-For": forwardedFor } : {},
      body: JSON.stringify({ password }),
    }),
    { upgrade: () => false, requestIP: () => ({ address: peer }) },
  );
  if (!response) throw new Error("Expected a response");
  return response;
}

async function countChecked(attempts: Promise<number>[]): Promise<number> {
  return (await Promise.all(attempts)).filter((status) => status === 401).length;
}

const times = <T>(count: number, run: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => run(index));

test("parallel guesses from one client stop at the limit", async () => {
  expect(await countChecked(times(40, () => login(CADDY, "wrong", ATTACKER)))).toBe(5);
  expect(await login(CADDY, PASSWORD, ATTACKER)).toBe(429);
  now += 31_000;
  expect(await login(CADDY, PASSWORD, ATTACKER)).toBe(200);
});

test("one client's failures do not block the owner, on the public domain or the tunnel", async () => {
  await Promise.all(times(40, () => login(CADDY, "wrong", ATTACKER)));
  expect(await login(CADDY, PASSWORD, OWNER)).toBe(200);
  expect(await login(TUNNEL, PASSWORD)).toBe(200);
});

test("guesses from many addresses are capped, and the tunnel still works", async () => {
  const guesses = times(150, (index) => login(CADDY, "wrong", `203.0.113.${index}`));
  expect(await countChecked(guesses)).toBe(100);
  expect(await login(CADDY, PASSWORD, OWNER)).toBe(429);
  expect(await login(TUNNEL, PASSWORD)).toBe(200);
  now += 31_000;
  expect(await login(CADDY, PASSWORD, OWNER)).toBe(200);
});

test("Retry-After waits for every limit that is full", async () => {
  await login(CADDY, "wrong", ATTACKER);
  now += 10_000;
  await Promise.all(times(5, () => login(CADDY, "wrong", OWNER)));
  now += 21_000;
  await Promise.all(times(100, (index) => login(CADDY, "wrong", `203.0.113.${index}`)));

  const refused = await sendLogin(CADDY, PASSWORD, OWNER);

  expect(refused.status).toBe(429);
  expect(refused.headers.get("Retry-After")).toBe("30");
});

test("only Caddy's own X-Forwarded-For entry names the client", async () => {
  const direct = times(20, (index) => login("172.18.0.9", "wrong", `203.0.113.${index}`));
  expect(await countChecked(direct)).toBe(5);
  const viaCaddy = times(20, (index) => login(CADDY, "wrong", `198.51.100.${index}, ${ATTACKER}`));
  expect(await countChecked(viaCaddy)).toBe(5);
});

test("addresses in one IPv6 network count as one client", async () => {
  const guesses = [
    ...times(10, (index) => login(CADDY, "wrong", `2001:db8:1:2:${index + 1}::1`)),
    ...times(10, (index) => login(CADDY, "wrong", `2001:db8:1:2::${index + 1}`)),
  ];
  expect(await countChecked(guesses)).toBe(5);
  expect(await login(CADDY, PASSWORD, "2001:db8:1:3::1")).toBe(200);
});

test("a successful login clears the client's failures", async () => {
  expect(await countChecked(times(4, () => login(CADDY, "wrong", OWNER)))).toBe(4);
  expect(await login(CADDY, PASSWORD, OWNER)).toBe(200);
  expect(await countChecked(times(6, () => login(CADDY, "wrong", OWNER)))).toBe(5);
});

test("successful logins do not use up the limit", async () => {
  for (const status of await Promise.all(times(5, () => login(TUNNEL, PASSWORD))))
    expect(status).toBe(200);
  for (let index = 0; index < 110; index++) expect(await login(CADDY, PASSWORD, OWNER)).toBe(200);
});
