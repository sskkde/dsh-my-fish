import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createMyFishCore } from '../src/index.js'
import type { DiaryStore } from '../src/diary/store.js'
import { DIARY_ENTRIES_MAX } from '../src/diary/store.js'
import type { DiaryCandidate } from '../src/ports.js'
import { INTERACTION_MIN_CODE_POINTS } from '../src/diary/ingest.js'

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

async function fillDiary(diary: DiaryStore, clock: QuotaClock, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % 3 === 0) clock.advanceDays(1)
    const result = await diary.append({
      schema_version: 1,
      candidate_id: `fill-${index}`,
      base_revision: 'diary-empty-v1',
      event_start: '2026-01-01T00:00:00.000Z',
      event_end: '2026-01-01T01:00:00.000Z',
      text_first_person: `第 ${index} 条已有记忆片段。`,
      uncertainty: 'qualified',
      source_refs: [{ id: `fill-${index}-src`, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    })
    expect(result.ok).toBe(true)
  }
}

/** 2026-11-21 real-run fix: canonical owner interactions reach the diary/sample aggregates deterministically. */
describe('observeInteraction (canonical owner interaction ingestion)', () => {
  const base = {
    inbound_id: 'msg-1',
    source_event_id: 'evt-1',
    text: '我是电气工程师，我喜欢小龙虾',
    audience: 'owner_private' as const,
    at: '2026-11-21T13:48:33.000Z',
    source_revision: 'qq-evt-1',
    source_generation: 0,
  }

  it('records a qualified diary entry quoting the verbatim inbound and a pending quote sample', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    const result = await core.observeInteraction(base)
    expect(result.ok).toBe(true)
    expect(result.code).toBe('RECORDED')
    expect(result.diary_entry_id).toMatch(/^diary-/)
    expect(result.sample_id).toMatch(/^sample-/)
    const diary = await core.admin.diaryView({ audience: 'owner_private' })
    expect(diary.entries).toHaveLength(1)
    const entry = diary.entries[0]!
    expect(entry.text).toContain('我是电气工程师，我喜欢小龙虾')
    expect(entry.uncertainty).toBe('qualified')
    expect(entry.audience).toBe('owner_private')
    expect(entry.event_start).toBe('2026-11-21T13:48:33.000Z')
    expect(entry.source_ref_ids).toEqual(['msg-1'])
    const samples = await core.admin.samplesView()
    expect(samples.summary.pending).toBe(1)
    expect(samples.items[0]!.text).toBe('我是电气工程师，我喜欢小龙虾')
    expect(samples.items[0]!.review).toBe('pending')
  })

  it('is idempotent on the same inbound id', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    expect((await core.observeInteraction(base)).code).toBe('RECORDED')
    const again = await core.observeInteraction(base)
    expect(again.ok).toBe(true)
    expect(again.code).toBe('ALREADY_RECORDED')
    const diary = await core.admin.diaryView({ audience: 'owner_private' })
    expect(diary.entries).toHaveLength(1)
  })

  it('refuses non-owner audiences, management commands and fragments below the notability floor', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    const group = await core.observeInteraction({ ...base, inbound_id: 'msg-g', audience: 'group' })
    expect(group.ok).toBe(false)
    expect(group.code).toBe('AUDIENCE_NOT_OWNER')
    const command = await core.observeInteraction({ ...base, inbound_id: 'msg-c', text: 'myfish inspect-sample' })
    expect(command.ok).toBe(false)
    expect(command.code).toBe('NOT_NOTABLE')
    const fragment = await core.observeInteraction({ ...base, inbound_id: 'msg-f', text: '嗯' })
    expect(fragment.ok).toBe(false)
    expect(fragment.code).toBe('NOT_NOTABLE')
    expect((await core.admin.diaryView({ audience: 'owner_private' })).entries).toHaveLength(0)
    expect(INTERACTION_MIN_CODE_POINTS).toBeGreaterThan(0)
  })

  it('honours the shared daily diary quota across the ingestion path without orphan pending samples', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    for (let i = 0; i < 3; i += 1) {
      const result = await core.observeInteraction({ ...base, inbound_id: `msg-q${i}`, text: `第 ${i} 件事：我喜欢小龙虾。` })
      expect(result.ok).toBe(true)
    }
    const fourth = await core.observeInteraction({ ...base, inbound_id: 'msg-q9', text: '第四件不值得写的事。' })
    expect(fourth.ok).toBe(false)
    expect(fourth.code).toBe('STORE_REFUSED')
    expect(fourth.sample_id).toBeNull()
    expect(core.stores.expression.list()).toHaveLength(3)
    expect((await core.admin.samplesView()).summary.pending).toBe(3)
    // Replaying an already-recorded inbound still closes idempotently even though today's quota is exhausted.
    const replay = await core.observeInteraction({ ...base, inbound_id: 'msg-q0', text: '第 0 件事：我喜欢小龙虾。' })
    expect(replay.ok).toBe(true)
    expect(replay.code).toBe('ALREADY_RECORDED')
    expect(core.stores.expression.list()).toHaveLength(3)
  })

  it('writes the diary first so a diary capacity refusal cannot leave an orphan pending sample', async () => {
    const clock = quotaClock('2026-01-02T04:00:00.000Z')
    const core = createMyFishCore({ now: clock.now })
    await fillDiary(core.stores.diary, clock, DIARY_ENTRIES_MAX)
    const refused = await core.observeInteraction({
      ...base,
      inbound_id: 'msg-full',
      text: '满额以后不应该留下孤儿的样例。',
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('STORE_REFUSED')
    expect(refused.sample_id).toBeNull()
    expect(core.stores.expression.list()).toHaveLength(0)
    expect((await core.admin.samplesView()).summary.pending).toBe(0)
  })

  it('compensates a retry that finds the diary entry but no sample yet', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    const text = base.text.trim()
    const sourceRef = {
      id: base.inbound_id,
      revision: base.source_revision,
      generation: base.source_generation,
      audience: base.audience,
      purpose: 'owner-interaction',
    }
    const digest = createHash('sha256').update(base.inbound_id, 'utf8').digest('hex').slice(0, 16)
    const raw = `今天 owner 告诉我：“${text}”。`
    const candidate: DiaryCandidate = {
      schema_version: 1,
      candidate_id: `diary-${digest}`,
      base_revision: await core.stores.diary.revision(),
      event_start: base.at,
      event_end: base.at,
      text_first_person: [...raw].slice(0, 300).join(''),
      uncertainty: 'qualified',
      source_refs: [sourceRef],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    }
    expect((await core.stores.diary.append(candidate)).ok).toBe(true)
    expect(core.stores.expression.list()).toHaveLength(0)
    const compensated = await core.observeInteraction(base)
    expect(compensated.ok).toBe(true)
    expect(compensated.code).toBe('ALREADY_RECORDED')
    expect(compensated.sample_id).toMatch(/^sample-/)
    expect(core.stores.expression.list()).toHaveLength(1)
    expect((await core.admin.samplesView()).summary.pending).toBe(1)
  })
})
