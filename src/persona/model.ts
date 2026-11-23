import { createHash } from 'node:crypto'
import type { BehaviorCandidate, BehaviorEvidence, RuleUnit, SourceRef } from '../ports.js'

/**
 * Shared primitive helpers for the R4 stores. They live under `persona/` as the mechanical mapping of the approved
 * core file whitelist (R4 详案 §10.1 — no additional top-level file); diary/expression import them unchanged.
 */

/** Unicode code points, the contract's length unit (接口契约 §10.4). */
export function codePoints(text: string): number {
  return [...text].length
}

/** Conservative deterministic token estimate: one code point ≈ one token (over-counts Latin, ~exact for CJK). */
export function estimateTokens(text: string): number {
  return codePoints(text)
}

/** Deployment-timezone natural day key (fixed `Asia/Shanghai` unless configured; 接口契约 §10.2 时区). */
export function dayKeyInTz(isoInstant: string, timeZone: string): string {
  const parsed = new Date(isoInstant)
  if (Number.isNaN(parsed.getTime())) throw new Error('EVIDENCE_TIME_INVALID')
  // en-CA yields ISO-like YYYY-MM-DD; the Intl resolution applies the deployment timezone.
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed)
  return parts
}

export const RULE_CATEGORIES: readonly RuleUnit['category'][] = ['verbosity', 'tone', 'format', 'interaction_preference']
export const RULE_MAX_CODE_POINTS = 300

/** One strict ordinary-preference map; stored prompt text is fixed code, never derived from an owner's message. */
export interface BehaviorIntent {
  readonly id: string
  readonly category: RuleUnit['category']
  readonly instruction: string
}

const CONCISE_REPLIES: BehaviorIntent = Object.freeze({
  id: 'behavior-verbosity-concise-v1',
  category: 'verbosity',
  instruction: '回答尽量简洁。',
})
const BEHAVIOR_PHRASES: Readonly<Record<string, BehaviorIntent>> = Object.freeze({
  '我偏好简洁的回答。': CONCISE_REPLIES,
  '我喜欢简洁的回答。': CONCISE_REPLIES,
  '我更喜欢简短的回答。': CONCISE_REPLIES,
})

/** Exact whole-message matching intentionally ignores corrections, free-form commands, quotes and model annotations. */
export function mapBehaviorIntent(text: string): BehaviorIntent | null {
  if (typeof text !== 'string') return null
  const normalized = text.normalize('NFC').trim()
  return Object.hasOwn(BEHAVIOR_PHRASES, normalized) ? BEHAVIOR_PHRASES[normalized]! : null
}

export function behaviorIntentById(id: string): BehaviorIntent | null {
  return id === CONCISE_REPLIES.id ? CONCISE_REPLIES : null
}

/** Current owner + trusted MyFish policy epoch bind evidence and prevent reuse by a newly bound owner. */
export function behaviorPolicyRevision(ownerId: string, policyEpoch: number): string {
  if (ownerId.trim() === '' || !Number.isSafeInteger(policyEpoch) || policyEpoch < 0) throw new Error('PERSONA_POLICY_INVALID')
  return createHash('sha256').update(JSON.stringify(['persona-policy-v1', ownerId, policyEpoch]), 'utf8').digest('hex').slice(0, 24)
}

export function isRuleUnit(value: unknown): value is RuleUnit {
  if (typeof value !== 'object' || value === null) return false
  const rule = value as Record<string, unknown>
  return typeof rule.rule_id === 'string' && rule.rule_id.length > 0
    && RULE_CATEGORIES.includes(rule.category as RuleUnit['category'])
    && typeof rule.instruction === 'string'
    && codePoints(rule.instruction) <= RULE_MAX_CODE_POINTS
    && Array.isArray(rule.evidence_refs) && rule.evidence_refs.every(isSourceRef)
}

export function isSourceRef(value: unknown): value is SourceRef {
  if (typeof value !== 'object' || value === null) return false
  const ref = value as Record<string, unknown>
  return typeof ref.id === 'string' && ref.id.length > 0
    && typeof ref.revision === 'string'
    && typeof ref.generation === 'number' && Number.isSafeInteger(ref.generation) && ref.generation >= 0
    && (ref.audience === 'group' || ref.audience === 'owner_private' || ref.audience === 'task_private')
    && typeof ref.purpose === 'string'
}

/** Structural validation of a behavior candidate: closed schema, narrow categories, non-contradictory changes. */
export function validateBehaviorCandidate(value: unknown): { ok: true; candidate: BehaviorCandidate } | { ok: false; code: string } {
  if (typeof value !== 'object' || value === null) return { ok: false, code: 'CANDIDATE_NOT_OBJECT' }
  const raw = value as Record<string, unknown>
  if (raw.schema_version !== 1) return { ok: false, code: 'CANDIDATE_SCHEMA_VERSION' }
  if (typeof raw.candidate_id !== 'string' || raw.candidate_id.length === 0) return { ok: false, code: 'CANDIDATE_ID' }
  if (typeof raw.base_revision !== 'string' || raw.base_revision.length === 0) return { ok: false, code: 'CANDIDATE_BASE_REVISION' }
  if (typeof raw.policy_revision !== 'string' || raw.policy_revision.length === 0) return { ok: false, code: 'CANDIDATE_POLICY_REVISION' }
  if (!Array.isArray(raw.changes) || raw.changes.length === 0) return { ok: false, code: 'CANDIDATE_CHANGES_EMPTY' }
  const seenTouched = new Set<string>()
  for (const change of raw.changes) {
    if (typeof change !== 'object' || change === null) return { ok: false, code: 'CANDIDATE_CHANGE_NOT_OBJECT' }
    const item = change as Record<string, unknown>
    if (item.op === 'add') {
      if (!isRuleUnit(item.rule)) return { ok: false, code: 'CANDIDATE_ADD_RULE_INVALID' }
      const id = (item.rule as RuleUnit).rule_id
      if (seenTouched.has(id)) return { ok: false, code: 'CANDIDATE_CONTRADICTORY' }
      seenTouched.add(id)
    } else if (item.op === 'replace') {
      if (typeof item.rule_id !== 'string' || !isRuleUnit(item.rule)) return { ok: false, code: 'CANDIDATE_REPLACE_INVALID' }
      const rule = item.rule as RuleUnit
      if (rule.rule_id !== item.rule_id) return { ok: false, code: 'CANDIDATE_REPLACE_ID_DRIFT' }
      if (seenTouched.has(item.rule_id)) return { ok: false, code: 'CANDIDATE_CONTRADICTORY' }
      seenTouched.add(item.rule_id)
    } else if (item.op === 'remove') {
      if (typeof item.rule_id !== 'string' || !Array.isArray(item.evidence_refs) || item.evidence_refs.length === 0
        || !item.evidence_refs.every(isSourceRef)) return { ok: false, code: 'CANDIDATE_REMOVE_INVALID' }
      if (seenTouched.has(item.rule_id)) return { ok: false, code: 'CANDIDATE_CONTRADICTORY' }
      seenTouched.add(item.rule_id)
    } else {
      return { ok: false, code: 'CANDIDATE_OP_UNKNOWN' }
    }
  }
  return { ok: true, candidate: raw as unknown as BehaviorCandidate }
}

/** The Q18 quota arithmetic: one publish per natural day, at most one changed unit, ratio `units/max(10,count) <= 0.1`. */
export function changedUnitsOf(candidate: BehaviorCandidate): number {
  return candidate.changes.length
}

export function quotaRatioOf(changedUnits: number, currentRuleCount: number): number {
  return changedUnits / Math.max(10, currentRuleCount)
}

export interface EvidenceCheck {
  ok: boolean
  code: string
  normalDays: number
  independent: number
}

/**
 * §8.1 evidence gate: a NORMAL rule needs ≥3 mutually independent real owner interactions spanning ≥2 natural days
 * of the deployment timezone; an EXPLICIT CORRECTION may enter with a single correction evidence. Silence, repeats of
 * the same source family (`independent_key`), and assistant output never count.
 */
export function checkEvidence(kind: 'normal' | 'correction', evidence: readonly BehaviorEvidence[], timeZone: string): EvidenceCheck {
  const now = { ok: false, code: '', normalDays: 0, independent: 0 }
  if (evidence.length === 0) return { ...now, code: 'EVIDENCE_EMPTY' }
  for (const item of evidence) {
    if (typeof item.owner !== 'string' || item.owner.length === 0) return { ...now, code: 'EVIDENCE_OWNER_MISSING' }
    if (item.kind !== 'interaction' && item.kind !== 'correction') return { ...now, code: 'EVIDENCE_KIND_UNKNOWN' }
    // The claimed natural day must be derivable from the trusted instant; a pre-fabricated day key is refused.
    if (dayKeyInTz(item.at, timeZone) !== item.day) return { ...now, code: 'EVIDENCE_DAY_MISMATCH' }
  }
  const interaction = evidence.filter((item) => item.kind === 'interaction')
  const correction = evidence.filter((item) => item.kind === 'correction')
  if (kind === 'correction') {
    // A correction may use its single correction evidence; it must be exactly one and genuine.
    if (correction.length === 1 && interaction.length === 0) {
      return { ok: true, code: 'OK_CORRECTION', normalDays: 1, independent: 1 }
    }
    return { ...now, code: 'EVIDENCE_CORRECTION_NOT_SINGLE' }
  }
  const keys = new Set(interaction.map((item) => item.independent_key))
  const days = new Set(interaction.map((item) => item.day))
  if (interaction.length < 3) return { ...now, code: 'EVIDENCE_INSUFFICIENT_INTERACTIONS' }
  if (keys.size !== interaction.length) return { ...now, code: 'EVIDENCE_NOT_INDEPENDENT' }
  if (days.size < 2) return { ...now, code: 'EVIDENCE_NOT_CROSS_DAY' }
  return { ok: true, code: 'OK_NORMAL', normalDays: days.size, independent: keys.size }
}
