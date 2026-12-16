import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

type Row = Record<string, unknown>;

export type Query = <T extends Row = Row>(text: string, params?: readonly unknown[]) => Promise<T[]>;

let query: Query | null = null;
let ready: Promise<void> | null = null;
let chain: Promise<unknown> = Promise.resolve();

async function migratePglite(db: {
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string, params?: unknown[]) => Promise<{ rows: { name: string }[] }>;
}) {
  const files = (await readdir("migrations").catch(() => [])).filter((name) => name.endsWith(".sql")).sort();
  await db.exec(
    "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  for (const file of files) {
    const found = await db.query("select name from schema_migrations where name = $1", [file]);
    if (found.rows.length > 0) continue;
    await db.exec(await readFile(`migrations/${file}`, "utf8"));
    await db.query("insert into schema_migrations (name) values ($1)", [file]);
  }
}

function start(): Promise<void> {
  ready ??= (async () => {
    const url = process.env.DATABASE_URL?.trim() ?? "";
    if (url) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      query = (async (text, params = []) => {
        const result = await client.query(text, [...params]);
        return result.rows as Row[];
      }) as Query;
      return;
    }
    if (process.env.CURSOR_APP_ID) {
      throw new Error("DATABASE_URL is not set on the published app.");
    }
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(".pglite");
    await migratePglite(db);
    query = (async (text, params = []) => {
      const result = await db.query(text, [...params]);
      return (result.rows ?? []) as Row[];
    }) as Query;
  })();
  return ready;
}

export function withDb<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    await start();
    if (!query) throw new Error("Database is not ready.");
    return fn(query);
  });
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
