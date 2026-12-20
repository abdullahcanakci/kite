/** Small helpers over D1 so services read as queries, not plumbing. */
export const first = <T>(db: D1Database, sql: string, ...args: unknown[]) =>
  db.prepare(sql).bind(...args).first<T>();

export const all = async <T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> =>
  (await db.prepare(sql).bind(...args).all<T>()).results;

export const run = (db: D1Database, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();

export const stmt = (db: D1Database, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args);

/** "?, ?, ?" for an IN list. */
export const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");
