// Node-compatible wrapper around `bun:sqlite`'s Database.
//
// The rest of the provider credential code was written against Node's
// `node:sqlite` `DatabaseSync` API (constructor `(path, { readOnly })`,
// `exec`, `prepare(...).get/run/all`, `close`). This wrapper keeps that shape
// on top of Bun's synchronous SQLite driver, normalizing the two observable
// differences:
//   - `get()` returns `null` for no row in bun:sqlite, but `undefined` in Node.
//   - On Windows, bun:sqlite keeps the file locked until every prepared
//     statement is finalized before/in addition to closing the database.
import { Database } from 'bun:sqlite'

export interface SqliteDatabaseOptions {
  readOnly?: boolean
}

export interface SqliteRunResult {
  changes: number
  lastInsertRowid: number | bigint
}

export interface SqliteStatement {
  get(...params: any[]): any
  all(...params: any[]): any[]
  run(...params: any[]): SqliteRunResult
}

export class DatabaseSync {
  private readonly db: Database
  private readonly statements = new Set<{ finalize: () => void }>()
  private closed = false

  constructor(path: string, options?: SqliteDatabaseOptions) {
    const readOnly = Boolean(options?.readOnly)
    this.db = new Database(path, { readonly: readOnly, create: !readOnly })
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  prepare(sql: string): SqliteStatement {
    const statement = this.db.prepare(sql)
    this.statements.add(statement as unknown as { finalize: () => void })
    return {
      get: (...params: any[]) => {
        const row = statement.get(...params)
        return row === null ? undefined : row
      },
      all: (...params: any[]) => statement.all(...params),
      run: (...params: any[]) => statement.run(...params),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const statement of this.statements) {
      try {
        statement.finalize()
      } catch {
        // Statement already finalized.
      }
    }
    this.statements.clear()
    this.db.close()
  }
}
