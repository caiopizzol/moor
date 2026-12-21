import db, { requireRow } from "./db";
import { deriveSecretKind, type SecretKind } from "./registry-auth";

export type StoredCredential = {
  hostname: string;
  username: string;
  secret: string;
};

export type CredentialMetadata = {
  id: number;
  hostname: string;
  username: string;
  secret: { configured: true; kind: SecretKind };
  created_at: string;
  updated_at: string;
};

type RowWithSecret = {
  id: number;
  hostname: string;
  username: string;
  secret: string;
  created_at: string;
  updated_at: string;
};

export function normalizeHostname(host: string): string {
  return host.trim().toLowerCase();
}

function validateCredentialInput(input: {
  hostname?: string;
  username?: string;
  secret?: string;
}): void {
  if (input.hostname !== undefined && normalizeHostname(input.hostname) === "") {
    throw new Error("hostname is required and must not be empty");
  }
  if (input.username !== undefined && input.username.trim() === "") {
    throw new Error("username is required and must not be empty");
  }
  if (input.secret !== undefined && input.secret.trim() === "") {
    throw new Error("secret is required and must not be empty");
  }
}

function toMetadata(row: RowWithSecret): CredentialMetadata {
  return {
    id: row.id,
    hostname: row.hostname,
    username: row.username,
    secret: { configured: true, kind: deriveSecretKind(row.secret) },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getCredentialByHostname(hostname: string): StoredCredential | null {
  const row = db
    .query<StoredCredential, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT hostname, username, secret FROM registry_credentials WHERE hostname = ?",
    )
    .get(normalizeHostname(hostname));
  return row ?? null;
}

export function listCredentials(): CredentialMetadata[] {
  const rows = db
    .query<RowWithSecret, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id, hostname, username, secret, created_at, updated_at FROM registry_credentials ORDER BY hostname",
    )
    .all();
  return rows.map(toMetadata);
}

export function getCredentialById(id: number): CredentialMetadata | null {
  const row = db
    .query<RowWithSecret, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id, hostname, username, secret, created_at, updated_at FROM registry_credentials WHERE id = ?",
    )
    .get(id);
  return row ? toMetadata(row) : null;
}

export function createCredential(input: {
  hostname: string;
  username: string;
  secret: string;
}): CredentialMetadata {
  validateCredentialInput(input);
  const row = requireRow(
    db
      .query<RowWithSecret, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO registry_credentials (hostname, username, secret)
       VALUES (?, ?, ?)
       RETURNING id, hostname, username, secret, created_at, updated_at`,
      )
      .get(normalizeHostname(input.hostname), input.username, input.secret),
  );
  return toMetadata(row);
}

export function updateCredential(
  id: number,
  patch: { username?: string; secret?: string },
): CredentialMetadata | null {
  validateCredentialInput(patch);
  const sets: string[] = [];
  const params: (string | number)[] = [];
  if (patch.username !== undefined) {
    sets.push("username = ?");
    params.push(patch.username);
  }
  if (patch.secret !== undefined) {
    sets.push("secret = ?");
    params.push(patch.secret);
  }
  if (sets.length === 0) {
    return getCredentialById(id);
  }
  sets.push("updated_at = datetime('now')");
  params.push(id);

  const row = db
    .query<RowWithSecret, import("bun:sqlite").SQLQueryBindings[]>(
      `UPDATE registry_credentials
       SET ${sets.join(", ")}
       WHERE id = ?
       RETURNING id, hostname, username, secret, created_at, updated_at`,
    )
    .get(...params);
  return row ? toMetadata(row) : null;
}

export function deleteCredential(id: number): boolean {
  return db.query("DELETE FROM registry_credentials WHERE id = ?").run(id).changes > 0;
}
