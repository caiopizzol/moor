import db from "./db";

export function previewSettings<T>(read: () => T): T {
  db.exec("SAVEPOINT deploy_preview");
  try {
    return read();
  } finally {
    db.exec("ROLLBACK TO deploy_preview; RELEASE deploy_preview");
  }
}
