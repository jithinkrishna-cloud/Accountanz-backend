/**
 * Rolls back migration 057_custom_fields. DESTROYS all custom-field data, so it first writes every row of the three
 * tables (those that exist) as INSERT statements to ../db-backups/custom-fields-<YYYY-MM-DD-HHmm>.sql and aborts if
 * that fails. Only then does it run src/database/rollbacks/057_custom_fields.down.sql.
 *
 *   npx tsx scripts/custom-fields-rollback.mts --confirm
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { env } from "../src/config/env.js";

if (!process.argv.includes("--confirm")) {
  console.error("Refusing to run: this drops the custom field tables. Re-run with --confirm.");
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const downSql = await readFile(path.join(here, "../src/database/rollbacks/057_custom_fields.down.sql"), "utf8");
// Dependency order for restoring: definitions, options, then values.
const tables = ["custom_field_definitions", "custom_field_options", "client_custom_field_values"];

const conn = await mysql.createConnection({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  multipleStatements: true,
  dateStrings: true,
  timezone: "Z",
});

try {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  const backupDir = path.resolve(here, "../../db-backups");
  const backupPath = path.join(backupDir, `custom-fields-${stamp}.sql`);

  let out = `-- Backup of custom field tables before rollback of 057_custom_fields, ${new Date().toISOString()}\n`;
  out += "-- Restore: re-run the migration, then run this file.\nSET FOREIGN_KEY_CHECKS = 0;\n";
  for (const t of tables) {
    const [exists] = await conn.query<any[]>("SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?", [env.DB_NAME, t]);
    if (exists.length === 0) {
      out += `-- ${t}: table does not exist, nothing to back up\n`;
      continue;
    }
    const [rows] = await conn.query<any[]>(`SELECT * FROM \`${t}\``);
    out += `-- ${t}: ${rows.length} row(s)\n`;
    for (const row of rows) {
      const cols = Object.keys(row);
      const vals = cols.map((c) => {
        const v = row[c];
        // JSON columns come back parsed; re-serialize them so they survive as a string literal.
        return mysql.escape(v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v);
      });
      out += `INSERT INTO \`${t}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${vals.join(", ")});\n`;
    }
  }
  out += "SET FOREIGN_KEY_CHECKS = 1;\n";

  await mkdir(backupDir, { recursive: true });
  await writeFile(backupPath, out, "utf8"); // throws on failure, so the drop below never runs
  console.log(`Backup written: ${backupPath}`);

  await conn.query(downSql);
  console.log("Rolled back 057_custom_fields (tables dropped, schema_migrations row removed).");
} finally {
  await conn.end();
}
