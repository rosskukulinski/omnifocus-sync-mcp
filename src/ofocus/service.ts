import { Config } from "../config.js";
import { WebDavClient } from "../webdav/client.js";
import { Database } from "./database.js";
import { ClientState, loadOrCreateClientState } from "./clientState.js";
import { OmniFocusStore, StoreListing } from "./store.js";
import { TaskView } from "./model.js";
import { planTagEdit, TagEditPlan } from "./tags.js";
import {
  AddTaskInput,
  buildAddTask,
  buildClientPlist,
  buildDeleteTask,
  buildUpdateTask,
  UpdateTaskFields,
} from "./writer.js";

/** Tags to add to or remove from a task, by name, "Parent : Child" path, or id. */
export interface TagChanges {
  add?: string[];
  remove?: string[];
}

export interface EditTaskResult {
  /** False when nothing needed writing (e.g. the tags were already as requested). */
  changed: boolean;
  /** The task's tags afterwards, in order; the first is the primary tag. */
  tags: string[];
  added: string[];
  removed: string[];
  /** Requested additions that were already on the task. */
  alreadyPresent: string[];
  /** Requested removals that weren't on the task. */
  notPresent: string[];
}

interface Loaded {
  db: Database;
  listing: StoreListing;
  headTail: string | null;
}

/** High-level OmniFocus operations over the sync store. */
export class OmniFocusService {
  private readonly store: OmniFocusStore;
  private readonly clientState: ClientState;
  private cache: Loaded | null = null;
  private initialized = false;

  constructor(private readonly config: Config) {
    const dav = new WebDavClient({
      baseUrl: config.ofocusUrl,
      username: config.username,
      password: config.password,
    });
    this.store = new OmniFocusStore(dav, config.ofocusUrl);
    this.clientState = loadOrCreateClientState(config.clientStateFile, config.clientName);
  }

  private async init(): Promise<void> {
    if (this.initialized) return;
    const listing = await this.store.list();
    if (listing.encrypted) {
      await this.store.unlock(this.config.passphrase);
    }
    this.initialized = true;
  }

  /** Load (or reload) the full database from the server. */
  async refresh(): Promise<Loaded> {
    await this.init();
    this.cache = await this.store.loadDatabase();
    return this.cache;
  }

  private async loaded(): Promise<Loaded> {
    if (!this.cache) return this.refresh();
    return this.cache;
  }

  get readOnly(): boolean {
    return this.config.readOnly;
  }

  get encrypted(): boolean {
    return this.store.isEncrypted;
  }

  // ---- Reads ----

  async tasks(): Promise<TaskView[]> {
    return (await this.loaded()).db.allTaskViews();
  }

  async projects(): Promise<TaskView[]> {
    return (await this.tasks()).filter((t) => t.isProject);
  }

  async db(): Promise<Database> {
    return (await this.loaded()).db;
  }

  private async resolveProjectId(nameOrId: string): Promise<string> {
    const projects = await this.projects();
    const byId = projects.find((p) => p.id === nameOrId);
    if (byId) return byId.id;
    const matches = projects.filter((p) => p.name.toLowerCase() === nameOrId.toLowerCase());
    if (matches.length === 1) return matches[0].id;
    if (matches.length === 0) throw new Error(`No project named "${nameOrId}"`);
    throw new Error(`Ambiguous project name "${nameOrId}" (${matches.length} matches)`);
  }

  /** Resolve a tag by id, full "Parent : Child" path, or unique name (case-insensitive). */
  private async resolveTagId(nameOrId: string): Promise<string> {
    const db = await this.db();
    if (db.tags.has(nameOrId)) return nameOrId;
    const tags = [...db.tags.values()];
    const normPath = (s: string) =>
      s
        .split(":")
        .map((part) => part.trim().toLowerCase())
        .join(" : ");
    if (nameOrId.includes(":")) {
      const wanted = normPath(nameOrId);
      const byPath = tags.filter((t) => normPath(db.tagPath(t.id) ?? "") === wanted);
      if (byPath.length === 1) return byPath[0].id;
    }
    const wanted = nameOrId.trim().toLowerCase();
    const matches = tags.filter((t) => t.name.toLowerCase() === wanted);
    if (matches.length === 1) return matches[0].id;
    if (matches.length === 0) throw new Error(`No tag named "${nameOrId}"`);
    const paths = matches.map((t) => `"${db.tagPath(t.id)}"`).join(", ");
    throw new Error(`Ambiguous tag name "${nameOrId}" (${paths}); use the full path or the tag id`);
  }

  private async resolveTagIds(namesOrIds: string[] = []): Promise<string[]> {
    const ids: string[] = [];
    for (const n of namesOrIds) ids.push(await this.resolveTagId(n));
    return ids;
  }

  // ---- Writes ----

  private assertWritable(): void {
    if (this.config.readOnly) throw new Error("Server is in read-only mode (OMNIFOCUS_READ_ONLY)");
  }

  /** Commit a contents.xml transaction and refresh our client registration. */
  private async commit(contentsXml: string): Promise<void> {
    const loaded = await this.loaded();
    const parents = loaded.headTail ? [loaded.headTail] : [];
    const { tail } = await this.store.writeTransaction(contentsXml, parents);
    // Register/refresh our client file so we're a recognized sync participant.
    const plistXml = buildClientPlist({
      clientId: this.clientState.clientId,
      hostId: this.clientState.hostId,
      name: this.clientState.name,
      registrationDate: new Date(this.clientState.registrationDate),
      lastSyncDate: new Date(),
      tailIdentifiers: [tail],
    });
    const clientFile = await this.store.writeClientFile(this.clientState.clientId, plistXml);
    // Keep one registration per client: drop the ones earlier commits left.
    // The transaction is already written, so a failure here is not an error.
    await this.store.pruneClientFiles(this.clientState.clientId, clientFile).catch(() => []);
    // Local cache is now stale.
    this.cache = null;
  }

  async addTask(
    input: AddTaskInput & {
      projectNameOrId?: string;
      /** Primary tag; same as putting it first in tagNamesOrIds. */
      tagNameOrId?: string;
      tagNamesOrIds?: string[];
    },
  ): Promise<{ id: string; tags: string[] }> {
    this.assertWritable();
    const { db } = await this.loaded();
    const resolved: AddTaskInput = { ...input };
    if (input.projectNameOrId) resolved.parentId = await this.resolveProjectId(input.projectNameOrId);
    const tagIds = await this.resolveTagIds([
      ...(input.tagNameOrId ? [input.tagNameOrId] : []),
      ...(input.tagNamesOrIds ?? []),
    ]);
    resolved.tagId = undefined;
    resolved.tagIds = [...new Set([...(input.tagId ? [input.tagId] : []), ...(input.tagIds ?? []), ...tagIds])];
    const { xml, id } = buildAddTask(resolved);
    await this.commit(xml);
    return { id, tags: resolved.tagIds.map((t) => db.tags.get(t)?.name ?? t) };
  }

  async completeTask(id: string, when: Date = new Date()): Promise<void> {
    this.assertWritable();
    const loaded = await this.loaded();
    const task = loaded.db.tasks.get(id);
    if (!task) throw new Error(`No task with id ${id}`);
    const xml = buildUpdateTask(id, { completed: when, added: task.added });
    await this.commit(xml);
  }

  /**
   * Edit a task's fields and/or tags in one transaction. Added tags go after the
   * existing ones; removing the primary (first) tag promotes the next one.
   */
  async editTask(
    id: string,
    fields: UpdateTaskFields,
    tagChanges: TagChanges = {},
  ): Promise<EditTaskResult> {
    this.assertWritable();
    const { db } = await this.loaded();
    const task = db.tasks.get(id);
    if (!task) throw new Error(`No task with id ${id}`);

    let plan: TagEditPlan | null = null;
    if (tagChanges.add?.length || tagChanges.remove?.length) {
      const add = await this.resolveTagIds(tagChanges.add);
      const remove = await this.resolveTagIds(tagChanges.remove);
      plan = planTagEdit(db.tagLinksForTask(id), task.primaryTagId, add, remove);
    }

    const name = (tagId: string) => db.tags.get(tagId)?.name ?? tagId;
    const before = db.view(task).tagIds;
    const after = plan ? plan.result : before;
    const result: EditTaskResult = {
      changed: false,
      tags: after.map(name),
      added: after.filter((t) => !before.includes(t)).map(name),
      removed: before.filter((t) => !after.includes(t)).map(name),
      alreadyPresent: (plan?.alreadyPresent ?? []).map(name),
      notPresent: (plan?.notPresent ?? []).map(name),
    };

    const primaryChanged = plan != null && plan.primaryTagId !== task.primaryTagId;
    const linksChanged = plan != null && plan.create.length + plan.remove.length > 0;
    const fieldsChanged = Object.values(fields).some((v) => v !== undefined);
    if (!fieldsChanged && !primaryChanged && !linksChanged) return result;

    const xml = buildUpdateTask(
      id,
      {
        ...fields,
        added: task.added,
        ...(primaryChanged ? { primaryTagId: plan!.primaryTagId } : {}),
      },
      plan ? { create: plan.create, removeIds: plan.remove.map((l) => l.id) } : {},
    );
    await this.commit(xml);
    return { ...result, changed: true };
  }

  async deleteTask(id: string): Promise<void> {
    this.assertWritable();
    const loaded = await this.loaded();
    if (!loaded.db.tasks.get(id)) throw new Error(`No task with id ${id}`);
    // Delete the task's tag links too, so no link is left pointing at nothing.
    const linkIds = loaded.db.tagLinksForTask(id).map((l) => l.id);
    await this.commit(buildDeleteTask(id, linkIds));
  }
}
