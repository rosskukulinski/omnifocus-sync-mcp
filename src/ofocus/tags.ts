/**
 * Task tag ordering and edits, matching how OmniFocus 4 stores them (checked
 * against a real database, 2026-12):
 *
 * - Every tag on a task has a `<task-to-tag id="TASK.TAG">` link with a
 *   `<rank-in-task>` sort key: lowercase hex whole bytes, compared as strings.
 *   OmniFocus drops trailing zero bytes from keys it stores (`c000` -> `c0`),
 *   which leaves their order unchanged.
 * - The task's `<context idref>` (its "primary tag") is the link with the lowest
 *   key, or an empty `<context/>` when the task has no tags.
 * - `<rank-in-tag>` (order within the tag's own list) is left empty.
 */

const MIN_DIGITS = 4;
const MAX_DIGITS = 32;
const HEX_KEY = /^[0-9a-f]+$/;

/** Order rank keys as OmniFocus does: plain string comparison, unranked last. */
export function compareRankKeys(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a < b ? -1 : 1;
}

function keyValue(key: string, digits: number): bigint {
  return BigInt("0x" + key.padEnd(digits, "0"));
}

/**
 * A new lowercase-hex rank key that sorts strictly between `lo` and `hi`
 * (`null` = open end). Uses the fewest whole bytes (4, 6, 8… digits) that fit.
 */
export function rankBetween(lo: string | null, hi: string | null): string {
  for (const key of [lo, hi]) {
    if (key != null && !HEX_KEY.test(key)) throw new Error(`Unexpected rank key "${key}"`);
  }
  if (lo != null && hi != null && !(lo < hi)) {
    throw new Error(`Rank key "${lo}" must sort before "${hi}"`);
  }
  let digits = Math.max(MIN_DIGITS, lo?.length ?? 0, hi?.length ?? 0);
  if (digits % 2) digits++;
  for (; digits <= MAX_DIGITS; digits += 2) {
    // Padding with zeros keeps string order and numeric order the same: anything
    // above lo·16^k sorts after lo, anything below hi·16^k sorts before hi.
    const a = lo == null ? 0n : keyValue(lo, digits);
    const b = hi == null ? 16n ** BigInt(digits) : keyValue(hi, digits);
    if (b - a >= 2n) return ((a + b) / 2n).toString(16).padStart(digits, "0");
  }
  throw new Error(`No rank key fits between "${lo}" and "${hi}"`);
}

export interface ExistingTagLink {
  id: string;
  tagId: string;
  rankInTask: string | null;
}

export interface TagEditPlan {
  /** Links to create, with their rank keys. */
  create: { tagId: string; rankInTask: string }[];
  /** Existing links to delete. */
  remove: ExistingTagLink[];
  /** The task's tag ids afterwards, in order. */
  result: string[];
  /** The primary tag afterwards (`result[0]`), or null when no tags remain. */
  primaryTagId: string | null;
  /** Requested additions that were already on the task. */
  alreadyPresent: string[];
  /** Requested removals that weren't on the task. */
  notPresent: string[];
}

/**
 * Work out the link changes for adding and removing tags on one task. New tags
 * go after the existing ones, in the order given. Removing the primary tag
 * promotes the next one.
 */
export function planTagEdit(
  links: ExistingTagLink[],
  primaryTagId: string | null,
  add: string[],
  remove: string[],
): TagEditPlan {
  const conflicting = add.filter((t) => remove.includes(t));
  if (conflicting.length) {
    throw new Error(`Tag(s) both added and removed: ${[...new Set(conflicting)].join(", ")}`);
  }
  const ordered = [...links].sort((a, b) => compareRankKeys(a.rankInTask, b.rankInTask));
  const onTask = new Set(ordered.map((l) => l.tagId));
  if (primaryTagId) onTask.add(primaryTagId);

  const create: TagEditPlan["create"] = [];
  // Older writers set <context idref> without a link. Give that tag a link in the
  // first slot so the result looks like something OmniFocus itself wrote.
  if (primaryTagId && !ordered.some((l) => l.tagId === primaryTagId) && !remove.includes(primaryTagId)) {
    const firstKey = ordered.find((l) => l.rankInTask != null)?.rankInTask ?? null;
    create.push({ tagId: primaryTagId, rankInTask: rankBetween(null, firstKey) });
  }

  const removeLinks = ordered.filter((l) => remove.includes(l.tagId));
  const kept = ordered.filter((l) => !remove.includes(l.tagId));
  const present = new Set([...kept.map((l) => l.tagId), ...create.map((c) => c.tagId)]);
  const alreadyPresent: string[] = [];

  // Append after the highest key in use (including links being deleted).
  let last: string | null = null;
  for (const key of [...ordered.map((l) => l.rankInTask), ...create.map((c) => c.rankInTask)]) {
    if (key != null && (last == null || key > last)) last = key;
  }
  for (const tagId of add) {
    if (present.has(tagId)) {
      if (!alreadyPresent.includes(tagId)) alreadyPresent.push(tagId);
      continue;
    }
    const rankInTask = rankBetween(last, null);
    create.push({ tagId, rankInTask });
    present.add(tagId);
    last = rankInTask;
  }

  const result = [
    ...kept.map((l) => ({ tagId: l.tagId, rank: l.rankInTask })),
    ...create.map((c) => ({ tagId: c.tagId, rank: c.rankInTask as string | null })),
  ]
    .sort((a, b) => compareRankKeys(a.rank, b.rank))
    .map((x) => x.tagId);

  return {
    create,
    remove: removeLinks,
    result,
    primaryTagId: result[0] ?? null,
    alreadyPresent,
    notPresent: [...new Set(remove.filter((t) => !onTask.has(t)))],
  };
}
