import { get, put } from "@vercel/blob";
import type { Blobs } from "./store.ts";

/** A private Vercel Blob store. */
export const vercelBlobs = (): Blobs => ({
  // INVARIANT: Vercel refuses a request over 4.5 MB before a function sees it, so the room says what fits.
  maxBytes: 4 * 1024 * 1024,
  put: async (key, bytes, type) => void (await put(key, Buffer.from(bytes), { access: "private", contentType: type })),
  get: async (key) => {
    const found = await get(key, { access: "private" });
    return found?.stream ? new Uint8Array(await new Response(found.stream).arrayBuffer()) : undefined;
  },
});
