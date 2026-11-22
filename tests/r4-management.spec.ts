import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createMyFishCore, executeManagementCommand, isManagementCommand, parseManagementCommand } from '../src/index.js'
import type { ManagementAuthContext, SourceRef } from '../src/ports.js'

const QUOTE = '这条消息我想用更轻松的语气说。'
const SOURCE = `原话是：${QUOTE}——记录于此。`
const QUOTE_OFFSET = 4
const QUOTE_END = QUOTE_OFFSET + [...QUOTE].length

function quoteSha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function ref(id: string): SourceRef {
  return { id, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }
}

function auth(overrides: Partial<ManagementAuthContext> = {}): ManagementAuthContext {
  return { actor: 'owner', audience: 'owner_private', sourceEventRef: 'qq:private:evt-9', policyEpoch: 1, at: '2026-11-18T00:00:00.000Z', ...overrides }
}

async function seedPending(core: ReturnType<typeof createMyFishCore>): Promise<void> {
  const result = await core.stores.expression.propose({
    sample: { sample_id: 's-m1', quote_start: QUOTE_OFFSET, quote_end: QUOTE_END, text: QUOTE, tags: ['语气'], audience: 'owner_private' },
    source_ref: ref('src-m1'),
    source_event_id: 'evt-m1',
    source_text: SOURCE,
  })
  expect(result.ok).toBe(true)
}

describe('R4 management parser (versioned, strict)', () => {
  it('parses inspect/approve/revoke syntaxes', () => {
    expect(parseManagementCommand('myfish inspect-sample')).toEqual({ ok: true, command: { verb: 'inspect-sample-pending' } })
    expect(parseManagementCommand('myfish inspect-sample s-m1')).toEqual({ ok: true, command: { verb: 'inspect-sample', sample_id: 's-m1' } })
    const approve = parseManagementCommand(`myfish approve-sample s-m1 ${'a'.repeat(64)} review-initial-v1 2026-11-18T01:00:00.000Z`)
    expect(approve.ok).toBe(true)
    const revoke = parseManagementCommand('myfish revoke-sample s-m1 review-initial-v1 2026-11-18T01:00:00.000Z')
    expect(revoke.ok).toBe(true)
  })

  it('refuses orphan confirmations, non-commands, and malformed bindings', () => {
    expect(parseManagementCommand('确认').ok).toBe(false)
    expect(parseManagementCommand('好的，就按你说的办').ok).toBe(false)
    expect(parseManagementCommand('myfish').ok).toBe(false)
    expect(parseManagementCommand('myfish do-everything').ok).toBe(false)
    expect(parseManagementCommand('myfish approve-sample s-m1 nothex review-initial-v1 2026-11-18T01:00:00.000Z').ok).toBe(false)
    expect(parseManagementCommand('myfish approve-sample s-m1').ok).toBe(false)
    expect(parseManagementCommand('myfish approve-sample s-m1 aabb review-initial-v1 not-a-time').ok).toBe(false)
    const trailing = parseManagementCommand('myfish inspect-sample s-m1 extra')
    expect(trailing.ok).toBe(false)
    if (!trailing.ok) expect(trailing.code).toBe('TRAILING_INPUT')
  })

  it('marks control traffic so it is never captured or learned from', () => {
    expect(isManagementCommand('myfish inspect-sample')).toBe(true)
    expect(isManagementCommand('我的猫叫 myfish')).toBe(false)
  })
})

describe('R4 management execution (trusted intake only)', () => {
  it('refuses non-owner or non-private auth before any state change', async () => {
    const core = createMyFishCore()
    await seedPending(core)
    const group = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth({ audience: 'group' }))
    expect(group).toEqual({ ok: false, code: 'AUTH_NOT_OWNER_PRIVATE' })
    const bot = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth({ actor: 'brain' as never }))
    expect(bot).toEqual({ ok: false, code: 'AUTH_NOT_OWNER_PRIVATE' })
    const noEvent = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth({ sourceEventRef: '' }))
    expect(noEvent).toEqual({ ok: false, code: 'AUTH_EVENT_REF_MISSING' })
    // The pending sample is untouched by the refused calls.
    expect(core.stores.expression.inspect('s-m1').sample!.review).toBe('pending')
  })

  it('inspects the oldest pending sample with full audit fields, then a precise id', async () => {
    const core = createMyFishCore()
    await seedPending(core)
    const pending = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth())
    expect(pending).toMatchObject({ verb: 'inspect-sample-pending', sample_id: 's-m1', audience: 'owner_private', review_revision: 'review-initial-v1' })
    if (!('sample_id' in pending) || pending.sample_id === null) throw new Error('preview missing id')
    const preview = pending as { quote_sha256: string; text: string }
    expect(preview.quote_sha256).toBe(quoteSha(QUOTE))
    expect(preview.text).toBe(QUOTE)
    const precise = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample', sample_id: 's-m1' }, auth())
    expect(precise).toMatchObject({ verb: 'inspect-sample', sample_id: 's-m1' })
    const unknown = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample', sample_id: 's-nope' }, auth())
    expect(unknown).toMatchObject({ verb: 'inspect-sample', sample_id: null })
  })

  it('binds approval to quote hash, review revision and expiry, and refuses replay', async () => {
    const core = createMyFishCore()
    await seedPending(core)
    const pending = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth())
    if (!('quote_sha256' in pending) || pending.quote_sha256 === null || pending.review_revision === null) throw new Error('preview incomplete')
    const approve = parseManagementCommand(`myfish approve-sample s-m1 ${pending.quote_sha256} ${pending.review_revision} 2026-11-18T01:00:00.000Z`)
    expect(approve.ok).toBe(true)
    if (!approve.ok) return
    const receipt = await executeManagementCommand(core.stores.expression, approve.command, auth())
    expect(receipt).toMatchObject({ disposition: 'accepted', object_id: 's-m1', operation: 'expression_review', policy_epoch: 1 })
    if (!('after_revision' in receipt) || receipt.after_revision === null) throw new Error('no after revision')
    // Replay with the SAME command id/input is rejected (the review revision has moved; the state is not pending).
    const replay = await executeManagementCommand(core.stores.expression, approve.command, auth())
    expect(replay).toMatchObject({ disposition: 'rejected' })
    expect('code' in replay && typeof replay.code === 'string' && replay.code.length > 0).toBe(true)
    // And the sample is now selectable only for its approved audience.
    expect(core.stores.expression.select({ audience: 'owner_private' }).map((s) => s.sample_id)).toEqual(['s-m1'])
  })

  it('refuses a group-audience sample approval from the owner-private control channel', async () => {
    const core = createMyFishCore()
    const groupQuote = '群里的这句是公开表达。'
    await core.stores.expression.propose({
      sample: { sample_id: 's-group', quote_start: 0, quote_end: [...groupQuote].length, text: groupQuote, tags: [], audience: 'group' },
      source_ref: ref('src-g'), source_event_id: 'evt-g', source_text: groupQuote,
    })
    const sample = core.stores.expression.inspect('s-group').sample!
    const receipt = await executeManagementCommand(core.stores.expression, {
      verb: 'approve-sample', sample_id: 's-group', quote_sha256: sample.quote_sha256, review_revision: sample.review_revision, expires_at: '2026-11-18T01:00:00.000Z',
    }, auth())
    expect(receipt).toMatchObject({ disposition: 'rejected', code: 'AUDIENCE_MISMATCH' })
    expect(core.stores.expression.select({ audience: 'group' })).toEqual([])
  })

  it('revokes with exact expected revision', async () => {
    const core = createMyFishCore()
    await seedPending(core)
    const pending = await executeManagementCommand(core.stores.expression, { verb: 'inspect-sample-pending' }, auth())
    if (!('quote_sha256' in pending) || pending.quote_sha256 === null || pending.review_revision === null) throw new Error('preview incomplete')
    await executeManagementCommand(core.stores.expression, {
      verb: 'approve-sample', sample_id: 's-m1', quote_sha256: pending.quote_sha256, review_revision: pending.review_revision, expires_at: '2026-11-18T01:00:00.000Z',
    }, auth())
    const after = core.stores.expression.inspect('s-m1').sample!
    const revoke = await executeManagementCommand(core.stores.expression, {
      verb: 'revoke-sample', sample_id: 's-m1', expected_revision: after.review_revision, expires_at: '2026-11-18T02:00:00.000Z',
    }, auth())
    expect(revoke).toMatchObject({ disposition: 'accepted', object_id: 's-m1' })
    expect(core.stores.expression.select({ audience: 'owner_private' })).toEqual([])
  })
})
