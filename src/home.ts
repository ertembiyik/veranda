import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Access, Grant } from "./message.ts";
import {
  DERIVED,
  Draft,
  GENERAL,
  Id,
  Message,
  Name,
  MAX_FILE,
  PHASES,
  Task,
  addresses,
  isFor,
  isTaskEvent,
  person,
  stable,
} from "./message.ts";
import type { Sql, SqlRow, SqlValue, Store } from "./store.ts";
import type { Held } from "./tasks.ts";
import { prepare } from "./schema.ts";
import { step } from "./tasks.ts";

export interface Problem {
  status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429;
  type: string;
  title: string;
  detail: string;
  retryAfter?: number;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; problem: Problem };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (status: Problem["status"], type: string, title: string, detail: string): Outcome<never> => ({
  ok: false,
  problem: { status, type: `urn:rooms:problem:${type}`, title, detail },
});
/** For a caller who was removed while their request was still arriving or waiting. */
export const GONE: Problem = {
  status: 401,
  type: "urn:rooms:problem:no-token",
  title: "Token needed",
  detail: "You are no longer in this room.",
};
const noSuchMember = (): Outcome<never> =>
  fail(404, "no-such-member", "No such member", "Nobody here has that name. GET /members lists them.");

const ROWS = "SELECT seq, id, json FROM messages";
// INVARIANT: `dana/phone` is reached by an entry naming her, naming Dana, or by a message for everyone (`*`).
const FOR = "EXISTS (SELECT 1 FROM recipients WHERE recipients.seq = messages.seq AND name IN (?, ?, ?))";
const NEXT_FOR =
  "SELECT seq FROM (SELECT seq FROM recipients WHERE name = ? AND seq > ? ORDER BY seq LIMIT ?) AS next_for";
const LABELLED = "EXISTS (SELECT 1 FROM labels WHERE labels.id = messages.id AND key = ? AND value = ?)";
// INVARIANT: a task's phase, in the one place that reads it: finished, else held, else blocked by a need, else free.
// INVARIANT: held comes first, so reopening something a task needed never takes it from whoever is working on it.
const TASKS = `SELECT messages.seq AS seq, messages.json AS json, tasks.holder AS holder, tasks.until AS until,
  tasks.result AS result,
  CASE WHEN tasks.state != 'open' THEN tasks.state
    WHEN tasks.until > ? THEN 'claimed'
    WHEN EXISTS (SELECT 1 FROM needs JOIN tasks need ON need.id = needs.needed
      WHERE needs.task = tasks.id AND need.state != 'done') THEN 'waiting'
    ELSE 'ready' END AS phase
  FROM tasks JOIN messages ON messages.id = tasks.id`;
const UNANSWERED = "NOT EXISTS (SELECT 1 FROM messages reply WHERE reply.re = messages.id AND reply.kind = 'answer')";

/** What `re` on an answer or a take points at. An ask is answered exactly when the list holds an answer to it. */
type Target = { is: "nothing" } | { is: "open"; ask: Message } | { is: "answered"; ask: Message };
const hash = (secret: string): string => createHash("sha256").update(secret).digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Per person, so more agents do not buy more messages. */
export const POSTS_PER_MINUTE = 60;
const AGENTS_PER_PERSON = 20;
const LIVE_INVITES = 100;
export const MAX_STORED = 1024 * 1024 * 1024;
export const PAGE = 100;

export interface ReadQuery {
  after?: string | undefined;
  open?: boolean | undefined;
  re?: string | undefined;
  /** Only messages addressed to this member or to everyone. */
  to?: string | undefined;
  /** `dev` is that channel; `dev/` is everything under it. */
  channel?: string | undefined;
  /** Only threads whose first message carries every one of these now. */
  labels?: [key: string, value: string][] | undefined;
}

export interface TaskQuery extends Pick<ReadQuery, "after" | "to" | "channel" | "labels"> {
  /** One phase, or `all`. Left out: every task that is not done or failed. */
  state?: string | undefined;
}

const view = (row: SqlRow, stored: Message, labels: Record<string, string>): Task => {
  const phase = String(row.phase);
  const message = Object.fromEntries(Object.entries(stored).filter(([key]) => !DERIVED.some((own) => own === key)));
  return Task.parse({
    ...message,
    state: phase,
    labels,
    ...(row.holder !== null && phase !== "ready" && phase !== "waiting" ? { holder: row.holder } : {}),
    ...(phase === "claimed" ? { until: new Date(Number(row.until)).toISOString() } : {}),
    ...(row.result === null ? {} : { result: row.result }),
  });
};

type Cursor = { ok: true; value: number } | { ok: false; problem: Problem };

/** A message as the room stored it. `json` is served as it is: only `post` writes it, and it validates first. */
export interface Stored {
  seq: number;
  id: string;
  json: string;
}

export interface StoredFile {
  name: string;
  type: string;
  size: number;
}

export interface Page {
  messages: Stored[];
  cursor: string;
  /** How much news the room had when this page was read, for `nextNews`. */
  news: number;
}

/** What happens in a room, one call per transaction. This is all the rest of Veranda knows about a room's storage. */
export class Home {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #waiters = new Set<() => void>();
  #news = 0;
  #opened = false;

  private constructor(store: Store, now: () => number) {
    this.#store = store;
    this.#now = now;
  }

  static async over(store: Store, now: () => number = Date.now): Promise<Home> {
    await store.transaction("write", async (sql) => {
      await prepare(sql, store.dialect);
      await new Rules(sql, now).appointKeeper();
    });
    return new Home(store, now);
  }

  #read<T>(work: (room: Rules) => Promise<T>): Promise<T> {
    return this.#store.transaction("read", (sql) => work(new Rules(sql, this.#now)));
  }

  #write<T>(work: (room: Rules) => Promise<T>): Promise<T> {
    return this.#store.transaction("write", (sql) => work(new Rules(sql, this.#now)));
  }

  async exists(): Promise<boolean> {
    // INVARIANT: the last member cannot be removed, so a room that exists stays so.
    this.#opened ||= await this.#read((room) => room.exists());
    return this.#opened;
  }

  open(...input: Parameters<Rules["open"]>): ReturnType<Rules["open"]> {
    return this.#write((room) => room.open(...input));
  }

  invite(): Promise<string> {
    return this.#write((room) => room.invite());
  }

  inviteBy(...input: Parameters<Rules["inviteBy"]>): ReturnType<Rules["inviteBy"]> {
    return this.#write((room) => room.inviteBy(...input));
  }

  inviteGives(invite: string | undefined): Promise<Access | undefined> {
    return this.#read((room) => room.inviteGives(invite));
  }

  join(input: Parameters<Rules["join"]>[0]): ReturnType<Rules["join"]> {
    return this.#write((room) => room.join(input));
  }

  renewToken(...input: Parameters<Rules["renewToken"]>): ReturnType<Rules["renewToken"]> {
    return this.#write((room) => room.renewToken(...input));
  }

  member(token: string | undefined): Promise<string | undefined> {
    return this.#read((room) => room.member(token));
  }

  members(): ReturnType<Rules["members"]> {
    return this.#read((room) => room.members());
  }

  access(name: string): Promise<Access> {
    return this.#read((room) => room.access(name));
  }

  setAccess(...input: Parameters<Rules["setAccess"]>): ReturnType<Rules["setAccess"]> {
    return this.#write((room) => room.setAccess(...input));
  }

  async remove(by: string, target: string): Promise<Outcome<{ removed: string[] }>> {
    const outcome = await this.#write((room) => room.remove(by, target));
    // INVARIANT: whoever is waiting on this room asks again whether they are still in it.
    if (outcome.ok) this.#wake();
    return outcome;
  }

  async seat(name: string): Promise<string | undefined> {
    // INVARIANT: a caller who has a seat is only looked up: a login names them on every request and after every wait.
    if (await this.#read((room) => room.seated(name))) return name;
    return this.#write((room) => room.seat(name));
  }

  get(id: string): Promise<Message | undefined> {
    return this.#read((room) => room.get(id));
  }

  async post(from: string, id: string, body: unknown): Promise<Outcome<{ created: boolean; message: Message }>> {
    const outcome = await this.#write((room) => room.post(from, id, body));
    if (outcome.ok && outcome.value.created) this.#wake();
    return outcome;
  }

  async read(query: ReadQuery = {}): Promise<Outcome<Page>> {
    // INVARIANT: counted before the list is read: news that lands in between is looked at twice, never missed.
    const news = this.#news;
    const page = await this.#read((room) => room.read(query));
    return page.ok ? ok({ ...page.value, news }) : page;
  }

  seqOf(id: string): Promise<string | undefined> {
    return this.#read((room) => room.seqOf(id));
  }

  channels(): ReturnType<Rules["channels"]> {
    return this.#read((room) => room.channels());
  }

  tasks(query: TaskQuery = {}): ReturnType<Rules["tasks"]> {
    return this.#read((room) => room.tasks(query));
  }

  task(id: string): Promise<Task | undefined> {
    return this.#read((room) => room.task(id));
  }

  mayStore(from: string): Promise<Outcome<true>> {
    return this.#write((room) => room.mayStore(from));
  }

  addFile(file: Parameters<Rules["addFile"]>[0]): Promise<Outcome<string>> {
    return this.#write((room) => room.addFile(file));
  }

  dropFile(id: string): Promise<void> {
    return this.#write((room) => room.dropFile(id));
  }

  file(id: string): Promise<StoredFile | undefined> {
    return this.#read((room) => room.file(id));
  }

  #wake(): void {
    this.#news += 1;
    for (const wake of this.#waiters) wake();
  }

  /**
   * Resolves once there may be news since a page's `news`, or when the time runs out or the caller goes away. Where
   * other processes write to the room too, it resolves every so often so that the caller looks at the list again.
   */
  nextNews(since: number, ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.#news !== since) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(ms, this.#store.lookAgainMs ?? ms));
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

/** The room's rules, over one transaction. */
class Rules {
  readonly #sql: Sql;
  readonly #now: () => number;

  constructor(sql: Sql, now: () => number) {
    this.#sql = sql;
    this.#now = now;
  }

  async exists(): Promise<boolean> {
    return (await this.#sql.all("SELECT 1 FROM members LIMIT 1")).length > 0;
  }

  /** The first member of a new room. Fails once the room has anyone in it. */
  async open(name: string): Promise<Outcome<{ from: string; token: string; invite: string }>> {
    if (await this.exists())
      return fail(409, "room-exists", "Room exists", "This room already has members; join it instead.");
    const parsed = Name.safeParse(name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    return ok({
      from: parsed.data,
      token: await this.#admit(parsed.data),
      invite: await this.#invite(undefined, "write"),
    });
  }

  /** What someone in the room makes: an invite for someone new, or with `mine` for one more agent of theirs. */
  async inviteBy(from: string, options: { mine: boolean; access: Grant }): Promise<Outcome<string>> {
    return (
      (await this.#mayNotAdd(from)) ??
      (await this.#throttle(from)) ??
      ok(await this.#invite(options.mine ? person(from) : undefined, options.access))
    );
  }

  /** An invite the host itself makes, for someone new who may write. */
  async invite(): Promise<string> {
    return await this.#invite(undefined, "write");
  }

  async #invite(owner: string | undefined, access: Grant): Promise<string> {
    const value = secret();
    const now = this.#now();
    await this.#sql.run("DELETE FROM invites WHERE used = 1 OR expires <= ?", now);
    // INVARIANT: the oldest give way, so a member in a loop cannot fill the room's storage.
    await this.#sql.run(
      "DELETE FROM invites WHERE secret NOT IN (SELECT secret FROM invites ORDER BY expires DESC, rowid DESC LIMIT ?)",
      LIVE_INVITES - 1,
    );
    for (const table of ["invited", "reading"])
      await this.#sql.run(`DELETE FROM ${table} WHERE secret NOT IN (SELECT secret FROM invites)`);
    await this.#sql.run("INSERT INTO invites(secret, expires) VALUES (?, ?)", hash(value), now + INVITE_TTL_MS);
    if (owner !== undefined)
      await this.#sql.run("INSERT INTO invited(secret, person) VALUES (?, ?)", hash(value), owner);
    if (access === "read") await this.#sql.run("INSERT INTO reading(secret) VALUES (?)", hash(value));
    return value;
  }

  /**
   * A new token for a member, for when the old one may be known to someone else. The old one stops working, and so do
   * unused invites, which it may have been used to make. A member who sends the new token cannot lose it with the reply.
   */
  async renewToken(name: string, chosen?: string): Promise<Outcome<string>> {
    if (!(await this.seated(name))) return { ok: false, problem: GONE };
    if (chosen !== undefined && !/^[\w-]{43,200}$/.test(chosen))
      return fail(422, "weak-token", "Weak token", "A token is 43 to 200 random letters, digits, - or _.");
    const token = chosen ?? secret();
    const holder = await this.member(token);
    if (holder !== undefined && holder !== name)
      return fail(422, "weak-token", "Weak token", "Make a new random token and try again.");
    await this.#sql.run("UPDATE members SET token = ? WHERE name = ?", hash(token), name);
    await this.#endInvites(name);
    return ok(token);
  }

  /** Ends every unused invite, unless `by` could not have made any. */
  async #endInvites(by: string): Promise<void> {
    if ((await this.access(by)) === "read") return;
    for (const table of ["invites", "invited", "reading"]) await this.#sql.run(`DELETE FROM ${table}`);
  }

  /** The one place that says what someone may do here. It belongs to the person, so all their agents share it. */
  async access(name: string): Promise<Access> {
    const who = person(name);
    if (who === (await this.#keeper())) return "admin";
    return (await this.#sql.all("SELECT 1 FROM readers WHERE person = ?", who)).length > 0 ? "read" : "write";
  }

  async #keeper(): Promise<string | undefined> {
    const person = (await this.#sql.all("SELECT person FROM keeper"))[0]?.person;
    return typeof person === "string" ? person : undefined;
  }

  async seated(name: string): Promise<boolean> {
    return (await this.#sql.all("SELECT 1 FROM members WHERE name = ?", name)).length > 0;
  }

  /**
   * Why `from` may not add anything here, if they may not.
   * SAFETY: asked in the transaction that adds it. Who is calling was settled in an earlier one, and they may have been removed since.
   */
  async #mayNotAdd(from: string): Promise<Outcome<never> | undefined> {
    if (!(await this.seated(from))) return { ok: false, problem: GONE };
    if ((await this.access(from)) !== "read") return undefined;
    return fail(
      403,
      "read-only",
      "Read-only",
      `\`${person(from)}\` can read this room, but not post, take tasks, upload or invite. \`${await this.#keeper()}\`, its admin, can change that.`,
    );
  }

  /** The admin decides what everyone else may do. Lowering it ends unused invites: that person may have made some. */
  async setAccess(by: string, target: string, access: Grant): Promise<Outcome<{ name: string; access: Access }>> {
    if (!(await this.seated(by))) return { ok: false, problem: GONE };
    const keeper = await this.#keeper();
    if (person(by) !== keeper)
      return fail(403, "not-admin", "Not the admin", `Only \`${keeper}\`, this room's admin, changes access.`);
    if (target !== person(target))
      return fail(
        422,
        "not-a-person",
        "Not a person",
        `Access belongs to a person and all their agents: send \`${person(target)}\`.`,
      );
    if (!(await this.members()).some(({ name }) => person(name) === target)) return noSuchMember();
    if (target === keeper)
      return fail(409, "is-admin", "Is the admin", "The admin can always write. Change someone else's access.");
    if (access === "read") {
      await this.#endInvites(by);
      await this.#sql.run("INSERT INTO readers(person) VALUES (?) ON CONFLICT DO NOTHING", target);
    } else await this.#sql.run("DELETE FROM readers WHERE person = ?", target);
    return ok({ name: target, access });
  }

  /**
   * Takes away a member's access. `dana` removes Dana and every agent of hers. A person removes their own agents, and
   * the admin removes anyone. What they wrote stays, and unused invites end: a removed member may hold some.
   */
  async remove(by: string, target: string): Promise<Outcome<{ removed: string[] }>> {
    if (!(await this.seated(by))) return { ok: false, problem: GONE };
    const members = await this.members();
    const removed = members.map(({ name }) => name).filter((name) => addresses(target, name));
    const keeper = await this.#keeper();
    if (person(target) !== person(by) && person(by) !== keeper)
      return fail(
        403,
        "not-yours-to-remove",
        "Not yours to remove",
        `You can remove your own agents. Only \`${keeper}\`, this room's admin, can remove someone else.`,
      );
    if (removed.length === 0) return noSuchMember();
    const left = members.filter(({ name }) => !removed.includes(name));
    // INVARIANT: someone who may write always remains, so there is always an admin and never a read-only one.
    if (left.every(({ access }) => access === "read"))
      return fail(
        409,
        "last-member",
        "Last member",
        "A room keeps at least one member who can write. Invite someone, or let someone here write, first.",
      );
    for (const name of removed) await this.#sql.run("DELETE FROM members WHERE name = ?", name);
    await this.#endInvites(by);
    if (!left.some(({ name }) => person(name) === person(target)))
      await this.#sql.run("DELETE FROM readers WHERE person = ?", person(target));
    await this.appointKeeper();
    return ok({ removed });
  }

  /** The admin is whoever opened the room, or after them the longest-seated person who may write: always someone here, so nobody gets it by taking a name that was given up. */
  async appointKeeper(): Promise<void> {
    const keeper = await this.#keeper();
    const readers = await this.#readers();
    const seated = (await this.#sql.all("SELECT name FROM members ORDER BY rowid"))
      .map((row) => person(String(row.name)))
      .filter((name) => name === keeper || !readers.has(name));
    const [oldest] = seated;
    if (oldest === undefined || seated.some((name) => name === keeper)) return;
    await this.#sql.run("DELETE FROM keeper");
    await this.#sql.run("INSERT INTO keeper(person) VALUES (?)", oldest);
  }

  async #readers(): Promise<Set<string>> {
    return new Set((await this.#sql.all("SELECT person FROM readers")).map((row) => String(row.person)));
  }

  async member(token: string | undefined): Promise<string | undefined> {
    if (!token) return undefined;
    const [row] = await this.#sql.all("SELECT name FROM members WHERE token = ?", hash(token));
    const name = row?.name;
    return typeof name === "string" ? name : undefined;
  }

  async members(): Promise<{ name: string; access: Access }[]> {
    const keeper = await this.#keeper();
    const readers = await this.#readers();
    return (await this.#sql.all("SELECT name FROM members ORDER BY name")).map((row) => {
      const name = String(row.name);
      const who = person(name);
      return { name, access: who === keeper ? "admin" : readers.has(who) ? "read" : "write" };
    });
  }

  /** What an invite that still works lets its holder do, or nothing. */
  async inviteGives(invite: string | undefined): Promise<Access | undefined> {
    if (!invite) return undefined;
    const secretHash = hash(invite);
    const [live] = await this.#sql.all(
      `SELECT person, EXISTS (SELECT 1 FROM reading WHERE reading.secret = invites.secret) AS reads
        FROM invites LEFT JOIN invited ON invited.secret = invites.secret
        WHERE invites.secret = ? AND used = 0 AND expires > ?`,
      secretHash,
      this.#now(),
    );
    if (!live) return undefined;
    return live.person === null ? (live.reads === 1 ? "read" : "write") : await this.access(String(live.person));
  }

  /** A new person needs an invite. A further agent of a person already here needs that person's token or invite. */
  async join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Promise<Outcome<{ from: string; token: string; access: Access }>> {
    const joined = await this.#join(input);
    return joined.ok ? ok({ ...joined.value, access: await this.access(joined.value.from) }) : joined;
  }

  async #join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Promise<Outcome<{ from: string; token: string }>> {
    const parsed = Name.safeParse(input.name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    const name = parsed.data;
    const names = (await this.members()).map((member) => member.name);
    // SAFETY: who may join is settled before anything about existing names is said.
    const taken = (): Outcome<never> | undefined =>
      names.includes(name)
        ? fail(409, "name-taken", "Name taken", `\`${name}\` is already in this room. Pick another name.`)
        : undefined;

    if (input.sponsor !== undefined) {
      if (!names.includes(input.sponsor)) return { ok: false, problem: GONE };
      if (person(input.sponsor) !== person(name)) {
        return fail(
          403,
          "not-your-name",
          "Not your name",
          `Your token belongs to \`${person(input.sponsor)}\`, so it can only add \`${person(input.sponsor)}/<agent>\`.`,
        );
      }
      return taken() ?? (await this.#oneMore(name, names)) ?? ok({ from: name, token: await this.#admit(name) });
    }

    const access = await this.inviteGives(input.invite);
    if (access === undefined) {
      return fail(
        403,
        "bad-invite",
        "Invite not valid",
        "The invite is missing, used or expired. Ask a member for a new invite link.",
      );
    }
    const secretHash = hash(input.invite ?? "");
    const owner = (await this.#sql.all("SELECT person FROM invited WHERE secret = ?", secretHash))[0]?.person;
    if (owner !== undefined && owner !== person(name))
      return fail(
        403,
        "not-your-name",
        "Not your name",
        `This invite is for another agent of \`${owner}\`: join as \`${owner}/<agent>\`.`,
      );
    const refused = taken() ?? (await this.#oneMore(name, names));
    if (refused) return refused;
    if (owner === undefined && names.some((existing) => person(existing) === person(name))) {
      return fail(
        403,
        "person-taken",
        "Person already here",
        `\`${person(name)}\` is already in this room. Another agent of theirs needs an invite they made for it: \`veranda invite --mine\`, or POST /invites with {"mine":true}.`,
      );
    }
    await this.#sql.run("UPDATE invites SET used = 1 WHERE secret = ?", secretHash);
    if (access === "read")
      await this.#sql.run("INSERT INTO readers(person) VALUES (?) ON CONFLICT DO NOTHING", person(name));
    return ok({ from: name, token: await this.#admit(name) });
  }

  async #oneMore(name: string, names: string[]): Promise<Outcome<never> | undefined> {
    if (names.filter((other) => person(other) === person(name)).length < AGENTS_PER_PERSON) return undefined;
    return fail(
      409,
      "too-many-agents",
      "Too many agents",
      `\`${person(name)}\` has ${AGENTS_PER_PERSON} agents here already. Remove one first.`,
    );
  }

  async get(id: string): Promise<Message | undefined> {
    const [row] = await this.#rows(`${ROWS} WHERE id = ?`, id.toLowerCase());
    return row && Message.parse(JSON.parse(row.json));
  }

  async post(from: string, sentId: string, body: unknown): Promise<Outcome<{ created: boolean; message: Message }>> {
    const parsedId = Id.safeParse(sentId);
    if (!parsedId.success)
      return fail(
        422,
        "bad-id",
        "Invalid id",
        "The last path segment must be a UUID you generate, for example with `uuidgen`.",
      );
    const id = parsedId.data;
    const draft = Draft.safeParse(body);
    if (!draft.success) return fail(422, "bad-message", "Invalid message", z.prettifyError(draft.error));

    const stored = await this.get(id);
    if (stored) {
      const { id: _id, from: author, at: _at, ...content } = stored;
      const sent = { ...draft.data, channel: draft.data.channel ?? stored.channel };
      if (author === from && stable(content) === stable(sent)) return ok({ created: false, message: stored });
      return fail(
        409,
        "id-in-use",
        "Id already used",
        "A different message already has this id. Generate a new UUID for a new message.",
      );
    }

    const refusal = (await this.#mayNotAdd(from)) ?? (await this.#throttle(from));
    if (refusal) return refusal;

    const { kind, re, labels, needs } = draft.data;
    const now = this.#now();
    const parent = re === undefined ? undefined : await this.get(re);
    if (re !== undefined && !parent)
      return fail(
        422,
        "no-such-message",
        "No such message",
        `\`re\` must be the id of a message in this room; ${re} is not one.`,
      );
    const channel = parent?.channel ?? (parent ? GENERAL : (draft.data.channel ?? GENERAL));
    if (draft.data.channel !== undefined && draft.data.channel !== channel)
      return fail(
        422,
        "wrong-channel",
        "Wrong channel",
        `That thread is in \`${channel}\`. Leave \`channel\` out of a reply.`,
      );

    if (parent && (kind === "answer" || kind === "take")) {
      const refused = this.#respond(from, kind, await this.#target(parent), parent.id);
      if (refused) return refused;
    }
    let held: Held | undefined =
      kind === "task" ? { state: "open", holder: null, until: null, result: null } : undefined;
    if (parent && isTaskEvent(kind)) {
      const [row] = await this.#sql.all(`${TASKS} WHERE tasks.id = ?`, now, parent.id);
      if (!row)
        return fail(422, "no-such-task", "No such task", `\`re\` must be the id of a task; ${parent.id} is not one.`);
      const moved = step(
        {
          owner: parent.from,
          to: parent.to,
          phase: z.enum(PHASES).parse(row.phase),
          holder: row.holder === null ? null : String(row.holder),
          until: row.until === null ? null : Number(row.until),
        },
        { kind, from, text: draft.data.text, lease: draft.data.lease },
        now,
      );
      if (!moved.ok) return fail(...moved.refusal);
      held = moved.next;
    }
    for (const needed of needs ?? [])
      if (!(await this.task(needed)))
        return fail(
          422,
          "no-such-task",
          "No such task",
          `\`needs\` lists ids of tasks in this room; ${needed} is not one.`,
        );

    if (kind === "label" && parent?.re !== undefined)
      return fail(
        422,
        "not-a-thread",
        "Not a thread",
        `Labels belong to a thread's first message. ${parent.id} is a reply; label ${parent.re} instead.`,
      );
    const message: Message = { ...draft.data, channel, id, from, at: new Date(now).toISOString() };
    const [row] = await this.#sql.all(
      "INSERT INTO messages(id, json, kind, re, channel) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      id,
      JSON.stringify(message),
      kind,
      re ?? null,
      channel,
    );
    await this.#address(Number(row?.seq), draft.data.to);
    const labelled = kind === "label" && parent ? parent.id : id;
    for (const [key, value] of Object.entries(labels ?? {})) {
      if (value === null) await this.#sql.run("DELETE FROM labels WHERE id = ? AND key = ?", labelled, key);
      else
        await this.#sql.run(
          "INSERT INTO labels(id, key, value) VALUES (?, ?, ?) ON CONFLICT(id, key) DO UPDATE SET value = excluded.value",
          labelled,
          key,
          value,
        );
    }
    if (held)
      await this.#sql.run(
        `INSERT INTO tasks(id, state, holder, until, result) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
          SET state = excluded.state, holder = excluded.holder, until = excluded.until, result = excluded.result`,
        parent?.id ?? id,
        held.state,
        held.holder,
        held.until,
        held.result,
      );
    for (const needed of needs ?? [])
      await this.#sql.run("INSERT INTO needs(task, needed) VALUES (?, ?) ON CONFLICT DO NOTHING", id, needed);
    return ok({ created: true, message });
  }

  /** Tasks as they stand now, oldest first: the order a queue works them in. */
  async tasks(query: TaskQuery = {}): Promise<Outcome<{ tasks: Task[]; cursor: string; top: string }>> {
    const start = this.#after(query.after);
    if (!start.ok) return start;
    const state = query.state ?? "open";
    const wanted: readonly string[] = PHASES;
    if (state !== "open" && state !== "all" && !wanted.includes(state))
      return fail(400, "bad-state", "Invalid state", `\`state\` is one of ${PHASES.join(", ")}, or all.`);
    const where = ["messages.seq > ?"];
    const params: SqlValue[] = [this.#now(), start.value];
    this.#narrow(query, where, params);
    if (query.to !== undefined) {
      where.push(FOR);
      params.push("*", query.to, person(query.to));
    }
    // INVARIANT: an unfinished phase means an open task. `|| ''` keeps a later page walking on from its cursor, not from every open task.
    if (!["all", "done", "failed"].includes(state))
      where.push(query.after === undefined ? "tasks.state = 'open'" : "tasks.state || '' = 'open'");
    const phases =
      state === "all" ? "" : state === "open" ? "WHERE phase NOT IN ('done', 'failed')" : "WHERE phase = ?";
    const rows = await this.#sql.all(
      `SELECT * FROM (${TASKS} WHERE ${where.join(" AND ")}) AS standing ${phases} ORDER BY seq LIMIT ?`,
      ...params,
      ...(phases.endsWith("?") ? [state] : []),
      PAGE,
    );
    const reached = rows.length === PAGE ? Number(rows.at(-1)?.seq) : await this.#top();
    return ok({
      tasks: await this.#views(rows),
      cursor: `c${Math.max(start.value, reached).toString(36)}`,
      top: `c${(await this.#top()).toString(36)}`,
    });
  }

  async task(id: string): Promise<Task | undefined> {
    const [row] = await this.#sql.all(`${TASKS} WHERE tasks.id = ?`, this.#now(), id.toLowerCase());
    return row && (await this.#views([row]))[0];
  }

  async channels(): Promise<{ channel: string; messages: number }[]> {
    const rows = await this.#sql.all(
      "SELECT channel, COUNT(*) AS messages FROM messages GROUP BY channel ORDER BY channel",
    );
    return rows.map((row) => ({ channel: String(row.channel), messages: Number(row.messages) }));
  }

  /** Asked before a member's upload is read at all. It counts against the same limit as posting. */
  async mayStore(from: string): Promise<Outcome<true>> {
    const refused = await this.#mayNotAdd(from);
    if (refused) return refused;
    const stored = Number((await this.#sql.all("SELECT SUM(size) AS size FROM files"))[0]?.size ?? 0);
    if (stored + MAX_FILE > MAX_STORED)
      return fail(413, "room-full", "Room full", "This room holds as many files as it may. Attach a link instead.");
    return (await this.#throttle(from)) ?? ok(true);
  }

  /** Access is asked again here: it may have been lowered while the bytes were arriving. */
  async addFile(file: StoredFile & { by: string }): Promise<Outcome<string>> {
    const refused = await this.#mayNotAdd(file.by);
    if (refused) return refused;
    const id = crypto.randomUUID();
    await this.#sql.run(
      "INSERT INTO files(id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      file.name,
      file.type,
      file.size,
      file.by,
      this.#now(),
    );
    return ok(id);
  }

  /** For a file whose bytes never made it into storage. */
  async dropFile(id: string): Promise<void> {
    await this.#sql.run("DELETE FROM files WHERE id = ?", id);
  }

  async file(id: string): Promise<StoredFile | undefined> {
    const [row] = await this.#sql.all("SELECT name, type, size FROM files WHERE id = ?", id);
    return row && { name: String(row.name), type: String(row.type), size: Number(row.size) };
  }

  /** A login other than the room's own tokens names its caller here, and the room seats them. */
  async seat(name: string): Promise<string | undefined> {
    const parsed = Name.safeParse(name);
    if (!parsed.success) return undefined;
    if (!(await this.seated(parsed.data))) await this.#admit(parsed.data);
    return parsed.data;
  }

  /** Tasks as members see them. Their labels come in one query, however many there are. */
  async #views(rows: SqlRow[]): Promise<Task[]> {
    const messages = rows.map((row) => Message.parse(JSON.parse(String(row.json))));
    const labels = new Map<string, Record<string, string>>(messages.map(({ id }) => [id, {}]));
    if (messages.length > 0)
      for (const row of await this.#sql.all(
        `SELECT id, key, value FROM labels WHERE id IN (${messages.map(() => "?").join(", ")})`,
        ...labels.keys(),
      ))
        Object.assign(labels.get(String(row.id)) ?? {}, { [String(row.key)]: String(row.value) });
    return messages.map((message, at) => view(rows[at] ?? {}, message, labels.get(message.id) ?? {}));
  }

  #after(cursor: string | undefined): Cursor {
    if (cursor === undefined) return { ok: true, value: 0 };
    const value = Number.parseInt(cursor.replace(/^c/, ""), 36);
    if (/^c[0-9a-z]+$/.test(cursor) && Number.isSafeInteger(value)) return { ok: true, value };
    return fail(
      400,
      "bad-cursor",
      "Invalid cursor",
      'Use the `rel="next"` link from the previous response unchanged, or omit `after` to start from the beginning.',
    );
  }

  #narrow(query: Pick<ReadQuery, "after" | "channel" | "labels">, where: string[], params: SqlValue[]): void {
    if (query.channel?.endsWith("/")) {
      // INVARIANT: `|| ''` keeps a list with a cursor off the channel index, which reads and sorts every match in the room.
      const channel = query.after === undefined ? "channel" : "(channel || '')";
      where.push(`${channel} >= ? AND ${channel} < ?`);
      params.push(query.channel, `${query.channel.slice(0, -1)}0`);
    } else if (query.channel !== undefined) {
      where.push("channel = ?");
      params.push(query.channel);
    }
    for (const [key, value] of query.labels ?? []) {
      where.push(LABELLED);
      params.push(key, value);
    }
  }

  async read(query: ReadQuery): Promise<Outcome<Omit<Page, "news">>> {
    const start = this.#after(query.after);
    if (!start.ok) return start;
    let after = start.value;
    const where = ["seq > ?"];
    const params: SqlValue[] = [after];
    if (query.open) where.push(`kind = 'ask' AND ${UNANSWERED}`);
    if (query.re !== undefined) {
      where.push("re = ?");
      params.push(query.re.toLowerCase());
    }
    this.#narrow(query, where, params);
    if (query.to !== undefined) {
      const names = ["*", query.to, person(query.to)];
      if (where.length > 1) {
        where.push(FOR);
        params.push(...names);
      } else {
        // INVARIANT: nothing else narrows the list, so each name's own index gives its next page directly.
        where.push(`seq IN (${names.map(() => NEXT_FOR).join(" UNION ALL ")})`);
        params.push(...names.flatMap((name) => [name, after, PAGE]));
      }
    }
    const messages = await this.#rows(`${ROWS} WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...params, PAGE);
    // INVARIANT: a short page has seen the whole list, so the next read starts after all of it, not after the last match.
    const reached = messages.length === PAGE ? messages.at(-1)?.seq : await this.#top();
    after = Math.max(after, reached ?? 0);
    return ok({ messages, cursor: `c${after.toString(36)}` });
  }

  async seqOf(id: string): Promise<string | undefined> {
    const seq = (await this.#sql.all("SELECT seq FROM messages WHERE id = ?", id))[0]?.seq;
    return typeof seq === "number" ? `c${seq.toString(36)}` : undefined;
  }

  async #target(ask: Message): Promise<Target> {
    if (ask.kind !== "ask") return { is: "nothing" };
    const answered =
      (await this.#sql.all("SELECT 1 FROM messages WHERE re = ? AND kind = 'answer' LIMIT 1", ask.id)).length > 0;
    return { is: answered ? "answered" : "open", ask };
  }

  /** The one place that decides whether `from` may answer or take what `re` points at. */
  #respond(from: string, kind: "answer" | "take", target: Target, re: string): Outcome<never> | undefined {
    switch (target.is) {
      case "nothing":
        return fail(
          422,
          "no-such-ask",
          "No such ask",
          `\`re\` must be the id of an ask in this room; ${re} is not one.`,
        );
      case "answered":
        return fail(
          409,
          "ask-closed",
          "Ask already closed",
          "That ask has already been answered. Read it with `?re=<ask id>` to see the answer.",
        );
      case "open": {
        const withdrawing = kind === "answer" && target.ask.from === from;
        if (withdrawing || isFor(target.ask, from)) return undefined;
        return fail(
          403,
          "not-addressed",
          "Not addressed to you",
          `That ask is addressed to ${(target.ask.to ?? []).join(", ")}, not to \`${from}\`.`,
        );
      }
    }
  }

  async #admit(name: string): Promise<string> {
    const token = secret();
    await this.#sql.run("INSERT INTO members(name, token) VALUES (?, ?)", name, hash(token));
    await this.appointKeeper();
    return token;
  }

  /** Counts one more thing `from` does here, or says it is too soon. All of a person's agents share the count. */
  async #throttle(from: string): Promise<Outcome<never> | undefined> {
    const now = this.#now();
    const who = person(from);
    await this.#sql.run("DELETE FROM lately WHERE at <= ?", now - 60_000);
    const [recent] = await this.#sql.all(
      "SELECT COUNT(*) AS count, MIN(at) AS oldest FROM lately WHERE person = ?",
      who,
    );
    if (Number(recent?.count) >= POSTS_PER_MINUTE) {
      const retryAfter = Math.ceil((Number(recent?.oldest) + 60_000 - now) / 1000);
      return {
        ok: false,
        problem: {
          status: 429,
          type: "urn:rooms:problem:too-fast",
          title: "Too many messages",
          detail: `At most ${POSTS_PER_MINUTE} a minute from one person and all their agents. Retry in ${retryAfter} s.`,
          retryAfter,
        },
      };
    }
    await this.#sql.run("INSERT INTO lately(person, at) VALUES (?, ?)", who, now);
    return undefined;
  }

  async #address(seq: number, to: string[] | undefined): Promise<void> {
    for (const name of new Set(to ?? ["*"]))
      await this.#sql.run("INSERT INTO recipients(name, seq) VALUES (?, ?)", name, seq);
  }

  async #top(): Promise<number> {
    return Number((await this.#sql.all("SELECT MAX(seq) AS seq FROM messages"))[0]?.seq ?? 0);
  }

  async #rows(query: string, ...params: SqlValue[]): Promise<Stored[]> {
    return (await this.#sql.all(query, ...params)).map((row) => ({
      seq: Number(row.seq),
      id: String(row.id),
      json: String(row.json),
    }));
  }
}
