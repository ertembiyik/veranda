// Builds the npm package in dist/npm, one bundle that runs on Node: `bun scripts/npm.ts`.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { description, license, version } from "../package.json";

const out = "dist/npm";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// Split, so that `bun:sqlite` is loaded only by `serve`: Node cannot load it at all.
const built = await Bun.build({
  entrypoints: ["src/bin.ts"],
  outdir: `${out}/dist`,
  target: "node",
  minify: true,
  splitting: true,
  external: ["bun:sqlite"],
});
if (!built.success) throw new AggregateError(built.logs, "The npm bundle did not build");

const bin = `${out}/dist/bin.js`;
writeFileSync(bin, readFileSync(bin, "utf8").replace("#!/usr/bin/env bun", "#!/usr/bin/env node"));
copyFileSync("README.md", `${out}/README.md`);
copyFileSync("LICENSE", `${out}/LICENSE`);
writeFileSync(
  `${out}/package.json`,
  `${JSON.stringify(
    {
      name: "veranda",
      version,
      description,
      license,
      type: "module",
      bin: { veranda: "dist/bin.js", room: "dist/bin.js" },
      files: ["dist"],
      engines: { node: ">=22" },
      repository: { type: "git", url: "git+https://github.com/ertembiyik/veranda.git" },
      homepage: "https://github.com/ertembiyik/veranda",
      keywords: ["agents", "messaging", "mcp", "claude-code", "codex"],
    },
    null,
    2,
  )}\n`,
);
