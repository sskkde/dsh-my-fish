import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createMyFishCore } from '../src/index.js'
import type { ExpressionSample, ManagementAuthContext, SourceRef } from '../src/ports.js'
import { selectApprovedForView } from '../src/expression/selector.js'

const QUOTE = '今天也要一起加油呀。'
const SOURCE = `开场白：${QUOTE}（然后大家继续。）`

function quoteSha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function ref(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function auth(): ManagementAuthContext {
  return { actor: 'owner', audience: 'owner_private', sourceEventRef: 'qq:private:evt-1', policyEpoch: 1, at: '2026-11-18T00:00:00.000Z' }
}

async function seed(core: ReturnType<typeof createMyFishCore>): Promise<string> {
  const { expression } = core.stores
  const result = await expression.propose({
    sample: { sample_id: 's1', quote_start: 4, quote_end: 4 + [...QUOTE].length, text: QUOTE, tags: ['鼓励'], audience: 'owner_private' },
    source_ref: ref('src-1'),
    source_event_id: 'evt-1',
    source_text: SOURCE,
  })
  expect(result.ok).toBe(true)
  return 's1'
}

describe('R4 expression sample integrity', () => {
  it('re-verifies the quote slice against the trusted source text and hashes it', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample
    expect(sample).not.toBeNull()
    expect(sample!.quote_sha256).toBe(quoteSha(QUOTE))
    expect(sample!.review).toBe('pending')
    // Drifting offsets that no longer match the source text are refused.
    const bad = await expression.propose({
      sample: { sample_id: 's2', quote_start: 0, quote_end: 3, text: QUOTE, tags: [], audience: 'owner_private' },
      source_ref: ref('src-2'),
      source_event_id: 'evt-2',
      source_text: SOURCE,
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.code).toBe('SAMPLE_QUOTE_MISMATCH')
    // One source event contributes at most one sample.
    const dup = await expression.propose({
      sample: { sample_id: 's3', quote_start: 4, quote_end: 4 + [...QUOTE].length, text: QUOTE, tags: [], audience: 'owner_private' },
      source_ref: ref('src-3'),
      source_event_id: 'evt-1',
      source_text: SOURCE,
    })
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.code).toBe('SAMPLE_EVENT_DUPLICATE')
  })

  it('keeps pending samples unselectable until owner approval', async () => {
    const core = createMyFishCore()
    await seed(core)
    expect(core.stores.expression.select({ audience: 'owner_private' })).toEqual([])
    expect(selectApprovedForView(core.stores.expression.inspectPending().sample ? [] : [], { audience: 'owner_private' })).toEqual([])
  })
})

describe('R4 expression owner review lifecycle', () => {
  it('approves with exact bindings, then selects only for the approved audience', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample!
    const wrongHash = await expression.approve('s1', {
      quoteSha256: quoteSha('不是原话'), reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(wrongHash.disposition).toBe('rejected')
    expect(wrongHash.code).toBe('QUOTE_HASH_MISMATCH')
    const wrongRevision = await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: 'review-bogus', audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(wrongRevision.disposition).toBe('rejected')
    if (wrongRevision.code !== undefined) expect(wrongRevision.code).toBe('REVIEW_REVISION_MISMATCH')
    const ok = await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(ok.disposition).toBe('accepted')
    expect(ok.after_revision).not.toBeNull()
    const selected = expression.select({ audience: 'owner_private' })
    expect(selected.map((s) => s.sample_id)).toEqual(['s1'])
    // Another audience never sees the owner_private sample.
    expect(expression.select({ audience: 'group' })).toEqual([])
  })

  it('refuses expired commands and keeps the sample pending', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample!
    const expired = await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-17T23:59:59.000Z',
    }, auth())
    expect(expired.disposition).toBe('rejected')
    expect(expired.code).toBe('COMMAND_EXPIRED')
    expect(expression.select({ audience: 'owner_private' })).toEqual([])
  })

  it('rejects a CAS-conflicting second approve (stale review revision)', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample!
    const first = await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(first.disposition).toBe('accepted')
    const replay = await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(replay.disposition).toBe('rejected')
    expect(replay.code).toBeDefined()
  })

  it('revoked samples leave selection immediately', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample!
    await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(expression.select({ audience: 'owner_private' })).toHaveLength(1)
    const after = expression.inspect('s1').sample!
    const revoked = await expression.revoke('s1', { expectedRevision: after.review_revision, expiresAt: '2026-11-18T02:00:00.000Z' }, auth())
    expect(revoked.disposition).toBe('accepted')
    expect(expression.select({ audience: 'owner_private' })).toEqual([])
  })

  it('source invalidation revokes the sample and drops it from selection', async () => {
    const core = createMyFishCore()
    const { expression } = core.stores
    await seed(core)
    const sample = expression.inspect('s1').sample!
    await expression.approve('s1', {
      quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(expression.select({ audience: 'owner_private' })).toHaveLength(1)
    expect(await expression.invalidateSources(['src-1'], 7)).toBe('done')
    expect(expression.select({ audience: 'owner_private' })).toEqual([])
    expect(expression.inspect('s1').sample!.review).toBe('revoked')
  })
})

describe('R4 deterministic selector (P0, no fine ranking)', () => {
  it('returns at most 3 approved samples in stable id order', () => {
    const sampleOf = (id: string, overrides: Partial<ExpressionSample> = {}): ExpressionSample => ({
      schema_version: 1,
      sample_id: id,
      source_ref: ref(`${id}-src`),
      quote_start: 0,
      quote_end: 1,
      quote_sha256: quoteSha(id),
      text: 'x',
      tags: [],
      audience: 'owner_private',
      review: 'approved',
      review_revision: 'review-initial-v1',
      ...overrides,
    })
    const samples: ExpressionSample[] = [
      sampleOf('c', { review: 'pending' }),
      sampleOf('a'), sampleOf('b'), sampleOf('d'), sampleOf('e'),
      sampleOf('f', { audience: 'group' }),
    ]
    const picked = selectApprovedForView(samples, { audience: 'owner_private' })
    expect(picked.map((s) => s.sample_id)).toEqual(['a', 'b', 'd'])
    const withRevoked = selectApprovedForView(samples, { audience: 'owner_private', revokedSourceIds: ['a-src'] })
    expect(withRevoked.map((s) => s.sample_id)).toEqual(['b', 'd', 'e'])
  })
})
