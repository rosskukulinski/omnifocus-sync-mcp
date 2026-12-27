# Working on omnifocus-sync-mcp

Notes for agents (and people) changing this repo. The README covers what the
server does and how it's configured. It is a headless MCP server that talks
straight to the Omni Sync Server over WebDAV, reimplementing OmniFocus's
client-side encryption and transaction format in TypeScript, so it runs with
no Mac and no OmniFocus app. Every write lands in a real user's task database
and is read back by real OmniFocus clients, so correctness of the on-the-wire
format matters more than anything else here. Alpha quality; not affiliated
with The Omni Group.

## Build and test

CI (`.github/workflows/ci.yml`) runs these on Node 20, 22 and 24 for every PR
and every push to `main`. Run them by hand before opening a PR too. Node 20 or
newer, from the repository root:

```sh
npm ci
npm test            # node --test over test/*.test.ts via tsx; offline, ~1 s
npm run typecheck   # tsc over src and test, no emit
npm run build       # tsc over src, into dist/
```

- `npm test` is the gate for behaviour. It runs with no network and no
  account: the crypto round-trips, `contents.xml` build/parse, tag ranking,
  the service against an in-memory database, and the `.client` cleanup
  against a `FakeDav`.
- `npm run typecheck` and `npm run build` must pass clean. The build only
  covers `src/`, so a type error in a test shows up in `typecheck` alone.
  There is no separate lint or formatter config, so match the surrounding
  style by hand (2 spaces, double quotes, trailing commas, ESM imports ending
  in `.js`).
- `npm run coverage` prints per-file coverage for all of `src/`, including
  files no test imports (settings in `.c8rc.json`). CI puts the same table in
  the Node 24 job summary. There is no threshold.
- What gates a merge: the `main` ruleset requires one status check,
  `agent-dispatch/merge-gate`, which goes green only after the reviewer
  agent approves. CI runs on the PR but isn't a required check. The PR body
  still has to say exactly which commands you ran.
- Live checks (`npm run probe -- sync`, `list`, `show <id>`) need real
  credentials in the environment and touch a real database. Agents don't run
  them. If your change alters what is written to the server, say in the PR
  that it needs a round-trip through OmniFocus on a throwaway account before
  merging.

## Layout

- `src/index.ts`: the MCP server; one `registerTool` per tool, each wrapping
  a `service` call in `try` and returning `jsonResult`/`errorResult`.
- `src/config.ts`: environment variables, including `OMNIFOCUS_READ_ONLY`.
- `src/ofocus/service.ts`: the operations. Reads come from a cached
  `Database`; every write goes through `assertWritable()` then `commit()`.
- `src/ofocus/store.ts`: the sync store on WebDAV: listing, head-tail
  computation, transaction and `.client` file writes, pruning.
- `src/ofocus/database.ts`, `model.ts`, `query.ts`: replaying transactions
  into an in-memory model and querying it.
- `src/ofocus/writer.ts`, `tags.ts`: building `contents.xml` and the
  `.client` plist; tag link ranking.
- `src/crypto/`: OmniFileStore (PBKDF2, RFC 3394 unwrap, AES-CTR + HMAC
  segments) and the 11-character id format. `src/webdav/`: Digest auth,
  shard redirects, the few verbs needed.
- `src/cli.ts`: the `npm run probe` diagnostic CLI, same service underneath.
- `test/`: `node:test` files; `tags.test.ts` has `fakeService()` and
  `client-files.test.ts` has `FakeDav`, the two seams for testing writes.

## Things to get right

- **It talks to the Omni Sync Server headlessly.** There is no app to fix a
  bad write. A transaction is appended as `<stamp>=<parent>+<tail>.zip`
  descending from `headTail`; OmniFocus merges a fork rather than losing
  data, but that is a safety net. Never write anything you haven't
  round-tripped through a test, and never call `probe` against the
  maintainer's account.
- **`OMNIFOCUS_READ_ONLY` must be honoured on every write tool.** The only
  enforcement is `assertWritable()` at the top of each writing method in
  `service.ts` (`addTask`, `completeTask`, `editTask`, `deleteTask`). A new
  tool or CLI command that writes must call it first, before resolving names
  or touching the store, and have a test that it refuses with
  `readOnly: true`.
- **stdout is the JSON-RPC channel.** In `src/index.ts` log only with
  `console.error`. One stray `console.log` breaks every MCP client.
- **Dates have two formats.** `added`, `modified` and `completed` are UTC
  with `Z` (`utcIso`); `due`, `start` (defer) and `planned` are floating
  local wall-clock times with no zone (`floatingLocal`). Clearing a date is
  an empty element, not an omitted one: `op="update"` merges only the
  children present (`Database.applyTransaction`).
- **Tag links are the source of truth for tags.** Each tag is a
  `<task-to-tag id="TASK.TAG">` with a `<rank-in-task>` key: lowercase hex,
  whole bytes, compared as strings, with trailing zero bytes trimmed by
  OmniFocus. Use `rankBetween` for new keys and `planTagEdit` for changes;
  keep `<context idref>` equal to the lowest-ranked link. Unknown tags are an
  error, never created; ambiguous names must list the candidate paths.
- **Ids are OmniFocus ids.** `createId()` in `src/crypto/ids.ts` uses Omni's
  exact alphabet and a leading letter; don't substitute UUIDs for object or
  tail ids.
- **`commit()` does three things in order**: write the transaction, write a
  fresh `.client` registration, then prune this client's older registrations.
  Only the first can fail the write: a failed registration is logged to stderr
  and a failed prune is swallowed, on purpose. It also drops the cache, even
  when the upload fails, so the next operation re-syncs. Keep that order and
  that leniency.
- **Never retry a timed-out write.** The server may already have the file. The
  error says the outcome is unknown.
- **Version strings live in two places**: `package.json` and the `McpServer`
  constructor in `src/index.ts`. Bump both or neither.

## Definition of done

- `npm test`, `npm run typecheck` and `npm run build` pass locally, and the PR
  body says so.
- Behaviour changes come with tests in `test/`, using `fakeService()` or
  `FakeDav` rather than a live account; a format change includes a
  build-then-parse round-trip.
- Every write path still goes through `assertWritable()`, and a read-only
  refusal is tested where a new one is added.
- No secrets, account names or database dumps: nothing under `*.ofocus/`,
  `dump/` or `scratch/`, no `.env`, no `client.json`.
- A small, focused diff in the surrounding style; README's tool table and
  configuration table updated when a tool or variable changes.
