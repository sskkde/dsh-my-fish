import type { ContractAudience } from '../ports.js'

/**
 * T01 onboarding profile model: the structured base profile stays a pure domain value. Every field is a plain
 * string with a hard code-point budget; the only authority that may change the record is a verified owner-private
 * write. Nothing here renders prompts or touches storage — `store.ts` owns CAS and `prompts.ts` owns injection.
 */
export const ONBOARDING_STATUSES = Object.freeze([
  'uninitialized',
  'in_progress',
  'completed',
  'skipped',
  'legacy_exempt',
] as const)

export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number]

export const OV_SYNC_STATES = Object.freeze([
  'never',
  'synced',
  'local_only',
  'pending_retry',
  'failed',
] as const)

export type OvSyncState = (typeof OV_SYNC_STATES)[number]

export type ProfileUpdatedBy = 'qq_onboarding' | 'qq_confirmed_edit' | 'web_panel' | 'system_migration'

export const PROFILE_UPDATED_BY = Object.freeze([
  'qq_onboarding',
  'qq_confirmed_edit',
  'web_panel',
  'system_migration',
] as const)

/** The whitelisted profile keys: five information classes, with the two core identity items split apart. */
export const PROFILE_FIELD_KEYS = Object.freeze([
  'aiName',
  'ownerAddress',
  'aiPersona',
  'ownerBackground',
  'ownerPreferences',
  'notes',
] as const)

export type BaseProfileFieldKey = (typeof PROFILE_FIELD_KEYS)[number]

export const PROFILE_FIELD_LIMITS: Readonly<Record<BaseProfileFieldKey, number>> = Object.freeze({
  aiName: 32,
  ownerAddress: 32,
  aiPersona: 240,
  ownerBackground: 320,
  ownerPreferences: 320,
  notes: 400,
})

export interface BaseProfileFields {
  /** AI 名字；未设置或为空时回退 IDENTITY_NAME。 */
  readonly aiName?: string
  /** AI 对主人的称呼。 */
  readonly ownerAddress?: string
  /** AI 角色定位与说话风格偏好。 */
  readonly aiPersona?: string
  /** 主人的基本背景（职业/领域/常用场景）。 */
  readonly ownerBackground?: string
  /** 主人的沟通与习惯偏好（详略/时区/作息等）。 */
  readonly ownerPreferences?: string
  /** 自由补充备注。 */
  readonly notes?: string
}

export interface OvSyncStatus {
  readonly state: OvSyncState
  readonly syncedAt?: string
  readonly detail?: string
}

export interface OnboardingProfileRecord {
  readonly revision: string
  readonly status: OnboardingStatus
  readonly fields: BaseProfileFields
  readonly updatedAt: string
  readonly updatedBy: ProfileUpdatedBy
  readonly ovSync: OvSyncStatus
}

/** The trusted caller context for profile writes; only a verified owner-private path may mutate the record. */
export interface ProfileWriteAuthContext {
  readonly actor: string
  readonly audience: ContractAudience
  /** Optional provenance hint for trusted callers (QQ onboarding / confirmed edit / web panel). */
  readonly updatedBy?: ProfileUpdatedBy
}

export interface ProfileWriteInput {
  readonly fields?: BaseProfileFields
  readonly status?: OnboardingStatus
  readonly updatedBy?: ProfileUpdatedBy
}

export type ProfileWriteResult =
  | { readonly ok: true; readonly revision: string; readonly record: OnboardingProfileRecord }
  | { readonly ok: false; readonly code: string }

export const PROFILE_INITIAL_REVISION = 'onboarding-profile-empty-v1'
export const ONBOARDING_PROFILE_EMPTY_REVISION = PROFILE_INITIAL_REVISION

export const DEFAULT_ONBOARDING_PROFILE: OnboardingProfileRecord = Object.freeze({
  revision: PROFILE_INITIAL_REVISION,
  status: 'uninitialized' as OnboardingStatus,
  fields: Object.freeze({}) as BaseProfileFields,
  updatedAt: '1970-01-01T00:00:00.000Z',
  updatedBy: 'system_migration' as ProfileUpdatedBy,
  ovSync: Object.freeze({ state: 'never' as OvSyncState }),
})

const PROFILE_FIELD_SET = new Set<string>(PROFILE_FIELD_KEYS)

export function isProfileFieldKey(value: string): value is BaseProfileFieldKey {
  return PROFILE_FIELD_SET.has(value)
}

export function isOnboardingStatus(value: unknown): value is OnboardingStatus {
  return typeof value === 'string' && (ONBOARDING_STATUSES as readonly string[]).includes(value)
}

export function isProfileUpdatedBy(value: unknown): value is ProfileUpdatedBy {
  return typeof value === 'string' && (PROFILE_UPDATED_BY as readonly string[]).includes(value)
}

export function isOvSyncState(value: unknown): value is OvSyncState {
  return typeof value === 'string' && (OV_SYNC_STATES as readonly string[]).includes(value)
}

/**
 * Strips control characters and collapses every whitespace run to one space: profile fields are one-line data, so a
 * stored value can never forge a new prompt heading, close a prompt boundary or smuggle bidi/format controls.
 */
const REMOVED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu
const SPACED_CONTROL_RE = /[\t\n\r\u2028\u2029]/gu
const WHITESPACE_RE = /\s+/gu

export function truncateProfileText(value: string, maxCodePoints: number): string {
  const points = [...value]
  if (points.length <= maxCodePoints) return value
  return points.slice(0, Math.max(0, Math.floor(maxCodePoints))).join('')
}

export function sanitizeProfileText(value: string, maxCodePoints: number = Number.POSITIVE_INFINITY): string {
  const cleaned = value
    .replace(REMOVED_CONTROL_RE, '')
    .replace(SPACED_CONTROL_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim()
  return truncateProfileText(cleaned, maxCodePoints)
}

function codePointLength(value: string): number {
  return [...value].length
}

type MutableProfileFields = { -readonly [K in keyof BaseProfileFields]?: string }

/** Strict validator: unknown keys, non-string values and over-budget fields are refused, never silently accepted. */
export function validateBaseProfileFields(input: unknown): { readonly ok: true; readonly fields: BaseProfileFields } | { readonly ok: false; readonly code: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'PROFILE_FIELDS_NOT_OBJECT' }
  const raw = input as Record<string, unknown>
  const fields: MutableProfileFields = {}
  for (const key of Object.keys(raw)) {
    if (!isProfileFieldKey(key)) return { ok: false, code: 'PROFILE_FIELD_UNKNOWN' }
    const value = raw[key]
    if (typeof value !== 'string') return { ok: false, code: 'PROFILE_FIELD_TYPE' }
    const sanitized = sanitizeProfileText(value)
    if (codePointLength(sanitized) > PROFILE_FIELD_LIMITS[key]) return { ok: false, code: 'PROFILE_FIELD_TOO_LONG' }
    fields[key] = sanitized
  }
  return { ok: true, fields: Object.freeze(fields) as BaseProfileFields }
}

/** Lenient sanitizer for already-typed panel input: control characters are stripped and values clipped to their budget. */
export function sanitizeBaseProfileFields(input: unknown): { readonly ok: true; readonly fields: BaseProfileFields } | { readonly ok: false; readonly code: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'PROFILE_FIELDS_NOT_OBJECT' }
  const raw = input as Record<string, unknown>
  const fields: MutableProfileFields = {}
  for (const key of Object.keys(raw)) {
    if (!isProfileFieldKey(key)) return { ok: false, code: 'PROFILE_FIELD_UNKNOWN' }
    const value = raw[key]
    if (typeof value !== 'string') return { ok: false, code: 'PROFILE_FIELD_TYPE' }
    fields[key] = sanitizeProfileText(value, PROFILE_FIELD_LIMITS[key])
  }
  return { ok: true, fields: Object.freeze(fields) as BaseProfileFields }
}

export function validateOvSyncStatus(input: unknown): { readonly ok: true; readonly sync: OvSyncStatus } | { readonly ok: false; readonly code: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'PROFILE_OV_SYNC_INVALID' }
  const raw = input as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (key !== 'state' && key !== 'syncedAt' && key !== 'detail') return { ok: false, code: 'PROFILE_OV_SYNC_UNKNOWN' }
  }
  if (!isOvSyncState(raw.state)) return { ok: false, code: 'PROFILE_OV_SYNC_STATE' }
  let syncedAt: string | undefined
  const rawSyncedAt = raw.syncedAt
  if (rawSyncedAt !== undefined) {
    if (typeof rawSyncedAt !== 'string' || Number.isNaN(new Date(rawSyncedAt).getTime())) return { ok: false, code: 'PROFILE_OV_SYNC_TIME' }
    syncedAt = rawSyncedAt
  }
  let detail: string | undefined
  const rawDetail = raw.detail
  if (rawDetail !== undefined) {
    if (typeof rawDetail !== 'string') return { ok: false, code: 'PROFILE_OV_SYNC_DETAIL' }
    const cleaned = sanitizeProfileText(rawDetail)
    if (cleaned !== '') detail = cleaned
  }
  return {
    ok: true,
    sync: Object.freeze({
      state: raw.state as OvSyncState,
      ...(syncedAt === undefined ? {} : { syncedAt }),
      ...(detail === undefined ? {} : { detail }),
    }) as OvSyncStatus,
  }
}

/** Runtime authorization gate: only the verified owner-private path may write the base profile. */
export function isProfileWriteAuthorized(auth: unknown): auth is ProfileWriteAuthContext {
  if (typeof auth !== 'object' || auth === null) return false
  const candidate = auth as { readonly actor?: unknown; readonly audience?: unknown }
  return candidate.actor === 'owner' && candidate.audience === 'owner_private'
}
