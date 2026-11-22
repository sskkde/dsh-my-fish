import type { DiaryCandidate, SourceRef } from '../ports.js'
import { codePoints, isSourceRef } from '../persona/model.js'

export const DIARY_ENTRY_MAX_CODE_POINTS = 300
export const DIARY_DAILY_LIMIT = 3
export const DIARY_INJECTION_TOKEN_BUDGET = 1200
export const DIARY_WEEK_AGE_DAYS = 7
export const DIARY_MONTH_AGE_DAYS = 30

/** Structural validation of a diary candidate (接口契约 §10.4; event times must be real and ordered). */
export function validateDiaryCandidate(value: unknown, nowIso?: string): { ok: true; candidate: DiaryCandidate } | { ok: false; code: string } {
  if (typeof value !== 'object' || value === null) return { ok: false, code: 'DIARY_NOT_OBJECT' }
  const raw = value as Record<string, unknown>
  if (raw.schema_version !== 1) return { ok: false, code: 'DIARY_SCHEMA_VERSION' }
  if (typeof raw.candidate_id !== 'string' || raw.candidate_id.length === 0) return { ok: false, code: 'DIARY_ID' }
  if (typeof raw.base_revision !== 'string' || raw.base_revision.length === 0) return { ok: false, code: 'DIARY_BASE_REVISION' }
  if (typeof raw.event_start !== 'string' || typeof raw.event_end !== 'string') return { ok: false, code: 'DIARY_EVENT_TIME' }
  const start = new Date(raw.event_start)
  const end = new Date(raw.event_end)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { ok: false, code: 'DIARY_EVENT_TIME' }
  if (start.getTime() > end.getTime()) return { ok: false, code: 'DIARY_EVENT_ORDER' }
  // Future events are not experiences: the event window must not start after the trusted "now" of this store.
  const now = nowIso === undefined ? Date.now() : new Date(nowIso).getTime()
  if (Number.isNaN(now)) return { ok: false, code: 'DIARY_EVENT_TIME' }
  if (start.getTime() > now) return { ok: false, code: 'DIARY_EVENT_FUTURE' }
  if (typeof raw.text_first_person !== 'string' || codePoints(raw.text_first_person) === 0) return { ok: false, code: 'DIARY_TEXT_EMPTY' }
  if (codePoints(raw.text_first_person) > DIARY_ENTRY_MAX_CODE_POINTS) return { ok: false, code: 'DIARY_TEXT_TOO_LONG' }
  if (raw.uncertainty !== 'verified' && raw.uncertainty !== 'qualified') return { ok: false, code: 'DIARY_UNCERTAINTY' }
  if (!Array.isArray(raw.source_refs) || raw.source_refs.length === 0 || !raw.source_refs.every(isSourceRef)) return { ok: false, code: 'DIARY_SOURCE_REFS' }
  if (raw.audience !== 'group' && raw.audience !== 'owner_private' && raw.audience !== 'task_private') return { ok: false, code: 'DIARY_AUDIENCE' }
  if (!Array.isArray(raw.parent_entry_ids) || !raw.parent_entry_ids.every((id) => typeof id === 'string' && id.length > 0)) return { ok: false, code: 'DIARY_PARENTS' }
  if (raw.layer !== 'entry' && raw.layer !== 'week' && raw.layer !== 'month') return { ok: false, code: 'DIARY_LAYER' }
  return { ok: true, candidate: raw as unknown as DiaryCandidate }
}

/** Event age in whole days between the event start and `now` (distill uses event time, never processing time). */
export function eventAgeDays(eventStartIso: string, nowIso: string): number {
  const start = new Date(eventStartIso).getTime()
  const now = new Date(nowIso).getTime()
  if (Number.isNaN(start) || Number.isNaN(now)) throw new Error('DIARY_EVENT_TIME')
  return Math.floor((now - start) / 86_400_000)
}

/** All parent entry ids, transitively (traceability requirement, 接口契约 §10.4). */
export function collectParents(candidate: DiaryCandidate, lookup: (id: string) => DiaryCandidate | undefined, seen = new Set<string>()): Set<string> {
  for (const id of candidate.parent_entry_ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const parent = lookup(id)
    if (parent !== undefined) collectParents(parent, lookup, seen)
  }
  return seen
}

export function refsOf(candidate: DiaryCandidate): readonly SourceRef[] {
  return candidate.source_refs
}
