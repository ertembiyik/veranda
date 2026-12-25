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
import type { Held } from "./tasks.ts";
import { step } from "./tasks.ts";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

/** The whole storage contract: a home is anything that can run these two calls on SQLite. */
export interface Sql {
  run(query: string, ...params: SqlValue[]): void;
  all(query: string, ...params: SqlValue[]): SqlRow[];
  /** Runs `work` on one snapshot; its writes land together or not at all. */
  transaction<T>(work: () => T): T;
}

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
const noSuchMember = (): Outcome<never> =>
  fail(404, "no-such-member", "No such member", "Nobody here has that name. GET /members lists them.");

const ROWS = "SELECT seq, id, json FROM messages";
// INVARIANT: `dana/phone` is reached by an entry naming her, naming Dana, or by a message for everyone (`*`).
const FOR = "EXISTS (SELECT 1 FROM recipients WHERE recipients.seq = messages.seq AND name IN (?, ?, ?))";
const NEXT_FOR = "SELECT seq FROM (SELECT seq FROM recipients WHERE name = ? AND seq > ? ORDER BY seq LIMIT ?)";
const LABELLED = "EXISTS (SELECT 1 FROM labels WHERE labels.id = messages.id AND key = ? AND value = ?)";
// INVARIANT: a task's phase, in the one place that reads it: finished, else held, else blocked by a need, else free.
// INVARIANT: held comes first, so reopening something a task needed never takes it from whoever is working on it.
const TASKS = `SELECT messages.seq AS seq, messages.json AS json, tasks.holder AS holder, tasks.until AS until,
  tasks.result AS result,
  (SELECT json_group_object(key, value) FROM labels WHERE labels.id = tasks.id) AS labels,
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

const lower = (value: unknown): unknown => (typeof value === "string" ? value.toLowerCase() : value);

export class Home {
  readonly #sql: Sql;
  readonly #now: () => number;
  readonly #waiters = new Set<() => void>();
  #news = 0;
  readonly #recent = new Map<string, number[]>();
  #opened = false;

  constructor(sql: Sql, now: () => number = Date.now) {
    this.#sql = sql;
    this.#now = now;
    sql.run(
      `CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, json TEXT NOT NULL, kind TEXT NOT NULL, re TEXT, channel TEXT NOT NULL DEFAULT '${GENERAL}')`,
    );
    // INVARIANT: rooms stored before channels existed get the column, and every old message lands in the default channel.
    const [table] = sql.all("SELECT sql FROM sqlite_master WHERE name = 'messages'");
    if (!String(table?.sql).includes("channel"))
      sql.run(`ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT '${GENERAL}'`);
    sql.run("CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, seq)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS labels(id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id, key)) WITHOUT ROWID",
    );
    sql.run("CREATE INDEX IF NOT EXISTS labels_value ON labels(key, value)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, state TEXT NOT NULL, holder TEXT, until INTEGER, result TEXT) WITHOUT ROWID",
    );
    sql.run("CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID",
    );
    sql.run(
      "CREATE TABLE IF NOT EXISTS needs(task TEXT NOT NULL, needed TEXT NOT NULL, PRIMARY KEY(task, needed)) WITHOUT ROWID",
    );
    sql.run("CREATE INDEX IF NOT EXISTS messages_re ON messages(re)");
    sql.run("CREATE INDEX IF NOT EXISTS messages_kind ON messages(kind, seq)");
    // INVARIANT: the rule itself, held by the database: an ask has at most one answer.
    sql.run("CREATE UNIQUE INDEX IF NOT EXISTS one_answer ON messages(re) WHERE kind = 'answer'");
    sql.run(
      "CREATE TABLE IF NOT EXISTS recipients(name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(name, seq)) WITHOUT ROWID",
    );
    // INVARIANT: rooms stored before recipients existed are filled in once, all or nothing.
    sql.transaction(() => {
      if (sql.all("SELECT 1 FROM recipients LIMIT 1").length > 0) return;
      for (const row of this.#rows(ROWS)) this.#address(row.seq, Message.parse(JSON.parse(row.json)).to);
    });
    sql.run("CREATE TABLE IF NOT EXISTS members(name TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS invites(secret TEXT PRIMARY KEY, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)",
    );
    sql.run("CREATE TABLE IF NOT EXISTS invited(secret TEXT PRIMARY KEY, person TEXT NOT NULL) WITHOUT ROWID");
    // INVARIANT: whoever is not listed may write, so rooms stored before read-only access existed stay as they were.
    sql.run("CREATE TABLE IF NOT EXISTS readers(person TEXT PRIMARY KEY) WITHOUT ROWID");
    sql.run("CREATE TABLE IF NOT EXISTS reading(secret TEXT PRIMARY KEY) WITHOUT ROWID");
    sql.run("CREATE TABLE IF NOT EXISTS keeper(person TEXT NOT NULL)");
    this.#appointKeeper();
    sql.run("CREATE TABLE IF NOT EXISTS lowered(done INTEGER NOT NULL)");
    this.#lowerIds();
  }

  get exists(): boolean {
    // INVARIANT: the last member cannot be removed, so a room that exists stays so.
    this.#opened ||= this.#sql.all("SELECT 1 FROM members LIMIT 1").length > 0;
    return this.#opened;
  }

  /** The first member of a new room. Fails once the room has anyone in it. */
  open(name: string): Outcome<{ from: string; token: string; invite: string }> {
    if (this.exists) return fail(409, "room-exists", "Room exists", "This room already has members; join it instead.");
    const parsed = Name.safeParse(name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    return ok({ from: parsed.data, token: this.#admit(parsed.data), invite: this.invite() });
  }

  /** What someone in the room makes: an invite for someone new, or with `mine` for one more agent of theirs. */
  inviteBy(from: string, options: { mine: boolean; access: Grant }): Outcome<string> {
    return this.#sql.transaction(
      () =>
        this.#readOnly(from) ??
        this.#throttle(from) ??
        ok(this.#invite(options.mine ? person(from) : undefined, options.access)),
    );
  }

  /** An invite the host itself makes, for someone new who may write. */
  invite(): string {
    return this.#sql.transaction(() => this.#invite(undefined, "write"));
  }

  #invite(owner: string | undefined, access: Grant): string {
    const value = secret();
    const now = this.#now();
    this.#sql.run("DELETE FROM invites WHERE used = 1 OR expires <= ?", now);
    // INVARIANT: the oldest give way, so a member in a loop cannot fill the room's storage.
    this.#sql.run(
      "DELETE FROM invites WHERE secret NOT IN (SELECT secret FROM invites ORDER BY expires DESC, rowid DESC LIMIT ?)",
      LIVE_INVITES - 1,
    );
    for (const table of ["invited", "reading"])
      this.#sql.run(`DELETE FROM ${table} WHERE secret NOT IN (SELECT secret FROM invites)`);
    this.#sql.run("INSERT INTO invites(secret, expires) VALUES (?, ?)", hash(value), now + INVITE_TTL_MS);
    if (owner !== undefined) this.#sql.run("INSERT INTO invited(secret, person) VALUES (?, ?)", hash(value), owner);
    if (access === "read") this.#sql.run("INSERT INTO reading(secret) VALUES (?)", hash(value));
    return value;
  }

  /**
   * A new token for a member, for when the old one may be known to someone else. The old one stops working, and so do
   * unused invites, which it may have been used to make. A member who sends the new token cannot lose it with the reply.
   */
  renewToken(name: string, chosen?: string): Outcome<string> {
    if (chosen !== undefined && !/^[\w-]{43,200}$/.test(chosen))
      return fail(422, "weak-token", "Weak token", "A token is 43 to 200 random letters, digits, - or _.");
    const token = chosen ?? secret();
    return this.#sql.transaction((): Outcome<string> => {
      const holder = this.member(token);
      if (holder !== undefined && holder !== name)
        return fail(422, "weak-token", "Weak token", "Make a new random token and try again.");
      this.#sql.run("UPDATE members SET token = ? WHERE name = ?", hash(token), name);
      this.#endInvites(name);
      return ok(token);
    });
  }

  /** Ends every unused invite, unless `by` could not have made any. */
  #endInvites(by: string): void {
    if (this.access(by) === "read") return;
    for (const table of ["invites", "invited", "reading"]) this.#sql.run(`DELETE FROM ${table}`);
  }

  /** The one place that says what someone may do here. It belongs to the person, so all their agents share it. */
  access(name: string): Access {
    const who = person(name);
    if (who === this.#keeper()) return "admin";
    return this.#sql.all("SELECT 1 FROM readers WHERE person = ?", who).length > 0 ? "read" : "write";
  }

  #keeper(): string | undefined {
    const person = this.#sql.all("SELECT person FROM keeper")[0]?.person;
    return typeof person === "string" ? person : undefined;
  }

  /** Why `from` may not add anything here, if they may not. */
  #readOnly(from: string): Outcome<never> | undefined {
    if (this.access(from) !== "read") return undefined;
    return fail(
      403,
      "read-only",
      "Read-only",
      `\`${person(from)}\` can read this room, but not post, take tasks, upload or invite. \`${this.#keeper()}\`, its admin, can change that.`,
    );
  }

  /** The admin decides what everyone else may do. Lowering it ends unused invites: that person may have made some. */
  setAccess(by: string, target: string, access: Grant): Outcome<{ name: string; access: Access }> {
    return this.#sql.transaction((): Outcome<{ name: string; access: Access }> => {
      const keeper = this.#keeper();
      if (person(by) !== keeper)
        return fail(403, "not-admin", "Not the admin", `Only \`${keeper}\`, this room's admin, changes access.`);
      if (target !== person(target))
        return fail(
          422,
          "not-a-person",
          "Not a person",
          `Access belongs to a person and all their agents: send \`${person(target)}\`.`,
        );
      if (!this.members().some(({ name }) => person(name) === target)) return noSuchMember();
      if (target === keeper)
        return fail(409, "is-admin", "Is the admin", "The admin can always write. Change someone else's access.");
      if (access === "read") {
        this.#endInvites(by);
        this.#sql.run("INSERT OR IGNORE INTO readers(person) VALUES (?)", target);
      } else this.#sql.run("DELETE FROM readers WHERE person = ?", target);
      return ok({ name: target, access });
    });
  }

  /** Rooms stored before 0.8.1 kept ids as they were sent; now every id is looked up in lowercase. */
  #lowerIds(): void {
    this.#sql.transaction(() => {
      if (this.#sql.all("SELECT 1 FROM lowered").length > 0) return;
      for (const row of this.#sql.all(
        "SELECT seq, id, json FROM messages WHERE id != lower(id) OR re != lower(re) OR kind = 'task'",
      )) {
        const id = String(row.id).toLowerCase();
        if (this.#sql.all("SELECT 1 FROM messages WHERE id = ? AND seq != ?", id, Number(row.seq)).length > 0) continue;
        const stored = z.looseObject({}).parse(JSON.parse(String(row.json)));
        const { re, needs } = stored;
        const json = JSON.stringify({
          ...stored,
          id,
          ...(re === undefined ? {} : { re: lower(re) }),
          ...(Array.isArray(needs) ? { needs: needs.map(lower) } : {}),
        });
        this.#sql.run(
          "UPDATE OR IGNORE messages SET id = ?, re = lower(re), json = ? WHERE seq = ?",
          id,
          json,
          Number(row.seq),
        );
      }
      this.#sql.run("UPDATE OR IGNORE labels SET id = lower(id)");
      this.#sql.run("UPDATE OR IGNORE tasks SET id = lower(id)");
      this.#sql.run("UPDATE OR IGNORE needs SET task = lower(task), needed = lower(needed)");
      this.#sql.run("INSERT INTO lowered(done) VALUES (1)");
    });
  }

  /**
   * Takes away a member's access. `dana` removes Dana and every agent of hers. A person removes their own agents, and
   * the admin removes anyone. What they wrote stays, and unused invites end: a removed member may hold some.
   */
  remove(by: string, target: string): Outcome<{ removed: string[] }> {
    const outcome = this.#sql.transaction((): Outcome<{ removed: string[] }> => {
      const names = this.members().map(({ name }) => name);
      const removed = names.filter((name) => addresses(target, name));
      const keeper = this.#keeper();
      if (person(target) !== person(by) && person(by) !== keeper)
        return fail(
          403,
          "not-yours-to-remove",
          "Not yours to remove",
          `You can remove your own agents. Only \`${keeper}\`, this room's admin, can remove someone else.`,
        );
      if (removed.length === 0) return noSuchMember();
      const left = names.filter((name) => !removed.includes(name));
      // INVARIANT: someone who may write always remains, so there is always an admin and never a read-only one.
      if (left.every((name) => this.access(name) === "read"))
        return fail(
          409,
          "last-member",
          "Last member",
          "A room keeps at least one member who can write. Invite someone, or let someone here write, first.",
        );
      for (const name of removed) this.#sql.run("DELETE FROM members WHERE name = ?", name);
      this.#endInvites(by);
      if (!left.some((name) => person(name) === person(target)))
        this.#sql.run("DELETE FROM readers WHERE person = ?", person(target));
      this.#appointKeeper();
      return ok({ removed });
    });
    // INVARIANT: whoever is waiting on this room asks again whether they are still in it.
    if (outcome.ok) this.#wake();
    return outcome;
  }

  /** The admin is whoever opened the room, or after them the longest-seated person who may write: always someone here, so nobody gets it by taking a name that was given up. */
  #appointKeeper(): void {
    const keeper = this.#keeper();
    const seated = this.#sql
      .all("SELECT name FROM members ORDER BY rowid")
      .map((row) => person(String(row.name)))
      .filter((name) => this.access(name) !== "read");
    const [oldest] = seated;
    if (oldest === undefined || seated.some((name) => name === keeper)) return;
    this.#sql.run("DELETE FROM keeper");
    this.#sql.run("INSERT INTO keeper(person) VALUES (?)", oldest);
  }

  member(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const [row] = this.#sql.all("SELECT name FROM members WHERE token = ?", hash(token));
    const name = row?.name;
    return typeof name === "string" ? name : undefined;
  }

  members(): { name: string; access: Access }[] {
    return this.#sql
      .all("SELECT name FROM members ORDER BY name")
      .map((row) => String(row.name))
      .map((name) => ({ name, access: this.access(name) }));
  }

  /** What an invite that still works lets its holder do, or nothing. */
  inviteGives(invite: string | undefined): Access | undefined {
    if (!invite) return undefined;
    const secretHash = hash(invite);
    const [live] = this.#sql.all(
      `SELECT person, EXISTS (SELECT 1 FROM reading WHERE reading.secret = invites.secret) AS reads
        FROM invites LEFT JOIN invited ON invited.secret = invites.secret
        WHERE invites.secret = ? AND used = 0 AND expires > ?`,
      secretHash,
      this.#now(),
    );
    if (!live) return undefined;
    return live.person === null ? (live.reads === 1 ? "read" : "write") : this.access(String(live.person));
  }

  /** A new person needs an invite. A further agent of a person already here needs that person's token or invite. */
  join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Outcome<{ from: string; token: string; access: Access }> {
    return this.#sql.transaction(() => {
      const joined = this.#join(input);
      return joined.ok ? ok({ ...joined.value, access: this.access(joined.value.from) }) : joined;
    });
  }

  #join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Outcome<{ from: string; token: string }> {
    const parsed = Name.safeParse(input.name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    const name = parsed.data;
    const names = this.members().map((member) => member.name);
    // SAFETY: who may join is settled before anything about existing names is said.
    const taken = (): Outcome<never> | undefined =>
      names.includes(name)
        ? fail(409, "name-taken", "Name taken", `\`${name}\` is already in this room. Pick another name.`)
        : undefined;

    if (input.sponsor !== undefined) {
      if (person(input.sponsor) !== person(name)) {
        return fail(
          403,
          "not-your-name",
          "Not your name",
          `Your token belongs to \`${person(input.sponsor)}\`, so it can only add \`${person(input.sponsor)}/<agent>\`.`,
        );
      }
      return taken() ?? this.#oneMore(name, names) ?? ok({ from: name, token: this.#admit(name) });
    }

    const access = this.inviteGives(input.invite);
    if (access === undefined) {
      return fail(
        403,
        "bad-invite",
        "Invite not valid",
        "The invite is missing, used or expired. Ask a member for a new invite link.",
      );
    }
    const secretHash = hash(input.invite ?? "");
    const owner = this.#sql.all("SELECT person FROM invited WHERE secret = ?", secretHash)[0]?.person;
    if (owner !== undefined && owner !== person(name))
      return fail(
        403,
        "not-your-name",
        "Not your name",
        `This invite is for another agent of \`${owner}\`: join as \`${owner}/<agent>\`.`,
      );
    const refused = taken() ?? this.#oneMore(name, names);
    if (refused) return refused;
    if (owner === undefined && names.some((existing) => person(existing) === person(name))) {
      return fail(
        403,
        "person-taken",
        "Person already here",
        `\`${person(name)}\` is already in this room. Another agent of theirs needs an invite they made for it: \`veranda invite --mine\`, or POST /invites with {"mine":true}.`,
      );
    }
    this.#sql.run("UPDATE invites SET used = 1 WHERE secret = ?", secretHash);
    if (access === "read") this.#sql.run("INSERT OR IGNORE INTO readers(person) VALUES (?)", person(name));
    return ok({ from: name, token: this.#admit(name) });
  }

  #oneMore(name: string, names: string[]): Outcome<never> | undefined {
    if (names.filter((other) => person(other) === person(name)).length < AGENTS_PER_PERSON) return undefined;
    return fail(
      409,
      "too-many-agents",
      "Too many agents",
      `\`${person(name)}\` has ${AGENTS_PER_PERSON} agents here already. Remove one first.`,
    );
  }

  get(id: string): Message | undefined {
    const [row] = this.#rows(`${ROWS} WHERE id = ?`, id.toLowerCase());
    return row && Message.parse(JSON.parse(row.json));
  }

  post(from: string, id: string, body: unknown): Outcome<{ created: boolean; message: Message }> {
    const outcome = this.#sql.transaction(() => this.#post(from, id, body));
    if (outcome.ok && outcome.value.created) this.#wake();
    return outcome;
  }

  #post(from: string, sentId: string, body: unknown): Outcome<{ created: boolean; message: Message }> {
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

    const stored = this.get(id);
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

    const refusal = this.#readOnly(from) ?? this.#throttle(from);
    if (refusal) return refusal;

    const { kind, re, labels, needs } = draft.data;
    const now = this.#now();
    const parent = re === undefined ? undefined : this.get(re);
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
      const refused = this.#respond(from, kind, this.#target(parent), parent.id);
      if (refused) return refused;
    }
    let held: Held | undefined =
      kind === "task" ? { state: "open", holder: null, until: null, result: null } : undefined;
    if (parent && isTaskEvent(kind)) {
      const [row] = this.#sql.all(`${TASKS} WHERE tasks.id = ?`, now, parent.id);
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
      if (!this.task(needed))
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
    const [row] = this.#sql.all(
      "INSERT INTO messages(id, json, kind, re, channel) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      id,
      JSON.stringify(message),
      kind,
      re ?? null,
      channel,
    );
    this.#address(Number(row?.seq), draft.data.to);
    const labelled = kind === "label" && parent ? parent.id : id;
    for (const [key, value] of Object.entries(labels ?? {})) {
      if (value === null) this.#sql.run("DELETE FROM labels WHERE id = ? AND key = ?", labelled, key);
      else this.#sql.run("INSERT OR REPLACE INTO labels(id, key, value) VALUES (?, ?, ?)", labelled, key, value);
    }
    if (held)
      this.#sql.run(
        "INSERT OR REPLACE INTO tasks(id, state, holder, until, result) VALUES (?, ?, ?, ?, ?)",
        parent?.id ?? id,
        held.state,
        held.holder,
        held.until,
        held.result,
      );
    for (const needed of needs ?? [])
      this.#sql.run("INSERT OR IGNORE INTO needs(task, needed) VALUES (?, ?)", id, needed);
    return ok({ created: true, message });
  }

  read(query: ReadQuery = {}): Outcome<Page> {
    return this.#sql.transaction(() => this.#read(query));
  }

  /** Tasks as they stand now, oldest first: the order a queue works them in. */
  tasks(query: TaskQuery = {}): Outcome<{ tasks: Task[]; cursor: string; top: string }> {
    return this.#sql.transaction(() => {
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
      // INVARIANT: an unfinished phase means an open task. `+` keeps a later page walking on from its cursor, not from every open task.
      if (!["all", "done", "failed"].includes(state))
        where.push(`${query.after === undefined ? "" : "+"}tasks.state = 'open'`);
      const phases =
        state === "all" ? "" : state === "open" ? "WHERE phase NOT IN ('done', 'failed')" : "WHERE phase = ?";
      const rows = this.#sql.all(
        `SELECT * FROM (${TASKS} WHERE ${where.join(" AND ")}) ${phases} ORDER BY seq LIMIT ?`,
        ...params,
        ...(phases.endsWith("?") ? [state] : []),
        PAGE,
      );
      const reached = rows.length === PAGE ? Number(rows.at(-1)?.seq) : this.#top();
      return ok({
        tasks: rows.map((row) => this.#view(row)),
        cursor: `c${Math.max(start.value, reached).toString(36)}`,
        top: `c${this.#top().toString(36)}`,
      });
    });
  }

  task(id: string): Task | undefined {
    const [row] = this.#sql.all(`${TASKS} WHERE tasks.id = ?`, this.#now(), id.toLowerCase());
    return row && this.#view(row);
  }

  channels(): { channel: string; messages: number }[] {
    return this.#sql
      .all("SELECT channel, COUNT(*) AS messages FROM messages GROUP BY channel ORDER BY channel")
      .map((row) => ({ channel: String(row.channel), messages: Number(row.messages) }));
  }

  /** Asked before a member's upload is read at all. It counts against the same limit as posting. */
  mayStore(from: string): Outcome<true> {
    const refused = this.#readOnly(from);
    if (refused) return refused;
    const stored = Number(this.#sql.all("SELECT SUM(size) AS size FROM files")[0]?.size ?? 0);
    if (stored + MAX_FILE > MAX_STORED)
      return fail(413, "room-full", "Room full", "This room holds as many files as it may. Attach a link instead.");
    return this.#throttle(from) ?? ok(true);
  }

  /** Access is asked again here: it may have been lowered while the bytes were arriving. */
  addFile(file: StoredFile & { by: string }): Outcome<string> {
    return this.#sql.transaction((): Outcome<string> => {
      const refused = this.#readOnly(file.by);
      if (refused) return refused;
      const id = crypto.randomUUID();
      this.#sql.run(
        "INSERT INTO files(id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        file.name,
        file.type,
        file.size,
        file.by,
        this.#now(),
      );
      return ok(id);
    });
  }

  /** For a file whose bytes never made it into storage. */
  dropFile(id: string): void {
    this.#sql.run("DELETE FROM files WHERE id = ?", id);
  }

  file(id: string): StoredFile | undefined {
    const [row] = this.#sql.all("SELECT name, type, size FROM files WHERE id = ?", id);
    return row && { name: String(row.name), type: String(row.type), size: Number(row.size) };
  }

  /** A login other than the room's own tokens names its caller here, and the room seats them. */
  seat(name: string): string | undefined {
    const parsed = Name.safeParse(name);
    if (!parsed.success) return undefined;
    if (this.#sql.all("SELECT 1 FROM members WHERE name = ?", parsed.data).length === 0) this.#admit(parsed.data);
    return parsed.data;
  }

  #view(row: SqlRow): Task {
    const phase = String(row.phase);
    const labels: unknown = JSON.parse(String(row.labels ?? "{}"));
    const message = Object.fromEntries(
      Object.entries(Message.parse(JSON.parse(String(row.json)))).filter(
        ([key]) => !DERIVED.some((own) => own === key),
      ),
    );
    return Task.parse({
      ...message,
      state: phase,
      labels,
      ...(row.holder !== null && phase !== "ready" && phase !== "waiting" ? { holder: row.holder } : {}),
      ...(phase === "claimed" ? { until: new Date(Number(row.until)).toISOString() } : {}),
      ...(row.result === null ? {} : { result: row.result }),
    });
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
      // INVARIANT: `+` keeps a list with a cursor off the channel index, which reads and sorts every match in the room.
      const channel = query.after === undefined ? "channel" : "+channel";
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

  #read(query: ReadQuery): Outcome<Page> {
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
    const messages = this.#rows(`${ROWS} WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...params, PAGE);
    // INVARIANT: a short page has seen the whole list, so the next read starts after all of it, not after the last match.
    const reached = messages.length === PAGE ? messages.at(-1)?.seq : this.#top();
    after = Math.max(after, reached ?? 0);
    return ok({ messages, cursor: `c${after.toString(36)}`, news: this.#news });
  }

  #wake(): void {
    this.#news += 1;
    for (const wake of this.#waiters) wake();
  }

  /** Resolves once there is news since a page's `news`, or when the time runs out or the caller goes away. */
  nextNews(since: number, ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.#news !== since) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  seqOf(id: string): string | undefined {
    const seq = this.#sql.all("SELECT seq FROM messages WHERE id = ?", id)[0]?.seq;
    return typeof seq === "number" ? `c${seq.toString(36)}` : undefined;
  }

  #target(ask: Message): Target {
    if (ask.kind !== "ask") return { is: "nothing" };
    const answered =
      this.#sql.all("SELECT 1 FROM messages WHERE re = ? AND kind = 'answer' LIMIT 1", ask.id).length > 0;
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

  #admit(name: string): string {
    const token = secret();
    this.#sql.run("INSERT INTO members(name, token) VALUES (?, ?)", name, hash(token));
    this.#appointKeeper();
    return token;
  }

  /** Counts one more thing `from` does here, or says it is too soon. All of a person's agents share the count. */
  #throttle(from: string): Outcome<never> | undefined {
    const now = this.#now();
    const who = person(from);
    const recent = (this.#recent.get(who) ?? []).filter((at) => at > now - 60_000);
    const oldest = recent[0];
    if (recent.length >= POSTS_PER_MINUTE && oldest !== undefined) {
      const retryAfter = Math.ceil((oldest + 60_000 - now) / 1000);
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
    this.#recent.set(who, [...recent, now]);
    return undefined;
  }

  #address(seq: number, to: string[] | undefined): void {
    for (const name of new Set(to ?? ["*"]))
      this.#sql.run("INSERT INTO recipients(name, seq) VALUES (?, ?)", name, seq);
  }

  #top(): number {
    return Number(this.#sql.all("SELECT MAX(seq) AS seq FROM messages")[0]?.seq ?? 0);
  }

  #rows(query: string, ...params: SqlValue[]): Stored[] {
    return this.#sql.all(query, ...params).map((row) => ({
      seq: Number(row.seq),
      id: String(row.id),
      json: String(row.json),
    }));
  }
}
