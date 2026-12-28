import pg from "pg";
import { z } from "zod";
import { Home } from "./home.ts";
import type { Blobs, Rooms, Sql, SqlRow, Store } from "./store.ts";
import { kept } from "./store.ts";

/** Someone waiting hears about another process's message this soon. */
const LOOK_AGAIN_MS = 1000;
/** Postgres cuts names off at 63 bytes, and two rooms must never share one. */
const MAX_ID = 40;

/** Rows come out as SQLite gives them: counts are numbers, and true is 1. */
const types = new pg.TypeOverrides();
types.setTypeParser(pg.types.builtins.INT8, Number);
types.setTypeParser(pg.types.builtins.NUMERIC, Number);
types.setTypeParser(pg.types.builtins.BOOL, (value) => (value === "t" ? 1 : 0));

const numbered = (query: string): string => {
  let count = 0;
  return query.replaceAll("?", () => `$${(count += 1)}`);
};

// SAFETY: the name goes into SQL as text, so it is checked here whatever the caller checked.
const schemaOf = (id: string): string | undefined =>
  /^[\w-]+$/.test(id) && id.length <= MAX_ID ? `room_${id}` : undefined;

const storeIn = (pool: pg.Pool, schema: string): Store => {
  // INVARIANT: queries name tables without a schema, so they only ever see the one room set here.
  // INVARIANT: `SET LOCAL` ends with the transaction, which is what a connection pooler needs.
  const begin = {
    read: `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path TO "${schema}"`,
    write: `BEGIN; SET LOCAL search_path TO "${schema}"; SELECT pg_advisory_xact_lock(hashtextextended('${schema}', 0))`,
  };
  return {
    dialect: "postgres",
    lookAgainMs: LOOK_AGAIN_MS,
    transaction: async (mode, work) => {
      const client = await pool.connect();
      const sql: Sql = {
        run: async (query, ...params) => void (await client.query(numbered(query), params)),
        all: async (query, ...params) => (await client.query<SqlRow>(numbered(query), params)).rows,
      };
      let done = false;
      try {
        await client.query(begin[mode]);
        const value = await work(sql);
        await client.query("COMMIT");
        done = true;
        return value;
      } finally {
        // INVARIANT: a connection whose work failed is closed, which rolls it back; it never returns to the pool.
        client.release(!done);
      }
    },
  };
};

const FileRow = z.object({ bytes: z.instanceof(Uint8Array) });

/** Files in the same database, for a platform with no better place for them. */
const databaseBlobs = (pool: pg.Pool): Blobs => {
  let ready: Promise<unknown> | undefined;
  const table = async (): Promise<void> => {
    ready ??= pool.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('veranda', 0)); CREATE SCHEMA IF NOT EXISTS veranda;
       CREATE TABLE IF NOT EXISTS veranda.files(key TEXT PRIMARY KEY, bytes BYTEA NOT NULL)`,
    );
    try {
      await ready;
    } catch (error) {
      ready = undefined;
      throw error;
    }
  };
  return {
    put: async (key, bytes) => {
      await table();
      await pool.query("INSERT INTO veranda.files(key, bytes) VALUES ($1, $2)", [key, Buffer.from(bytes)]);
    },
    get: async (key) => {
      await table();
      const { rows } = await pool.query<{ bytes: unknown }>("SELECT bytes FROM veranda.files WHERE key = $1", [key]);
      return rows[0] && FileRow.parse(rows[0]).bytes;
    },
  };
};

/** Every room in one Postgres database, each in a schema of its own. Any number of processes may share it. */
export const postgresRooms = (url: string, blobs?: Blobs): Rooms => {
  const pool = new pg.Pool({ connectionString: url, types, max: 10 });
  // WORKAROUND: a connection the server closes while idle emits here, and with no listener that ends the process.
  pool.on("error", () => undefined);
  const home = kept(async (id, opening) => {
    const schema = schemaOf(id);
    if (schema === undefined) return undefined;
    if (opening) await pool.query(`CREATE SCHEMA "${schema}"`);
    else {
      const { rowCount } = await pool.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
      if (rowCount === 0) return undefined;
    }
    return Home.over(storeIn(pool, schema));
  });
  return {
    open: async (id) => {
      const opened = await home(id, true);
      if (!opened) throw new Error(`Not a room id: ${id}`);
      return opened;
    },
    find: (id) => home(id, false),
    blobs: blobs ?? databaseBlobs(pool),
    close: () => pool.end(),
  };
};
