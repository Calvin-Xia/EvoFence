/** Synchronous SQLite contracts shared by the ledger and session stores. */
/** Open options `Ledger` actually passes (`src/lib/ledger.js:23-25`). */
export interface SqliteOpenOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
}

/** `Statement.run()` result, narrowed to the two fields the ledger reads. */
export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * A prepared statement. `Row` is the shape of one row as returned by `get()`/`all()`; the
 * ledger parameterises it per query with the table shape that query selects.
 */
export interface SqliteStatement<Row = unknown> {
  /** Binds named (`@name`) or positional parameters, then executes the statement once. */
  run(...params: unknown[]): SqliteRunResult;
  /** First matching row, or `undefined`. */
  get(...params: unknown[]): Row | undefined;
  /** Every matching row, in query order. */
  all(...params: unknown[]): Row[];
}

/** A synchronous `better-sqlite3` database handle. */
export interface SqliteDatabase {
  prepare<Row = unknown>(source: string): SqliteStatement<Row>;
  exec(source: string): unknown;
  pragma(source: string): unknown;
  transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result;
  readonly open: boolean;
  close(): unknown;
}
