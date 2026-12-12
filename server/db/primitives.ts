import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { Principal } from '../home/common.ts'

export const id = () => randomUUID()
export const now = () => new Date().toISOString()

export function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status })
}

export function required(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) fail('缺少有效的 ' + label)
  return value.trim()
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  return db.isTransaction ? fn() : transaction(db, fn)
}

export function migrate(db: DatabaseSync, migrations: readonly ((db: DatabaseSync) => void)[]) {
  transaction(db, () => {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > migrations.length) throw Error('数据库版本高于当前工作台支持的版本')
    for (let i = version; i < migrations.length; i++) {
      migrations[i](db)
      db.exec('PRAGMA user_version=' + (i + 1))
    }
  })
}

export function normalizeFactKey(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

// Wake hint only. A rolled-back insertion can cause a harmless empty read.
// Consumers must still read committed event rows and recover from their cursor.
const eventWrites = new WeakMap<DatabaseSync, number>()
export const eventWriteCount = (db: DatabaseSync) => eventWrites.get(db) ?? 0

export function changed(db: DatabaseSync, kind: string, body: Record<string, unknown>) {
  db.prepare('INSERT INTO events(kind,body) VALUES(?,?)').run(kind, JSON.stringify(body))
  eventWrites.set(db, eventWriteCount(db) + 1)
}

export const unpack = (row: any, fields: string[]) => {
  if (!row) return row
  const result = { ...row }
  for (const field of fields) if (typeof result[field] === 'string') result[field] = JSON.parse(result[field])
  return result
}

export function one(db: DatabaseSync, sql: string, ...args: any[]): any {
  return db.prepare(sql).get(...args)
}

export function must(db: DatabaseSync, sql: string, ...args: any[]) {
  return one(db, sql, ...args) ?? fail('记录不存在', 404)
}

export const owner: Principal = { id: 'owner', owner: true, projects: [] }
