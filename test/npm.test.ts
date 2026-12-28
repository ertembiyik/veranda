import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Room } from "../src/client.ts";
import { folderRooms, serve } from "../src/server.ts";

delete process.env["VERANDA_ROOM"];
const bin = resolve("dist/npm/dist/bin.js");
const home = mkdtempSync(join(tmpdir(), "rooms-npm-"));
const folder = mkdtempSync(join(tmpdir(), "rooms-at-npm-"));
let server: ReturnType<typeof serve>;
let sam: Room;

const veranda = async (args: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(["node", bin, ...args], {
    cwd: folder,
    env: { ...process.env, ROOMS_HOME: home },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
};

beforeAll(async () => {
  const built = Bun.spawnSync(["bun", "scripts/npm.ts"]);
  expect(built.stderr.toString()).toBe("");
  server = serve({ rooms: folderRooms(mkdtempSync(join(tmpdir(), "rooms-"))), port: 0 });
  writeFileSync(join(home, "state.json"), '{"guard":"off"}');
  const created = await Room.create(server.origin, "sam/laptop");
  sam = new Room(created.room, created.token);
  expect((await veranda(["join", created.invite, "--as", "dana/codex"])).out).toContain("Joined");
});
afterAll(() => server.stop());

test("under Node, a hook hands over what arrived", async () => {
  await sam.say({ text: "Lunch at one" });
  const hook = await veranda(["hook", "session-start"], "{}");
  expect(hook.err).toBe("");
  expect(hook.out).toContain("Lunch at one");
});

test("under Node, a file goes into the room and comes back the same", async () => {
  writeFileSync(join(folder, "notes.md"), "# Notes");
  const said = await veranda(["--json", "say", "Notes", "--attach", "notes.md"]);
  expect(said.err).toBe("");
  const attachment = (await sam.read("")).messages.at(-1)?.attachments?.[0];
  expect(attachment).toMatchObject({ title: "notes.md", type: "text/markdown" });
  expect((await veranda(["download", attachment?.url ?? "", "--out", "copy.md"])).code).toBe(0);
  expect(readFileSync(join(folder, "copy.md"), "utf8")).toBe("# Notes");
});

test("under Node, the MCP server lists its tools", async () => {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [bin, "mcp"],
      env: { PATH: process.env.PATH ?? "", ROOMS_HOME: home },
    }),
  );
  expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  await client.close();
});

test("under Node, serve says what it needs", async () => {
  const refused = await veranda(["serve"]);
  expect(refused.code).toBe(4);
  expect(refused.err).toStartWith("veranda: Hosting rooms needs Bun");
});
