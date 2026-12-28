import type { Blobs, Rooms } from "./store.ts";

/** Everything that differs between two hosts. The same code runs everywhere; this says what it runs on. */
export interface Config {
  /** Where rooms live: a Postgres URL, or a folder that holds one SQLite file per room. */
  store: string;
  /** Where the files people send go. `store` keeps them with the rooms. */
  files: "store" | "vercel-blob";
  /** When set, only holders of this key may open rooms. */
  key?: string | undefined;
}

type Env = Record<string, string | undefined>;

/** What a platform hands to a host that says nothing itself. The names are the platform's own. */
const givenBy = (env: Env): Partial<Config> => {
  // SAFETY: read only on Vercel. On anyone's own machine `DATABASE_URL` may well belong to another project.
  if (!env["VERCEL"]) return {};
  const store = env["DATABASE_URL"] ?? env["POSTGRES_URL"];
  return {
    ...(store ? { store } : {}),
    ...(env["BLOB_READ_WRITE_TOKEN"] || env["BLOB_STORE_ID"] ? { files: "vercel-blob" } : {}),
  };
};

export const configFrom = (env: Env): Partial<Config> => ({
  ...givenBy(env),
  ...(env["ROOMS_STORE"] ? { store: env["ROOMS_STORE"] } : {}),
  key: env["ROOMS_KEY"],
});

const filesOf = async (files: Config["files"]): Promise<Blobs | undefined> =>
  files === "store" ? undefined : (await import("./vercel-blob.ts")).vercelBlobs();

/** The one place that turns a config into storage. Each kind is loaded only when it is the one in use. */
export const roomsOf = async ({ store, files }: Pick<Config, "store" | "files">): Promise<Rooms> => {
  const blobs = await filesOf(files);
  return /^postgres(ql)?:\/\//.test(store)
    ? (await import("./postgres.ts")).postgresRooms(store, blobs)
    : (await import("./server.ts")).folderRooms(store, blobs);
};
