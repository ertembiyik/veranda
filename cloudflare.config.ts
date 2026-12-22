import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "veranda",
    entrypoint: "src/worker.ts",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    env: { ROOMS: bindings.durableObject({ worker: "veranda", exportName: "RoomObject" }) },
    exports: { RoomObject: exports.durableObject({ storage: "sqlite" }) },
  },
});
