import { createHash } from 'node:crypto'
import type { CasResult, DomainRecord, DomainStore } from './ports.js'

/**
 * R4 详案 §4.1/§12.1: the durable Domain/KV adapter over the host's own `ctx.storageDomain` facility. One my-fish
 * domain holds every aggregate as a full `{revision, value}` record; reads are synchronous from the domain's
 * authoritative in-memory state and every write resolves only after the backend acknowledged durability. No second
 * database is created and no storage dependency is imported: the facility is consumed through the exact structural
 * contract verified from `@deepseek-ai/dsh-storage-domain@0.2.1-rc.2` (open/table/get/put/update/close).
 */
export const MYFISH_DOMAIN_NAME = 'myfish'

export interface StoredRecord {
  readonly revision: string
  readonly value: unknown
}

/** The verified `valueSchema.parse` boundary: stored records must be JSON objects carrying a non-empty revision. */
export interface RecordSchema {
  parse(value: unknown): StoredRecord
}

const RECORD_SCHEMA: RecordSchema = {
  parse(value: unknown): StoredRecord {
    if (typeof value !== 'object' || value === null) throw new TypeError('DOMAIN_RECORD_NOT_OBJECT')
    const record = value as { revision?: unknown; value?: unknown }
    if (typeof record.revision !== 'string' || record.revision.length === 0) throw new TypeError('DOMAIN_RECORD_REVISION')
    if (record.value === undefined) throw new TypeError('DOMAIN_RECORD_VALUE_UNDEFINED')
    return { revision: record.revision, value: record.value }
  },
}

/**
 * Domain declaration handed to `ctx.storageDomain.open`. Table names and the record key are plain strings; the schema
 * is a structural `parse` implementation because the host validates records through that one method.
 */
export interface MyFishDomainSpec {
  readonly name: string
  readonly version: number
  readonly tables: { readonly records: { readonly valueSchema: RecordSchema } }
  readonly global?: never
}

export const myFishDomainSpec: MyFishDomainSpec = Object.freeze({
  name: MYFISH_DOMAIN_NAME,
  version: 1,
  tables: Object.freeze({ records: Object.freeze({ valueSchema: RECORD_SCHEMA }) }),
})

/** The table half of `@deepseek-ai/dsh-storage-domain`'s `KvTable` that this adapter uses. */
export interface KvTableLike<K extends string, V> {
  get(key: K): V | undefined
  put(key: K, value: V): Promise<void>
  update(key: K, fn: (current: V) => V): Promise<V>
}

function revisionOf(key: string, previous: string | undefined, value: unknown): string {
  return createHash('sha256').update(JSON.stringify([key, previous ?? null, value]), 'utf8').digest('hex').slice(0, 24)
}

function assertJson(value: unknown): void {
  if (value === undefined) throw new Error('DOMAIN_VALUE_UNDEFINED')
  if (JSON.stringify(value) === undefined) throw new Error('DOMAIN_VALUE_NOT_SERIALIZABLE')
}

/**
 * `DomainStore` over one DSH domain table. Per-key chains serialize this process's updates so the CAS check and the
 * durable write observe the same record; the domain itself never merges partial updates.
 */
export class DomainTableStore implements DomainStore {
  readonly #table: KvTableLike<string, StoredRecord>
  readonly #chains = new Map<string, Promise<void>>()

  constructor(table: KvTableLike<string, StoredRecord>) {
    this.#table = table
  }

  async read<V>(key: string): Promise<DomainRecord<V> | undefined> {
    await this.#chains.get(key)
    const record = this.#table.get(key)
    if (record === undefined) return undefined
    return { revision: record.revision, value: record.value as V }
  }

  /** Construction-time synchronous read straight from the domain's authoritative in-memory table (no await chain). */
  readSync<V>(key: string): DomainRecord<V> | undefined {
    const record = this.#table.get(key)
    if (record === undefined) return undefined
    return { revision: record.revision, value: record.value as V }
  }

  async update<V>(key: string, expectedRevision: string | undefined, mutate: (current: V | undefined) => V): Promise<CasResult<V>> {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    let release!: () => void
    const chain = new Promise<void>((resolve) => { release = resolve })
    this.#chains.set(key, previous.then(() => chain))
    await previous
    try {
      const current = this.#table.get(key)
      // Exact CAS: `undefined` expects the first write only; a mismatch is a stale view, never a silent merge.
      if (current !== undefined && current.revision !== expectedRevision) return { ok: false, code: 'STALE_REVISION' }
      if (current === undefined && expectedRevision !== undefined) return { ok: false, code: 'STALE_REVISION' }
      const value = mutate(current?.value as V | undefined)
      assertJson(value)
      const record: StoredRecord = { revision: revisionOf(key, current?.revision, value), value }
      if (current === undefined) await this.#table.put(key, record)
      else await this.#table.update(key, () => record)
      return { ok: true, record: { revision: record.revision, value } }
    } finally {
      release()
    }
  }
}

/** Structural view of `ctx.storageDomain` (no cordis import; the host owns the real service). */
export interface StorageDomainFacility {
  open(spec: MyFishDomainSpec): Promise<{
    readonly name: string
    table(name: 'records'): KvTableLike<string, StoredRecord>
    close(): Promise<void>
  }>
}

export interface OpenedDomainStore {
  readonly mode: 'domain'
  readonly store: DomainStore
  close(): Promise<void>
}

/** Opens the single my-fish domain on the isolated profile's storage facility. */
export async function openMyFishDomain(facility: StorageDomainFacility): Promise<OpenedDomainStore> {
  const domain = await facility.open(myFishDomainSpec)
  return Object.freeze({
    mode: 'domain' as const,
    store: new DomainTableStore(domain.table('records')),
    close: () => domain.close(),
  })
}
