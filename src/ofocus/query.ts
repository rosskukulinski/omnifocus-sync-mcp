import { TaskView } from "./model.js";

export type TaskFilter = "remaining" | "available" | "flagged" | "inbox" | "due_soon" | "all";

export interface QueryOptions {
  filter?: TaskFilter;
  project?: string;
  tag?: string;
  search?: string;
  /** Also return completed tasks that otherwise match the filter. */
  includeCompleted?: boolean;
  includeProjects?: boolean;
  dueWithinDays?: number;
  limit?: number;
  /** Current time for the available and due_soon filters (default: the clock). */
  now?: Date;
}

function parseWhen(s: string | null): number | null {
  if (!s) return null;
  const t = new Date(s).getTime();
  return Number.isNaN(t) ? null : t;
}

export function queryTasks(tasks: TaskView[], opts: QueryOptions): TaskView[] {
  const filter = opts.filter ?? "remaining";
  const now = (opts.now ?? new Date()).getTime();
  const dueWindow = (opts.dueWithinDays ?? 7) * 86400_000;

  // Dropped tasks never match; completed ones only when asked for.
  const statusOk = (t: TaskView) =>
    t.status === "active" || (t.status === "completed" && opts.includeCompleted === true);
  // Tasks in a dropped or completed project are finished with, whatever their own status.
  const remains = (t: TaskView) =>
    statusOk(t) && t.projectState !== "dropped" && t.projectState !== "completed";

  let result = tasks.filter((t) => opts.includeProjects || !t.isProject);

  switch (filter) {
    case "inbox":
      result = result.filter((t) => t.inInbox && statusOk(t));
      break;
    case "flagged":
      result = result.filter((t) => t.flagged && remains(t));
      break;
    case "available":
      result = result.filter((t) => {
        if (!remains(t) || t.projectState === "on_hold") return false;
        const defer = parseWhen(t.defer);
        return defer == null || defer <= now;
      });
      break;
    case "due_soon":
      result = result.filter((t) => {
        if (!remains(t)) return false;
        const due = parseWhen(t.due);
        return due != null && due - now <= dueWindow;
      });
      break;
    case "remaining":
      result = result.filter(remains);
      break;
    case "all":
      break;
  }

  if (opts.project) {
    const p = opts.project.toLowerCase();
    result = result.filter((t) => (t.projectName ?? "").toLowerCase() === p);
  }
  if (opts.tag) {
    const tg = opts.tag.toLowerCase();
    result = result.filter((t) => t.tagNames.some((n) => n.toLowerCase() === tg));
  }
  if (opts.search) {
    const q = opts.search.toLowerCase();
    result = result.filter(
      (t) => t.name.toLowerCase().includes(q) || (t.note ?? "").toLowerCase().includes(q),
    );
  }

  // Sort: flagged first, then by due date, then name.
  result.sort((a, b) => {
    if (a.flagged !== b.flagged) return a.flagged ? -1 : 1;
    const da = parseWhen(a.due) ?? Infinity;
    const dbb = parseWhen(b.due) ?? Infinity;
    if (da !== dbb) return da - dbb;
    return a.name.localeCompare(b.name);
  });

  if (opts.limit && opts.limit > 0) result = result.slice(0, opts.limit);
  return result;
}

export function summarizeTask(t: TaskView) {
  return {
    id: t.id,
    name: t.name,
    status: t.status,
    flagged: t.flagged || undefined,
    project: t.projectName ?? undefined,
    tags: t.tagNames.length ? t.tagNames : undefined,
    due: t.due ?? undefined,
    defer: t.defer ?? undefined,
    completed: t.completed ?? undefined,
    inbox: t.inInbox || undefined,
    note: t.note ?? undefined,
    estimatedMinutes: t.estimatedMinutes ?? undefined,
    isProject: t.isProject || undefined,
    projectStatus: t.isProject ? t.projectStatus ?? undefined : undefined,
  };
}
