import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../install");
const BINARY = "#!/bin/sh\necho 9.9.9\n";
const NAMES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map((target) => `veranda-${target}`);

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "veranda-install-"));
  mkdirSync(join(home, "fake"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Runs the script in an empty home, with a `curl` that answers with `binary` and the checksums of `BINARY`. */
const install = (binary = BINARY): { code: number; out: string; err: string } => {
  const sum = createHash("sha256").update(BINARY).digest("hex");
  writeFileSync(join(home, "binary"), binary);
  writeFileSync(join(home, "sums"), NAMES.map((name) => `${sum}  ${name}\n`).join(""));
  const curl = join(home, "fake/curl");
  writeFileSync(
    curl,
    `#!/bin/sh\ncase "$2" in *checksums.txt) cat "${home}/sums" ;; *) cat "${home}/binary" ;; esac\n`,
  );
  chmodSync(curl, 0o755);
  const done = Bun.spawnSync(["sh", script], {
    env: { HOME: home, SHELL: "/bin/bash", PATH: `${home}/fake:/usr/bin:/bin:/usr/sbin:/sbin` },
  });
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() };
};

test("the install script puts `veranda` in place and on the PATH, once", () => {
  const first = install();
  expect(first.err).toBe("");
  expect(first.code).toBe(0);
  expect(first.out).toContain("Installed veranda 9.9.9");
  expect(install().code).toBe(0);
  expect(readdirSync(join(home, ".local/bin"))).toEqual(["veranda"]);
  expect(readFileSync(join(home, ".bashrc"), "utf8").match(/export PATH/g)).toHaveLength(1);
});

test("the install script installs nothing when the download does not match its checksum", () => {
  const done = install("#!/bin/sh\necho tampered\n");
  expect(done.code).toBe(1);
  expect(done.err).toContain("checksum");
  expect(readdirSync(join(home, ".local/bin"))).toEqual([]);
  expect(existsSync(join(home, ".bashrc"))).toBe(false);
});
