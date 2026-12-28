import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";

// WORKAROUND: `cf` reads only its own variables from `.env`. Without a bucket the host keeps no files, so R2 stays optional.
const file = existsSync(".env") ? readFileSync(".env", "utf8") : "";
const bucket = process.env["ROOMS_BUCKET"] ?? /^ROOMS_BUCKET=(\S+)$/m.exec(file)?.[1];

// WORKAROUND: Cloudflare's own builds pass the name chosen on the button's page here, and `cf` alone would ignore it.
const name = process.env["WRANGLER_CI_OVERRIDE_NAME"] ?? "veranda";

export default defineConfig({
  worker: {
    name,
    entrypoint: "src/worker.ts",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    env: bucket ? { FILES: bindings.r2({ name: bucket }) } : {},
    exports: { RoomObject: exports.durableObject({ storage: "sqlite" }) },
  },
});
