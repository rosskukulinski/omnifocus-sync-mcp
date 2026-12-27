export interface OFTask {
  id: string;
  name: string;
  note: string | null;
  added: string | null;
  modified: string | null;
  completed: string | null;
  due: string | null;
  defer: string | null; // <start>
  planned: string | null; // OF4.7 <planned>
  flagged: boolean;
  estimatedMinutes: number | null;
  parentId: string | null; // parent task/project (<task idref>)
  isProject: boolean;
  projectFolderId: string | null;
  projectStatus: string | null; // active|inactive|done|dropped
  inInbox: boolean;
  rank: number | null;
  order: string | null; // parallel|sequential
  droppedDate: string | null; // <hidden>
  repetitionRule: string | null;
  primaryTagId: string | null;
  tagIds: string[];
}

export interface OFFolder {
  id: string;
  name: string;
  parentId: string | null;
  rank: number | null;
  hidden: string | null;
}

export interface OFTag {
  id: string;
  name: string;
  parentId: string | null;
  rank: number | null;
}

/**
 * A task<->tag assignment (`<task-to-tag>`). OmniFocus 3+ keeps one link per tag
 * on a task, including the primary tag that the task's `<context idref>` names.
 */
export interface OFTagLink {
  /** `<taskId>.<tagId>` for links OmniFocus (or this server) creates. */
  id: string;
  taskId: string;
  tagId: string;
  /** Sort key for the task's tags: lowercase hex compared as strings ("9c74", "446c80"). */
  rankInTask: string | null;
}

export function newTask(id: string): OFTask {
  return {
    id,
    name: "",
    note: null,
    added: null,
    modified: null,
    completed: null,
    due: null,
    defer: null,
    planned: null,
    flagged: false,
    estimatedMinutes: null,
    parentId: null,
    isProject: false,
    projectFolderId: null,
    projectStatus: null,
    inInbox: false,
    rank: null,
    order: null,
    droppedDate: null,
    repetitionRule: null,
    primaryTagId: null,
    tagIds: [],
  };
}

/** A project's own state, from its `<status>` plus its completed and dropped dates. */
export type ProjectState = "active" | "on_hold" | "completed" | "dropped";

export interface TaskView extends OFTask {
  projectName: string | null;
  /** State of the containing project (a project contains itself); null outside any project. */
  projectState: ProjectState | null;
  tagNames: string[];
  status: "completed" | "dropped" | "active";
}
