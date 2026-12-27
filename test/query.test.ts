import test from "node:test";
import assert from "node:assert/strict";
import { Database } from "../src/ofocus/database.js";
import type { TaskView } from "../src/ofocus/model.js";
import { queryTasks, summarizeTask, type QueryOptions } from "../src/ofocus/query.js";

/** Local wall-clock noon, like the floating due/defer dates below, so any TZ agrees. */
const NOW = new Date(2026, 0, 15, 12, 0, 0);
const DONE = "<completed>2026-01-10T00:00:00.000Z</completed>";
const DROPPED = "<hidden>2026-01-10T00:00:00.000Z</hidden>";

function views(body: string): TaskView[] {
  const db = new Database();
  db.applyTransaction(`<?xml version="1.0" encoding="UTF-8"?>
    <omnifocus xmlns="http://www.omnigroup.com/namespace/OmniFocus/v2">${body}</omnifocus>`);
  return db.allTaskViews();
}

/** A task whose id is its name. */
const task = (name: string, children = "") => `<task id="${name}"><name>${name}</name>${children}</task>`;
const project = (name: string, status: string, children = "") =>
  task(name, `<project><status>${status}</status></project>${children}`);
const within = (parent: string) => `<task idref="${parent}"/>`;

function names(tasks: TaskView[], opts: QueryOptions = {}): string[] {
  return queryTasks(tasks, { now: NOW, ...opts }).map((t) => t.name);
}

/** One flagged, due task in a project of each state, so every filter could match it. */
const MATCHES_ALL = "<flagged>true</flagged><due>2026-01-16T17:00:00.000</due>";
const PROJECTS = views(
  [
    project("P-active", "active"),
    project("P-hold", "inactive"),
    project("P-dropped", "dropped"),
    project("P-hidden", "active", DROPPED),
    project("P-done", "done"),
    project("P-completed", "active", DONE),
    ...["active", "hold", "dropped", "hidden", "done", "completed"].map((s) =>
      task(`in-${s}`, within(`P-${s}`) + MATCHES_ALL),
    ),
    task("group", within("P-dropped")),
    task("nested", within("group") + MATCHES_ALL),
    task("no-project", MATCHES_ALL),
  ].join(""),
);

/** One active, one completed and one dropped task that match every filter. */
const STATUSES = views(
  ["active", "completed", "dropped"]
    .map((s) =>
      task(s, `<inbox>true</inbox>${MATCHES_ALL}${s === "completed" ? DONE : s === "dropped" ? DROPPED : ""}`),
    )
    .join(""),
);

const FILTERS = ["remaining", "available", "flagged", "due_soon", "inbox"] as const;

// ---- completed and dropped tasks ----

for (const filter of FILTERS) {
  test(`${filter}: hides completed and dropped tasks`, () => {
    assert.deepEqual(names(STATUSES, { filter }), ["active"]);
  });

  test(`${filter}: includeCompleted adds completed tasks, never dropped ones`, () => {
    assert.deepEqual(names(STATUSES, { filter, includeCompleted: true }), ["active", "completed"]);
  });
}

test("includeCompleted: completed tasks must still match the rest of the filter", () => {
  const tasks = views(
    project("P-dropped", "dropped") +
      task("plain", DONE) +
      task("deferred", `${DONE}<start>2026-02-01T00:00:00.000</start>`) +
      task("in-dropped", DONE + within("P-dropped")),
  );
  const list = (filter: QueryOptions["filter"]) => names(tasks, { filter, includeCompleted: true });
  assert.deepEqual(list("remaining"), ["deferred", "plain"]);
  assert.deepEqual(list("available"), ["plain"]);
  assert.deepEqual(list("flagged"), []);
  assert.deepEqual(list("due_soon"), []);
  assert.deepEqual(list("inbox"), []);
});

test("all: returns completed and dropped tasks with or without includeCompleted", () => {
  const every = ["active", "completed", "dropped"];
  assert.deepEqual(names(STATUSES, { filter: "all" }), every);
  assert.deepEqual(names(STATUSES, { filter: "all", includeCompleted: true }), every);
});

// ---- project state ----

test("available: leaves out tasks in on-hold, dropped and completed projects", () => {
  assert.deepEqual(names(PROJECTS, { filter: "available" }), ["in-active", "no-project"]);
});

for (const filter of ["remaining", "flagged", "due_soon"] as const) {
  test(`${filter}: leaves out dropped and completed projects, keeps on-hold ones`, () => {
    assert.deepEqual(names(PROJECTS, { filter }), ["in-active", "in-hold", "no-project"]);
  });
}

test("all: ignores project state", () => {
  assert.equal(names(PROJECTS, { filter: "all" }).length, 9);
});

test("projects are left out unless includeProjects, and then follow their own state", () => {
  assert.ok(!names(PROJECTS, { filter: "all" }).includes("P-active"));
  const projects = (filter: QueryOptions["filter"]) =>
    names(PROJECTS, { filter, includeProjects: true }).filter((n) => n.startsWith("P-"));
  assert.deepEqual(projects("remaining"), ["P-active", "P-hold"]);
  assert.deepEqual(projects("available"), ["P-active"]);
  assert.equal(projects("all").length, 6);
});

// ---- what each filter selects ----

test("remaining is the default filter; inbox and flagged select on their own field", () => {
  const tasks = views(
    task("flag", "<flagged>true</flagged>") + task("inbox", "<inbox>true</inbox>") + task("plain"),
  );
  assert.deepEqual(names(tasks), ["flag", "inbox", "plain"]);
  assert.deepEqual(names(tasks, { filter: "flagged" }), ["flag"]);
  assert.deepEqual(names(tasks, { filter: "inbox" }), ["inbox"]);
});

test("available: a task becomes available at its defer time", () => {
  const tasks = views(
    task("at", "<start>2026-01-15T12:00:00.000</start>") +
      task("future", "<start>2026-01-15T12:00:01.000</start>") +
      task("none") +
      task("past", "<start>2026-01-14T00:00:00.000</start>") +
      task("unparseable", "<start>someday</start>"),
  );
  assert.deepEqual(names(tasks, { filter: "available" }), ["at", "none", "past", "unparseable"]);
});

test("due_soon: overdue and due within dueWithinDays, 7 by default", () => {
  const tasks = views(
    task("overdue", "<due>2026-01-01T17:00:00.000</due>") +
      task("day1", "<due>2026-01-16T12:00:00.000</due>") +
      task("day7", "<due>2026-01-22T12:00:00.000</due>") +
      task("day7-later", "<due>2026-01-22T12:00:01.000</due>") +
      task("undated"),
  );
  assert.deepEqual(names(tasks, { filter: "due_soon" }), ["overdue", "day1", "day7"]);
  assert.deepEqual(names(tasks, { filter: "due_soon", dueWithinDays: 1 }), ["overdue", "day1"]);
  assert.deepEqual(names(tasks, { filter: "due_soon", dueWithinDays: 0 }), ["overdue"]);
});

test("now defaults to the clock", () => {
  const tasks = views(
    task("past", "<start>2000-01-01T00:00:00.000</start>") +
      task("future", "<start>2999-01-01T00:00:00.000</start>"),
  );
  assert.deepEqual(queryTasks(tasks, { filter: "available" }).map((t) => t.name), ["past"]);
});

// ---- project, tag and search options ----

const OPTIONS = views(
  `<context id="tagErrand"><name>Errand</name></context>
   <context id="tagHome"><name>Home</name></context>` +
    project("Kitchen", "active") +
    task("Buy paint", `${within("Kitchen")}<context idref="tagErrand"/>`) +
    task("Measure wall", `${within("Kitchen")}<note>Before buying PAINT</note><context idref="tagHome"/>`) +
    task("Post letter", '<context idref="tagErrand"/>'),
);

test("project and tag match whole names, case-insensitively", () => {
  assert.deepEqual(names(OPTIONS, { project: "kitchen" }), ["Buy paint", "Measure wall"]);
  assert.deepEqual(names(OPTIONS, { project: "Kitch" }), []);
  assert.deepEqual(names(OPTIONS, { tag: "ERRAND" }), ["Buy paint", "Post letter"]);
  assert.deepEqual(names(OPTIONS, { tag: "Err" }), []);
});

test("search matches part of the name or note; options combine", () => {
  assert.deepEqual(names(OPTIONS, { search: "Paint" }), ["Buy paint", "Measure wall"]);
  assert.deepEqual(names(OPTIONS, { search: "nothing" }), []);
  assert.deepEqual(names(OPTIONS, { search: "paint", tag: "home", project: "Kitchen" }), ["Measure wall"]);
});

// ---- order and limit ----

test("sorts flagged first, then by due date with undated last, then by name; limit cuts after sorting", () => {
  const due = (day: string) => `<due>2026-01-${day}T17:00:00.000</due>`;
  const tasks = views(
    task("d-undated") +
      task("c-undated") +
      task("b-late", due("20")) +
      task("z-early", due("16")) +
      task("a-late", due("20")) +
      task("flag-undated", "<flagged>true</flagged>") +
      task("flag-due", `<flagged>true</flagged>${due("30")}`),
  );
  const sorted = ["flag-due", "flag-undated", "z-early", "a-late", "b-late", "c-undated", "d-undated"];
  assert.deepEqual(names(tasks), sorted);
  assert.deepEqual(names(tasks, { limit: 3 }), sorted.slice(0, 3));
  assert.deepEqual(names(tasks, { limit: 0 }), sorted, "0 means no limit");
});

// ---- output ----

test("summarizeTask: a bare task has only the basics; set fields are included", () => {
  const defined = (t: TaskView) => JSON.parse(JSON.stringify(summarizeTask(t)));
  assert.deepEqual(defined(views(task("bare"))[0]), { id: "bare", name: "bare", status: "active" });

  const [proj, full] = views(
    project("P", "inactive") +
      task(
        "full",
        `${within("P")}${MATCHES_ALL}<inbox>true</inbox><note>n</note><context idref="t1"/>
         <start>2026-01-01T00:00:00.000</start><estimated-minutes>5</estimated-minutes>${DONE}`,
      ),
  );
  assert.deepEqual(defined(proj), {
    id: "P",
    name: "P",
    status: "active",
    project: "P",
    isProject: true,
    projectStatus: "inactive",
  });
  assert.deepEqual(defined(full), {
    id: "full",
    name: "full",
    status: "completed",
    flagged: true,
    project: "P",
    tags: ["t1"],
    due: "2026-01-16T17:00:00.000",
    defer: "2026-01-01T00:00:00.000",
    completed: "2026-01-10T00:00:00.000Z",
    inbox: true,
    note: "n",
    estimatedMinutes: 5,
  });
});
