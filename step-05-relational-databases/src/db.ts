import { neon } from "@neondatabase/serverless";

export type SqlRow = Record<string, unknown>;

export interface DbClient {
  query(text: string, params?: unknown[]): Promise<SqlRow[]>;
}

/**
 * Create a per-request Neon serverless HTTP client.
 * Using Neon's HTTP driver fits Cloudflare Workers cleanly because it sends
 * stateless fetch requests without holding open TCP sockets across isolates.
 */
export function createNeonClient(databaseUrl: string): DbClient {
  const sql = neon(databaseUrl);
  return {
    async query(text: string, params: unknown[] = []): Promise<SqlRow[]> {
      const rows = await sql.query(text, params);
      return rows as SqlRow[];
    },
  };
}
