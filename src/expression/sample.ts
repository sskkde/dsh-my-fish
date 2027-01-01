import { createHash } from 'node:crypto'
import type { ContractAudience, DomainStore, ExpressionPort, ExpressionSample, ManagementAuthContext, ManagementReceipt, SourceRef } from '../ports.js'
import { codePoints } from '../persona/model.js'

/**
 * Owner-quote expression samples (R4 详案 §8.3): only REAL owner utterances with bound source refs, quote hash and
 * owner review state. `pending` is never selectable; review transitions happen ONLY through owner management commands.
 */
export const SAMPLE_TEXT_MAX_CODE_POINTS = 300
export const SAMPLE_TAGS_MAX = 8
export const SAMPLE_TAG_MAX_CODE_POINTS = 32
export const EXPRESSION_SAMPLES_MAX = 200

interface ExpressionSampleTombstone {
  sample_id: string
  source_ref: SourceRef
  quote_start: number
  quote_end: number
  quote_sha256: string
  audience: ContractAudience
  review_revision: string
  source_event_id: string
  created_at: string
}

interface ExpressionRecord {
  schema_version: 1
  /** Active samples only: revoked samples live in the compact tombstones below. */
  samples: ExpressionSampleRecord[]
  /** Minimal immutable revocation indices: they block re-injection and release active capacity. */
  revoked_sample_ids?: readonly string[]
  revoked_source_ids?: readonly string[]
  /** Compact body-free tombstones for revoked samples (trace + deletion state). */
  revoked_samples?: readonly ExpressionSampleTombstone[]
}

interface NormalizedExpressionRecord {
  schema_version: 1
  samples: ExpressionSampleRecord[]
  revoked_sample_ids: string[]
  revoked_source_ids: string[]
  revoked_samples: ExpressionSampleTombstone[]
}

export interface ExpressionSampleRecord extends ExpressionSample {
  /** The trusted event that carried the quote into the system (dedup + provenance). */
  source_event_id: string
  created_at: string
  /** Quote length guard: the half-open code point range must lie inside the source text. */
  source_text_code_points: number
}

const KEY = 'expression-samples'

function initialExpressionRecord(): NormalizedExpressionRecord {
  return { schema_version: 1, samples: [], revoked_sample_ids: [], revoked_source_ids: [], revoked_samples: [] }
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function tombstoneOf(sample: ExpressionSampleRecord): ExpressionSampleTombstone {
  return {
    sample_id: sample.sample_id,
    source_ref: Object.freeze({ ...sample.source_ref }),
    quote_start: sample.quote_start,
    quote_end: sample.quote_end,
    quote_sha256: sample.quote_sha256,
    audience: sample.audience,
    review_revision: sample.review_revision,
    source_event_id: sample.source_event_id,
    created_at: sample.created_at,
  }
}

/** Revoked tombstones stay inspectable as revoked state but never retain the quote body. */
function sampleFromTombstone(tombstone: ExpressionSampleTombstone): ExpressionSampleRecord {
  return {
    schema_version: 1,
    sample_id: tombstone.sample_id,
    source_ref: tombstone.source_ref,
    quote_start: tombstone.quote_start,
    quote_end: tombstone.quote_end,
    quote_sha256: tombstone.quote_sha256,
    text: '',
    tags: [],
    audience: tombstone.audience,
    review: 'revoked',
    review_revision: tombstone.review_revision,
    source_event_id: tombstone.source_event_id,
    created_at: tombstone.created_at,
    source_text_code_points: 0,
  }
}

/** Splits legacy inline `revoked` rows into tombstones without losing the revocation guarantee. */
function normalizeExpressionRecord(prev: ExpressionRecord | undefined): NormalizedExpressionRecord {
  if (prev === undefined) return initialExpressionRecord()
  const revokedSampleIds = new Set<string>(prev.revoked_sample_ids ?? [])
  const revokedSourceIds = new Set<string>(prev.revoked_source_ids ?? [])
  const tombstones = new Map<string, ExpressionSampleTombstone>()
  for (const tombstone of prev.revoked_samples ?? []) {
    tombstones.set(tombstone.sample_id, tombstone)
    revokedSampleIds.add(tombstone.sample_id)
  }
  const samples: ExpressionSampleRecord[] = []
  for (const sample of prev.samples ?? []) {
    const revoked = sample.review === 'revoked' || revokedSampleIds.has(sample.sample_id)
    if (!revoked) {
      samples.push(sample)
      continue
    }
    revokedSampleIds.add(sample.sample_id)
    // Legacy inline revocations did not keep a source index; promote the source so re-injection stays blocked.
    revokedSourceIds.add(sample.source_ref.id)
    if (!tombstones.has(sample.sample_id)) tombstones.set(sample.sample_id, tombstoneOf(sample))
  }
  return {
    schema_version: 1,
    samples,
    revoked_sample_ids: [...revokedSampleIds],
    revoked_source_ids: [...revokedSourceIds],
    revoked_samples: [...tombstones.values()],
  }
}

/** Oldest pending sample by creation time (insertion order breaks ties); approved samples are never evicted. */
function oldestPendingIndex(samples: readonly ExpressionSampleRecord[]): number {
  let oldest = -1
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]
    if (sample === undefined || sample.review !== 'pending') continue
    if (oldest === -1) {
      oldest = index
      continue
    }
    const previous = samples[oldest]
    if (previous === undefined || sample.created_at < previous.created_at) oldest = index
  }
  return oldest
}

export class ExpressionStore implements ExpressionPort {
  #durable: { value: NormalizedExpressionRecord; revision: string } | undefined
  readonly #store: DomainStore
  readonly #now: () => string

  constructor(store: DomainStore, options: { now?: () => string } = {}) {
    this.#store = store
    this.#now = options.now ?? (() => new Date().toISOString())
    void this.#hydrate()
  }

  async #hydrate(): Promise<void> {
    const record = await this.#store.read<ExpressionRecord>(KEY)
    if (this.#durable === undefined && record !== undefined) this.#durable = { value: normalizeExpressionRecord(record.value), revision: record.revision }
  }

  async revision(): Promise<string> {
    await this.#hydrate()
    return this.#durable?.revision ?? 'expression-empty-v1'
  }

  /**
   * Trusted intake only: proposes a sample from a real owner utterance. `sourceText` is the trusted original the
   * quote offsets point into; the quote slice is re-hashed here so a drifting offset can never pass.
   */
  async propose(input: {
    sample: Pick<ExpressionSample, 'sample_id' | 'quote_start' | 'quote_end' | 'text' | 'tags' | 'audience'>
    source_ref: SourceRef
    source_event_id: string
    source_text: string
  }): Promise<{ ok: true; sampleId: string } | { ok: false; code: string }> {
    await this.#hydrate()
    const { sample } = input
    if (typeof sample.sample_id !== 'string' || sample.sample_id.length === 0) return { ok: false, code: 'SAMPLE_ID' }
    if (!Number.isSafeInteger(sample.quote_start) || !Number.isSafeInteger(sample.quote_end)) return { ok: false, code: 'SAMPLE_OFFSETS' }
    if (sample.quote_start < 0 || sample.quote_end <= sample.quote_start) return { ok: false, code: 'SAMPLE_OFFSETS' }
    const points = [...input.source_text]
    if (sample.quote_end > points.length) return { ok: false, code: 'SAMPLE_OFFSETS_OUT_OF_SOURCE' }
    const quote = points.slice(sample.quote_start, sample.quote_end).join('')
    if (quote !== sample.text) return { ok: false, code: 'SAMPLE_QUOTE_MISMATCH' }
    if (codePoints(sample.text) > SAMPLE_TEXT_MAX_CODE_POINTS) return { ok: false, code: 'SAMPLE_TEXT_TOO_LONG' }
    if (!Array.isArray(sample.tags) || sample.tags.length > SAMPLE_TAGS_MAX) return { ok: false, code: 'SAMPLE_TAGS' }
    for (const tag of sample.tags) {
      if (typeof tag !== 'string' || codePoints(tag) > SAMPLE_TAG_MAX_CODE_POINTS) return { ok: false, code: 'SAMPLE_TAGS' }
    }
    if (sample.audience !== 'group' && sample.audience !== 'owner_private' && sample.audience !== 'task_private') return { ok: false, code: 'SAMPLE_AUDIENCE' }
    const quoteSha = createHash('sha256').update(quote, 'utf8').digest('hex')
    const record: ExpressionSampleRecord = {
      schema_version: 1,
      sample_id: sample.sample_id,
      source_ref: input.source_ref,
      quote_start: sample.quote_start,
      quote_end: sample.quote_end,
      quote_sha256: quoteSha,
      text: sample.text,
      tags: Object.freeze([...sample.tags]),
      audience: sample.audience,
      review: 'pending',
      review_revision: 'review-initial-v1',
      source_event_id: input.source_event_id,
      created_at: this.#now(),
      source_text_code_points: points.length,
    }
    const result = await this.#store.update<ExpressionRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = normalizeExpressionRecord(prev)
      if (base.revoked_source_ids.includes(record.source_ref.id)) throw new Error('SAMPLE_SOURCE_REVOKED')
      if (base.revoked_sample_ids.includes(record.sample_id)) throw new Error('SAMPLE_REVOKED')
      // One source event may contribute at most one sample; the same quote never lands twice (active or revoked).
      if (base.samples.some((item) => item.source_event_id === record.source_event_id)
        || base.revoked_samples.some((item) => item.source_event_id === record.source_event_id)) throw new Error('SAMPLE_EVENT_DUPLICATE')
      if (base.samples.some((item) => item.quote_sha256 === record.quote_sha256 && item.source_ref.id === record.source_ref.id)
        || base.revoked_samples.some((item) => item.quote_sha256 === record.quote_sha256 && item.source_ref.id === record.source_ref.id)) throw new Error('SAMPLE_QUOTE_DUPLICATE')
      // Effective capacity: evict the oldest PENDING samples only; approved samples are never auto-deleted.
      let samples = [...base.samples]
      while (samples.length >= EXPRESSION_SAMPLES_MAX) {
        const oldestPending = oldestPendingIndex(samples)
        if (oldestPending === -1) throw new Error('SAMPLE_LEDGER_FULL')
        samples = samples.filter((_, index) => index !== oldestPending)
      }
      return {
        schema_version: 1,
        samples: [...samples, record],
        revoked_sample_ids: base.revoked_sample_ids,
        revoked_source_ids: base.revoked_source_ids,
        revoked_samples: base.revoked_samples,
      }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('SAMPLE') ? { ok: false as const, code: error.message } : Promise.reject(error)))
    if (!result.ok) return { ok: false, code: result.code }
    this.#durable = { value: normalizeExpressionRecord(result.record.value), revision: result.record.revision }
    return { ok: true, sampleId: record.sample_id }
  }

  /** Owner management command: approve with exact quote hash + review revision binding (R4 详案 §8.4). */
  async approve(sampleId: string, command: { quoteSha256: string; reviewRevision: string; audience: ContractAudience; expiresAt: string }, auth: ManagementAuthContext): Promise<ManagementReceipt> {
    return this.#review(sampleId, auth, (sample) => {
      if (new Date(command.expiresAt).getTime() < new Date(auth.at).getTime()) return 'COMMAND_EXPIRED'
      if (command.quoteSha256 !== sample.quote_sha256) return 'QUOTE_HASH_MISMATCH'
      if (command.reviewRevision !== sample.review_revision) return 'REVIEW_REVISION_MISMATCH'
      if (command.audience !== sample.audience) return 'AUDIENCE_MISMATCH'
      if (sample.review !== 'pending') return 'REVIEW_STATE_NOT_PENDING'
      return undefined
    }, (sample) => ({ ...sample, review: 'approved' as const, review_revision: nextReviewRevision(sample.review_revision) }))
  }

  /** Owner management command: revoke a pending/approved sample (audience/recipient loss, or owner decision). */
  async revoke(sampleId: string, command: { expectedRevision: string; expiresAt: string }, auth: ManagementAuthContext): Promise<ManagementReceipt> {
    return this.#review(sampleId, auth, (sample) => {
      if (new Date(command.expiresAt).getTime() < new Date(auth.at).getTime()) return 'COMMAND_EXPIRED'
      if (command.expectedRevision !== sample.review_revision) return 'REVIEW_REVISION_MISMATCH'
      if (sample.review !== 'approved' && sample.review !== 'pending') return 'REVIEW_STATE_NOT_REVOKABLE'
      return undefined
    }, (sample) => ({ ...sample, review: 'revoked' as const, review_revision: nextReviewRevision(sample.review_revision) }))
  }

  #findSample(sampleId: string): ExpressionSampleRecord | undefined {
    const value = this.#durable?.value
    if (value === undefined) return undefined
    const active = value.samples.find((sample) => sample.sample_id === sampleId)
    if (active !== undefined) return active
    const tombstone = value.revoked_samples.find((sample) => sample.sample_id === sampleId)
    return tombstone === undefined ? undefined : sampleFromTombstone(tombstone)
  }

  async #review(sampleId: string, auth: ManagementAuthContext, check: (sample: ExpressionSampleRecord) => string | undefined, apply: (sample: ExpressionSampleRecord) => ExpressionSampleRecord): Promise<ManagementReceipt> {
    await this.#hydrate()
    const before = this.#findSample(sampleId)
    const fail = (code: string): ManagementReceipt => receipt(auth, 'rejected', sampleId, before?.review_revision ?? null, null, code)
    if (before === undefined) return fail('SAMPLE_UNKNOWN')
    const problem = check(before)
    if (problem !== undefined) return fail(problem)
    const result = await this.#store.update<ExpressionRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = normalizeExpressionRecord(prev)
      const target = base.samples.find((sample) => sample.sample_id === sampleId)
      if (target === undefined) throw new Error('REVIEW_TARGET_GONE')
      const problem = check(target)
      if (problem !== undefined) throw new Error(`REVIEW_${problem}`)
      const next = apply(target)
      if (next.review === 'revoked') {
        // A revocation frees an active slot and leaves only a compact tombstone + id index behind.
        const tombstone = tombstoneOf(next)
        return {
          schema_version: 1,
          samples: base.samples.filter((sample) => sample.sample_id !== sampleId),
          revoked_sample_ids: uniqueStrings([...base.revoked_sample_ids, sampleId]),
          revoked_source_ids: base.revoked_source_ids,
          revoked_samples: [...base.revoked_samples.filter((sample) => sample.sample_id !== sampleId), tombstone],
        }
      }
      return {
        schema_version: 1,
        samples: base.samples.map((sample) => sample.sample_id === sampleId ? next : sample),
        revoked_sample_ids: base.revoked_sample_ids,
        revoked_source_ids: base.revoked_source_ids,
        revoked_samples: base.revoked_samples,
      }
    }).catch((error: unknown) => (error instanceof Error && error.message.startsWith('REVIEW_') ? { ok: false as const, code: error.message.slice('REVIEW_'.length) } : Promise.reject(error)))
    if (!result.ok) return fail(result.code)
    this.#durable = { value: normalizeExpressionRecord(result.record.value), revision: result.record.revision }
    const after = this.#findSample(sampleId)
    return receipt(auth, 'accepted', sampleId, before.review_revision, after?.review_revision ?? null)
  }

  select(view: { audience: ContractAudience }, options?: { max?: number }): readonly ExpressionSample[] {
    const max = options?.max ?? 3
    const value = this.#durable?.value
    const revokedSamples = new Set(value?.revoked_sample_ids ?? [])
    const revokedSources = new Set(value?.revoked_source_ids ?? [])
    // Deterministic selector: approved + audience-matched + not revoked, newest first, stable id tiebreak, ≤ max.
    return Object.freeze((value?.samples ?? [])
      .filter((sample) => sample.review === 'approved'
        && sample.audience === view.audience
        && !revokedSamples.has(sample.sample_id)
        && !revokedSources.has(sample.source_ref.id))
      .sort((a, b) => a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.sample_id < b.sample_id ? 1 : -1)
      .slice(0, max)
      .map((sample) => freezeSample(sample)))
  }

  /** Owner admin view: every sample with its review state (bounded; the caller paginates). */
  list(): readonly ExpressionSampleRecord[] {
    const value = this.#durable?.value
    const all: ExpressionSampleRecord[] = [
      ...(value?.samples ?? []),
      ...(value?.revoked_samples ?? []).map(sampleFromTombstone),
    ]
    return Object.freeze(all
      .sort((a, b) => a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.sample_id < b.sample_id ? 1 : -1)
      .map((sample) => Object.freeze({ ...sample, tags: Object.freeze([...sample.tags]) })))
  }

  inspectPending(): { ok: true; sample: ExpressionSample | null } {
    const pending = (this.#durable?.value.samples ?? [])
      .filter((sample) => sample.review === 'pending')
      .sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.sample_id < b.sample_id ? -1 : 1)
      .at(0)
    return { ok: true, sample: pending === undefined ? null : freezeSample(pending) }
  }

  inspect(sampleId: string): { ok: true; sample: ExpressionSample | null } {
    const sample = this.#findSample(sampleId)
    return { ok: true, sample: sample === undefined ? null : freezeSample(sample) }
  }

  /** Deletion-state introspection for the restore gate. */
  revokedCount(): number {
    return this.#durable?.value.revoked_sample_ids.length ?? 0
  }

  async invalidateSources(sourceIds: readonly string[], generation: number): Promise<'done' | 'failed'> {
    await this.#hydrate()
    const result = await this.#store.update<ExpressionRecord>(KEY, this.#durable?.revision, (prev) => {
      const base = normalizeExpressionRecord(prev)
      const revokedSources = new Set(base.revoked_source_ids)
      for (const id of sourceIds) revokedSources.add(id)
      const revokedSampleIds = new Set(base.revoked_sample_ids)
      const tombstones = new Map(base.revoked_samples.map((tombstone) => [tombstone.sample_id, tombstone]))
      const samples: ExpressionSampleRecord[] = []
      for (const sample of base.samples) {
        if (!revokedSources.has(sample.source_ref.id)) {
          samples.push(sample)
          continue
        }
        const revoked: ExpressionSampleRecord = { ...sample, review: 'revoked', review_revision: nextReviewRevision(sample.review_revision) }
        revokedSampleIds.add(revoked.sample_id)
        tombstones.set(revoked.sample_id, tombstoneOf(revoked))
      }
      return {
        schema_version: 1,
        samples,
        revoked_sample_ids: [...revokedSampleIds],
        revoked_source_ids: [...revokedSources],
        revoked_samples: [...tombstones.values()],
      }
    })
    void generation
    if (!result.ok) return 'failed'
    this.#durable = { value: normalizeExpressionRecord(result.record.value), revision: result.record.revision }
    return 'done'
  }
}

function nextReviewRevision(previous: string): string {
  return `review-${createHash('sha256').update(previous, 'utf8').digest('hex').slice(0, 12)}`
}

function freezeSample(sample: ExpressionSampleRecord): ExpressionSample {
  return Object.freeze({
    schema_version: 1,
    sample_id: sample.sample_id,
    source_ref: Object.freeze({ ...sample.source_ref }),
    quote_start: sample.quote_start,
    quote_end: sample.quote_end,
    quote_sha256: sample.quote_sha256,
    text: sample.text,
    tags: Object.freeze([...sample.tags]),
    audience: sample.audience,
    review: sample.review,
    review_revision: sample.review_revision,
  })
}

function receipt(auth: ManagementAuthContext, disposition: 'accepted' | 'rejected', objectId: string, beforeRevision: string | null, afterRevision: string | null, code?: string): ManagementReceipt {
  return Object.freeze({
    command_id: `mgt-${auth.sourceEventRef}`,
    source_event_ref: auth.sourceEventRef,
    verified_actor_ref: auth.actor,
    operation: 'expression_review',
    object_id: objectId,
    before_revision: beforeRevision,
    after_revision: afterRevision,
    policy_epoch: auth.policyEpoch,
    disposition,
    ...(code === undefined ? {} : { code }),
  })
}
