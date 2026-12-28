import { configFrom, roomsOf } from "./config.ts";
import { handleHost, originOf } from "./http.ts";
import type { Rooms } from "./store.ts";

const { store, files = "store", key } = configFrom(process.env);
let rooms: Promise<Rooms> | undefined;

/** The host as a Vercel function. Any number of these run at once, so rooms live in the project's database. */
export default {
  fetch: async (request: Request): Promise<Response> => {
    if (store === undefined)
      return new Response("This host has no database yet. Connect a Postgres to the project, then deploy again.\n", {
        status: 503,
      });
    rooms ??= roomsOf({ store, files });
    return handleHost(request, await rooms, { origin: originOf(request), key });
  },
};
