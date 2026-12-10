import { spawnSync } from "node:child_process";

/** One row of the process table: a process, its parent and its group. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

/** Reads `ps -Ao pid=,ppid=,pgid=`. Lines that are not three numbers are left out. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) });
  }
  return rows;
}

/** Every process started by `pid` or by something it started, nearest first. `pid` itself is not among them. */
export function descendantsOf(pid: number, table: ProcessRow[]): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of table) {
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const found: ProcessRow[] = [];
  const seen = new Set<number>([pid]);
  const queue = [pid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift() as number) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/** The process table as it is now, or nothing when it cannot be read. */
export function readProcessTable(): ProcessRow[] {
  const ps = spawnSync("ps", ["-Ao", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 5_000 });
  return ps.status === 0 ? parseProcessTable(ps.stdout) : [];
}

/**
 * What a signal to a server has to reach: the group it leads, and every
 * process under it that is in another group.
 *
 * The harness starts a server as the leader of a new group and signals the
 * group, which reaches everything the server started in the ordinary way.
 * `cf dev` does not start its dev server in the ordinary way: it hands over
 * to Vite in a group of Vite's own. A kill sent to the group ends `cf` and
 * leaves Vite and the runtime under it serving, holding the port, the
 * project's lock and the state files.
 *
 * The processes have to be found before the signal is sent: once their
 * parent is gone they belong to nobody and cannot be found by it.
 */
export function strays(pid: number, table: ProcessRow[] = readProcessTable()): number[] {
  return descendantsOf(pid, table)
    .filter((row) => row.pgid !== pid)
    .map((row) => row.pid);
}

/** Sends a signal to a server's group and to the processes under it that left the group. Never throws. */
export function signalTree(pid: number, signal: NodeJS.Signals, outside: number[] = strays(pid)): void {
  for (const target of [-pid, ...outside]) {
    try {
      process.kill(target, signal);
    } catch {
      // already gone
    }
  }
}
