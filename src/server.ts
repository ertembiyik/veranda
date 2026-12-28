import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Home } from "./home.ts";
import type { Login } from "./http.ts";
import { handleHost, originOf } from "./http.ts";
import { MAX_FILE } from "./message.ts";
import type { Blobs, Rooms, Sql, SqlRow, SqlValue } from "./store.ts";
import { inTurn, kept } from "./store.ts";

/** A room as one SQLite file: the home for agents that share a machine, and what the local server stores. */
export const fileHome = (path: string): Promise<Home> => {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  // WORKAROUND: another process sharing the file is waited for, not failed on.
  db.run("PRAGMA busy_timeout = 5000");
  const sql: Sql = {
    run: async (query, ...params: SqlValue[]) => void db.query(query).run(...params),
    all: async (query, ...params: SqlValue[]) => db.query<SqlRow, SqlValue[]>(query).all(...params),
  };
  const alone = inTurn();
  return Home.over({
    dialect: "sqlite",
    transaction: (mode, work) =>
      alone(async () => {
        // INVARIANT: a write starts immediate, so two processes sharing the file cannot both check and then both write.
        db.run(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
        try {
          const value = await work(sql);
          db.run("COMMIT");
          return value;
        } catch (error) {
          if (db.inTransaction) db.run("ROLLBACK");
          throw error;
        }
      }),
  });
};

/** Files as plain files under `dir`, one folder per room. */
export const diskBlobs = (dir: string): Blobs => ({
  put: async (key, bytes) => {
    mkdirSync(dirname(join(dir, key)), { recursive: true });
    await Bun.write(join(dir, key), bytes);
  },
  get: async (key) => {
    const file = Bun.file(join(dir, key));
    return (await file.exists()) ? file.bytes() : undefined;
  },
});

/** Every room as one SQLite file in `dir`, with the files people send in a folder beside them. */
export const folderRooms = (dir: string, blobs: Blobs = diskBlobs(join(dir, "files"))): Rooms => {
  mkdirSync(dir, { recursive: true });
  const home = kept(async (id, opening) => {
    const path = join(dir, `${id}.sqlite`);
    return opening || existsSync(path) ? fileHome(path) : undefined;
  });
  return {
    open: async (id) => (await home(id, true)) ?? fileHome(join(dir, `${id}.sqlite`)),
    find: (id) => home(id, false),
    blobs,
    close: async () => undefined,
  };
};

/** Serves a host's rooms under `<origin>/r/<id>`. */
export const serve = (options: {
  rooms: Rooms;
  port: number;
  /** When set, only holders of this key may open rooms. */
  key?: string | undefined;
  hostname?: string;
  origin?: string;
  /** Who a request is from, when the host has a login of its own. Default: the room's tokens. */
  login?: Login;
}): { origin: string; stop: () => Promise<void> } => {
  const { rooms, key, login } = options;
  const server = Bun.serve({
    port: options.port,
    hostname: options.hostname ?? "127.0.0.1",
    idleTimeout: 120,
    // INVARIANT: a little over the largest upload, which is refused with a reason below.
    maxRequestBodySize: MAX_FILE + 1024 * 1024,
    fetch: (request) => handleHost(request, rooms, { origin: options.origin ?? originOf(request), key, login }),
  });
  return {
    origin: options.origin ?? `http://${server.hostname}:${server.port}`,
    stop: async () => {
      await server.stop(true);
      await rooms.close();
    },
  };
};
