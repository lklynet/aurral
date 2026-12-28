import type Database from "better-sqlite3";

type Statement = { count: number; rows: number; ms: number; args: unknown[] };

// SQLite reports "SCAN t" for "FROM library_tracks AS t". A scan using an index
// is a different plan, including the ordered index walks that stop at LIMIT.
function scannedTable(tables: Set<string>, source: string, detail: string) {
  const name = /^SCAN (\w+)(?: AS \w+)?(?: LEFT-JOIN)?$/.exec(detail)?.[1]?.toLowerCase();
  if (!name || tables.has(name)) return name;
  for (const [, table, alias] of source.matchAll(
    /\b(?:FROM|JOIN)\s+"?(\w+)"?\s+(?:AS\s+)?"?(\w+)"?/gi,
  )) {
    if (alias?.toLowerCase() === name && tables.has(table!.toLowerCase())) {
      return table!.toLowerCase();
    }
  }
}

function summarize(db: Database.Database, tables: Set<string>, executed: Map<string, Statement>) {
  const scans = new Set<string>();
  let fullScans = 0;
  let sorts = 0;
  let queries = 0;
  let rows = 0;
  let sqlMs = 0;
  const statements = [];
  for (const [source, entry] of executed) {
    queries += entry.count;
    rows += entry.rows;
    sqlMs += entry.ms;
    const plan = /^\s*(WITH|SELECT|UPDATE|DELETE|INSERT)/i.test(source)
      ? db
          .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${source}`)
          .all(...entry.args)
          .map(({ detail }) => detail)
      : [];
    statements.push({ source, count: entry.count, rows: entry.rows, ms: entry.ms, plan });
    for (const detail of plan) {
      const table = scannedTable(tables, source, detail);
      if (table) {
        scans.add(table);
        fullScans += entry.count;
      }
      if (detail.startsWith("USE TEMP B-TREE")) sorts += entry.count;
    }
  }
  return { queries, rows, sorts, fullScans, scans: [...scans].sort(), sqlMs, statements };
}

// iterate() does the work on next(). Count only rows the consumer actually read
// and let a short-circuiting consumer release the SQLite cursor normally.
function measureCursor(cursor: IterableIterator<unknown>, entry: Statement) {
  const next = cursor.next.bind(cursor);
  cursor.next = () => {
    const started = performance.now();
    const result = next();
    entry.ms += performance.now() - started;
    if (!result.done) entry.rows++;
    return result;
  };
  return cursor;
}

export function recordStatements(db: Database.Database) {
  const tables = new Set(
    db
      .prepare<[], string>(
        "SELECT lower(name) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .pluck()
      .all(),
  );
  const changes = db.prepare<[], number>("SELECT total_changes()").pluck();
  let before = 0;
  let recording = false;
  const executed = new Map<string, Statement>();
  const prototype = Reflect.getPrototypeOf(changes);
  if (!prototype) throw new Error("better-sqlite3 statements have no prototype to wrap");
  const originals = new Map<string, unknown>();
  for (const method of ["run", "get", "all", "iterate"]) {
    const original: unknown = Reflect.get(prototype, method);
    if (typeof original !== "function") throw new Error(`Statement.${method} is missing`);
    originals.set(method, original);
    Reflect.set(
      prototype,
      method,
      function (this: Database.Statement<unknown[], unknown>, ...args: unknown[]) {
        if (!recording || this.database !== db) return Reflect.apply(original, this, args);
        const entry = executed.get(this.source) ?? { count: 0, rows: 0, ms: 0, args };
        if (!entry.count) executed.set(this.source, entry);
        entry.count++;
        const started = performance.now();
        const result: unknown = Reflect.apply(original, this, args);
        entry.ms += performance.now() - started;
        if (method === "iterate") return measureCursor(result as IterableIterator<unknown>, entry);
        if (method === "all" && Array.isArray(result)) entry.rows += result.length;
        if (method === "get" && result !== undefined) entry.rows++;
        return result;
      },
    );
  }
  return {
    start() {
      executed.clear();
      before = changes.get()!;
      recording = true;
    },
    finish() {
      recording = false;
      return { changes: changes.get()! - before, ...summarize(db, tables, executed) };
    },
    restore() {
      for (const [method, original] of originals) Reflect.set(prototype, method, original);
    },
  };
}
