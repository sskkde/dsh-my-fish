import type { DiaryCandidate, DomainStore } from '../ports.js'
import { dayKeyInTz, estimateTokens } from '../persona/model.js'
import { DiaryStore, DIARY_ENTRIES_MAX } from './store.js'
import { DIARY_DAILY_LIMIT, DIARY_MONTH_AGE_DAYS, DIARY_WEEK_AGE_DAYS, eventAgeDays } from './model.js'

/**
 * 7/30-day event-age distill planner (R4 详案 §8.2). Distill is planned by EVENT age — never by processing time —
 * and the resulting week/month layers inherit event time, sources and audience. Only when the caller supplies a
 * trusted `now` (test clock or wall clock) does the planner run; there is no hidden clock.
 */
export interface DistillPlan {
  readonly week: readonly DiaryCandidate[]
  readonly month: readonly DiaryCandidate[]
}

export class DiaryDistiller {
  /** Shared with DiaryStore: active-entry budget enforced by `append()` and `applyDistill()` rolling archive. */
  readonly entriesMax = DIARY_ENTRIES_MAX
  readonly #store: DiaryStore
  readonly #domain: DomainStore
  readonly #timeZone: string
  #watermark: { value: { schema_version: 1; through: Record<string, string> }; revision: string } | undefined

  constructor(store: DiaryStore, domain: DomainStore, options: { timeZone?: string } = {}) {
    this.#store = store
    this.#domain = domain
    this.#timeZone = options.timeZone ?? 'Asia/Shanghai'
    void this.#hydrateWatermark()
  }

  async #hydrateWatermark(): Promise<void> {
    const record = await this.#domain.read<{ schema_version: 1; through: Record<string, string> }>('diary-distill-watermark')
    if (this.#watermark === undefined && record !== undefined) this.#watermark = { value: record.value, revision: record.revision }
  }

  plan(now: string, options: { baseRevision?: string } = {}): DistillPlan {
    // The store only exposes active entries here: revoked tombstones are `removed` and rolling-archived entries are
    // already outside the active array, so the planner never rolls archived or revoked content forward again.
    const entries = this.#store.record().filter((entry) => !entry.removed)
    const week: DiaryCandidate[] = []
    const month: DiaryCandidate[] = []
    for (const entry of entries) {
      const age = eventAgeDays(entry.event_start, now)
      // `week` runs once per entry when age ≥ 7d and the entry has not fed a week rollup yet; `month` likewise at 30d.
      if (entry.layer === 'entry' && age >= DIARY_WEEK_AGE_DAYS && entry.distilled_to === 'entry') {
        week.push(this.#candidateOf(entry, 'week', now, options.baseRevision))
      }
      if (age >= DIARY_MONTH_AGE_DAYS && entryAgeReadyForMonth(entry)) {
        month.push(this.#candidateOf(entry, 'month', now, options.baseRevision))
      }
    }
    return { week, month }
  }

  /**
   * Applies a planned distill through the store (same daily quota) and records the distill watermark in a separate
   * derived record so a restart cannot re-distill already-rolled content.
   */
  async apply(plan: DistillPlan): Promise<{ ok: true; entryIds: readonly string[] } | { ok: false; code: string }> {
    const candidates = [...plan.week, ...plan.month]
    if (candidates.length === 0) return { ok: true, entryIds: [] }
    const applied = await this.#store.applyDistill(candidates)
    if (!applied.ok) return applied
    const at = new Date().toISOString()
    const result = await this.#domain.update<{ schema_version: 1; through: Record<string, string> }>('diary-distill-watermark', this.#watermark === undefined ? undefined : this.#watermark.revision, (prev) => {
      const base = prev ?? { schema_version: 1 as const, through: {} as Record<string, string> }
      return { schema_version: 1, through: { ...base.through, [dayKeyInTz(at, this.#timeZone)]: at } }
    })
    if (!result.ok) return { ok: false, code: result.code }
    this.#watermark = { value: result.record.value, revision: result.record.revision }
    return applied
  }

  /** A month rollup requires the entry to have fed (or be feeding) the week layer first — no layer skipping. */
  #candidateOf(entry: { entry_id: string; layer: 'entry' | 'week' | 'month'; event_start: string; event_end: string; text: string; audience: DiaryCandidate['audience']; uncertainty: 'verified' | 'qualified'; source_refs: DiaryCandidate['source_refs']; parent_entry_ids: readonly string[] }, layer: 'week' | 'month', now: string, baseRevision?: string): DiaryCandidate {
    return {
      schema_version: 1,
      candidate_id: `${layer}-${entry.entry_id}`,
      base_revision: baseRevision ?? 'diary-empty-v1',
      event_start: entry.event_start,
      event_end: entry.event_end,
      // The rollup keeps the entry's own first-person text and provenance; it is not a new narrative.
      text_first_person: entry.text,
      uncertainty: entry.uncertainty,
      source_refs: entry.source_refs,
      audience: entry.audience,
      parent_entry_ids: [entry.entry_id],
      layer,
    }
  }

  /** Injection-facing view used by tests to assert the token budget is honored end to end. */
  injectionTokens(view: { audience: Parameters<DiaryStore['select']>[0]['audience'] }): number {
    return this.#store.select(view).reduce((sum, entry) => sum + estimateTokens(entry.text), 0)
  }
}

function entryAgeReadyForMonth(entry: { layer: string; distilled_to: string }): boolean {
  return entry.layer === 'entry' && entry.distilled_to === 'week'
}

export const DIARY_DISTILL_QUOTA_NOTE = `distill consumes the shared ${DIARY_DAILY_LIMIT}/day quota`
