import {
  type CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type Driver,
  Kysely,
  type QueryCompiler,
  type QueryResult,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";

/**
 * Minimal Kysely dialect for Cloudflare D1 (SQLite over HTTP/binding).
 * Avoids pulling in extra ORM dependencies while keeping Better Auth
 * strongly scoped to the per-request `env.AUTH_DB` binding.
 */
class D1Connection implements DatabaseConnection {
  constructor(private readonly db: D1Database) {}

  async executeQuery<O>(compiledQuery: CompiledQuery): Promise<QueryResult<O>> {
    const stmt = this.db.prepare(compiledQuery.sql).bind(...compiledQuery.parameters);
    const result = await stmt.all<O>();
    if (!result.success) {
      throw new Error(result.error ?? "D1 query failed");
    }
    return {
      rows: result.results ?? [],
      numAffectedRows:
        result.meta?.changes !== undefined ? BigInt(result.meta.changes) : undefined,
      insertId:
        result.meta?.last_row_id !== undefined ? BigInt(result.meta.last_row_id) : undefined,
    };
  }

  // D1 does not support cursor streaming; yield a single chunk if requested.
  async *streamQuery<O>(
    compiledQuery: CompiledQuery,
  ): AsyncIterableIterator<QueryResult<O>> {
    yield await this.executeQuery<O>(compiledQuery);
  }
}

class D1Driver implements Driver {
  private readonly connection: D1Connection;

  constructor(db: D1Database) {
    this.connection = new D1Connection(db);
  }

  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection;
  }
  async beginTransaction(): Promise<void> {
    // D1 executes single statements atomically; multi-statement interactive
    // transactions are not exposed on the Workers binding.
  }
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

export class D1Dialect implements Dialect {
  constructor(private readonly db: D1Database) {}

  createAdapter() {
    return new SqliteAdapter();
  }
  createDriver(): Driver {
    return new D1Driver(this.db);
  }
  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }
  createIntrospector(db: Kysely<unknown>): DatabaseIntrospector {
    return new SqliteIntrospector(db);
  }
}

export function createD1Kysely(db: D1Database): Kysely<Record<string, unknown>> {
  return new Kysely<Record<string, unknown>>({
    dialect: new D1Dialect(db),
  });
}
