/** Display model for the resources card. The daemon's snapshots stay raw. */
import { SUBAGENTS_FOLDER_NAME } from "./messages";
import type { ResourceGroup, ResourcesBreakdown, ResourceProcess } from "./protocol";
import { conversationById, type SidebarState } from "./sidebar/state";

export type ResourceRow = ResourceGroup | {
  kind: "project" | "round";
  key: string;
  name: string;
  cpuPercent: number | null;
  memoryBytes: number;
  children: ResourceRow[];
};

type Usage = Pick<ResourceProcess, "cpuPercent" | "memoryBytes">;

/**
 * Pick the earliest previous row within one point of the current maximum.
 * Unlike a pairwise "almost equal" comparator this bounds the inversion even
 * for a long chain of near-ties. Tighten the margin below 2% so idle rows
 * cannot bury active ones. At most 60 owners or eight processes per list.
 */
function cpuOrder<T extends Usage>(rows: T[], previous: readonly T[], key: (row: T) => string | number): T[] {
  rows.sort((a, b) => (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) || b.memoryBytes - a.memoryBytes);
  if (!previous.length) return rows;
  const rank = new Map(previous.map((row, i) => [key(row), i]));
  for (let i = 0; i < rows.length; i++) {
    const max = rows[i].cpuPercent ?? 0;
    const floor = max - Math.min(1, max / 2);
    let best = i;
    let priority = rank.get(key(rows[i])) ?? Infinity;
    for (let j = i + 1; j < rows.length && (rows[j].cpuPercent ?? 0) >= floor; j++) {
      const candidate = rank.get(key(rows[j])) ?? Infinity;
      if (candidate < priority) {
        best = j;
        priority = candidate;
      }
    }
    if (best !== i) rows.splice(i, 0, rows.splice(best, 1)[0]);
  }
  return rows;
}

export function byUsage<T extends Usage>(rows: T[], sort: "cpu" | "memory"): T[] {
  return sort === "cpu" ? rows : [...rows].sort((a, b) => b.memoryBytes - a.memoryBytes);
}

/** Six-second half-life, using sample time even when a push was delayed. */
export function smoothCpu(next: ResourcesBreakdown, previous: ResourcesBreakdown): ResourcesBreakdown {
  const elapsed = next.sampledAt - previous.sampledAt;
  if (elapsed <= 0 || next.host !== previous.host) return next;
  const weight = 2 ** (-elapsed / 6000);
  const average = (row: Usage, old?: Usage) => row.cpuPercent === null || old?.cpuPercent == null
    ? row.cpuPercent : row.cpuPercent + (old.cpuPercent - row.cpuPercent) * weight;
  const known = new Map(previous.groups.map(group => [group.key, group]));
  const groups = next.groups.map(group => {
    const old = known.get(group.key);
    if (!old) return group;
    const processes = group.processes.map(process => {
      const before = old.processes.find(p => p.pid === process.pid && p.name === process.name);
      return { ...process, cpuPercent: average(process, before) };
    });
    return { ...group, cpuPercent: average(group, old), processes: cpuOrder(processes, old.processes, p => p.pid) };
  });
  return { ...next, groups };
}

function total(kind: "project" | "round", key: string, name: string, children: ResourceRow[]): ResourceRow {
  let cpuPercent: number | null = null;
  let memoryBytes = 0;
  for (const child of children) {
    if (child.cpuPercent !== null) cpuPercent = (cpuPercent ?? 0) + child.cpuPercent;
    memoryBytes += child.memoryBytes;
  }
  return { kind, key, name, cpuPercent, memoryBytes, children };
}

/**
 * Only infer rounds ("Project R5 · task") inside a real sibling set or
 * project folder. The shared subagents folder contains unrelated projects.
 * The parent's own commands remain a separate owner.
 */
export function resourceTree(groups: ResourceGroup[], sidebar: SidebarState, previous: ResourceRow[] = []): ResourceRow[] {
  const folders = new Map(sidebar.folders.map(folder => [folder.id, folder]));
  const projects = new Map<string, { name: string; members: ResourceGroup[]; rounds: Map<string, ResourceGroup[]> }>();
  const roots: ResourceRow[] = [];
  for (const group of groups) {
    const conv = conversationById(sidebar, group.convId);
    const parent = conv?.parentConversationId;
    const folder = conv?.folderId && folders.get(conv.folderId);
    const project = folder && (folder.parentId || folder.name !== SUBAGENTS_FOLDER_NAME) ? folder : null;
    if (!parent && !project) {
      roots.push(group);
      continue;
    }
    const match = /^(.+?)\s+(R\d+)\s+[·•]\s+(.+)$/u.exec(group.name);
    const scope = parent ? `parent:${parent}` : `folder:${project!.id}`;
    const key = `project:${scope}:${match?.[1] ?? ""}`;
    let bucket = projects.get(key);
    if (!bucket) {
      const name = match?.[1] ?? (parent ? conversationById(sidebar, parent)?.title : project?.name);
      if (!name) {
        roots.push(group);
        continue;
      }
      bucket = { name: parent && !match ? `${name} · agents` : name, members: [], rounds: new Map() };
      projects.set(key, bucket);
    }
    bucket.members.push(group);
    if (match) {
      const [, , round, task] = match;
      const members = bucket.rounds.get(round) ?? [];
      members.push({ ...group, name: task });
      bucket.rounds.set(round, members);
    }
  }
  for (const [key, { name, members, rounds }] of projects) {
    // Avoid collapsing an open project when a sibling finishes or briefly
    // falls below the daemon's reporting limit.
    if (members.length === 1 && !previous.some(row => row.key === key)) {
      roots.push(members[0]);
      continue;
    }
    const children: ResourceRow[] = rounds.size === 0 ? members : [...rounds].map(([round, tasks]) =>
      total("round", `round:${key}:${round}`, round, tasks));
    roots.push(total("project", key, name, children));
  }
  function order(rows: ResourceRow[], prior: ResourceRow[]): ResourceRow[] {
    for (const row of rows) {
      if (!("children" in row)) continue;
      const old = prior.find(item => item.key === row.key);
      order(row.children, old && "children" in old ? old.children : []);
    }
    return cpuOrder(rows, prior, row => row.key);
  }
  return order(roots, previous);
}
