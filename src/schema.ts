import { z } from "zod";
import { GENERAL, Message } from "./message.ts";
import type { Sql, Store } from "./store.ts";

/** The words the two databases do not share. Text sorts by bytes in both, which reading `dev/` as a range relies on. */
const WORDS = {
  sqlite: {
    text: "TEXT",
    whole: "INTEGER",
    seq: "INTEGER PRIMARY KEY AUTOINCREMENT",
    /** SQLite numbers rows itself; the order people were seated in is read from that. */
    rowid: "",
    end: ") WITHOUT ROWID",
  },
  postgres: {
    text: 'TEXT COLLATE "C"',
    whole: "BIGINT",
    seq: "BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY",
    rowid: ", rowid BIGINT GENERATED ALWAYS AS IDENTITY",
    end: ")",
  },
};

const lower = (value: unknown): unknown => (typeof value === "string" ? value.toLowerCase() : value);

/** Everything a room's rules expect to find, made or brought up to date. Safe to run on a room at any time. */
export const prepare = async (sql: Sql, dialect: Store["dialect"]): Promise<void> => {
  const { text, whole, seq, rowid, end } = WORDS[dialect];
  const table = (columns: string): Promise<void> => sql.run(`CREATE TABLE IF NOT EXISTS ${columns}`);
  await table(
    `messages(seq ${seq}, id ${text} UNIQUE NOT NULL, json ${text} NOT NULL, kind ${text} NOT NULL, re ${text}, channel ${text} NOT NULL DEFAULT '${GENERAL}')`,
  );
  if (dialect === "sqlite") await addChannels(sql);
  await sql.run("CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, seq)");
  await table(`labels(id ${text} NOT NULL, key ${text} NOT NULL, value ${text} NOT NULL, PRIMARY KEY(id, key)${end}`);
  await sql.run("CREATE INDEX IF NOT EXISTS labels_value ON labels(key, value)");
  await table(
    `tasks(id ${text} PRIMARY KEY, state ${text} NOT NULL, holder ${text}, until ${whole}, result ${text}${end}`,
  );
  await sql.run("CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state)");
  await table(
    `files(id ${text} PRIMARY KEY, name ${text} NOT NULL, type ${text} NOT NULL, size ${whole} NOT NULL, by ${text} NOT NULL, at ${whole} NOT NULL${end}`,
  );
  await table(`needs(task ${text} NOT NULL, needed ${text} NOT NULL, PRIMARY KEY(task, needed)${end}`);
  await sql.run("CREATE INDEX IF NOT EXISTS messages_re ON messages(re)");
  await sql.run("CREATE INDEX IF NOT EXISTS messages_kind ON messages(kind, seq)");
  // INVARIANT: the rule itself, held by the database: an ask has at most one answer.
  await sql.run("CREATE UNIQUE INDEX IF NOT EXISTS one_answer ON messages(re) WHERE kind = 'answer'");
  await table(`recipients(name ${text} NOT NULL, seq ${whole} NOT NULL, PRIMARY KEY(name, seq)${end}`);
  await table(`members(name ${text} PRIMARY KEY, token ${text} UNIQUE NOT NULL${rowid})`);
  await table(
    `invites(secret ${text} PRIMARY KEY, expires ${whole} NOT NULL, used ${whole} NOT NULL DEFAULT 0${rowid})`,
  );
  await table(`invited(secret ${text} PRIMARY KEY, person ${text} NOT NULL${end}`);
  // INVARIANT: whoever is not listed may write, so rooms stored before read-only access existed stay as they were.
  await table(`readers(person ${text} PRIMARY KEY${end}`);
  await table(`reading(secret ${text} PRIMARY KEY${end}`);
  await table(`keeper(person ${text} NOT NULL)`);
  /** What each person did in the last minute, for the limit they all share. */
  await table(`lately(person ${text} NOT NULL, at ${whole} NOT NULL)`);
  if (dialect === "sqlite") {
    await addRecipients(sql);
    await lowerIds(sql);
  }
};

// INVARIANT: the rest updates rooms stored by older versions, all in SQLite: Postgres came later than every one of them.

/** Rooms stored before channels existed get the column, and every old message lands in the default channel. */
const addChannels = async (sql: Sql): Promise<void> => {
  const [table] = await sql.all("SELECT sql FROM sqlite_master WHERE name = 'messages'");
  if (!String(table?.sql).includes("channel"))
    await sql.run(`ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT '${GENERAL}'`);
};

const addRecipients = async (sql: Sql): Promise<void> => {
  if ((await sql.all("SELECT 1 FROM recipients LIMIT 1")).length > 0) return;
  for (const row of await sql.all("SELECT seq, json FROM messages"))
    for (const name of new Set(Message.parse(JSON.parse(String(row.json))).to ?? ["*"]))
      await sql.run("INSERT INTO recipients(name, seq) VALUES (?, ?)", name, Number(row.seq));
};

/** Rooms stored before 0.8.1 kept ids as they were sent; now every id is looked up in lowercase. */
const lowerIds = async (sql: Sql): Promise<void> => {
  await sql.run("CREATE TABLE IF NOT EXISTS lowered(done INTEGER NOT NULL)");
  if ((await sql.all("SELECT 1 FROM lowered")).length > 0) return;
  const old = await sql.all(
    "SELECT seq, id, json FROM messages WHERE id != lower(id) OR re != lower(re) OR kind = 'task'",
  );
  for (const row of old) {
    const id = String(row.id).toLowerCase();
    if ((await sql.all("SELECT 1 FROM messages WHERE id = ? AND seq != ?", id, Number(row.seq))).length > 0) continue;
    const stored = z.looseObject({}).parse(JSON.parse(String(row.json)));
    const { re, needs } = stored;
    const json = JSON.stringify({
      ...stored,
      id,
      ...(re === undefined ? {} : { re: lower(re) }),
      ...(Array.isArray(needs) ? { needs: needs.map(lower) } : {}),
    });
    await sql.run(
      "UPDATE OR IGNORE messages SET id = ?, re = lower(re), json = ? WHERE seq = ?",
      id,
      json,
      Number(row.seq),
    );
  }
  await sql.run("UPDATE OR IGNORE labels SET id = lower(id)");
  await sql.run("UPDATE OR IGNORE tasks SET id = lower(id)");
  await sql.run("UPDATE OR IGNORE needs SET task = lower(task), needed = lower(needed)");
  await sql.run("INSERT INTO lowered(done) VALUES (1)");
};
