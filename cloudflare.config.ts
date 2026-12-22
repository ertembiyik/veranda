import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";

// WORKAROUND: `cf` reads only its own variables from `.env`. Without a bucket the host keeps no files, so R2 stays optional.
const file = existsSync(".env") ? readFileSync(".env", "utf8") : "";
const bucket = process.env["ROOMS_BUCKET"] ?? /^ROOMS_BUCKET=(\S+)$/m.exec(file)?.[1];

export default defineConfig({
  worker: {
    name: "veranda",
    entrypoint: "src/worker.ts",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    env: {
      ROOMS: bindings.durableObject({ worker: "veranda", exportName: "RoomObject" }),
      ...(bucket ? { FILES: bindings.r2({ name: bucket }) } : {}),
    },
    exports: { RoomObject: exports.durableObject({ storage: "sqlite" }) },
  },
});
