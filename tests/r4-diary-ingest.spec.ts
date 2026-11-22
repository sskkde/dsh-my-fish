import { describe, expect, it } from 'vitest'
import { createMyFishCore } from '../src/index.js'
import { INTERACTION_MIN_CODE_POINTS } from '../src/diary/ingest.js'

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

  it('honours the shared daily diary quota across the ingestion path', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T14:00:00.000Z' })
    for (let i = 0; i < 3; i += 1) {
      const result = await core.observeInteraction({ ...base, inbound_id: `msg-q${i}`, text: `第 ${i} 件事：我喜欢小龙虾。` })
      expect(result.ok).toBe(true)
    }
    const fourth = await core.observeInteraction({ ...base, inbound_id: 'msg-q9', text: '第四件不值得写的事。' })
    expect(fourth.ok).toBe(false)
    expect(fourth.code).toBe('STORE_REFUSED')
  })
})
