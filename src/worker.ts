import { Home } from "./home.ts";
import type { Blobs, Sql, SqlRow, SqlValue } from "./store.ts";
import { inTurn } from "./store.ts";
import { ROOM_ID, handleRoom, mayOpen, newRoomId, noSuchRoom, smallBody } from "./http.ts";

// WORKAROUND: the few parts of the Workers runtime this file touches, so the rest of the code needs no Workers types.
interface ObjectState {
  storage: {
    sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): SqlRow[] } };
    transaction<T>(work: () => Promise<T>): Promise<T>;
  };
}
interface Context {
  /** The classes this Worker exports, whatever name it was deployed under. */
  exports: {
    RoomObject: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
  };
}
interface Env {
  /** Secret. When set, only its holders may open rooms on this deployment. */
  ROOMS_KEY?: string;
  /** An R2 bucket. Without the binding the deployment stores no files. */
  FILES?: {
    put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  };
}

const r2Blobs = (bucket: NonNullable<Env["FILES"]>): Blobs => ({
  put: async (key, bytes, type) => void (await bucket.put(key, bytes, { httpMetadata: { contentType: type } })),
  get: async (key) => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : undefined;
  },
});

const OPENING = "x-rooms-opening";

/** One room: its SQLite storage is the home, and requests waiting for news wait inside this object. */
export class RoomObject {
  readonly #storage: ObjectState["storage"];
  readonly #blobs: Blobs | undefined;
  #home: Promise<Home> | undefined;

  constructor(state: ObjectState, env: Env) {
    this.#blobs = env.FILES && r2Blobs(env.FILES);
    this.#storage = state.storage;
  }

  #open(): Promise<Home> {
    const { sql: tables } = this.#storage;
    const sql: Sql = {
      run: async (query, ...params) => void tables.exec(query, ...params),
      all: async (query, ...params) => tables.exec(query, ...params).toArray(),
    };
    const alone = inTurn();
    return Home.over({
      dialect: "sqlite",
      transaction: (_mode, work) => alone(() => this.#storage.transaction(() => work(sql))),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.pathname.split("/")[2] ?? "";
    // INVARIANT: a room that was never opened is not given storage just because someone asked for its URL.
    const opened =
      this.#home !== undefined ||
      this.#storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'members'").toArray().length > 0;
    if (!opened && !request.headers.has(OPENING)) return noSuchRoom();
    this.#home ??= this.#open().catch((error: unknown) => {
      this.#home = undefined;
      throw error;
    });
    const home = await this.#home;
    if (!request.headers.has(OPENING) && !(await home.exists())) return noSuchRoom();
    return handleRoom(request, home, `${url.origin}/r/${id}`, { blobs: this.#blobs });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const url = new URL(request.url);
    const opening = request.method === "POST" && url.pathname === "/r";
    const [, prefix, id = opening ? newRoomId() : ""] = url.pathname.split("/");
    // SAFETY: only this Worker may say a room is being opened.
    if (prefix !== "r" || !ROOM_ID.test(id) || request.headers.has(OPENING)) return noSuchRoom();
    const { RoomObject: objects } = ctx.exports;
    const room = objects.get(objects.idFromName(id));
    if (opening) {
      const refused = mayOpen(request, env.ROOMS_KEY);
      if (refused) return refused;
      const body = await smallBody(request);
      if (body instanceof Response) return body;
      return room.fetch(
        new Request(`${url.origin}/r/${id}`, {
          method: "POST",
          headers: { [OPENING]: "1" },
          body,
        }),
      );
    }
    return room.fetch(request);
  },
};
