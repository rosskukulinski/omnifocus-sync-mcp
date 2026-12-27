import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Database } from "../src/ofocus/database.js";
import { OmniFocusService } from "../src/ofocus/service.js";
import { planTagEdit, rankBetween } from "../src/ofocus/tags.js";
import { buildAddTask, buildDeleteTask, buildUpdateTask } from "../src/ofocus/writer.js";
import type { Config } from "../src/config.js";

const OPEN = `<?xml version="1.0" encoding="UTF-8"?>
<omnifocus xmlns="http://www.omnigroup.com/namespace/OmniFocus/v2">`;

/** Tags laid out like a real database: one nested family plus top-level tags. */
function dbWithTags(): Database {
  const db = new Database();
  db.applyTransaction(`${OPEN}
    <context id="tagPeople00"><name>People</name></context>
    <context id="tagSam00000"><name>Sam</name><context idref="tagPeople00"/></context>
    <context id="tagWorkSam0"><name>Sam</name><context idref="tagWork0000"/></context>
    <context id="tagWork0000"><name>Work</name></context>
    <context id="tagAgent000"><name>Agent</name></context>
    <context id="tagDecide00"><name>Decision</name></context>
    <context id="tagReview00"><name>Review</name></context>
  </omnifocus>`);
  return db;
}

/** Whole <task-to-tag> elements: self-closing (deletes) or with children. */
function links(xml: string): string[] {
  return xml.match(/<task-to-tag\b[^>]*\/>|<task-to-tag\b[^>]*>[\s\S]*?<\/task-to-tag>/g) ?? [];
}

// ---- rank keys ----

test("rankBetween: open ends, tight gaps, and growing past 4 digits", () => {
  assert.equal(rankBetween(null, null), "8000");
  const after = rankBetween("f1e0", null);
  assert.ok(after > "f1e0" && after.length === 4);
  const pastFull = rankBetween("ffff", null);
  assert.ok(pastFull > "ffff" && pastFull.length === 6, pastFull);
  const tight = rankBetween("446c", "446d");
  assert.ok("446c" < tight && tight < "446d" && tight.length === 6, tight);
  const beforeLow = rankBetween(null, "0001");
  assert.ok(beforeLow < "0001", beforeLow);
  const mixed = rankBetween("446c80", "446d");
  assert.ok("446c80" < mixed && mixed < "446d", mixed);
});

test("rankBetween: rejects bad input instead of producing a misordered key", () => {
  assert.throws(() => rankBetween("bfca", "9c74"), /must sort before/);
  assert.throws(() => rankBetween("9C74", null), /Unexpected rank key/);
  assert.throws(() => rankBetween(null, "0000"), /No rank key fits/);
});

test("rankBetween: always strictly between, lowercase hex, whole bytes (randomized)", () => {
  const randKey = () => crypto.randomBytes(crypto.randomInt(2, 4)).toString("hex");
  for (let i = 0; i < 2000; i++) {
    let [lo, hi]: (string | null)[] = [randKey(), randKey()].sort();
    if (lo === hi) continue;
    if (i % 3 === 0) lo = null;
    if (i % 5 === 0) hi = null;
    const k = rankBetween(lo, hi);
    assert.match(k, /^[0-9a-f]+$/);
    assert.equal(k.length % 2, 0);
    if (lo != null) assert.ok(lo < k, `${lo} < ${k}`);
    if (hi != null) assert.ok(k < hi, `${k} < ${hi}`);
  }
  // Repeated appends stay strictly increasing; repeated squeezes stay inside the gap.
  let last: string | null = null;
  for (let i = 0; i < 60; i++) {
    const k = rankBetween(last, null);
    if (last != null) assert.ok(k > last);
    last = k;
  }
  let lo = "446c";
  for (let i = 0; i < 60; i++) {
    const k = rankBetween(lo, "446d");
    assert.ok(lo < k && k < "446d");
    lo = k;
  }
});

// ---- planning ----

const A = "tagA0000000";
const B = "tagB0000000";
const C = "tagC0000000";
const link = (tagId: string, rankInTask: string) => ({ id: `task0000000.${tagId}`, tagId, rankInTask });

test("planTagEdit: first tag on an untagged task becomes the primary", () => {
  const plan = planTagEdit([], null, [A], []);
  assert.deepEqual(plan.create, [{ tagId: A, rankInTask: "8000" }]);
  assert.equal(plan.primaryTagId, A);
  assert.deepEqual(plan.result, [A]);
});

test("planTagEdit: new tags go after existing ones; primary unchanged", () => {
  const plan = planTagEdit([link(B, "bfca"), link(A, "9c74")], A, [C], []);
  assert.equal(plan.create.length, 1);
  assert.ok(plan.create[0].rankInTask > "bfca");
  assert.deepEqual(plan.result, [A, B, C]);
  assert.equal(plan.primaryTagId, A);
});

test("planTagEdit: removing the primary promotes the next tag", () => {
  const plan = planTagEdit([link(A, "9c74"), link(B, "bfca")], A, [], [A]);
  assert.deepEqual(plan.remove.map((l) => l.tagId), [A]);
  assert.equal(plan.primaryTagId, B);
  assert.deepEqual(plan.result, [B]);
});

test("planTagEdit: removing every tag clears the primary", () => {
  const plan = planTagEdit([link(A, "9c74"), link(B, "bfca")], A, [], [A, B]);
  assert.equal(plan.primaryTagId, null);
  assert.deepEqual(plan.result, []);
});

test("planTagEdit: no-op requests are reported, not planned", () => {
  const plan = planTagEdit([link(A, "9c74")], A, [A], [C]);
  assert.deepEqual(plan.create, []);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.alreadyPresent, [A]);
  assert.deepEqual(plan.notPresent, [C]);
});

test("planTagEdit: the same tag in add and remove is an error", () => {
  assert.throws(() => planTagEdit([], null, [A], [A]), /both added and removed/);
});

test("planTagEdit: a primary with no link (older writers) gets a link in the first slot", () => {
  const plan = planTagEdit([link(B, "bfca")], A, [C], []);
  const repair = plan.create.find((c) => c.tagId === A);
  assert.ok(repair && repair.rankInTask < "bfca");
  assert.deepEqual(plan.result, [A, B, C]);
  assert.equal(plan.primaryTagId, A);
});

// ---- XML shape and round trips ----

test("buildAddTask with tags: primary context plus one OmniFocus-shaped link per tag", () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "Fix bug", tagIds: ["tagAgent000", "tagReview00"] });
  assert.match(xml, /<context idref="tagAgent000"\/>/);
  const ls = links(xml);
  assert.equal(ls.length, 2);
  assert.match(ls[0], new RegExp(`^<task-to-tag id="${id}\\.tagAgent000">`));
  // Same children, in the same order, as OmniFocus 4 writes.
  const children = [...ls[0].matchAll(/<\s*([a-z-]+)[\s>/]/g)].map((m) => m[1]);
  assert.deepEqual(children, ["task-to-tag", "added", "task", "context", "rank-in-task", "rank-in-tag"]);
  assert.match(ls[0], /<rank-in-tag\/>/);

  db.applyTransaction(xml);
  assert.deepEqual(db.view(db.tasks.get(id)!).tagNames, ["Agent", "Review"]);
  assert.equal(db.tasks.get(id)!.primaryTagId, "tagAgent000");
});

test("tag swap round trip: Agent -> Decision keeps order and moves the primary", () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "Fix bug", tagIds: ["tagAgent000", "tagReview00"] });
  db.applyTransaction(xml);
  const task = db.tasks.get(id)!;

  const plan = planTagEdit(db.tagLinksForTask(id), task.primaryTagId, ["tagDecide00"], ["tagAgent000"]);
  const edit = buildUpdateTask(
    id,
    { added: task.added, primaryTagId: plan.primaryTagId },
    { create: plan.create, removeIds: plan.remove.map((l) => l.id) },
  );
  assert.match(edit, new RegExp(`<task-to-tag id="${id}\\.tagAgent000" op="delete"/>`));
  db.applyTransaction(edit);

  const after = db.tasks.get(id)!;
  assert.deepEqual(db.view(after).tagNames, ["Review", "Decision"]);
  assert.equal(after.primaryTagId, "tagReview00");
  assert.equal(after.name, "Fix bug", "partial update keeps other fields");
});

test("removing the last tag writes an empty <context/>", () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "One tag", tagIds: ["tagAgent000"] });
  db.applyTransaction(xml);
  const plan = planTagEdit(db.tagLinksForTask(id), "tagAgent000", [], ["tagAgent000"]);
  const edit = buildUpdateTask(id, { primaryTagId: plan.primaryTagId }, { removeIds: plan.remove.map((l) => l.id) });
  assert.match(edit, /<context\/>/);
  db.applyTransaction(edit);
  assert.equal(db.tasks.get(id)!.primaryTagId, null);
  assert.deepEqual(db.view(db.tasks.get(id)!).tagNames, []);
});

test("keys as the app stores them: trimmed `c0` sorts before its `c0003f`, and we append after both", () => {
  // Seen live (OmniFocus 4.9.3): our `c000` came back as `c0`, and the app put
  // a tag added after it at `c0003f`.
  const db = new Database();
  db.applyTransaction(`${OPEN}
    <context id="tagThink000"><name>Thinking</name></context>
    <context id="tagWrite000"><name>Writing</name></context>
    <task id="t1"><name>T</name><context idref="tagThink000"/></task>
    <task-to-tag id="t1.tagWrite000"><task idref="t1"/><context idref="tagWrite000"/><rank-in-task>c0003f</rank-in-task><rank-in-tag/></task-to-tag>
    <task-to-tag id="t1.tagThink000"><task idref="t1"/><context idref="tagThink000"/><rank-in-task>c0</rank-in-task><rank-in-tag/></task-to-tag>
  </omnifocus>`);
  assert.deepEqual(db.view(db.tasks.get("t1")!).tagIds, ["tagThink000", "tagWrite000"]);
  const plan = planTagEdit(
    db.tagLinksForTask("t1").map((l) => ({ id: l.id, tagId: l.tagId, rankInTask: l.rankInTask })),
    "tagThink000",
    ["tagNew00000"],
    [],
  );
  assert.equal(plan.create.length, 1);
  assert.ok(plan.create[0].rankInTask > "c0003f");
  assert.deepEqual(plan.result, ["tagThink000", "tagWrite000", "tagNew00000"]);
  assert.equal(rankBetween(null, "c0") < "c0", true);
});

test("Database orders a task's tags by rank-in-task, not document order", () => {
  const db = dbWithTags();
  db.applyTransaction(`${OPEN}
    <task id="taskOrder00"><name>x</name><context idref="tagReview00"/></task>
    <task-to-tag id="taskOrder00.tagAgent000"><task idref="taskOrder00"/><context idref="tagAgent000"/><rank-in-task>f1e0</rank-in-task><rank-in-tag/></task-to-tag>
    <task-to-tag id="taskOrder00.tagReview00"><task idref="taskOrder00"/><context idref="tagReview00"/><rank-in-task>446c</rank-in-task><rank-in-tag/></task-to-tag>
  </omnifocus>`);
  assert.deepEqual(db.view(db.tasks.get("taskOrder00")!).tagNames, ["Review", "Agent"]);
});

test("task-to-tag op=update merges onto the existing link", () => {
  const db = dbWithTags();
  db.applyTransaction(`${OPEN}
    <task id="taskMerge00"><name>x</name><context idref="tagAgent000"/></task>
    <task-to-tag id="taskMerge00.tagAgent000"><task idref="taskMerge00"/><context idref="tagAgent000"/><rank-in-task>9c74</rank-in-task><rank-in-tag/></task-to-tag>
  </omnifocus>`);
  db.applyTransaction(`${OPEN}
    <task-to-tag id="taskMerge00.tagAgent000" op="update"><rank-in-task>9c7480</rank-in-task></task-to-tag>
  </omnifocus>`);
  const [l] = db.tagLinksForTask("taskMerge00");
  assert.equal(l.tagId, "tagAgent000");
  assert.equal(l.rankInTask, "9c7480");
});

test("tagPath shows nested tags as Parent : Child", () => {
  assert.equal(dbWithTags().tagPath("tagSam00000"), "People : Sam");
});

// ---- service: name resolution, one atomic write, no-op skips the write ----

function fakeService(db: Database): { service: OmniFocusService; writes: string[] } {
  const config: Config = {
    username: "test",
    password: "test",
    passphrase: "test",
    syncBaseUrl: "http://127.0.0.1:9",
    database: "OmniFocus.ofocus",
    ofocusUrl: "http://127.0.0.1:9/test/OmniFocus.ofocus/",
    clientName: "test",
    clientStateFile: path.join(os.tmpdir(), `ofsm-test-${crypto.randomUUID()}.json`),
    readOnly: false,
    httpTimeoutMs: 1000,
  };
  const service = new OmniFocusService(config);
  const writes: string[] = [];
  const s = service as unknown as Record<string, unknown>;
  s.cache = { db, listing: { transactions: [], clientFiles: [], encrypted: false }, headTail: null };
  s.initialized = true;
  s.commit = async (xml: string) => {
    writes.push(xml);
    db.applyTransaction(xml); // keep the in-memory db current, like a re-sync would
  };
  return { service, writes };
}

test("service editTask: resolves names and paths, writes one transaction, reports the result", async () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "Plan trip", tagIds: ["tagAgent000"] });
  db.applyTransaction(xml);
  const { service, writes } = fakeService(db);

  const r = await service.editTask(id, {}, { add: ["decision", "People : Sam"], remove: ["Agent"] });
  assert.equal(writes.length, 1);
  assert.equal(r.changed, true);
  assert.deepEqual(r.tags, ["Decision", "Sam"]);
  assert.deepEqual(r.added, ["Decision", "Sam"]);
  assert.deepEqual(r.removed, ["Agent"]);
  assert.equal(db.tasks.get(id)!.primaryTagId, "tagDecide00");
  assert.deepEqual(
    db.tagLinksForTask(id).map((l) => l.tagId),
    ["tagDecide00", "tagSam00000"],
  );

  const again = await service.editTask(id, {}, { add: ["Decision"] });
  assert.equal(again.changed, false);
  assert.deepEqual(again.alreadyPresent, ["Decision"]);
  assert.equal(writes.length, 1, "a no-op edit writes nothing");
});

test("service: an ambiguous tag name lists the candidate paths", async () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "x" });
  db.applyTransaction(xml);
  const { service, writes } = fakeService(db);
  await assert.rejects(
    service.editTask(id, {}, { add: ["Sam"] }),
    /Ambiguous tag name "Sam" \("People : Sam", "Work : Sam"\)/,
  );
  assert.equal(writes.length, 0);
});

test("service addTask: tag + tags become one primary context and ordered links", async () => {
  const db = dbWithTags();
  const { service, writes } = fakeService(db);
  const { id, tags } = await service.addTask({
    name: "Research camps",
    tagNameOrId: "Agent",
    tagNamesOrIds: ["Review", "agent"],
  });
  assert.deepEqual(tags, ["Agent", "Review"]);
  assert.equal(links(writes[0]).length, 2);
  assert.deepEqual(db.view(db.tasks.get(id)!).tagNames, ["Agent", "Review"]);
});

test("deleting a tagged task deletes its tag links in the same transaction", () => {
  const db = dbWithTags();
  const { xml, id } = buildAddTask({ name: "Tagged", tagIds: ["tagAgent000", "tagReview00"] });
  db.applyTransaction(xml);
  const linkIds = db.tagLinksForTask(id).map((l) => l.id);
  const del = buildDeleteTask(id, linkIds);
  assert.equal(links(del).length, 2);
  assert.match(del, new RegExp(`<task id="${id}" op="delete"/>`));
  db.applyTransaction(del);
  assert.ok(!db.tasks.has(id));
  assert.equal(db.tagLinksForTask(id).length, 0);
});
