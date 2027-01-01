import { describe, expect, it } from 'vitest'
import { createMemoryDomainStore, createMyFishCore } from '../src/index.js'
import type { DiaryCandidate, SourceRef } from '../src/ports.js'
import { DiaryDistiller } from '../src/diary/distill.js'
import { DIARY_ENTRIES_MAX, type DiaryStore } from '../src/diary/store.js'
import { estimateTokens } from '../src/persona/model.js'
import { DIARY_INJECTION_TOKEN_BUDGET } from '../src/diary/model.js'

function ref(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function entry(id: string, text: string, options: Partial<{ start: string; end: string; audience: DiaryCandidate['audience']; layer: DiaryCandidate['layer']; parents: string[] }> = {}): DiaryCandidate {
  return {
    schema_version: 1,
    candidate_id: id,
    base_revision: 'diary-empty-v1',
    event_start: options.start ?? '2026-11-16T10:00:00.000Z',
    event_end: options.end ?? '2026-11-16T11:00:00.000Z',
    text_first_person: text,
    uncertainty: 'qualified',
    source_refs: [ref(`${id}-src`)],
    audience: options.audience ?? 'owner_private',
    parent_entry_ids: options.parents ?? [],
    layer: options.layer ?? 'entry',
  }
}

describe('R4 diary quotas and validation', () => {
  it('allows 3 entries per deployment day and refuses the 4th', async () => {
    const core = createMyFishCore({ now: () => '2026-11-17T06:00:00.000Z' })
    const { diary } = core.stores
    for (const id of ['d1', 'd2', 'd3']) {
      const result = await diary.append(entry(id, `第 ${id} 条记忆片段。`))
      expect(result.ok).toBe(true)
    }
    const fourth = await diary.append(entry('d4', '第四条不该写入。'))
    expect(fourth.ok).toBe(false)
    if (!fourth.ok) expect(fourth.code).toBe('DIARY_QUOTA_DAY_EXHAUSTED')
  })

  it('refuses entries over 300 code points (Unicode-aware) and invalid candidates', async () => {
    const core = createMyFishCore()
    const { diary } = core.stores
    const long = '鱼'.repeat(301)
    expect([...long].length).toBe(301)
    const result = await diary.append(entry('long', long))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('DIARY_TEXT_TOO_LONG')
    const future = await diary.append(entry('future', '来自未来', { start: '2099-01-01T00:00:00.000Z', end: '2099-01-01T01:00:00.000Z' }))
    expect(future.ok).toBe(false)
    if (!future.ok) expect(future.code).toBe('DIARY_EVENT_FUTURE')
    const inverted = await diary.append(entry('inverted', '时间倒置', { start: '2026-11-16T11:00:00.000Z', end: '2026-11-16T10:00:00.000Z' }))
    expect(inverted.ok).toBe(false)
    if (!inverted.ok) expect(inverted.code).toBe('DIARY_EVENT_ORDER')
    const empty = await diary.append(entry('empty', ''))
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe('DIARY_TEXT_EMPTY')
  })

  it('keeps audiences separate in selection and never serves removed entries', async () => {
    const core = createMyFishCore()
    const { diary } = core.stores
    await diary.append(entry('g1', '群里的公开经历。', { audience: 'group' }))
    await diary.append(entry('p1', '和主人的私下经历。', { audience: 'owner_private' }))
    await diary.append(entry('t1', '任务过程里的事。', { audience: 'task_private' }))
    expect(diary.select({ audience: 'group' }).map((e) => e.text)).toEqual(['群里的公开经历。'])
    expect(diary.select({ audience: 'owner_private' }).map((e) => e.text)).toEqual(['和主人的私下经历。'])
    expect(diary.select({ audience: 'task_private' }).map((e) => e.text)).toEqual(['任务过程里的事。'])
    await diary.invalidateSources(['p1-src'], 5)
    expect(diary.select({ audience: 'owner_private' })).toEqual([])
    const groupStill = diary.select({ audience: 'group' })
    expect(groupStill).toHaveLength(1)
  })

  it('honors the injection token budget with the deterministic estimator', async () => {
    const core = createMyFishCore({ now: () => '2026-11-17T06:00:00.000Z' })
    const { diary } = core.stores
    // Three max-size (300 code point) entries: all within the default 1200 budget (3×300=900).
    for (const id of ['b1', 'b2', 'b3']) {
      const appended = await diary.append(entry(id, '记'.repeat(300)))
      expect(appended.ok).toBe(true)
    }
    const selected = diary.select({ audience: 'owner_private' })
    const total = selected.reduce((sum, e) => sum + estimateTokens(e.text), 0)
    expect(total).toBeLessThanOrEqual(DIARY_INJECTION_TOKEN_BUDGET)
    expect(selected.length).toBe(3)
    expect(total).toBe(900)
    // A smaller explicit budget skips entries that would not fit (never truncates mid-entry).
    const tight = diary.select({ audience: 'owner_private' }, { tokenBudget: 500 })
    expect(tight.length).toBe(1)
    expect(estimateTokens(tight[0]!.text)).toBeLessThanOrEqual(500)
  })
})

describe('R4 diary 7/30-day distill (synthetic clock)', () => {
  it('distills by EVENT age, keeps event time, and never distills twice into the same layer', async () => {
    const storage = createMemoryDomainStore()
    const core = createMyFishCore({ storage, now: () => '2026-11-24T00:00:00.000Z' })
    const { diary } = core.stores
    // Event on 11-15 is 9 days old at the synthetic 11-24: week layer applies.
    const appended = await diary.append(entry('old1', '一周前共同整理书架的经历。', { start: '2026-11-15T09:00:00.000Z', end: '2026-11-15T10:00:00.000Z' }))
    expect(appended.ok).toBe(true)
    const fresh = await diary.append(entry('new1', '今天的经历还没到蒸馏年龄。', { start: '2026-11-23T09:00:00.000Z', end: '2026-11-23T10:00:00.000Z' }))
    expect(fresh.ok).toBe(true)
    const distiller = new DiaryDistiller(diary, storage)
    const plan = distiller.plan('2026-11-24T00:00:00.000Z')
    expect(plan.week.map((c) => c.parent_entry_ids)).toEqual([['old1']])
    expect(plan.month).toEqual([])
    expect(plan.week[0]!.event_start).toBe('2026-11-15T09:00:00.000Z')
    // Applying consumes the shared daily quota (distill never bypasses the 3/day budget).
    const applied = await distiller.apply(plan)
    expect(applied.ok).toBe(true)
    const planAgain = distiller.plan('2026-11-24T00:00:00.000Z')
    expect(planAgain.week).toEqual([])
  })

  it('does not skip layers: a 30-day-old entry gets week first, month only after week', async () => {
    const storage = createMemoryDomainStore()
    const core = createMyFishCore({ storage, now: () => '2026-11-17T00:00:00.000Z' })
    const { diary } = core.stores
    await diary.append(entry('ancient', '一个月前的重要经历。', { start: '2026-10-15T09:00:00.000Z', end: '2026-10-15T10:00:00.000Z' }))
    const distiller = new DiaryDistiller(diary, storage)
    const first = distiller.plan('2026-11-17T00:00:00.000Z')
    expect(first.week.map((c) => c.parent_entry_ids)).toEqual([['ancient']])
    expect(first.month).toEqual([])
    expect((await distiller.apply(first)).ok).toBe(true)
    const second = distiller.plan('2026-11-17T00:00:00.000Z')
    expect(second.month.map((c) => c.parent_entry_ids)).toEqual([['ancient']])
    expect((await distiller.apply(second)).ok).toBe(true)
    // Removed parents block distill; invalidated entries never roll forward.
    await diary.invalidateSources(['ancient-src'], 9)
    const third = distiller.plan('2026-11-17T00:00:00.000Z')
    expect(third.week).toEqual([])
    expect(third.month).toEqual([])
  })
})

interface QuotaClock {
  now: () => string
  advanceDays: (days: number) => void
}

function quotaClock(startIso: string): QuotaClock {
  let current = Date.parse(startIso)
  return {
    now: () => new Date(current).toISOString(),
    advanceDays: (days: number) => { current += days * 86_400_000 },
  }
}

async function fillDiary(diary: DiaryStore, clock: QuotaClock, count: number, prefix: string): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % 3 === 0) clock.advanceDays(1)
    const result = await diary.append(entry(`${prefix}${index}`, `第 ${index} 条记忆片段。`, {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    }))
    expect(result.ok).toBe(true)
  }
}

describe('R4 diary effective capacity and rolling archive (512 active rows)', () => {
  it('keeps append and distill under the same cap and rolls the oldest distilled entry when full', async () => {
    const storage = createMemoryDomainStore()
    const clock = quotaClock('2026-01-02T04:00:00.000Z')
    const core = createMyFishCore({ storage, now: clock.now })
    const { diary } = core.stores
    expect(DIARY_ENTRIES_MAX).toBe(512)
    expect(new DiaryDistiller(diary, storage).entriesMax).toBe(DIARY_ENTRIES_MAX)
    await fillDiary(diary, clock, DIARY_ENTRIES_MAX, 'cap')
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX)
    const refused = await diary.append(entry('cap-over', '超过上限的新条目。', {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    }))
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe('DIARY_LEDGER_FULL')
    // With no already-distilled entry there is nothing safe to roll out: distill fails closed instead of exceeding 512.
    const impossible = await diary.applyDistill([entry('week-noparent', '没有父条目的蒸馏。', {
      layer: 'week',
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    })])
    expect(impossible.ok).toBe(false)
    if (!impossible.ok) expect(impossible.code).toBe('DIARY_LEDGER_FULL')
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX)
    // Distill consumes the same cap (and the last daily quota slot): one already-distilled row rolls out.
    const week = entry('week-cap0', '第 0 条记忆片段。', {
      layer: 'week',
      parents: ['cap0'],
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    })
    const applied = await diary.applyDistill([week])
    expect(applied.ok).toBe(true)
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX)
    expect(diary.archivedCount()).toBe(1)
    expect(diary.record().some((item) => item.entry_id === 'week-cap0')).toBe(true)
    expect(diary.record().some((item) => item.entry_id === 'cap0')).toBe(false)
    clock.advanceDays(1)
    const next = await diary.append(entry('cap-next', '滚动归档后新写入的条目。', {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    }))
    expect(next.ok).toBe(true)
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX)
    expect(diary.archivedCount()).toBe(2)
  })

  it('reclaims a slot when a source is revoked and refuses same-source re-injection after restart', async () => {
    const storage = createMemoryDomainStore()
    const clock = quotaClock('2026-01-02T04:00:00.000Z')
    const core = createMyFishCore({ storage, now: clock.now })
    const { diary } = core.stores
    await fillDiary(diary, clock, DIARY_ENTRIES_MAX, 'rev')
    expect(await diary.invalidateSources(['rev0-src'], 4)).toBe('done')
    expect(diary.record().filter((item) => item.removed)).toHaveLength(1)
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX - 1)
    expect(diary.record().filter((item) => item.removed)[0]?.text).toBe('')
    const reused = await diary.append(entry('rev-new', '撤权释放槽位后的新条目。', {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T01:00:00.000Z',
    }))
    expect(reused.ok).toBe(true)
    expect(diary.record().filter((item) => !item.removed)).toHaveLength(DIARY_ENTRIES_MAX)
    const restarted = createMyFishCore({ storage, now: clock.now })
    await restarted.stores.diary.revision()
    expect(restarted.stores.diary.record().filter((item) => item.removed)).toHaveLength(1)
    const retry = await restarted.stores.diary.append({
      ...entry('rev-after', '撤销来源不允许再次写入。', {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-01-01T01:00:00.000Z',
      }),
      source_refs: [ref('rev0-src')],
    })
    expect(retry.ok).toBe(false)
    if (!retry.ok) expect(retry.code).toBe('DIARY_SOURCE_REVOKED')
  })
})
