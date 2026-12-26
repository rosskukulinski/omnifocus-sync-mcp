#!/usr/bin/env node
// Small diagnostic CLI for testing against a live Omni Sync Server account.
// Usage: OMNIFOCUS_SYNC_USERNAME=... OMNIFOCUS_SYNC_PASSWORD=... tsx src/cli.ts <cmd>
//   sync                 show database counts
//   list [filter]        list tasks (remaining|available|flagged|inbox|due_soon|all)
//   projects             list projects
//   add "name" [+Tag]... add an inbox task, optionally with tags
//   show <id>            one task, with its tag links and rank keys
//   tags <id> [+Tag] [-Tag]...  add (+) and remove (-) tags; quote "Parent : Child" paths
//   complete <id>        complete a task
import { loadConfig } from "./config.js";
import { OmniFocusService } from "./ofocus/service.js";
import { queryTasks, summarizeTask, TaskFilter } from "./ofocus/query.js";

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const service = new OmniFocusService(loadConfig());

  switch (cmd) {
    case "sync": {
      const { db } = await service.refresh();
      console.log(
        JSON.stringify(
          {
            tasks: db.tasks.size,
            projects: [...db.tasks.values()].filter((t) => t.isProject).length,
            folders: db.folders.size,
            tags: db.tags.size,
            encrypted: service.encrypted,
          },
          null,
          2,
        ),
      );
      break;
    }
    case "list": {
      const tasks = await service.tasks();
      const results = queryTasks(tasks, { filter: (rest[0] as TaskFilter) ?? "remaining", limit: 100 });
      console.log(JSON.stringify(results.map(summarizeTask), null, 2));
      break;
    }
    case "projects": {
      const db = await service.db();
      const projects = (await service.projects()).map((p) => ({
        id: p.id,
        name: p.name,
        folder: db.folderPath(p.projectFolderId),
        status: p.projectStatus ?? "active",
      }));
      console.log(JSON.stringify(projects, null, 2));
      break;
    }
    case "add": {
      const tags = rest.filter((w) => w.startsWith("+")).map((w) => w.slice(1));
      const name = rest.filter((w) => !w.startsWith("+")).join(" ");
      const { id, tags: added } = await service.addTask({ name, tagNamesOrIds: tags });
      console.log(`Added task ${id}${added.length ? ` with tags: ${added.join(", ")}` : ""}`);
      break;
    }
    case "show": {
      const db = await service.db();
      const t = db.tasks.get(rest[0]);
      if (!t) throw new Error(`No task with id ${rest[0]}`);
      const links = db.tagLinksForTask(t.id).map((l) => ({
        link: l.id,
        tag: db.tagPath(l.tagId) ?? l.tagId,
        rankInTask: l.rankInTask,
      }));
      console.log(JSON.stringify({ ...summarizeTask(db.view(t)), primaryTagId: t.primaryTagId, links }, null, 2));
      break;
    }
    case "tags": {
      const [id, ...ops] = rest;
      const add = ops.filter((o) => o.startsWith("+")).map((o) => o.slice(1));
      const remove = ops.filter((o) => o.startsWith("-")).map((o) => o.slice(1));
      if (!id || add.length + remove.length === 0) throw new Error("Usage: tags <id> [+Tag] [-Tag]...");
      console.log(JSON.stringify(await service.editTask(id, {}, { add, remove }), null, 2));
      break;
    }
    case "complete": {
      await service.completeTask(rest[0]);
      console.log(`Completed ${rest[0]}`);
      break;
    }
    case "delete": {
      await service.deleteTask(rest[0]);
      console.log(`Deleted ${rest[0]}`);
      break;
    }
    default:
      console.error("Unknown command. Try: sync | list | projects | add | show | tags | complete | delete");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
