import type { Database } from "bun:sqlite";

export type Migration = {
  version: number;
  up: (db: Database) => void;
};

type TableInfoRow = {
  name: string;
};

function quoteIdentifier(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new Error(`Invalid SQLite identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db
    .query<TableInfoRow, import("bun:sqlite").SQLQueryBindings[]>(
      `PRAGMA table_info(${quoteIdentifier(table)})`,
    )
    .all();
  return rows.some((row) => row.name === column);
}

function addColumnIfMissing(db: Database, table: string, column: string, sql: string): void {
  if (hasColumn(db, table, column)) {
    return;
  }

  db.exec(sql);
}

function getUserVersion(db: Database): number {
  const row = db
    .query<{ user_version: number }, import("bun:sqlite").SQLQueryBindings[]>("PRAGMA user_version")
    .get();
  return row?.user_version ?? 0;
}

function setUserVersion(db: Database, version: number): void {
  db.exec(`PRAGMA user_version = ${version}`);
}

export const schemaMigrations: readonly Migration[] = [
  {
    version: 1,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "docker_image",
        "ALTER TABLE projects ADD COLUMN docker_image TEXT",
      );
    },
  },
  {
    version: 2,
    up(db) {
      addColumnIfMissing(db, "projects", "domain", "ALTER TABLE projects ADD COLUMN domain TEXT");
    },
  },
  {
    version: 3,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "domain_port",
        "ALTER TABLE projects ADD COLUMN domain_port INTEGER",
      );
    },
  },
  {
    version: 4,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "restart_policy",
        "ALTER TABLE projects ADD COLUMN restart_policy TEXT DEFAULT 'unless-stopped'",
      );
    },
  },

  {
    version: 5,
    up(db) {
      addColumnIfMissing(
        db,
        "exec_runs",
        "started_at_ms",
        "ALTER TABLE exec_runs ADD COLUMN started_at_ms INTEGER",
      );
      db.exec(
        "UPDATE exec_runs SET started_at_ms = CAST(strftime('%s', started_at) AS INTEGER) * 1000 WHERE started_at_ms IS NULL AND started_at IS NOT NULL",
      );
    },
  },
  {
    version: 6,
    up(db) {
      addColumnIfMissing(
        db,
        "exec_runs",
        "finished_at_ms",
        "ALTER TABLE exec_runs ADD COLUMN finished_at_ms INTEGER",
      );
      db.exec(
        "UPDATE exec_runs SET finished_at_ms = CAST(strftime('%s', finished_at) AS INTEGER) * 1000 WHERE finished_at_ms IS NULL AND finished_at IS NOT NULL",
      );
    },
  },

  {
    version: 7,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "memory_limit_mb",
        "ALTER TABLE projects ADD COLUMN memory_limit_mb INTEGER",
      );
    },
  },
  {
    version: 8,
    up(db) {
      addColumnIfMissing(db, "projects", "cpus", "ALTER TABLE projects ADD COLUMN cpus REAL");
    },
  },

  {
    version: 9,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "live_status",
        "ALTER TABLE projects ADD COLUMN live_status TEXT",
      );
    },
  },
  {
    version: 10,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "live_exit_code",
        "ALTER TABLE projects ADD COLUMN live_exit_code INTEGER",
      );
    },
  },
  {
    version: 11,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "live_checked_at",
        "ALTER TABLE projects ADD COLUMN live_checked_at TEXT",
      );
    },
  },
  {
    version: 12,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "live_error",
        "ALTER TABLE projects ADD COLUMN live_error TEXT",
      );
    },
  },

  {
    version: 13,
    up(db) {
      addColumnIfMissing(
        db,
        "runs",
        "started_at_ms",
        "ALTER TABLE runs ADD COLUMN started_at_ms INTEGER",
      );
      db.exec(
        "UPDATE runs SET started_at_ms = CAST(strftime('%s', started_at) AS INTEGER) * 1000 WHERE started_at_ms IS NULL AND started_at IS NOT NULL",
      );
    },
  },
  {
    version: 14,
    up(db) {
      addColumnIfMissing(
        db,
        "runs",
        "finished_at_ms",
        "ALTER TABLE runs ADD COLUMN finished_at_ms INTEGER",
      );
      db.exec(
        "UPDATE runs SET finished_at_ms = CAST(strftime('%s', finished_at) AS INTEGER) * 1000 WHERE finished_at_ms IS NULL AND finished_at IS NOT NULL",
      );
    },
  },
  {
    version: 15,
    up(db) {
      addColumnIfMissing(
        db,
        "runs",
        "stdout_total_bytes",
        "ALTER TABLE runs ADD COLUMN stdout_total_bytes INTEGER",
      );
      db.exec(
        "UPDATE runs SET stdout_total_bytes = length(CAST(stdout AS BLOB)) WHERE stdout_total_bytes IS NULL AND stdout IS NOT NULL",
      );
    },
  },
  {
    version: 16,
    up(db) {
      addColumnIfMissing(
        db,
        "runs",
        "stderr_total_bytes",
        "ALTER TABLE runs ADD COLUMN stderr_total_bytes INTEGER",
      );
      db.exec(
        "UPDATE runs SET stderr_total_bytes = length(CAST(stderr AS BLOB)) WHERE stderr_total_bytes IS NULL AND stderr IS NOT NULL",
      );
    },
  },

  {
    version: 17,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "source_credential_id",
        "ALTER TABLE projects ADD COLUMN source_credential_id INTEGER REFERENCES source_credentials(id)",
      );
    },
  },

  {
    version: 18,
    up(db) {
      addColumnIfMissing(db, "projects", "command", "ALTER TABLE projects ADD COLUMN command TEXT");
    },
  },
  {
    version: 19,
    up(db) {
      addColumnIfMissing(
        db,
        "projects",
        "entrypoint",
        "ALTER TABLE projects ADD COLUMN entrypoint TEXT",
      );
    },
  },
  {
    version: 20,
    up(db) {
      addColumnIfMissing(
        db,
        "crons",
        "timeout_ms",
        "ALTER TABLE crons ADD COLUMN timeout_ms INTEGER NOT NULL DEFAULT 600000",
      );
    },
  },
  {
    version: 21,
    up(db) {
      db.exec("DROP INDEX IF EXISTS idx_hms_sampled");
      db.exec("DROP TABLE IF EXISTS host_metric_samples");
    },
  },
  {
    version: 22,
    up(db) {
      addColumnIfMissing(
        db,
        "runs",
        "kind",
        "ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'cron' CHECK(kind IN ('deploy','cron'))",
      );
      db.exec(
        "UPDATE runs SET kind = 'deploy' WHERE cron_id IS NULL AND stdout_total_bytes IS NOT NULL AND started_at NOT LIKE '%T%'",
      );
      db.exec(`
        CREATE TRIGGER classify_deploy_after_insert AFTER INSERT ON runs
        WHEN NEW.cron_id IS NULL
        BEGIN
          UPDATE runs SET kind = 'deploy' WHERE id = NEW.id;
        END
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_runs_deploys ON runs(project_id, started_at_ms DESC, id DESC) WHERE kind = 'deploy'",
      );
      for (const table of ["runs", "exec_runs"]) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_${table}_finished ON ${table}(COALESCE(finished_at_ms, strftime('%s', finished_at) * 1000)) WHERE finished_at IS NOT NULL`,
        );
      }
    },
  },
];

export const finalSchemaVersion = schemaMigrations[schemaMigrations.length - 1]?.version ?? 0;

export function runMigrations(
  db: Database,
  migrations: readonly Migration[] = schemaMigrations,
): void {
  let currentVersion = getUserVersion(db);
  let previousMigrationVersion = 0;
  const runMigration = db.transaction((migration: Migration) => {
    migration.up(db);
    setUserVersion(db, migration.version);
  });

  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version: ${migration.version}`);
    }
    if (migration.version <= previousMigrationVersion) {
      throw new Error(
        `Migrations must be ordered by increasing version: ${migration.version} after ${previousMigrationVersion}`,
      );
    }
    previousMigrationVersion = migration.version;

    if (migration.version <= currentVersion) {
      continue;
    }

    runMigration(migration);
    currentVersion = migration.version;
  }
}
