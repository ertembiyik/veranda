import { z } from "zod";
import type { Attachment, Grant, KINDS } from "./message.ts";
import { Access, Channel, MAX_WAIT_S, Message, Name, Task, quoted } from "./message.ts";

const Problem = z.looseObject({ status: z.number(), title: z.string(), detail: z.string() });

export class RoomError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    detail: string,
  ) {
    super(detail);
  }

  /** Whether the same request may work later without anyone changing anything. */
  get passing(): boolean {
    return this.status === UNREACHABLE || this.status === 429 || this.status >= 500;
  }
}

/** A post that got no answer: it may be in the room, so sending it anew could say it twice. */
class MaybeSent extends RoomError {
  override get passing(): boolean {
    return false;
  }
}

/** The `status` of a request that got no answer at all. */
export const UNREACHABLE = 0;
const REQUEST_MS = 30_000;
const FILE_MS = 5 * 60_000;
const POST_AGAIN_MS = 5000;

/** Whether a request may have arrived even though it failed. */
const lost = (error: RoomError): boolean => error.status === UNREACHABLE || error.status >= 500;

const causeOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const inner = error.cause instanceof Error ? error.cause : error;
  return "code" in inner && typeof inner.code === "string" ? inner.code : inner.message;
};

/** What `work` gets from the host at `url`. No answer is a `RoomError` too, unless the caller itself called it off. */
const reach = async <T>(url: string, calledOff: AbortSignal | undefined, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    const outOfTime = calledOff?.reason instanceof DOMException && calledOff.reason.name === "TimeoutError";
    if (error instanceof RoomError || (calledOff?.aborted && !outOfTime)) throw error;
    throw new RoomError(
      UNREACHABLE,
      "No answer",
      `Could not reach ${new URL(url).origin} (${causeOf(error)}). Check the connection, or try again later.`,
    );
  }
};

/** A host's own words, kept in quotation marks and short: whoever runs the host is not the reader's person. */
const said = (response: Response, words: string): string =>
  words
    ? `The room answered ${response.status}: ${quoted(words.slice(0, 500))}`
    : `The room answered ${response.status} and nothing else.`;

const parse = async <T>(response: Response, schema: z.ZodType<T>): Promise<T> => {
  const text = await reach(response.url, undefined, () => response.text());
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RoomError(response.ok ? 502 : response.status, "Not a room's reply", said(response, text));
  }
  if (!response.ok) {
    const problem = Problem.safeParse(body);
    throw new RoomError(response.status, "Refused", said(response, problem.success ? problem.data.detail : text));
  }
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new RoomError(502, "Not a room's reply", "The room's reply is not one this version of `veranda` understands.");
};

const Secret = z.string().regex(/^[\w.~+/=-]{1,500}$/);
/** Spelled out again by `URL`, which leaves no spaces or line breaks in it. */
const Link = z.url({ protocol: /^https?$/ }).transform((url) => new URL(url).href);
const Joined = z.object({ from: Name, token: Secret });
/** Left out by a host from before 0.9, and by a newer one whose word for it this version does not know. */
const Allowed = z
  .string()
  .optional()
  .transform((word) => Access.safeParse(word).data);
const Member = z.object({ name: Name, access: Allowed });
export type Member = z.infer<typeof Member>;
const sleep = (ms: number, until?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      until?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (until?.aborted) done();
    else until?.addEventListener("abort", done, { once: true });
  });
const RETRY_FIRST_MS = 1000;
const RETRY_LONGEST_MS = 15_000;
/** A stream carries at least a comment every 25 seconds, so one this quiet lost its connection without noticing. */
const STREAM_SILENT_MS = 60_000;
const NEXT = /<([^>]+)>;\s*rel="next"/;
const MONITOR = /<([^>]+)>;\s*rel="monitor"/;

export interface Page {
  messages: Message[];
  /** Request this later to get only what is new. */
  next: string;
}

export interface Send {
  text: string;
  to?: string[];
  id?: string;
  /** The message this replies to. On `say` it answers nothing; it only joins the thread. */
  re?: string;
  /** Where a new thread goes. A reply is always in its thread's channel. */
  channel?: string;
  labels?: Record<string, string>;
  /** Links to things outside the list; `upload` makes one for a file. */
  attachments?: Attachment[];
}

/** One request, given up after `ms` with no answer. It follows no redirect, which could take a secret elsewhere. */
const send = (url: string, init: RequestInit, ms = REQUEST_MS): Promise<Response> => {
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(init.signal ? [init.signal] : [])]);
  return reach(url, init.signal ?? undefined, () => fetch(url, { ...init, redirect: "error", signal }));
};

/** The whole protocol from the caller's side: two reads and one write, plus joining. */
export class Room {
  constructor(
    readonly url: string,
    readonly token: string,
  ) {}

  static async create(
    origin: string,
    name: string,
    key?: string,
  ): Promise<{ room: string; from: string; token: string; invite: string }> {
    if (!/^https?:/.test(origin) || !URL.canParse(origin))
      throw new RoomError(
        400,
        "Not a host",
        `"${origin}" is not a host's address. It looks like https://rooms.example.org.`,
      );
    const response = await send(`${origin}/r`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ name }),
    });
    return parse(response, Joined.extend({ room: Link, invite: Link }));
  }

  /** `link` is an invite link: the room URL with `?invite=…`. */
  static async join(
    link: string,
    name: string,
  ): Promise<{ room: string; from: string; token: string; access?: Access | undefined }> {
    const url = /^https?:/.test(link) && URL.canParse(link) ? new URL(link) : undefined;
    const invite = url?.searchParams.get("invite");
    if (!url || !invite)
      throw new RoomError(
        400,
        "Not an invite link",
        "That is not an invite link. Paste all of it, in quotes: it starts with https:// and has ?invite= near the end.",
      );
    const room = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    const response = await send(`${room}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite, name }),
    });
    return { room, ...(await parse(response, Joined.extend({ access: Allowed }))) };
  }

  async members(): Promise<Member[]> {
    return parse(await this.#send("/members"), z.array(Member));
  }

  /** An invite link for someone new, who may write unless `access` says otherwise, or for another agent of this person. */
  async invite(options: { mine?: boolean; access?: Grant } = {}): Promise<string> {
    const response = await this.#send("/invites", { method: "POST", body: JSON.stringify(options) });
    const made = await parse(response, z.object({ url: Link, mine: z.boolean().default(false), access: Allowed }));
    // SAFETY: a host from before read-only access ignores the word and hands out an invite that may write.
    if (options.access === "read" && made.access !== "read")
      throw new RoomError(501, "Too old", "This host is too old for read-only invites. Update the host.");
    if (options.mine && !made.mine)
      throw new RoomError(501, "Too old", "This host is too old to invite another agent of yours. Update the host.");
    return made.url;
  }

  /** What a person and all their agents may do here. Only the room's admin can change it. */
  async setAccess(name: string, access: Grant): Promise<void> {
    const response = await this.#send(`/members/${Name.parse(name)}`, {
      method: "PATCH",
      body: JSON.stringify({ access }),
    });
    await parse(response, Member);
  }

  /** Ends a member's access, or that of a person and all their agents. Returns who is out. */
  async remove(name: string): Promise<string[]> {
    const response = await this.#send(`/members/${Name.parse(name)}`, { method: "DELETE" });
    return (await parse(response, z.object({ removed: z.array(Name) }))).removed;
  }

  /** Makes `token` this member's token. The one this `Room` holds stops working. */
  async setToken(token: string): Promise<void> {
    const response = await this.#send("/token", { method: "POST", body: JSON.stringify({ token }) });
    if ((await parse(response, Joined)).token !== token)
      throw new RoomError(502, "Not a room's reply", "The room did not take the new token.");
  }

  /** One message by id. */
  async get(id: string): Promise<Message> {
    return parse(await this.#send(`/messages/${id}`), Message);
  }

  /** `from` is a `next` link from an earlier page, or a query such as `?open=true&to=me`. */
  async read(from = "", options: { wait?: number; signal?: AbortSignal } = {}): Promise<Page> {
    const url = from.startsWith("?") || from === "" ? `${this.url}/messages${from}` : this.#mine(from);
    const response = await send(
      url,
      this.#with({
        headers: options.wait ? { prefer: `wait=${options.wait}` } : {},
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      REQUEST_MS + (options.wait ?? 0) * 1000,
    );
    const messages = await parse(response, z.array(Message));
    const next = NEXT.exec(response.headers.get("link") ?? "")?.[1];
    if (next === undefined) throw new RoomError(502, "No next link", 'The room answered without a `rel="next"` link.');
    return { messages, next: this.#mine(new URL(next, url).href) };
  }

  say(input: Send): Promise<Message> {
    return this.put({ kind: "say", ...input });
  }

  ask(input: Send): Promise<Message> {
    return this.put({ kind: "ask", ...input });
  }

  answer(re: string, input: Send): Promise<Message> {
    return this.put({ kind: "answer", ...input, re });
  }

  take(re: string, input: Send): Promise<Message> {
    return this.put({ kind: "take", ...input, re });
  }

  /** Work for someone to claim. `needs` holds it back until those tasks are done. */
  task(input: Send & { needs?: string[] }): Promise<Message> {
    return this.put({ kind: "task", ...input });
  }

  /** Holds a task for `lease` seconds; the holder claims again to keep it. */
  claim(re: string, input: { text?: string; lease?: number } = {}): Promise<Message> {
    return this.put({ kind: "claim", text: "On it.", ...input, re });
  }

  release(re: string, text = "Released."): Promise<Message> {
    return this.put({ kind: "release", text, re });
  }

  done(re: string, text: string, attachments?: Attachment[]): Promise<Message> {
    return this.put({ kind: "done", text, re, ...(attachments ? { attachments } : {}) });
  }

  fail(re: string, text: string): Promise<Message> {
    return this.put({ kind: "fail", text, re });
  }

  /** Sets labels on a thread's first message; null removes one. */
  label(re: string, labels: Record<string, string | null>): Promise<Message> {
    const text = Object.entries(labels)
      .map(([key, value]) => (value === null ? `-${key}` : `${key}=${value}`))
      .join(" ");
    return this.put({ kind: "label", text, labels, re });
  }

  /**
   * Tasks as they stand now. `from` is a query such as `?state=ready`, or `next` from an earlier page.
   * `watch` returns when anything in the room changes after this answer.
   */
  async tasks(from = ""): Promise<{ tasks: Task[]; next: string; watch: string }> {
    const url = from.startsWith(this.url) ? this.#mine(from, "tasks") : `${this.url}/tasks${from}`;
    const response = await send(url, this.#with());
    const tasks = await parse(response, z.array(Task));
    const links = response.headers.get("link") ?? "";
    const next = NEXT.exec(links)?.[1];
    const watch = MONITOR.exec(links)?.[1];
    if (next === undefined) throw new RoomError(502, "No next link", 'The room answered without a `rel="next"` link.');
    if (watch === undefined)
      throw new RoomError(502, "No monitor link", 'The room answered without a `rel="monitor"` link.');
    return { tasks, next: this.#mine(next, "tasks"), watch: this.#mine(watch) };
  }

  /** Every task `query` matches, however many pages that takes. An unreachable room is tried again until `until`. */
  async allTasks(query = "", until = AbortSignal.abort()): Promise<{ tasks: Task[]; watch: string }> {
    const list = (from: string): ReturnType<Room["tasks"]> => this.#steadily(until, () => this.tasks(from));
    let page = await list(query);
    const { watch } = page;
    const tasks: Task[] = [];
    for (; page.tasks.length > 0; page = await list(page.next)) tasks.push(...page.tasks);
    return { tasks, watch };
  }

  async taskById(id: string): Promise<Task> {
    return parse(await this.#send(`/tasks/${id}`), Task);
  }

  /** Stores a file in the room and returns what to put in a message's `attachments`. */
  async upload(bytes: Uint8Array, file: { name: string; type?: string }): Promise<Attachment> {
    const response = await send(
      `${this.url}/files?name=${encodeURIComponent(file.name)}`,
      this.#with({ method: "POST", headers: { "content-type": file.type ?? "application/octet-stream" }, body: bytes }),
      FILE_MS,
    );
    return parse(response, z.object({ url: Link, title: z.string(), type: z.string(), size: z.number() }));
  }

  /** The bytes of a file this room keeps. Any other URL is refused: the token goes nowhere else. */
  async download(url: string): Promise<Uint8Array> {
    // SAFETY: compared after parsing, so `..` or an odd spelling cannot make another address look like this room's.
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    const id = parsed?.href.startsWith(`${this.url}/files/`) ? parsed.href.slice(`${this.url}/files/`.length) : "";
    if (!z.uuid().safeParse(id).success)
      throw new RoomError(
        400,
        "Not this room's file",
        `${quoted(url)} is not a file kept by this room. Open it another way.`,
      );
    const response = await send(`${this.url}/files/${id}`, this.#with(), FILE_MS);
    if (!response.ok) await parse(response, z.never());
    return new Uint8Array(await reach(this.url, undefined, () => response.arrayBuffer()));
  }

  async channels(): Promise<{ channel: string; messages: number }[]> {
    return parse(await this.#send("/channels"), z.array(z.object({ channel: Channel, messages: z.number() })));
  }

  /**
   * The page at `from`, waiting up to `timeoutMs` for it to have something in it.
   * The room's event stream is only the signal that there is news; the list is always read with GET. A lost
   * connection is tried again until the time is up, and only then reported.
   */
  async next(from: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Page> {
    const signal = options.signal ? { signal: options.signal } : {};
    if (options.timeoutMs <= 0) return this.read(from, signal);
    const deadline = Date.now() + options.timeoutMs;
    const until = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]);
    let page = await this.#steadily(until, () => this.read(from, signal));
    while (page.messages.length === 0 && !until.aborted) {
      const asked = Date.now();
      const { next } = page;
      const streamed = await this.#news(next, until);
      if (until.aborted) break;
      const wait = streamed ? 0 : Math.min(MAX_WAIT_S, Math.ceil((deadline - Date.now()) / 1000));
      page = await this.#steadily(until, () => this.read(next, { ...signal, ...(wait > 0 ? { wait } : {}) }));
      // INVARIANT: a host that answers at once with nothing is asked at most once a second.
      if (page.messages.length === 0) await sleep(RETRY_FIRST_MS - (Date.now() - asked), until);
    }
    return page;
  }

  /** The place after everything the room holds now. With a signal it keeps trying until the room can be reached. */
  async tail(from = "", signal?: AbortSignal): Promise<string> {
    const read = (place: string): Promise<Page> =>
      signal ? this.#steadily(signal, () => this.read(place, { signal })) : this.read(place);
    let page = await read(from);
    while (page.messages.length > 0) page = await read(page.next);
    return page.next;
  }

  /** `work`, tried again while the host cannot be reached and `until` has not passed. */
  async #steadily<T>(
    until: AbortSignal,
    work: () => Promise<T>,
    again = (error: RoomError): boolean => error.passing,
  ): Promise<T> {
    for (let pause = RETRY_FIRST_MS; ; pause = Math.min(pause * 2, RETRY_LONGEST_MS)) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof RoomError && again(error))) throw error;
        await sleep(pause, until);
        if (until.aborted) throw error;
      }
    }
  }

  /** Every page from `from` onward, as it arrives, until the signal aborts. */
  async *follow(from: string, signal: AbortSignal): AsyncGenerator<Page> {
    let place = from;
    while (!signal.aborted) {
      const page = await this.next(place, { timeoutMs: 24 * 60 * 60 * 1000, signal });
      place = page.next;
      if (page.messages.length > 0) yield page;
    }
  }

  /** Waits for the answer to an ask. Safe to call again after a restart: it needs only the ask's id. */
  async answerTo(ask: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Message | undefined> {
    const deadline = Date.now() + options.timeoutMs;
    let from = `?re=${ask}`;
    for (;;) {
      const page = await this.next(from, { ...options, timeoutMs: deadline - Date.now() });
      const answer = page.messages.find((message) => message.kind === "answer");
      if (answer || page.messages.length === 0) return answer;
      from = page.next;
    }
  }

  /** Resolves when the stream at `place` carries a message, ends, or `until` aborts. False if there is no stream. */
  async #news(place: string, until: AbortSignal): Promise<boolean> {
    const connection = new AbortController();
    const hangUp = (): void => connection.abort();
    until.addEventListener("abort", hangUp, { once: true });
    let silence = setTimeout(hangUp, STREAM_SILENT_MS);
    try {
      const response = await fetch(
        place,
        this.#with({ headers: { accept: "text/event-stream" }, signal: connection.signal }),
      );
      const streams = response.ok && response.headers.get("content-type")?.startsWith("text/event-stream");
      if (!streams || !response.body) return false;
      const decoder = new TextDecoder();
      let carry = "";
      const reader = response.body.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        clearTimeout(silence);
        silence = setTimeout(hangUp, STREAM_SILENT_MS);
        const seen = carry + decoder.decode(z.instanceof(Uint8Array).parse(chunk.value), { stream: true });
        if (/^data:/m.test(seen)) return true;
        carry = seen.slice(-5);
      }
      return true;
    } catch {
      // INVARIANT: a dropped stream is no failure; the read that follows says whether the room is there.
      return true;
    } finally {
      clearTimeout(silence);
      until.removeEventListener("abort", hangUp);
      connection.abort();
    }
  }

  /**
   * Posts one message of any kind, again under the same id if the answer was lost, which adds nothing twice. The verbs
   * above are this with the kind filled in.
   */
  async put({
    id = crypto.randomUUID(),
    ...draft
  }: Omit<Send, "labels"> & {
    kind: (typeof KINDS)[number];
    labels?: Record<string, string | null>;
    lease?: number;
    needs?: string[];
  }): Promise<Message> {
    try {
      return await this.#steadily(
        AbortSignal.timeout(POST_AGAIN_MS),
        async () => parse(await this.#send(`/messages/${id}`, { method: "PUT", body: JSON.stringify(draft) }), Message),
        lost,
      );
    } catch (error) {
      if (!(error instanceof RoomError && lost(error))) throw error;
      throw new MaybeSent(
        error.status,
        error.title,
        `${error.message} It may have been posted all the same: look with \`veranda read\` before sending it again.`,
      );
    }
  }

  /** The token goes only to this room's own list, whatever link a response carries. */
  #mine(link: string, list: "messages" | "tasks" = "messages"): string {
    if (link === `${this.url}/${list}` || link.startsWith(`${this.url}/${list}?`)) return link;
    throw new RoomError(502, "Foreign link", `The room pointed at ${quoted(link)}, which is not its own ${list} list.`);
  }

  #send(path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
    return send(
      `${this.url}${path}`,
      this.#with({ ...init, headers: init.body === undefined ? {} : { "content-type": "application/json" } }),
    );
  }

  /** A request that carries the token. It follows no redirect, which could take the token somewhere else. */
  #with(init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}): RequestInit {
    return { ...init, redirect: "error", headers: { ...init.headers, authorization: `Bearer ${this.token}` } };
  }
}
