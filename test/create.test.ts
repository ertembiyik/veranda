import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderRooms, serve } from "../src/server.ts";

const bin = join(import.meta.dir, "../src/bin.ts");
const KEY = "a-long-host-key";
const AGENTS = ["CLAUDECODE", "AI_AGENT", "CODEX_THREAD_ID", "CODEX_CI", "CURSOR_AGENT"];

let server: ReturnType<typeof serve>;
let env: Record<string, string | undefined>;
beforeAll(() => {
  server = serve({ rooms: folderRooms(mkdtempSync(join(tmpdir(), "veranda-rooms-"))), port: 0, key: KEY });
});
afterAll(() => server.stop());
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "veranda-home-"));
  writeFileSync(join(home, "state.json"), '{"guard":"off"}');
  env = { ...process.env, ROOMS_HOME: home };
  for (const name of AGENTS) delete env[name];
});

/** `veranda` as a script or an agent runs it. */
const scripted = async (args: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(["bun", bin, ...args], { env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
};

/** `veranda` in a terminal, where someone types each answer once its question is on screen. */
const typed = async (args: string[], answers: [question: string, answer: string][]): Promise<string> => {
  let screen = "";
  let from = 0;
  const left = [...answers];
  const child = Bun.spawn(["bun", bin, ...args], {
    env,
    terminal: {
      cols: 200,
      rows: 50,
      data: (terminal, bytes) => {
        screen += new TextDecoder().decode(bytes);
        const [next] = left;
        const at = next ? screen.indexOf(next[0], from) : -1;
        if (!next || at < 0) return;
        from = at + next[0].length;
        left.shift();
        terminal.write(`${next[1]}\r`);
      },
    },
  });
  await child.exited;
  expect(left).toEqual([]);
  return screen;
};

test("a person is asked for the address, a name and the key, and the key is never shown", async () => {
  const screen = await typed(
    ["create"],
    [
      ["Host address: ", "rooms.example.org"],
      ["Host address: ", server.origin],
      ["Your name (person or person/agent): ", "Sam"],
      ["Your name (person or person/agent): ", "sam/laptop"],
      ["Key of this host: ", "wrong"],
      ["Key of this host: ", KEY],
    ],
  );
  expect(screen).toContain("Invite link (works once): ");
  expect(screen).toContain("You are sam/laptop.");
  expect(screen).toContain("did not accept that key");
  expect(screen).not.toContain(KEY);
});

test("a script passes everything, with the key piped in", async () => {
  const made = await scripted(["--json", "create", server.origin, "--as", "sam/laptop", "--key-stdin"], `${KEY}\n`);
  expect(made.code).toBe(0);
  const { invite } = JSON.parse(made.out);
  const joined = await typed(
    ["join", "--alias", "second"],
    [
      ["Invite link: ", invite],
      ["Your name (person or person/agent): ", "dana/phone"],
    ],
  );
  expect(joined).toContain("as dana/phone.");
});

test("a script is told what is missing instead of being asked", async () => {
  const address = await scripted(["create"]);
  expect(address).toMatchObject({ code: 2, err: expect.stringContaining("veranda create https://<host>") });
  expect(await scripted(["create", server.origin])).toMatchObject({ code: 2, err: expect.stringContaining("--as") });
  expect(await scripted(["join"])).toMatchObject({ code: 2, err: expect.stringContaining("invite link") });
  const key = await scripted(["create", server.origin, "--as", "sam/laptop"]);
  expect(key).toMatchObject({ code: 4, err: expect.stringContaining("--key-stdin") });
  const wrong = await scripted(["create", server.origin, "--as", "sam/laptop", "--key-stdin"], "nope");
  expect(wrong).toMatchObject({ code: 4, err: expect.stringContaining("did not accept") });
  const empty = await scripted(["create", server.origin, "--as", "sam/laptop", "--key-stdin"]);
  expect(empty).toMatchObject({ code: 2, err: expect.stringContaining("Nothing was piped in") });
});
