import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";

const targets = [
  { name: "shared", url: process.env.NEON_URL },
  { name: "enterprise", url: process.env.NEON_ENTERPRISE_URL },
].filter((t) => Boolean(t.url));

if (targets.length === 0) {
  console.error("Set NEON_URL (and optionally NEON_ENTERPRISE_URL) before running db:migrate:all.");
  process.exit(1);
}

const migrationsDir = join(process.cwd(), "db", "migrations");
const files = (await readdir(migrationsDir))
  .filter((f) => f.endsWith(".sql"))
  .sort();

for (const target of targets) {
  console.log(`\n=== Migrating tenant database: ${target.name} ===`);
  const client = new Client({ connectionString: target.url });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const appliedRes = await client.query("SELECT filename FROM schema_migrations");
    const applied = new Set(appliedRes.rows.map((r) => String(r.filename)));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`  skip  ${file}`);
        continue;
      }
      const sql = await readFile(join(migrationsDir, file), "utf8");
      console.log(`  apply ${file}`);
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      console.log(`  done  ${file}`);
    }
  } finally {
    await client.end();
  }
}

console.log("\nAll tenant databases are up to date.");
