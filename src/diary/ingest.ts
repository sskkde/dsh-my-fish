import { createHash } from 'node:crypto'
import type { ContractAudience, DiaryCandidate, SourceRef } from '../ports.js'
import { isManagementCommand } from '../management/commands.js'
import { codePoints } from '../persona/model.js'
import { SAMPLE_TEXT_MAX_CODE_POINTS } from '../expression/sample.js'
import { DIARY_ENTRY_MAX_CODE_POINTS } from './model.js'
import type { SnapshotStores } from '../snapshot.js'

/**
 * Deterministic ingestion of one canonical owner interaction into the bounded aggregates (2026-11-21 real-run fix:
 * the R4 stores, admin views and projections existed, but nothing in the product path ever wrote a Diary entry or a
 * pending quote sample, so real owner input produced no record to review).
 *
 * The entry is deliberately a qualified, template first-person note that QUOTES the verbatim inbound — it invents no
 * facts, no mood and no evaluation. Worthiness is a mechanical floor (management commands and very short messages are
 * never notable), not a model judgement; duplicates close idempotently; the daily quota is enforced by the store.
 */
export const INTERACTION_MIN_CODE_POINTS = 8
/** The Diary positive in this batch is the owner-quality observation: only owner-private interactions are notable. */
export const INTERACTION_DIARY_AUDIENCE: ContractAudience = 'owner_private'

export interface InteractionObservation {
  /** The durable DSH message id the Router bound as the canonical inbound (dedup + provenance). */
  readonly inbound_id: string
  readonly source_event_id: string | null
  /** The verbatim owner text (already re-read from the ledger Trigger by the runtime authority). */
  readonly text: string
  readonly audience: ContractAudience
  /** The real event time of the inbound (ISO); the diary event window is exactly this instant. */
  readonly at: string
  readonly source_revision: string
  readonly source_generation: number
}

export interface InteractionObservationResult {
  readonly ok: boolean
  readonly code: 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_NOTABLE' | 'AUDIENCE_NOT_OWNER' | 'STORE_REFUSED'
  readonly diary_entry_id: string | null
  readonly sample_id: string | null
}

const hashId = (prefix: string, seed: string): string => `${prefix}-${createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16)}`

export async function observeInteraction(
  stores: SnapshotStores,
  input: InteractionObservation,
): Promise<InteractionObservationResult> {
  const text = input.text.trim()
  if (input.audience !== INTERACTION_DIARY_AUDIENCE) return { ok: false, code: 'AUDIENCE_NOT_OWNER', diary_entry_id: null, sample_id: null }
  // Mechanical worthiness floor: a management command or a too-short fragment is never a "worth recording" experience.
  if (isManagementCommand(text) || codePoints(text) < INTERACTION_MIN_CODE_POINTS) {
    return { ok: false, code: 'NOT_NOTABLE', diary_entry_id: null, sample_id: null }
  }
  const sourceRef: SourceRef = Object.freeze({
    id: input.inbound_id,
    revision: input.source_revision,
    generation: input.source_generation,
    audience: input.audience,
    purpose: 'owner-interaction',
  })
  // The quote sample keeps the EXACT original text for the owner's precise-quote review (pending until reviewed).
  const points = [...text]
  const quote = points.slice(0, SAMPLE_TEXT_MAX_CODE_POINTS).join('')
  const sampleId = hashId('sample', input.inbound_id)
  const sampleCandidate = {
    sample: { sample_id: sampleId, quote_start: 0, quote_end: [...quote].length, text: quote, tags: [], audience: input.audience },
    source_ref: sourceRef,
    source_event_id: input.inbound_id,
    source_text: text,
  }
  // First-person, quote-preserving, template-only text: no invented evaluation, no model call.
  const raw = `今天 owner 告诉我：“${quote}”。`
  const diaryText = [...raw].slice(0, DIARY_ENTRY_MAX_CODE_POINTS).join('')
  const candidate: DiaryCandidate = {
    schema_version: 1,
    candidate_id: hashId('diary', input.inbound_id),
    base_revision: await stores.diary.revision(),
    event_start: input.at,
    event_end: input.at,
    text_first_person: diaryText,
    uncertainty: 'qualified',
    source_refs: [sourceRef],
    audience: input.audience,
    parent_entry_ids: [],
    layer: 'entry',
  }
  // Diary first: a daily-quota or capacity refusal must never leave a pending quote sample without its diary entry.
  const appended = await stores.diary.append(candidate)
  if (!appended.ok) {
    if (appended.code === 'DIARY_ENTRY_DUPLICATE') {
      // Idempotent retry/compensation: if an earlier attempt wrote the diary but died before the sample, fill it now.
      const sample = await stores.expression.propose(sampleCandidate)
      return { ok: true, code: 'ALREADY_RECORDED', diary_entry_id: null, sample_id: sample.ok ? sample.sampleId : null }
    }
    return { ok: false, code: 'STORE_REFUSED', diary_entry_id: null, sample_id: null }
  }
  const sample = await stores.expression.propose(sampleCandidate)
  return { ok: true, code: 'RECORDED', diary_entry_id: appended.entryId, sample_id: sample.ok ? sample.sampleId : null }
}
