import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";

const databaseUrl = process.env.NEON_URL;
if (!databaseUrl) {
  console.error("Missing NEON_URL environment variable.");
  process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const migrationsDir = join(process.cwd(), "db", "migrations");
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const appliedRes = await client.query("SELECT filename FROM schema_migrations");
  const applied = new Set(appliedRes.rows.map((row) => String(row.filename)));

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`skip  ${file} (already applied)`);
      continue;
    }

    const content = await readFile(join(migrationsDir, file), "utf8");
    console.log(`apply ${file}`);
    // pg supports multi-statement SQL scripts natively, including DO $$ blocks.
    await client.query(content);
    await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
    console.log(`done  ${file}`);
  }

  console.log("All migrations are up to date.");
} finally {
  await client.end();
}
