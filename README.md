# omnifocus-sync-mcp

A headless [MCP](https://modelcontextprotocol.io) server that reads **and writes**
OmniFocus data by talking **directly to the Omni Sync Server** over WebDAV — no Mac,
no running OmniFocus app. It implements OmniFocus's client-side end-to-end encryption
in TypeScript, so it can run anywhere Node runs (a Linux NAS, a container, a cloud box).

Every other OmniFocus MCP server automates the local macOS app via AppleScript/JXA.
This one speaks the cloud sync protocol instead, which is what lets it run headless.

> ⚠️ **Alpha / use at your own risk.** This talks to your real task database. The
> read and write paths have been validated end-to-end against a live Omni Sync
> Server account (add, tag-edit and delete transactions round-trip correctly), and the crypto
> and parsing have an offline test suite — but this hasn't been exercised across
> every OmniFocus version or edge case. **Keep a backup** (in OmniFocus: File → Back
> Up Database), and consider a throwaway account while evaluating. See [Safety](#safety).

## How it works

An OmniFocus sync store is a WebDAV collection (`OmniFocus.ofocus/`) containing:

- a baseline transaction and a chain of delta transactions, each a `.zip` holding a
  `contents.xml` describing object creates/updates/deletes;
- `.client` files registering each device and the transaction "tail" it has synced to;
- an `encrypted` plist holding the wrapped document keys.

This server:

1. **Resolves the shard** — `sync.omnigroup.com` 302-redirects each account to a
   `syncN.omnigroup.com` host; the client follows it.
2. **Authenticates** with HTTP Digest (what Omni Sync Server negotiates).
3. **Decrypts** using the OmniFileStore format: PBKDF2 derives a wrapping key from your
   passphrase, RFC 3394 unwraps the document key slots, and each file is AES-128-CTR +
   HMAC-SHA256 in 64 KiB segments (encrypt-then-MAC).
4. **Replays** the transaction chain into an in-memory object model.
5. **Writes** by building a new `contents.xml`, zipping, encrypting, `PUT`-ting it as a
   new transaction descending from the current head tail, and refreshing its `.client`
   registration so other clients treat it as a real participant. Once the new
   registration is on the server, it deletes its own older ones, as the OmniFocus apps
   do. It never touches another client's files.

The crypto and format were reimplemented from Omni's **own open-source frameworks**
([OmniGroup/OmniGroup](https://github.com/omnigroup/OmniGroup), notably
`OmniFileStore/EncryptionFormat.md` and `DecryptionExample.py`) plus community
reverse-engineering ([tomzx/ofocus-format](https://github.com/tomzx/ofocus-format),
[rubyfocus](https://github.com/jyruzicka/rubyfocus)). See [CREDITS](#credits).

## Install

```bash
git clone https://github.com/rosskukulinski/omnifocus-sync-mcp.git
cd omnifocus-sync-mcp
npm install
npm run build
```

## Configure

Set credentials via environment variables (see [`.env.example`](./.env.example)):

| Variable | Required | Description |
| --- | --- | --- |
| `OMNIFOCUS_SYNC_USERNAME` | yes | Omni Sync Server account name |
| `OMNIFOCUS_SYNC_PASSWORD` | yes | Omni Sync Server account password |
| `OMNIFOCUS_ENCRYPTION_PASSPHRASE` | no | Defaults to the sync password (OmniFocus's default) |
| `OMNIFOCUS_SYNC_URL` | no | Defaults to `https://sync.omnigroup.com` |
| `OMNIFOCUS_DATABASE` | no | Defaults to `OmniFocus.ofocus` |
| `OMNIFOCUS_CLIENT_NAME` | no | Display name for this client's `.client` file |
| `OMNIFOCUS_CLIENT_STATE_FILE` | no | Where the stable client id is stored |
| `OMNIFOCUS_READ_ONLY` | no | `1`/`true` to refuse all writes |
| `OMNIFOCUS_HTTP_TIMEOUT_MS` | no | Time limit for each request to the sync server, download included. Defaults to `30000` (30 s); raise it if a large database times out on a slow link |

## Try it without an MCP client

A diagnostic CLI exercises the sync path directly:

```bash
export OMNIFOCUS_SYNC_USERNAME=... OMNIFOCUS_SYNC_PASSWORD=...
npm run probe -- sync            # show database counts
npm run probe -- list flagged    # list flagged tasks
npm run probe -- projects        # list projects
npm run probe -- add "Buy milk" +Errand   # add an inbox task (tags optional)
npm run probe -- show <id>       # one task, with its tag links and rank keys
npm run probe -- tags <id> +Agent -"People : Sam"   # add/remove tags
```

## Use as an MCP server

Run over stdio. Example Claude Desktop / Claude Code config:

```json
{
  "mcpServers": {
    "omnifocus": {
      "command": "node",
      "args": ["/absolute/path/to/omnifocus-sync-mcp/dist/index.js"],
      "env": {
        "OMNIFOCUS_SYNC_USERNAME": "your-account",
        "OMNIFOCUS_SYNC_PASSWORD": "your-password"
      }
    }
  }
}
```

### Tools

| Tool | Description |
| --- | --- |
| `of_sync` | Reload the database from the server; returns counts |
| `of_list_tasks` | List tasks (`remaining`, `available`, `flagged`, `inbox`, `due_soon`, `all`), with project/tag/search options; see [Task filters](#task-filters) |
| `of_get_task` | Full detail for one task by id |
| `of_list_projects` | List projects with folder path and status |
| `of_add_task` | Create a task (inbox or in a project), optionally with tags |
| `of_complete_task` | Mark a task complete |
| `of_edit_task` | Edit name/note/flag/due/defer and tags (`addTags`/`removeTags`); clear dates |
| `of_delete_task` | Delete a task by id |

### Task filters

`of_list_tasks` takes one `filter`:

| Filter | Returns |
| --- | --- |
| `remaining` (default) | Tasks that aren't completed or dropped, and aren't in a completed or dropped project. Tasks in on-hold projects are included |
| `available` | `remaining`, minus tasks deferred to the future and tasks in on-hold projects |
| `flagged` | `remaining` tasks that are flagged |
| `due_soon` | `remaining` tasks that are overdue or due within `dueWithinDays` (default 7) |
| `inbox` | Inbox tasks that aren't completed or dropped |
| `all` | Every task, including completed and dropped ones |

- `includeCompleted: true` adds completed tasks that otherwise match the filter. Tasks
  in a completed or dropped project still don't match; use `all` to see those.
- `project` and `tag` match a whole name and `search` matches part of the name or note,
  all case-insensitive. They narrow whichever filter is used.
- Results are sorted flagged first, then by due date, then by name, and cut to `limit`
  (default 50).

Not handled: OmniFocus also treats a task as unavailable when an earlier task in a
sequential project blocks it, or when it has an on-hold tag. `available` ignores both, so
it can list tasks that OmniFocus doesn't. Only the task and its project are checked, not
the status of a parent action group or folder.

### Tags

Tags can be given by name (case-insensitive), by full path for nested tags
(`"People : Sam"`), or by id. An ambiguous name is an error that lists the
matching paths; unknown tags are an error, never created.

- `of_add_task` takes `tags` (the first is the primary tag); `tag` still works and
  counts as the first entry.
- `of_edit_task` takes `addTags` and `removeTags`. Added tags go after the existing
  ones. Removing the primary tag promotes the next one. Field and tag changes go in
  one transaction, and an edit that changes nothing writes nothing. The result lists
  the task's tags afterwards.

How OmniFocus stores them, which these writes follow (checked against a real
OmniFocus 4 database):

- Each tag on a task is a `<task-to-tag id="TASK.TAG">` link holding `<added>`,
  `<task idref>`, `<context idref>`, a `<rank-in-task>` sort key (lowercase hex,
  compared as strings, e.g. `9c74`, `446c80`) and an empty `<rank-in-tag/>`.
  OmniFocus drops trailing zero bytes from the keys it stores (`c000` comes back as
  `c0`), which doesn't change their order.
- The task's own `<context idref>` is its primary tag: the link with the lowest
  key, or `<context/>` when it has no tags. Older versions of this server wrote only
  `<context idref>` on new tasks. Editing the tags on such a task also creates the
  missing link.

Tag edits have been round-tripped through OmniFocus 4.9.3 for Mac on a throwaway
inbox task:

- the task was created with a tag;
- a second tag was added;
- the primary tag was removed, and the app promoted the next one;
- a tag added in the app read back in the right order;
- deleting the task also deleted its tag links.

The app showed the expected tags after each step and never wrote a correcting
transaction.

## Safety

- **Back up first**, and prefer a **test account** until you trust the write path.
- Start with `OMNIFOCUS_READ_ONLY=1` to explore safely.
- Writes are append-only transactions; a bad write forks history rather than
  destroying data, and OmniFocus merges forks on its next sync — but that is a
  safety net, not a guarantee.
- If a write times out, the error says the outcome is unknown: the server may have
  saved the change. Check before retrying, or you may create a duplicate. This MCP
  server never retries a timed-out request itself.
- Secrets come from the environment only; nothing is written to this repo. The client
  identity file (`client.json`) contains no secrets.

## Development

```bash
npm test            # offline test suite (crypto round-trips, parse/write, digest)
npm run typecheck   # type-check src and test, without emitting
npm run build       # compile src to dist
npm run coverage    # the test suite, with coverage for every file in src
npm run dev         # run the MCP server via tsx without building
```

CI (`.github/workflows/ci.yml`) runs the first three on Node 20, 22 and 24 for every
pull request and every push to `main`. It puts the coverage table in the job summary
of the Node 24 run. There is no coverage threshold.

The offline tests cover the risky parts without a network or a real account: the
OmniFileStore encrypt/decrypt round-trip at every segment boundary, MAC tamper
detection, the passphrase→PBKDF2→key-unwrap pipeline, `contents.xml` build/parse
round-trips, partial-update merge semantics, and the full zip→encrypt→decrypt→parse
read path.

## Credits

Built by reimplementing formats documented and open-sourced by others:

- [OmniGroup/OmniGroup](https://github.com/omnigroup/OmniGroup) — Omni's own frameworks;
  `OmniFileStore/EncryptionFormat.md` and `DecryptionExample.py` are the authoritative
  encryption spec, and `OmniFoundation/XML/OFXMLIdentifier.m` the id format.
- [tomzx/ofocus-format](https://github.com/tomzx/ofocus-format) — the `.ofocus`
  transaction/format write-up.
- [jyruzicka/rubyfocus](https://github.com/jyruzicka/rubyfocus),
  [kumpelblase2/focus](https://github.com/kumpelblase2/focus) — prior-art parsers.

Not affiliated with or endorsed by The Omni Group. "OmniFocus" is their trademark.

## License

MIT — see [LICENSE](./LICENSE).
