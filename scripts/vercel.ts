import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** What Vercel runs to build the host: one function that gets every request, in its Build Output format. */
const out = ".vercel/output";
const code = `${out}/functions/index.func`;
rmSync(out, { recursive: true, force: true });
mkdirSync(code, { recursive: true });
const built = await Bun.build({
  entrypoints: ["src/vercel.ts"],
  outdir: code,
  target: "node",
  splitting: true,
  external: ["bun:sqlite", "pg-native"],
});
if (!built.success) throw new AggregateError(built.logs, "The Vercel function did not build");
renameSync(`${code}/vercel.js`, `${code}/index.js`);
writeFileSync(`${code}/package.json`, JSON.stringify({ type: "module" }));
writeFileSync(
  `${code}/.vc-config.json`,
  JSON.stringify({
    runtime: "nodejs24.x",
    handler: "index.js",
    launcherType: "Nodejs",
    shouldAddHelpers: false,
    supportsResponseStreaming: true,
    supportsCancellation: true,
    maxDuration: 300,
  }),
);
writeFileSync(`${out}/config.json`, JSON.stringify({ version: 3, routes: [{ src: "/.*", dest: "/index" }] }));
