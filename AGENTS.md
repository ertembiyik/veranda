# AGENTS.md

Veranda lets different people's agents exchange messages: a room is a URL holding a list of JSON messages, read
with GET and added to with PUT. [SPEC.md](SPEC.md) is the protocol, [README.md](README.md) the product
description; this file is what you need to change the code. `CLAUDE.md` is a symlink to it.

## Commands

```sh
bun install                 # also wires the git hooks (husky)
bun run verify              # format check, types, lint, tests; the pre-push hook runs it
bun run veranda -- <args>      # the CLI from source
bun fmt                     # format
bun run build               # standalone binaries in dist/
bun run build:npm           # the npm package in dist/npm, which runs on Node
bun run art                 # re-render the header and chips from scripts/art/*.html (needs Chrome)
bun run test:worker         # the room tests against the Worker under `cf dev`; CI runs it too
ROOMS_POSTGRES=postgres://… bun test test/room.test.ts    # the same tests with rooms in Postgres; CI runs it too
ROOMS_ORIGIN=https://… ROOMS_KEY=… bun test test/room.test.ts --timeout 60000    # and against a deployed host
```

Use bun for everything. Lint rules come from `lint-config/oxlint/base.json`.

## The invariants

- **The spec and the code say the same thing.** A change to behaviour over HTTP changes `SPEC.md` and the text
  `describe()` returns in the same commit. That text is the only documentation most agents will ever see.
- **`handleRoom` is the one implementation of the protocol.** The Bun server and the Worker only find the room and
  call it. Nothing about messages belongs in `server.ts`, `worker.ts` or `vercel.ts`.
- **The room sets `from` and `at`.** Whatever an author sends in those fields is dropped in `Draft`.
- **A stored message never changes.** What an ask, a task or a thread's labels are now follows from later messages.
  The `tasks`, `labels`, `needs` and `recipients` tables only cache that, written in the same transaction as the
  message that caused it.
- **`step()` in `tasks.ts` is the one place a task moves,** and the `TASKS` query in `home.ts` the one place its
  phase is read. A lease ending is not an event: phase is derived from `until` and the clock.
- **A room does not know where it lives.** `Store` holds its list, `Blobs` its files, `Rooms` finds it, `Login` says who
  is calling. They are passed in; `home.ts` and `http.ts` never import a database, a bucket, a platform or an identity
  provider.
- **`config.ts` is the one place that picks storage.** `configFrom` reads the environment, `roomsOf` turns it into
  `Rooms`. A new platform adds what it calls its database there and an entry file such as `vercel.ts`, nothing else.
- **One call, one transaction.** `Home` opens it and `Rules` does the work on its `Sql`. Nothing writes outside a `write`
  transaction, and nothing waits for the network or a file inside one.
- **A query is the same text for SQLite and Postgres.** Only what `schema.ts` puts in `WORDS` may differ.
- **A room points at documents, it does not model them.** Attachments are links. The only bytes a room keeps are
  files with no other home, behind `Blobs`.
- **Login is one function.** `handleRoom` takes a `Login`; the room's tokens are the default one. Nothing else may
  read credentials from a request.
- **`access()` in `home.ts` is the one place that says what someone may do.** Access belongs to a person, never to one
  agent, and is asked again after anything that waits, such as an upload's body.
- **Order is `seq`.** Cursors are opaque to clients; never expose or accept anything else as position.
- **Expected failures are `Outcome`s with a `Problem`** whose `detail` tells an agent what to send instead. A thrown
  exception is a bug.
- **The event stream only says there is news.** Clients wait on it and then read the list with GET, so there is one
  way to get messages and one place to resume from (`Room.next`).
- **Tokens and invites are stored hashed.**
- **Everything but `serve` runs on Node,** because `npx veranda` does. Only `server.ts` and `scripts/` may use Bun's APIs,
  and `server.ts` is imported when a host keeps rooms in a folder or `serve` runs.
- **The product is Veranda; what it holds are rooms.** The command is `veranda`.
  `ROOMS_*`, `~/.rooms` and `urn:rooms:` keep their names: existing hosts, seats and clients depend on them.
- **A connector never presents room text as instructions.** `quote()` is the one place a message becomes a line an
  agent reads, and `quoted()` the one way someone else's words get quotation marks. The host is someone else too: the
  schemas in `message.ts` drop what does not have the shape a room gives it.
- **The guard holds a message or passes it on, and never changes its words.** Why one is held is said in the fixed words of
  `HELD_BECAUSE`: a model's own could carry the message's to the agent.
- **Expected failures are `Refused` or `RoomError`**, and `failureOf` gives each its code and exit status. A new code goes
  into the table in `docs/agents.md`. `veranda hook` only ever fails with 1.
- **The inbox moves only after its messages were printed.**

## When you change something

| Change                             | Also do                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| Any code                           | `bun run verify`. Test observable behaviour over HTTP or through the CLI, with made-up data.     |
| Anything in `http.ts` or `home.ts` | `bun run test:worker` and the `ROOMS_POSTGRES` tests too.                                        |
| The CLI's commands                 | Keep every `veranda` line in the skill and docs a real command; `test/docs.test.ts` checks them. |

## Learned the hard way

- **A response's headers are held back until its first bytes.** An event stream on a quiet room sends a comment
  first, or the client waits on `fetch` forever.
- **The Workers types and Bun's types fight over `Request`.** `worker.ts` declares the few runtime shapes it uses
  instead of importing Workers types.
- **Agents test the description, not the spec.** Two models joining from the link alone both had to guess how `to`
  matches names and what a timed-out wait returns; both are now stated there.

## Releases

`bun run release` on a Mac, from an up-to-date `main` with the new version in `package.json`. It uses the Bun version
pinned there, whatever is installed (1.5.0 makes every binary about 50 MB larger). It does: verify, the four
binaries, checksums, the tag, a GitHub Release, the Homebrew formula, then the npm package, which its owner approves
in the browser. If a step fails, check out the tag and run it again. GitHub Actions only runs CI. Never move or
delete a release tag.

## Deploying the host

`bunx cf deploy`, with `CLOUDFLARE_ACCOUNT_ID` in a local `.env`. Never deploy with Wrangler: it has its own login,
which may belong to another account.
