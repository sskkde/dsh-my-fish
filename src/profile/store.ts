import { createHash } from 'node:crypto'
import type { DomainStore } from '../ports.js'
import type {
  BaseProfileFields,
  OnboardingProfileRecord,
  OnboardingStatus,
  OvSyncStatus,
  ProfileUpdatedBy,
  ProfileWriteAuthContext,
  ProfileWriteInput,
  ProfileWriteResult,
} from './model.js'
import {
  DEFAULT_ONBOARDING_PROFILE,
  PROFILE_FIELD_KEYS,
  isOnboardingStatus,
  isProfileFieldKey,
  isProfileUpdatedBy,
  isProfileWriteAuthorized,
  sanitizeBaseProfileFields,
  validateBaseProfileFields,
  validateOvSyncStatus,
} from './model.js'

/** The single domain record key that holds the whole onboarding profile aggregate. */
export const ONBOARDING_PROFILE_KEY = 'onboarding-profile'

function freezeProfile(value: OnboardingProfileRecord): OnboardingProfileRecord {
  return Object.freeze({
    ...value,
    fields: Object.freeze({ ...value.fields }),
    ovSync: Object.freeze({ ...value.ovSync }),
  })
}

function isStoredProfile(value: unknown): value is OnboardingProfileRecord {
  if (typeof value !== 'object' || value === null) return false
  const raw = value as Record<string, unknown>
  if (typeof raw.revision !== 'string' || raw.revision.length === 0) return false
  if (!isOnboardingStatus(raw.status)) return false
  // Shape-only check: `fields` must be a plain object whose keys are whitelisted and whose values are strings. The
  // lenient sanitizer clips over-budget values instead of rejecting them, so an older max-length record stays valid.
  if (!sanitizeBaseProfileFields(raw.fields).ok) return false
  if (typeof raw.updatedAt !== 'string') return false
  if (!isProfileUpdatedBy(raw.updatedBy)) return false
  if (!validateOvSyncStatus(raw.ovSync).ok) return false
  return true
}

function profileRevisionOf(previous: string, value: Omit<OnboardingProfileRecord, 'revision'>): string {
  return createHash('sha256')
    .update(JSON.stringify([ONBOARDING_PROFILE_KEY, previous, value]), 'utf8')
    .digest('hex')
    .slice(0, 24)
}

function buildProfileRecord(input: {
  readonly previousRevision: string
  readonly status: OnboardingStatus
  readonly fields: BaseProfileFields
  readonly updatedAt: string
  readonly updatedBy: ProfileUpdatedBy
  readonly ovSync: OvSyncStatus
}): OnboardingProfileRecord {
  const content = {
    status: input.status,
    fields: input.fields,
    updatedAt: input.updatedAt,
    updatedBy: input.updatedBy,
    ovSync: input.ovSync,
  }
  return Object.freeze({
    revision: profileRevisionOf(input.previousRevision, content),
    ...content,
    fields: Object.freeze({ ...input.fields }),
    ovSync: Object.freeze({ ...input.ovSync }),
  })
}

function mergeProfileFields(current: BaseProfileFields, patch: BaseProfileFields): BaseProfileFields {
  const next: { -readonly [K in keyof BaseProfileFields]?: string } = { ...current }
  for (const key of PROFILE_FIELD_KEYS) {
    const value = patch[key]
    if (value === undefined) continue
    if (value === '') delete next[key]
    else next[key] = value
  }
  return Object.freeze(next) as BaseProfileFields
}

interface NormalizedProfileWrite {
  readonly fields?: BaseProfileFields
  readonly status?: OnboardingStatus
  readonly updatedBy?: ProfileUpdatedBy
}

/**
 * Accepts either a raw `BaseProfileFields` patch (the public `save` convenience) or the explicit
 * `{ fields, status, updatedBy }` envelope. Unknown keys are refused by the field whitelist either way.
 */
function normalizeProfileWriteInput(input: BaseProfileFields | ProfileWriteInput): { readonly ok: true; readonly input: NormalizedProfileWrite } | { readonly ok: false; readonly code: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'PROFILE_WRITE_INVALID' }
  const raw = input as Record<string, unknown>
  let status: OnboardingStatus | undefined
  let updatedBy: ProfileUpdatedBy | undefined
  let envelopeFields: unknown
  let hasEnvelopeFields = false
  let hasEnvelope = false
  const directFields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'fields') {
      hasEnvelope = true
      hasEnvelopeFields = true
      envelopeFields = value
      continue
    }
    if (key === 'status') {
      hasEnvelope = true
      if (value !== undefined) {
        if (!isOnboardingStatus(value)) return { ok: false, code: 'PROFILE_STATUS_INVALID' }
        status = value
      }
      continue
    }
    if (key === 'updatedBy') {
      hasEnvelope = true
      if (value !== undefined) {
        if (!isProfileUpdatedBy(value)) return { ok: false, code: 'PROFILE_UPDATED_BY_INVALID' }
        updatedBy = value
      }
      continue
    }
    if (!isProfileFieldKey(key)) return { ok: false, code: 'PROFILE_FIELD_UNKNOWN' }
    directFields[key] = value
  }

  let fields: BaseProfileFields | undefined
  if (hasEnvelopeFields) {
    if (Object.keys(directFields).length > 0) return { ok: false, code: 'PROFILE_WRITE_UNKNOWN' }
    if (envelopeFields !== undefined) {
      const validated = validateBaseProfileFields(envelopeFields)
      if (!validated.ok) return { ok: false, code: validated.code }
      fields = validated.fields
    }
  } else if (hasEnvelope || Object.keys(directFields).length > 0) {
    const validated = validateBaseProfileFields(directFields)
    if (!validated.ok) return { ok: false, code: validated.code }
    fields = validated.fields
  } else {
    const validated = validateBaseProfileFields(directFields)
    if (!validated.ok) return { ok: false, code: validated.code }
    fields = validated.fields
  }

  return {
    ok: true,
    input: {
      ...(fields === undefined ? {} : { fields }),
      ...(status === undefined ? {} : { status }),
      ...(updatedBy === undefined ? {} : { updatedBy }),
    },
  }
}

/**
 * CAS-backed onboarding profile store over the shared `storageDomain` records table. Reads never create a record: a
 * missing key is the default `uninitialized` profile whose revision is the first-write expectation. Every write is
 * an exact-revision update in the same domain aggregate, so a stale panel/QQ view can never silently overwrite a
 * newer profile.
 */
export class ProfileStore {
  readonly #store: DomainStore
  readonly #now: () => string
  #current: OnboardingProfileRecord = DEFAULT_ONBOARDING_PROFILE

  constructor(store: DomainStore, options: { now?: () => string } = {}) {
    this.#store = store
    this.#now = options.now ?? (() => new Date().toISOString())
    // T01: the first snapshot may arrive before the async read settles, so seed the sync mirror from the adapter's
    // construction-time view first. The async read below still refreshes from the authoritative store; its rejection
    // is swallowed here so a failing background hydration cannot become an unhandled rejection.
    const hydrated = store.readSync?.(ONBOARDING_PROFILE_KEY)
    if (hydrated !== undefined && isStoredProfile(hydrated.value)) {
      this.#current = freezeProfile(hydrated.value)
    }
    void this.read().catch(() => {})
  }

  /** Latest readable profile; the default uninitialized record is returned until the first write. */
  async read(): Promise<OnboardingProfileRecord> {
    const record = await this.#store.read<OnboardingProfileRecord>(ONBOARDING_PROFILE_KEY)
    if (record !== undefined && isStoredProfile(record.value)) {
      this.#current = freezeProfile(record.value)
      return this.#current
    }
    return this.#current
  }

  /** Synchronous view for prompt assembly (hydrated state, fail-closed default before hydration completes). */
  currentSync(): OnboardingProfileRecord {
    return this.#current
  }

  async revision(): Promise<string> {
    return (await this.read()).revision
  }

  /** General CAS write: fields patch, lifecycle status and updatedBy provenance in one record update. */
  async write(
    input: BaseProfileFields | ProfileWriteInput,
    expectedRevision: string | undefined,
    auth: ProfileWriteAuthContext,
  ): Promise<ProfileWriteResult> {
    if (!isProfileWriteAuthorized(auth)) return { ok: false, code: 'AUTH_NOT_OWNER_PRIVATE' }
    const normalized = normalizeProfileWriteInput(input)
    if (!normalized.ok) return { ok: false, code: normalized.code }

    const existing = await this.#store.read<OnboardingProfileRecord>(ONBOARDING_PROFILE_KEY)
    const base = existing !== undefined && isStoredProfile(existing.value) ? freezeProfile(existing.value) : DEFAULT_ONBOARDING_PROFILE
    const suppliedExpectation = expectedRevision === undefined || expectedRevision === '' ? undefined : expectedRevision
    const expectation = suppliedExpectation ?? (existing === undefined ? DEFAULT_ONBOARDING_PROFILE.revision : undefined)
    if (expectation === undefined || base.revision !== expectation) return { ok: false, code: 'STALE_REVISION' }

    const now = this.#now()
    const result = await this.#store.update<OnboardingProfileRecord>(ONBOARDING_PROFILE_KEY, existing?.revision, (prev) => {
      const current = prev !== undefined && isStoredProfile(prev) ? prev : DEFAULT_ONBOARDING_PROFILE
      if (current.revision !== expectation) throw new Error('STALE_REVISION')
      const nextFields = normalized.input.fields === undefined ? current.fields : mergeProfileFields(current.fields, normalized.input.fields)
      return buildProfileRecord({
        previousRevision: current.revision,
        status: normalized.input.status ?? current.status,
        fields: nextFields,
        updatedAt: now,
        updatedBy: normalized.input.updatedBy ?? auth.updatedBy ?? 'web_panel',
        ovSync: current.ovSync,
      })
    }).catch((error: unknown) => (error instanceof Error && /^(STALE_REVISION|PROFILE_)/u.test(error.message)
      ? { ok: false as const, code: error.message }
      : Promise.reject(error)))

    if (!result.ok) return { ok: false, code: result.code }
    this.#current = result.record.value
    return { ok: true, revision: result.record.value.revision, record: result.record.value }
  }

  /** Convenience save used by the admin surface: a fields patch plus optional lifecycle/provenance metadata. */
  async save(
    input: BaseProfileFields | ProfileWriteInput,
    expectedRevision: string | undefined,
    auth: ProfileWriteAuthContext,
    options?: { readonly status?: OnboardingStatus; readonly updatedBy?: ProfileUpdatedBy },
  ): Promise<ProfileWriteResult> {
    const direct = typeof input === 'object' && input !== null && !Array.isArray(input) && ('fields' in input || 'status' in input || 'updatedBy' in input)
      ? { ...(input as ProfileWriteInput), ...(options ?? {}) }
      : { fields: input as BaseProfileFields, ...(options ?? {}) }
    return this.write(direct, expectedRevision, auth)
  }

  async setStatus(
    status: OnboardingStatus,
    expectedRevision: string | undefined,
    auth: ProfileWriteAuthContext,
    options?: { readonly updatedBy?: ProfileUpdatedBy },
  ): Promise<ProfileWriteResult> {
    return this.write({
      status,
      ...(options?.updatedBy === undefined ? {} : { updatedBy: options.updatedBy }),
    }, expectedRevision, auth)
  }

  /** OV sync status is written by the system sync path, never by prompt/model output. */
  async updateOvSync(sync: OvSyncStatus, expectedRevision: string | undefined): Promise<ProfileWriteResult> {
    const validated = validateOvSyncStatus(sync)
    if (!validated.ok) return { ok: false, code: validated.code }

    const existing = await this.#store.read<OnboardingProfileRecord>(ONBOARDING_PROFILE_KEY)
    const base = existing !== undefined && isStoredProfile(existing.value) ? freezeProfile(existing.value) : DEFAULT_ONBOARDING_PROFILE
    const suppliedExpectation = expectedRevision === undefined || expectedRevision === '' ? undefined : expectedRevision
    const expectation = suppliedExpectation ?? (existing === undefined ? DEFAULT_ONBOARDING_PROFILE.revision : undefined)
    if (expectation === undefined || base.revision !== expectation) return { ok: false, code: 'STALE_REVISION' }

    const now = this.#now()
    const result = await this.#store.update<OnboardingProfileRecord>(ONBOARDING_PROFILE_KEY, existing?.revision, (prev) => {
      const current = prev !== undefined && isStoredProfile(prev) ? prev : DEFAULT_ONBOARDING_PROFILE
      if (current.revision !== expectation) throw new Error('STALE_REVISION')
      return buildProfileRecord({
        previousRevision: current.revision,
        status: current.status,
        fields: current.fields,
        updatedAt: now,
        updatedBy: current.updatedBy,
        ovSync: validated.sync,
      })
    }).catch((error: unknown) => (error instanceof Error && error.message === 'STALE_REVISION'
      ? { ok: false as const, code: error.message }
      : Promise.reject(error)))

    if (!result.ok) return { ok: false, code: result.code }
    this.#current = result.record.value
    return { ok: true, revision: result.record.value.revision, record: result.record.value }
  }
}

export type { ProfileWriteInput, ProfileWriteResult }
export { DEFAULT_ONBOARDING_PROFILE, ONBOARDING_PROFILE_EMPTY_REVISION, PROFILE_INITIAL_REVISION } from './model.js'
export { ProfileStore as OnboardingProfileStore }
