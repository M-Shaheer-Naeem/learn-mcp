import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { neon } from "@neondatabase/serverless";

const databaseUrl = process.env.NEON_URL;
if (!databaseUrl) {
  console.error("Missing NEON_URL environment variable.");
  process.exit(1);
}

const sql = neon(databaseUrl);

await sql.query(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`);

const migrationsDir = join(process.cwd(), "db", "migrations");
const files = (await readdir(migrationsDir))
  .filter((f) => f.endsWith(".sql"))
  .sort();

const appliedRows = await sql.query("SELECT filename FROM schema_migrations");
const applied = new Set(appliedRows.map((row) => String(row.filename)));

for (const file of files) {
  if (applied.has(file)) {
    console.log(`skip  ${file} (already applied)`);
    continue;
  }

  const content = await readFile(join(migrationsDir, file), "utf8");
  const withoutComments = content
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements = withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  console.log(`apply ${file} (${statements.length} statements)`);
  for (const stmt of statements) {
    await sql.query(stmt);
  }
  await sql.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
  console.log(`done  ${file}`);
}

console.log("All migrations are up to date.");
