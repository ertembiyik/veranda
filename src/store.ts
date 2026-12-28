import type { Home } from "./home.ts";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

/** Queries on one room's tables, inside one transaction. Parameters are `?`. */
export interface Sql {
  run(query: string, ...params: SqlValue[]): Promise<void>;
  all(query: string, ...params: SqlValue[]): Promise<SqlRow[]>;
}

/** Where one room's list lives. The room's rules never learn which database, service or platform is behind it. */
export interface Store {
  /** The two spell a table's definition differently; every other query is the same text for both. */
  readonly dialect: "sqlite" | "postgres";
  /** Set when other processes write to this room too: how often someone waiting looks again, in ms. */
  readonly lookAgainMs?: number;
  /**
   * Runs `work` on one snapshot; its writes land together or not at all.
   * INVARIANT: two `write`s on one room never overlap, even from two processes. Order in the list depends on it.
   */
  transaction<T>(mode: "read" | "write", work: (sql: Sql) => Promise<T>): Promise<T>;
}

/** Where a host keeps the bytes of files. The room keeps their names, types and sizes itself. */
export interface Blobs {
  /** The largest file this place can take, when that is less than a room allows. */
  readonly maxBytes?: number;
  put(key: string, bytes: Uint8Array, type: string): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
}

/** All the rooms of one host, and where their files go. */
export interface Rooms {
  /** Makes the room when there is none, for someone about to take its first seat. */
  open(id: string): Promise<Home>;
  /** INVARIANT: a room nobody opened gets no storage just because someone asked for it. */
  find(id: string): Promise<Home | undefined>;
  readonly blobs?: Blobs | undefined;
  close(): Promise<void>;
}

/** One piece of work at a time, for a database with a single connection: two transactions on it would run into one. */
export const inTurn = (): (<T>(work: () => Promise<T>) => Promise<T>) => {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const next = last.then(work);
    last = next.catch(() => undefined);
    return next;
  };
};

/** Opens each room once and keeps it. A room that is not there, or fails to open, is looked for again next time. */
export const kept = (
  make: (id: string, opening: boolean) => Promise<Home | undefined>,
): ((id: string, opening: boolean) => Promise<Home | undefined>) => {
  const homes = new Map<string, Promise<Home | undefined>>();
  return (id, opening) => {
    const known = homes.get(id);
    if (known) return known;
    const made = make(id, opening);
    homes.set(id, made);
    const forget = (): void => void homes.delete(id);
    made.then((home) => home ?? forget(), forget);
    return made;
  };
};
