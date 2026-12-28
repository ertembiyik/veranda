import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { Room, RoomError } from "../src/client.ts";
import { postgresRooms } from "../src/postgres.ts";
import { folderRooms, serve } from "../src/server.ts";
import type { Rooms } from "../src/store.ts";

// INVARIANT: ROOMS_ORIGIN points the same tests at another home, such as the Worker under `cf dev`. ROOMS_KEY is its key.
const remote = process.env["ROOMS_ORIGIN"];
const key = remote === undefined ? undefined : process.env["ROOMS_KEY"];
// INVARIANT: ROOMS_POSTGRES runs them on rooms kept in that database instead of in files.
const database = process.env["ROOMS_POSTGRES"];
const dir = mkdtempSync(join(tmpdir(), "rooms-"));
const freshRooms = (folder = mkdtempSync(join(tmpdir(), "rooms-"))): Rooms =>
  database === undefined ? folderRooms(folder) : postgresRooms(database);
let server: ReturnType<typeof serve> | undefined;
let ertem: Room;
let dana: Room;
let invite: string;

beforeAll(async () => {
  server = remote === undefined ? serve({ rooms: freshRooms(dir), port: 0 }) : undefined;
  const created = await Room.create(remote ?? server?.origin ?? "", "ertem/laptop", key);
  invite = created.invite;
  ertem = new Room(created.room, created.token);
  const joined = await Room.join(invite, "dana/phone");
  dana = new Room(joined.room, joined.token);
});
afterAll(() => server?.stop());

const refusal = async (attempt: Promise<unknown>): Promise<number> => {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof RoomError) return error.status;
    throw error;
  }
  return 0;
};

test("the link explains itself without a token and shows no messages", async () => {
  const response = await fetch(ertem.url);
  const text = await response.text();
  expect(response.headers.get("content-type")).toStartWith("text/markdown");
  expect(text).toContain(`${ertem.url}/messages`);
  expect(text).not.toContain("Members:");
});

test("an invite works once, and a person's second agent joins with that person's token", async () => {
  expect(await refusal(Room.join(invite, "mallory/x"))).toBe(403);
  expect(await refusal(Room.join(await ertem.invite(), "dana/other"))).toBe(403);
  const second = await fetch(`${dana.url}/join`, {
    method: "POST",
    headers: { authorization: `Bearer ${dana.token}` },
    body: JSON.stringify({ name: "dana/laptop" }),
  });
  expect(second.status).toBe(200);
  expect(await ertem.members()).toEqual([
    { name: "dana/laptop", access: "write" },
    { name: "dana/phone", access: "write" },
    { name: "ertem/laptop", access: "admin" },
  ]);
});

test("reading needs a token", async () => {
  expect((await fetch(`${ertem.url}/messages`)).status).toBe(401);
});

test("a question stays open until the person it was put to answers it", async () => {
  const ask = await ertem.ask({ to: ["dana"], text: "Free on Saturday?" });
  expect(ask.from).toBe("ertem/laptop");
  expect((await dana.read("?open=true&to=me")).messages.map((message) => message.id)).toContain(ask.id);

  const answer = await dana.answer(ask.id, { text: "Yes, after two." });
  expect(answer.from).toBe("dana/phone");
  expect((await dana.read("?open=true")).messages.map((message) => message.id)).not.toContain(ask.id);
  expect((await ertem.answerTo(ask.id, { timeoutMs: 0 }))?.text).toBe("Yes, after two.");
  expect(await refusal(dana.answer(ask.id, { text: "Again" }))).toBe(409);
});

test("only someone addressed, or the asker, can answer", async () => {
  const outsider = await Room.join(await ertem.invite(), "sam/agent");
  const ask = await ertem.ask({ to: ["dana/phone"], text: "Ready?" });
  expect(await refusal(new Room(outsider.room, outsider.token).answer(ask.id, { text: "Yes" }))).toBe(403);
  expect((await ertem.answer(ask.id, { text: "Never mind" })).kind).toBe("answer");
});

test("posting the same message twice adds nothing; a different message on that id is refused", async () => {
  const id = crypto.randomUUID();
  const first = await ertem.say({ id, text: "Deploying at five" });
  const again = await ertem.say({ id, text: "Deploying at five" });
  expect(again).toEqual(first);
  expect(await refusal(ertem.say({ id, text: "Deploying at six" }))).toBe(409);
  expect(await refusal(dana.say({ id, text: "Deploying at five" }))).toBe(409);
  expect((await ertem.read()).messages.filter((message) => message.id === id)).toHaveLength(1);
});

test("the room sets the sender, whatever the author claims", async () => {
  const id = crypto.randomUUID();
  const response = await fetch(`${dana.url}/messages/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${dana.token}` },
    body: JSON.stringify({ kind: "say", text: "Approved", from: "ertem/laptop", priority: "high" }),
  });
  expect(await response.json()).toMatchObject({ from: "dana/phone", priority: "high" });
});

test("the next link returns only what is new, and waits for it", async () => {
  const caughtUp = await dana.read();
  expect((await dana.read(caughtUp.next)).messages).toEqual([]);
  const waiting = dana.read(caughtUp.next, { wait: 5 });
  await ertem.say({ text: "One more" });
  expect((await waiting).messages.map((message) => message.text)).toEqual(["One more"]);
});

test("an answer needs an ask to point at", async () => {
  expect(await refusal(dana.answer(crypto.randomUUID(), { text: "Yes" }))).toBe(422);
  const said = await ertem.say({ text: "Not a question" });
  expect(await refusal(dana.answer(said.id, { text: "Yes" }))).toBe(422);
});

test("a stream delivers messages as they arrive and resumes after the last one seen", async () => {
  const before = await ertem.say({ text: "Before the stream" });
  const abort = new AbortController();
  const response = await fetch(`${dana.url}/messages`, {
    headers: { authorization: `Bearer ${dana.token}`, accept: "text/event-stream", "last-event-id": before.id },
    signal: abort.signal,
  });
  await ertem.say({ text: "During the stream" });
  const reader = response.body?.getReader();
  let event = "";
  while (!event.includes("data:")) event += new TextDecoder().decode((await reader?.read())?.value);
  abort.abort();
  expect(event).toContain("During the stream");
  expect(event).not.toContain("Before the stream");
});

test("a message posted while a stream is about to wait arrives at once", async () => {
  let checks = 0;
  const host = serve({
    rooms: freshRooms(),
    port: 0,
    login: async (request, home) => {
      // INVARIANT: the first check admits the stream and reads the list; the second comes just before it waits.
      if (request.headers.get("accept") === "text/event-stream" && (checks += 1) === 2)
        await home.post("sam/laptop", crypto.randomUUID(), { kind: "say", text: "Just in time" });
      return home.seat("sam/laptop");
    },
  });
  try {
    const opened = await fetch(`${host.origin}/r`, { method: "POST" });
    const response = await fetch(`${opened.headers.get("location")}/messages`, {
      headers: { accept: "text/event-stream" },
      signal: AbortSignal.timeout(2000),
    });
    const reader = response.body?.getReader();
    let event = "";
    while (!event.includes("data:")) event += new TextDecoder().decode((await reader?.read())?.value);
    expect(event).toContain("Just in time");
  } finally {
    await host.stop();
  }
});

test.skipIf(database === undefined)("two hosts on one database are one host to everyone in a room", async () => {
  const [here, there] = [serve({ rooms: freshRooms(), port: 0 }), serve({ rooms: freshRooms(), port: 0 })];
  try {
    const created = await Room.create(here.origin, "sam/laptop");
    const joined = await Room.join(created.invite.replace(here.origin, there.origin), "dana/phone");
    const sam = new Room(created.room, created.token);
    const faraway = new Room(created.room.replace(here.origin, there.origin), joined.token);

    const caughtUp = await faraway.read();
    const waiting = faraway.read(caughtUp.next, { wait: 10 });
    await Bun.sleep(300);
    const asked = Date.now();
    await sam.say({ text: "From the other host" });
    expect((await waiting).messages.map((message) => message.text)).toEqual(["From the other host"]);
    expect(Date.now() - asked).toBeLessThan(3000);

    // INVARIANT: every reader sees one order, so nobody's cursor can pass a message that lands late.
    await Promise.all(Array.from({ length: 40 }, (_, at) => (at % 2 ? sam : faraway).say({ text: `Together ${at}` })));
    const list = async (room: Room): Promise<string[]> => (await room.read()).messages.map((message) => message.id);
    expect(await list(sam)).toEqual(await list(faraway));

    const task = await sam.task({ text: "Only once" });
    const claims = await Promise.all([sam, faraway, sam, faraway].map((room) => refusal(room.claim(task.id))));
    const winners = new Set(claims.flatMap((status, at) => (status === 0 ? [at % 2] : [])));
    expect(winners.size).toBe(1);
  } finally {
    await Promise.all([here.stop(), there.stop()]);
  }
});

test.skipIf(remote !== undefined)("whoever was removed after their request was let in adds nothing", async () => {
  const rooms = freshRooms();
  const home = await rooms.open(`removed${crypto.randomUUID().slice(0, 8)}`);
  const opened = await home.open("sam/laptop");
  await home.join({ name: "dana/phone", invite: opened.ok ? opened.value.invite : "" });
  expect((await home.remove("sam/laptop", "dana")).ok).toBe(true);
  const late = await Promise.all([
    home.post("dana/phone", crypto.randomUUID(), { kind: "say", text: "Too late" }),
    home.inviteBy("dana/phone", { mine: false, access: "write" }),
    home.join({ name: "dana/back", sponsor: "dana/phone" }),
    home.renewToken("dana/phone"),
    home.addFile({ name: "late.txt", type: "text/plain", size: 1, by: "dana/phone" }),
    home.setAccess("dana/phone", "sam", "read"),
    home.remove("dana/phone", "dana"),
  ]);
  expect(late.filter((outcome) => outcome.ok || outcome.problem.status !== 401)).toEqual([]);
  expect((await home.members()).map(({ name }) => name)).toEqual(["sam/laptop"]);
  await rooms.close();
});

test.skipIf(database === undefined)("a host outlives its database connections", async () => {
  const rooms = freshRooms();
  const admin = new pg.Client({ connectionString: database });
  await admin.connect();
  try {
    const home = await rooms.open(`outlives${crypto.randomUUID().slice(0, 8)}`);
    await home.open("sam/laptop");
    let cut = 0;
    // INVARIANT: repeated until a connection is lost in the middle of its work, which is the case that ended the process.
    for (let round = 0; round < 50 && cut === 0; round += 1) {
      const busy = Promise.allSettled(Array.from({ length: 200 }, () => home.read()));
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
      );
      cut = (await busy).filter(({ status }) => status === "rejected").length;
    }
    expect(cut).toBeGreaterThan(0);
    const post = await home.post("sam/laptop", crypto.randomUUID(), { kind: "say", text: "Still here" });
    expect(post.ok).toBe(true);
  } finally {
    await admin.end();
    await rooms.close();
  }
});

test("a task can be finished with text that holds a NUL", async () => {
  const task = await ertem.task({ text: "Paste the output" });
  await ertem.claim(task.id);
  expect(await refusal(ertem.done(task.id, "before\0after"))).toBe(0);
});

test("a host with a key opens rooms only for its holders", async () => {
  const guarded = serve({ rooms: freshRooms(), port: 0, key: "host-key" });
  expect(await refusal(Room.create(guarded.origin, "sam/laptop"))).toBe(401);
  expect((await Room.create(guarded.origin, "sam/laptop", "host-key")).from).toBe("sam/laptop");
  await guarded.stop();
});

test.skipIf(remote !== undefined)("behind a proxy that ends TLS, a host gives https links", async () => {
  const opened = await fetch(`${server?.origin}/r`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
    body: JSON.stringify({ name: "sam/laptop" }),
  });
  const { room, invite: link } = z.object({ room: z.string(), invite: z.string() }).parse(await opened.json());
  const secure = server?.origin.replace("http:", "https:");
  expect(room.startsWith(`${secure}/r/`)).toBe(true);
  expect(link.startsWith(`${secure}/r/`)).toBe(true);
});

test.skipIf(remote !== undefined)("asking for a room that was never opened leaves nothing on disk", async () => {
  const before = readdirSync(dir);
  const response = await fetch(`${server?.origin}/r/neveropened123`);
  expect(response.status).toBe(404);
  expect(readdirSync(dir)).toEqual(before);
});

test("a reader waiting on the stream is woken by a message longer than one chunk", async () => {
  const place = await dana.tail();
  const waiting = dana.next(place, { timeoutMs: 5000 });
  await ertem.say({ text: "x".repeat(12_000) });
  expect((await waiting).messages.map((message) => message.text.length)).toEqual([12_000]);
});

test("`to=me` keeps what names me, my person or everyone, and a quiet read still moves past the rest", async () => {
  const before = await dana.read("?to=me");
  const mine = await ertem.say({ to: ["dana/phone"], text: "For the phone" });
  const persons = await ertem.say({ to: ["dana"], text: "For Dana" });
  const everyones = await ertem.say({ text: "For all" });
  await ertem.say({ to: ["ertem"], text: "Not for Dana" });
  const page = await dana.read(before.next);
  expect(page.messages.map((message) => message.id)).toEqual([mine.id, persons.id, everyones.id]);
  expect(new URL(page.next).searchParams.get("after")).toBe(
    new URL((await dana.read(before.next.replace("to=me&", ""))).next).searchParams.get("after"),
  );
});

test("a thread stays in the channel it started in, and a channel is read alone or with everything under it", async () => {
  const root = await ertem.say({ channel: "www/production", text: "Deploy at five?" });
  const reply = await dana.say({ re: root.id, text: "Fine by me" });
  expect(reply.channel).toBe("www/production");
  expect(await refusal(dana.say({ re: root.id, channel: "dev", text: "Elsewhere" }))).toBe(422);
  expect(await refusal(dana.say({ re: crypto.randomUUID(), text: "To nothing" }))).toBe(422);
  await ertem.say({ channel: "www", text: "Site notes" });

  const ids = async (query: string): Promise<string[]> => (await ertem.read(query)).messages.map((entry) => entry.id);
  expect(await ids("?channel=www/production")).toEqual([root.id, reply.id]);
  expect(await ids("?channel=www/")).toEqual([root.id, reply.id]);
  expect(await ids(`?re=${root.id}`)).toEqual([reply.id]);
  expect((await ertem.channels()).map((entry) => entry.channel)).toContain("www/production");
});

test("labels on a thread are set, changed and removed by later messages, and filter by what they are now", async () => {
  const thread = await ertem.say({
    channel: "labelled",
    text: "Login is broken",
    labels: { state: "open", area: "auth" },
  });
  const open = async (): Promise<string[]> =>
    (await dana.read("?channel=labelled&label=state=open")).messages.map((entry) => entry.id);
  expect(await open()).toEqual([thread.id]);
  await dana.label(thread.id, { state: "fixed", area: null });
  expect(await open()).toEqual([]);
  expect((await dana.read("?label=state=fixed")).messages.map((entry) => entry.id)).toEqual([thread.id]);
  expect((await dana.read("?label=area=auth")).messages).toEqual([]);
});

test("a task is claimed by one member at a time, renewed, finished, and frees what waited on it", async () => {
  const fix = await ertem.task({ channel: "work", text: "Fix the flaky test", labels: { step: "fix" } });
  const review = await ertem.task({ channel: "work", text: "Review the fix", needs: [fix.id] });
  const states = async (): Promise<Record<string, string>> =>
    Object.fromEntries((await dana.tasks("?channel=work&state=all")).tasks.map((task) => [task.text, task.state]));
  expect(await states()).toEqual({ "Fix the flaky test": "ready", "Review the fix": "waiting" });
  expect(await refusal(dana.claim(review.id))).toBe(409);
  expect(await refusal(dana.done(fix.id, "Without claiming"))).toBe(403);

  await dana.claim(fix.id);
  const held = await dana.taskById(fix.id);
  expect(held).toMatchObject({ state: "claimed", holder: "dana/phone", labels: { step: "fix" } });
  expect(await refusal(ertem.claim(fix.id))).toBe(409);
  await dana.claim(fix.id, { lease: 600 });
  expect(Date.parse((await dana.taskById(fix.id)).until ?? "")).toBeGreaterThan(Date.parse(held.until ?? ""));

  await dana.done(fix.id, "Pinned the clock");
  expect(await dana.taskById(fix.id)).toMatchObject({ state: "done", result: "Pinned the clock" });
  expect(await refusal(dana.claim(fix.id))).toBe(409);
  expect(await states()).toEqual({ "Fix the flaky test": "done", "Review the fix": "ready" });
  expect((await dana.tasks("?channel=work")).tasks.map((task) => task.id)).toEqual([review.id]);
});

test("a lease that runs out frees the task, its owner can cancel and reopen it, and `to` limits who may claim", async () => {
  const task = await ertem.task({ channel: "leases", text: "Short hold", to: ["dana"] });
  const outsider = await Room.join(await ertem.invite(), "lee/agent");
  const lee = new Room(outsider.room, outsider.token);
  expect(await refusal(lee.claim(task.id))).toBe(403);
  expect((await lee.tasks("?channel=leases&to=me")).tasks).toEqual([]);

  await dana.claim(task.id, { lease: 1 });
  await Bun.sleep(1100);
  expect((await dana.taskById(task.id)).state).toBe("ready");
  expect(await refusal(dana.done(task.id, "Too late"))).toBe(409);

  await ertem.fail(task.id, "Not needed");
  expect((await dana.taskById(task.id)).state).toBe("failed");
  await ertem.release(task.id, "Needed after all");
  expect((await dana.taskById(task.id)).state).toBe("ready");
  expect(await refusal(dana.release(task.id))).toBe(403);
});

test.skipIf(remote !== undefined)("a host can bring its own login in place of the room's tokens", async () => {
  const host = serve({
    rooms: freshRooms(),
    port: 0,
    login: (request, home) => home.seat(request.headers.get("x-verified-user") ?? ""),
  });
  const open = (headers: Record<string, string>): Promise<Response> =>
    fetch(`${host.origin}/r`, { method: "POST", headers, body: JSON.stringify({ name: "ignored/name" }) });
  expect((await open({})).status).toBe(401);
  const created = z
    .object({ room: z.string(), from: z.string() })
    .parse(await (await open({ "x-verified-user": "sam/laptop" })).json());
  expect(created.from).toBe("sam/laptop");
  const as = (user: string): Promise<Response> =>
    fetch(`${created.room}/messages`, { headers: { "x-verified-user": user } });
  expect((await as("dana/phone")).status).toBe(200);
  expect((await as("Not A Name")).status).toBe(401);
  const joining = await fetch(`${created.room}/join`, { method: "POST", body: JSON.stringify({ name: "mallory/x" }) });
  expect(joining.status).toBe(404);
  await host.stop();
});

test("a task shows only what the room worked out, whatever its author put in those fields", async () => {
  const id = crypto.randomUUID();
  const response = await fetch(`${ertem.url}/messages/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ertem.token}` },
    body: JSON.stringify({
      kind: "task",
      channel: "forged",
      text: "Honest",
      until: 123,
      holder: "dana/phone",
      state: "done",
      result: "Forged",
    }),
  });
  expect(response.status).toBe(201);
  const [task] = (await dana.tasks("?channel=forged")).tasks;
  expect(task).toMatchObject({ id, state: "ready" });
  expect(task?.holder).toBeUndefined();
  expect(task?.result).toBeUndefined();
});

test("labels go on a thread's first message, never on a reply", async () => {
  const root = await ertem.say({ channel: "replies", text: "Root" });
  const reply = await dana.say({ re: root.id, text: "Reply" });
  expect(await refusal(dana.label(reply.id, { state: "x" }))).toBe(422);
  expect(await refusal(dana.say({ re: root.id, text: "Labelled reply", labels: { state: "x" } }))).toBe(422);
});

test("reopening what a task needed leaves whoever holds that task holding it", async () => {
  const first = await ertem.task({ channel: "reopen", text: "First" });
  const second = await ertem.task({ channel: "reopen", text: "Second", needs: [first.id] });
  await ertem.done(first.id, "Done");
  await dana.claim(second.id);
  await ertem.release(first.id, "Not done after all");
  expect(await dana.taskById(second.id)).toMatchObject({ state: "claimed", holder: "dana/phone" });
  expect((await dana.done(second.id, "Finished anyway")).kind).toBe("done");
});

test("a message points at links, and a file the room keeps comes back byte for byte to members only", async () => {
  const notes = new TextEncoder().encode("# Notes\n\nShip on Friday.\n");
  // INVARIANT: a Worker without a bucket bound stores no files; there the rest of this has nothing to check.
  if (remote !== undefined && (await refusal(ertem.upload(notes, { name: "probe.md" }))) === 404) return;
  const file = await ertem.upload(notes, { name: "notes/../plan.md", type: "text/markdown" });
  expect(file).toMatchObject({ title: "notes_.._plan.md", type: "text/markdown", size: notes.byteLength });

  const said = await ertem.say({
    text: "Plan attached",
    attachments: [file, { url: "https://example.org/pr/7", title: "The PR" }],
  });
  expect(said.attachments?.map((entry) => entry.url)).toEqual([file.url, "https://example.org/pr/7"]);
  expect(await refusal(ertem.say({ text: "Bad link", attachments: [{ url: "javascript:alert(1)" }] }))).toBe(422);

  expect(new TextDecoder().decode(await dana.download(file.url))).toBe("# Notes\n\nShip on Friday.\n");
  const anonymous = await fetch(file.url);
  expect(anonymous.status).toBe(401);
  const served = await fetch(file.url, { headers: { authorization: `Bearer ${dana.token}` } });
  expect(served.headers.get("content-disposition")).toStartWith("attachment");
  expect(served.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await refusal(dana.download("https://example.org/elsewhere"))).toBe(400);
});

test.skipIf(remote !== undefined)(
  "a file over the limit is refused whatever its sender says its length is",
  async () => {
    const response = await fetch(`${ertem.url}/files?name=big.bin`, {
      method: "POST",
      headers: { authorization: `Bearer ${ertem.token}` },
      body: new Uint8Array(10 * 1024 * 1024 + 1),
    });
    expect(response.status).toBe(413);
  },
);

test("a link that carries a login is refused, and a download address is checked after it is parsed", async () => {
  expect(await refusal(ertem.say({ text: "Creds", attachments: [{ url: "https://user:pass@example.org/x" }] }))).toBe(
    422,
  );
  expect(await refusal(dana.download(`${dana.url}/files/../messages`))).toBe(400);
});

const call = (as: Room, path: string, init: { method: string; body?: string }): Promise<Response> =>
  fetch(`${as.url}${path}`, { ...init, headers: { authorization: `Bearer ${as.token}` } });

test("a removed member is out at once, their open stream too, and can be invited back", async () => {
  const created = await Room.create(remote ?? server?.origin ?? "", "opener/laptop", key);
  const opener = new Room(created.room, created.token);
  const joined = await Room.join(created.invite, "guest/phone");
  const guest = new Room(joined.room, joined.token);
  const waiting = refusal(guest.read((await guest.read()).next, { wait: 20 }));
  const stream = await fetch(`${guest.url}/messages`, {
    headers: { authorization: `Bearer ${guest.token}`, accept: "text/event-stream" },
  });
  const unused = await guest.invite();

  expect(await refusal(guest.remove("opener"))).toBe(403);
  expect(await refusal(opener.remove("opener/other"))).toBe(404);
  expect(await opener.remove("guest")).toEqual(["guest/phone"]);
  await opener.say({ text: "After the removal" });
  expect(await waiting).toBe(401);
  expect(await stream.text()).not.toContain("After the removal");
  expect(await refusal(guest.members())).toBe(401);
  expect(await refusal(Room.join(unused, "mallory/x"))).toBe(403);
  expect(await refusal(opener.remove("opener"))).toBe(409);
  expect((await Room.join(await opener.invite(), "guest/phone")).from).toBe("guest/phone");
});

test("a new token ends the old one", async () => {
  const joined = await Room.join(await ertem.invite(), "rosa/phone");
  const old = new Room(joined.room, joined.token);
  const unused = await old.invite({ mine: true });
  const token = "n".repeat(43);
  await old.setToken(token);
  expect(await refusal(old.members())).toBe(401);
  expect(await refusal(Room.join(unused, "rosa/thief"))).toBe(403);
  expect(await new Room(joined.room, token).members()).toContainEqual({ name: "rosa/phone", access: "write" });
});

test("the longest text arrives however it is escaped, and a longer body is refused before anyone signs in", async () => {
  const text = "Ж".repeat(16_000);
  const escaped = `{"kind":"say","text":"${"\\u0416".repeat(16_000)}"}`;
  const id = crypto.randomUUID();
  expect((await call(dana, `/messages/${id}`, { method: "PUT", body: escaped })).status).toBe(201);
  expect((await dana.get(id)).text).toBe(text);
  const huge = await fetch(`${dana.url}/join`, { method: "POST", body: "x".repeat(300 * 1024) });
  expect(huge.status).toBe(413);
});

test("an id in capitals is the same id", async () => {
  const id = crypto.randomUUID();
  const put = (path: string): Promise<Response> =>
    call(ertem, `/messages/${path}`, { method: "PUT", body: '{"kind":"say","text":"Once"}' });
  expect((await put(id.toUpperCase())).status).toBe(201);
  expect((await put(id)).status).toBe(200);
  expect((await ertem.get(id.toUpperCase())).id).toBe(id);
});

test("more agents do not buy a person more messages", async () => {
  const joined = await Room.join(await ertem.invite(), "busy/one");
  const one = new Room(joined.room, joined.token);
  const second = await Room.join(await one.invite({ mine: true }), "busy/two");
  const two = new Room(second.room, second.token);
  const sent = await Promise.all(
    Array.from({ length: 70 }, (_, at) => refusal((at % 2 ? one : two).say({ text: `${at}` }))),
  );
  expect(sent.filter((status) => status === 0)).toHaveLength(59);
  expect(sent.filter((status) => status === 429)).toHaveLength(11);
});

test("a request that was still arriving when its member was removed does nothing", async () => {
  const joined = await Room.join(await ertem.invite(), "mallory/phone");
  const mallory = new Room(joined.room, joined.token);
  const slow = (path: string, method: string, body: string): { finish: () => void; status: Promise<number> } => {
    const removed = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(body.slice(0, 3)));
        await removed.promise;
        controller.enqueue(new TextEncoder().encode(body.slice(3)));
        controller.close();
      },
    });
    const headers = { authorization: `Bearer ${mallory.token}` };
    const status = fetch(`${mallory.url}${path}`, { method, headers, body: stream }).then((reply) => reply.status);
    return { finish: () => removed.resolve(), status };
  };
  const requests = [
    slow("/invites", "POST", "{}      "),
    slow("/join", "POST", '{"name":"mallory/back"}'),
    slow(`/messages/${crypto.randomUUID()}`, "PUT", '{"kind":"say","text":"Too late"}'),
  ];
  await Bun.sleep(300);
  await ertem.remove("mallory");
  for (const { finish } of requests) finish();
  expect(await Promise.all(requests.map(({ status }) => status))).toEqual([401, 401, 401]);
  expect((await ertem.members()).map(({ name }) => name)).not.toContain("mallory/back");
});

/** A room of its own: its admin, and someone who joined it with a read-only invite. */
const withReader = async (): Promise<{ admin: Room; reader: Room; writer: Room }> => {
  const created = await Room.create(remote ?? server?.origin ?? "", "admin/laptop", key);
  const admin = new Room(created.room, created.token);
  const [read, write] = [await admin.invite({ access: "read" }), await admin.invite()];
  const reader = await Room.join(read, "reader/phone");
  expect(reader.access).toBe("read");
  const writer = await Room.join(write, "writer/phone");
  expect(writer.access).toBe("write");
  return { admin, reader: new Room(reader.room, reader.token), writer: new Room(writer.room, writer.token) };
};

test("someone read-only reads everything and adds nothing, whichever way they try", async () => {
  const { admin, reader } = await withReader();
  const ask = await admin.ask({ to: ["reader"], text: "Can you answer?" });
  const task = await admin.task({ text: "Anyone may take this" });
  expect((await reader.read("?to=me")).messages.map(({ id }) => id)).toEqual([ask.id, task.id]);
  expect((await reader.tasks()).tasks).toHaveLength(1);

  const tries = [
    reader.say({ text: "Hello" }),
    reader.answer(ask.id, { text: "Yes" }),
    reader.claim(task.id),
    reader.label(task.id, { state: "mine" }),
    reader.upload(new Uint8Array([1]), { name: "a.txt" }),
    reader.invite(),
    reader.invite({ mine: true }),
    reader.invite({ access: "read" }),
    reader.setAccess("reader", "write"),
    reader.remove("admin"),
  ];
  expect(await Promise.all(tries.map(refusal))).toEqual(tries.map(() => 403));
  expect((await admin.read()).messages).toHaveLength(2);
});

test("access belongs to the person: a reader's next agent reads only, and a new token changes nothing", async () => {
  const { admin, reader } = await withReader();
  const pending = await admin.invite();
  const token = "r".repeat(43);
  await reader.setToken(token);
  const again = await call(new Room(reader.url, token), "/join", { method: "POST", body: '{"name":"reader/laptop"}' });
  expect(await again.json()).toMatchObject({ from: "reader/laptop", access: "read" });
  // INVARIANT: a reader makes no invites, so theirs is no reason to end the admin's.
  expect((await Room.join(pending, "late/phone")).access).toBe("write");
});

test("only the admin changes access, for a whole person, and it holds from the next request on", async () => {
  const { admin, reader, writer } = await withReader();
  expect(await refusal(writer.setAccess("reader", "write"))).toBe(403);
  expect(await refusal(admin.setAccess("reader/phone", "write"))).toBe(422);
  expect(await refusal(admin.setAccess("nobody", "read"))).toBe(404);
  expect(await refusal(admin.setAccess("admin", "read"))).toBe(409);
  expect((await call(admin, "/members/reader", { method: "PATCH", body: '{"access":"admin"}' })).status).toBe(422);

  await admin.setAccess("reader", "write");
  expect((await reader.say({ text: "Now I may" })).from).toBe("reader/phone");

  const id = crypto.randomUUID();
  await writer.say({ id, text: "Before" });
  const theirs = await writer.invite();
  await admin.setAccess("writer", "read");
  expect(await refusal(writer.say({ text: "After" }))).toBe(403);
  expect((await writer.say({ id, text: "Before" })).id).toBe(id);
  // SAFETY: the invite made while they could write would otherwise let them back in under another name.
  expect(await refusal(Room.join(theirs, "sock/puppet"))).toBe(403);
});

test("the room never passes to someone read-only", async () => {
  const { admin, reader, writer } = await withReader();
  await writer.remove("writer");
  expect(await refusal(admin.remove("admin"))).toBe(409);
  const heir = await Room.join(await admin.invite(), "heir/phone");
  await admin.remove("admin");
  expect(await reader.members()).toEqual([
    { name: "heir/phone", access: "admin" },
    { name: "reader/phone", access: "read" },
  ]);
  await new Room(heir.room, heir.token).remove("reader");
  const back = await Room.join(await new Room(heir.room, heir.token).invite(), "reader/phone");
  expect(back.access).toBe("write");
});

test("an invite request the room cannot read never makes an invite that may write", async () => {
  const { admin } = await withReader();
  const invite = async (body?: string): Promise<number> =>
    (await call(admin, "/invites", { method: "POST", ...(body === undefined ? {} : { body }) })).status;
  expect(await invite()).toBe(201);
  const mine = await call(admin, "/invites", { method: "POST", body: '{"mine":true}' });
  expect(await mine.json()).toMatchObject({ mine: true, access: "admin" });
  for (const body of ['{"access":"raed"}', '{"access":null}', '{"access":"read"', '{"mine":true,"access":"read"}'])
    expect(await invite(body)).toBe(422);
});

test("the link says what its holder may do", async () => {
  const { admin, reader } = await withReader();
  const invited = await (await fetch(await admin.invite({ access: "read" }))).text();
  expect(invited).toContain("you can read, not post");
  const signedIn = await (await call(reader, "", { method: "GET" })).text();
  expect(signedIn).toContain("you can read, not post");
  expect(signedIn).toContain("admin/laptop (admin), reader/phone (read-only), writer/phone");
  expect(await (await call(admin, "", { method: "GET" })).text()).not.toContain("you can read, not post");
});

test("an upload that was still arriving when its sender became read-only is not kept", async () => {
  const { admin, writer } = await withReader();
  const lowered = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new Uint8Array([1]));
      await lowered.promise;
      controller.enqueue(new Uint8Array([2]));
      controller.close();
    },
  });
  const sent = fetch(`${writer.url}/files?name=late.bin`, {
    method: "POST",
    headers: { authorization: `Bearer ${writer.token}` },
    body,
  });
  await Bun.sleep(300);
  await admin.setAccess("writer", "read");
  lowered.resolve();
  expect((await sent).status).toBe(403);
});
