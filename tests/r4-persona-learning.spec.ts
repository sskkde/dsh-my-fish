import { describe, expect, it, vi } from 'vitest'
import { createMyFishCore } from '../src/index.js'
import type { InteractionObservation, MyFishCore } from '../src/ports.js'

const ownerPolicy = { enabled: true, owner_id: 'owner-1', policy_epoch: 4 } as const
const phrase = '我偏好简洁的回答。'
const eventKey = (id: string, owner: string = ownerPolicy.owner_id): string => `qq:v1:90000:private:${owner}:${id}`

function observation(id: string, time: string, text = phrase, audience: InteractionObservation['audience'] = 'owner_private', policy: NonNullable<InteractionObservation['persona_learning']> = ownerPolicy): InteractionObservation {
  return {
    inbound_id: eventKey(id, policy.owner_id),
    source_event_id: id,
    text,
    audience,
    at: time,
    source_revision: eventKey(id, policy.owner_id),
    source_generation: 0,
    persona_learning: policy,
  }
}

async function seedDiary(core: ReturnType<typeof createMyFishCore>): Promise<void> {
  const result = await core.stores.diary.append({
    schema_version: 1,
    candidate_id: 'existing-diary-entry',
    base_revision: 'diary-empty-v1',
    event_start: '2026-11-20T06:00:00.000Z',
    event_end: '2026-11-20T06:00:00.000Z',
    text_first_person: '已有获准日记。',
    uncertainty: 'qualified',
    source_refs: [{ id: 'existing-source', revision: 'evt-existing-source', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
    audience: 'owner_private',
    parent_entry_ids: [],
    layer: 'entry',
  })
  expect(result.ok).toBe(true)
}

async function observe(core: MyFishCore, input: InteractionObservation) {
  return core.observeInteraction(input)
}

describe('R4 deterministic Persona intake', () => {
  it('defaults closed and refuses non-exact text without storing it as Persona evidence', async () => {
    const core = createMyFishCore()
    const disabled = await observe(core, observation('off-1', '2026-11-20T07:00:00.000Z', phrase, 'owner_private', { ...ownerPolicy, enabled: false }))
    expect(disabled.persona_code).toBe('PERSONA_POLICY_DISABLED')
    const unmatched = await observe(core, observation('free-1', '2026-11-20T08:00:00.000Z', `我偏好简洁的回答，而且我的住址是${'x'.repeat(20)}。`))
    expect(unmatched.persona_code).toBe('PERSONA_NO_MATCH')
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])

    const group = await observe(core, observation('group-1', '2026-11-20T09:00:00.000Z', phrase, 'group'))
    expect(group.persona_code).toBe('PERSONA_SOURCE_UNTRUSTED')
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])
  })

  it('publishes the fixed rule from three independent ordinary inputs on one day despite a full Diary quota', async () => {
    const core = createMyFishCore({ now: () => '2026-11-21T12:00:00.000Z' })
    await seedDiary(core)
    const before = core.snapshot({ role: 'brain', audience: 'group', at: '2026-11-20T06:00:00.000Z' })
    expect(before.sections.some((section) => section.id === 'persona-behavior')).toBe(false)

    const first = await observe(core, observation('owner-1', '2026-11-20T07:00:00.000Z', '我喜欢简洁的回答。'))
    const second = await observe(core, observation('owner-2', '2026-11-20T08:00:00.000Z', phrase))
    expect(first.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')
    expect(second.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')

    // All three trusted instants map to the same Shanghai natural day; Persona intake runs before the exhausted Diary path.
    const third = await observe(core, observation('owner-3', '2026-11-20T09:00:00.000Z', '我更喜欢简短的回答。'))
    expect(third).toMatchObject({ ok: false, code: 'STORE_REFUSED', persona_code: 'PERSONA_PUBLISHED' })
    expect((await core.stores.diary.quotaState()).appended).toBe(3)

    const after = core.snapshot({ role: 'brain', audience: 'group', at: '2026-11-20T09:01:00.000Z' })
    const behavior = after.sections.find((section) => section.id === 'persona-behavior')
    expect(behavior?.text).toContain('回答尽量简洁。')
    expect(behavior?.text).not.toContain(phrase)
    expect(behavior?.text).not.toContain('owner-1')
    expect(behavior?.text).not.toContain('in-owner')
    // The immutable snapshot already assembled for the earlier turn is unchanged.
    expect(before.sections.some((section) => section.id === 'persona-behavior')).toBe(false)
  })

  it('requires new-owner evidence to replace a same-text rule and never reuses the prior owner ledger', async () => {
    let now = '2026-11-21T12:00:00.000Z'
    const core = createMyFishCore({ now: () => now })
    for (const [id, time] of [['old-1', '2026-11-20T07:00:00.000Z'], ['old-2', '2026-11-20T08:00:00.000Z'], ['old-3', '2026-11-20T16:30:00.000Z']] as const) {
      await observe(core, observation(id, time))
    }
    const oldHead = await core.stores.persona.activeRulesRecord()
    expect(oldHead.rules).toHaveLength(1)

    const newOwnerPolicy = { enabled: true, owner_id: 'owner-2', policy_epoch: 5 }
    now = '2026-11-23T12:00:00.000Z'
    const first = await observe(core, observation('new-1', '2026-11-22T07:00:00.000Z', phrase, 'owner_private', newOwnerPolicy))
    const second = await observe(core, observation('new-2', '2026-11-22T08:00:00.000Z', phrase, 'owner_private', newOwnerPolicy))
    expect(first.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')
    expect(second.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')
    expect((await core.stores.persona.activeRulesRecord()).revision).toBe(oldHead.revision)

    const third = await observe(core, observation('new-3', '2026-11-22T16:30:00.000Z', phrase, 'owner_private', newOwnerPolicy))
    expect(third.persona_code).toBe('PERSONA_PUBLISHED')
    const snapshot = core.snapshot({ role: 'brain', audience: 'group', at: '2026-11-22T16:31:00.000Z' })
    expect(snapshot.personaSources.map((source) => source.owner)).toEqual(['owner-2', 'owner-2', 'owner-2'])
  })

  it('refuses publication if trusted owner policy changes after proposing', async () => {
    const core = createMyFishCore()
    let learningEnabled = true
    const policy = { ...ownerPolicy, is_current: () => learningEnabled }
    await observe(core, observation('stale-1', '2026-11-20T07:00:00.000Z', phrase, 'owner_private', policy))
    await observe(core, observation('stale-2', '2026-11-20T08:00:00.000Z', phrase, 'owner_private', policy))
    const store = core.stores.persona
    const publish = store.publish.bind(store)
    vi.spyOn(store, 'publish').mockImplementationOnce((...args) => {
      learningEnabled = false
      return publish(...args)
    })
    const third = await observe(core, observation('stale-3', '2026-11-20T16:30:00.000Z', phrase, 'owner_private', policy))
    expect(third.persona_code).toBe('PERSONA_POLICY_STALE')
    expect((await store.activeRulesRecord()).rules).toEqual([])
  })

  it('requires three same-day interactions and still refuses replay or mismatched inbound identities', async () => {
    const core = createMyFishCore()
    const first = await observe(core, observation('same-1', '2026-11-20T07:00:00.000Z'))
    const second = await observe(core, observation('same-2', '2026-11-20T08:00:00.000Z'))
    expect(first.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')
    expect(second.persona_code).toBe('EVIDENCE_INSUFFICIENT_INTERACTIONS')

    const replay = await observe(core, observation('same-2', '2026-11-20T08:00:00.000Z'))
    expect(replay.persona_code).toBe('EVIDENCE_DUPLICATE')
    const mismatchedEvent = await observe(core, {
      ...observation('same-2-copy', '2026-11-20T08:30:00.000Z'),
      source_revision: eventKey('same-2'),
      source_event_id: 'same-2',
    })
    expect(mismatchedEvent.persona_code).toBe('PERSONA_SOURCE_UNTRUSTED')
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])

    const sameDay = await observe(core, observation('same-3', '2026-11-20T09:00:00.000Z'))
    expect(sameDay.persona_code).toBe('PERSONA_PUBLISHED')
    expect((await core.stores.persona.activeRulesRecord()).rules).toHaveLength(1)
  })
})
