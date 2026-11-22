/**
 * R4/R5 W1/W2: durable domain runtime fixtures.
 *
 * 覆盖：单记录 CAS（首写/过期/并发串行）、JSON 介质约束、跨实例“重启”后仍读到同一 revision、domain facility
 * 组合根（open/table/close）以及非 domain 模式的显式声明。全部离线，无宿主、无产品测试、无真实服务。
 */
import { describe, expect, it } from 'vitest'
import {
  DomainTableStore,
  MYFISH_DOMAIN_NAME,
  apply,
  createMyFishCore,
  myFishDomainSpec,
  openMyFishDomain,
  type KvTableLike,
  type StoredRecord,
} from '../src/index.js'

class FakeTable implements KvTableLike<string, StoredRecord> {
  readonly records = new Map<string, StoredRecord>()
  get(key: string): StoredRecord | undefined { return this.records.get(key) }
  async put(key: string, value: StoredRecord): Promise<void> { this.records.set(key, value) }
  async update(key: string, fn: (current: StoredRecord) => StoredRecord): Promise<StoredRecord> {
    const current = this.records.get(key)
    if (current === undefined) throw new Error('missing-key')
    const next = fn(current)
    this.records.set(key, next)
    return next
  }
}

describe('R4 durable domain store: exact CAS over one record', () => {
  it('writes the first record only when the caller expected absence, and rejects a stale view', async () => {
    const table = new FakeTable()
    const store = new DomainTableStore(table)
    const first = await store.update<{ n: number }>('persona-head', undefined, () => ({ n: 1 }))
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(await store.read('persona-head')).toMatchObject({ revision: first.record.revision })
    // A stale (undefined) expectation never overwrites an existing record.
    expect(await store.update('persona-head', undefined, () => ({ n: 99 }))).toEqual({ ok: false, code: 'STALE_REVISION' })
    // A stale revision is refused with the exact code, and the stored value did not move.
    expect(await store.update('persona-head', 'someone-else', () => ({ n: 2 }))).toEqual({ ok: false, code: 'STALE_REVISION' })
    expect((await store.read<{ n: number }>('persona-head'))?.value.n).toBe(1)
  })

  it('serializes concurrent updates so exactly one of two same-revision writers wins', async () => {
    const table = new FakeTable()
    const store = new DomainTableStore(table)
    const seeded = await store.update<{ n: number }>('diary-entries', undefined, () => ({ n: 0 }))
    if (!seeded.ok) throw new Error('seed failed')
    const [a, b] = await Promise.all([
      store.update<{ n: number }>('diary-entries', seeded.record.revision, (current) => ({ n: (current?.n ?? 0) + 1 })),
      store.update<{ n: number }>('diary-entries', seeded.record.revision, (current) => ({ n: (current?.n ?? 0) + 10 })),
    ])
    expect([a.ok, b.ok].sort()).toEqual([false, true].sort())
    expect((await store.read<{ n: number }>('diary-entries'))?.value.n).toBe(1)
  })

  it('refuses values that do not survive the JSON medium', async () => {
    const store = new DomainTableStore(new FakeTable())
    await expect(store.update('persona-head', undefined, () => undefined)).rejects.toThrow('DOMAIN_VALUE_UNDEFINED')
  })
})

describe('R4 durable domain store: restart reads the same head', () => {
  it('keeps persona and diary head revisions across two cores over the same table', async () => {
    const table = new FakeTable()
    const first = createMyFishCore({ storage: new DomainTableStore(table), storageMode: 'domain', now: () => '2026-11-19T00:00:00.000Z' })
    await first.stores.diary.append({
      schema_version: 1,
      candidate_id: 'diary-restart-1',
      base_revision: 'diary-empty-v1',
      event_start: '2026-11-18T10:00:00.000Z',
      event_end: '2026-11-18T11:00:00.000Z',
      text_first_person: '我们在隔离环境里验证了持久化。',
      uncertainty: 'qualified',
      source_refs: [{ id: 'src-restart', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    })
    const before = await first.admin.status()
    // A new process over the SAME domain table (no in-memory carry-over) must see the durable head.
    const second = createMyFishCore({ storage: new DomainTableStore(table), storageMode: 'domain', now: () => '2026-11-19T00:00:00.000Z' })
    const after = await second.admin.status()
    expect(after.diaryEntries).toBe(1)
    expect(after.diaryRevision).toBe(before.diaryRevision)
    expect(after.storageMode).toBe('domain')
    expect((await second.admin.diaryView({ audience: 'owner_private' })).entries[0]?.text).toContain('持久化')
  })
})

describe('R4 domain composition root', () => {
  it('opens the single myfish domain on the host facility and closes it', async () => {
    const table = new FakeTable()
    const opened: string[] = []
    let closed = 0
    const facility = {
      async open(spec: typeof myFishDomainSpec) {
        opened.push(`${spec.name}@${spec.version}`)
        return {
          name: spec.name,
          table(name: 'records') {
            expect(name).toBe('records')
            return table
          },
          async close() { closed++ },
        }
      },
    }
    const store = await openMyFishDomain(facility)
    expect(store.mode).toBe('domain')
    expect(opened).toEqual([`${MYFISH_DOMAIN_NAME}@1`])
    await store.store.update('persona-head', undefined, () => ({ ok: true }))
    expect(table.records.size).toBe(1)
    await store.close()
    expect(closed).toBe(1)
  })

  it('declares the memory mode for the explicit test store (durability is never claimed)', () => {
    expect(createMyFishCore().storage.mode).toBe('memory')
    expect(createMyFishCore({ storage: new DomainTableStore(new FakeTable()) }).storage.mode).toBe('injected')
  })
})


describe('R4 core plugin: cordis service access without inject', () => {
  it('reads storageDomain through the reflection accessor and provides myFishCore only after the durable open', async () => {
    const table = new FakeTable()
    const provided = new Map<string, unknown>()
    const opened: string[] = []
    const host = {
      // A real cordis Context exposes services through `get`; reading the property without `inject` throws.
      get: (name: string) => name === 'storageDomain'
        ? { async open(spec: typeof myFishDomainSpec) { opened.push(`${spec.name}@${spec.version}`); return { name: spec.name, table: () => table, async close() {} } } }
        : undefined,
      provide: (name: string, value: unknown) => { provided.set(name, value) },
      effect: () => () => {},
      get storageDomain(): never { throw new Error('cannot get property "storageDomain" without inject') },
    }
    apply(host as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    const core = provided.get('myFishCore') as ReturnType<typeof createMyFishCore> | undefined
    expect(core?.storage.mode).toBe('domain')
    expect(opened).toEqual([`${MYFISH_DOMAIN_NAME}@1`])
  })
})
