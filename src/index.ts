import type {
  ContractAudience,
  DiaryAdminEntry,
  DomainStore,
  ForgetProgressView,
  MyFishAdminSurface,
  MyFishCore,
  MyFishManagementSurface,
  MyFishProfileWriteSurface,
  MyFishStatusView,
  PersonaAdminView,
  PersonaHistoryEntry,
  PersonaSnapshot,
  PersonaSourceDependency,
  SamplesAdminView,
  SnapshotInput,
  StorageMode,
} from './ports.js'
import type { OnboardingProfileRecord } from './profile/model.js'
import { buildSnapshot, type SnapshotStores } from './snapshot.js'
import { IDENTITY_REVISION } from './prompts.js'
import { PersonaStore, createMemoryDomainStore } from './persona/store.js'
import { DiaryStore } from './diary/store.js'
import { observeInteraction as ingestInteraction } from './diary/ingest.js'
import { ExpressionStore } from './expression/sample.js'
import { executeManagementCommand, parseManagementCommand } from './management/commands.js'
import { DIARY_DAILY_LIMIT, DIARY_ENTRY_MAX_CODE_POINTS, DIARY_INJECTION_TOKEN_BUDGET } from './diary/model.js'
import { derivedDeletionState } from './revocation/derived.js'
import { openMyFishDomain, type StorageDomainFacility } from './domain-store.js'
import { ProfileStore } from './profile/store.js'

export type {
  Audience,
  BehaviorCandidate,
  BehaviorEvidence,
  BehaviorPolicyContext,
  CasResult,
  ContractAudience,
  DiaryAdminEntry,
  DiaryAdminView,
  DiaryCandidate,
  DiaryEntry,
  DomainRecord,
  DomainStore,
  ExpressionAdminSample,
  ExpressionPort,
  ExpressionSample,
  ForgetProgressView,
  InspectPreviewResult,
  ManagementAuthContext,
  ManagementReceipt,
  MyFishAdminSurface,
  MyFishCore,
  MyFishManagementCommand,
  MyFishManagementSurface,
  MyFishStatusView,
  PersonaAdminView,
  PersonaHistoryEntry,
  PersonaPort,
  PersonaSnapshot,
  PromptSection,
  Role,
  RuleUnit,
  SamplesAdminView,
  SamplesSummary,
  SnapshotInput,
  SourceRef,
  StorageMode,
} from './ports.js'
export {
  DEFAULT_BRAIN_PROMPT,
  DEFAULT_DIALOGUE_PROMPT,
  IDENTITY_NAME,
  IDENTITY_REVISION,
  ONBOARDING_PROFILE_SECTION_ID,
  onboardingProfileSection,
  renderBrainPrompt,
  renderDialoguePrompt,
} from './prompts.js'
export { mapAudience } from './ports.js'
export type {
  BaseProfileFields,
  BaseProfileFieldKey,
  OnboardingProfileRecord,
  OnboardingStatus,
  OvSyncState,
  OvSyncStatus,
  ProfileUpdatedBy,
  ProfileWriteAuthContext,
  ProfileWriteInput,
  ProfileWriteResult,
} from './profile/model.js'
export {
  DEFAULT_ONBOARDING_PROFILE,
  ONBOARDING_PROFILE_EMPTY_REVISION,
  ONBOARDING_STATUSES,
  OV_SYNC_STATES,
  PROFILE_FIELD_KEYS,
  PROFILE_FIELD_LIMITS,
  PROFILE_INITIAL_REVISION,
  PROFILE_UPDATED_BY,
  isOnboardingStatus,
  isOvSyncState,
  isProfileFieldKey,
  isProfileUpdatedBy,
  isProfileWriteAuthorized,
  sanitizeBaseProfileFields,
  sanitizeProfileText,
  truncateProfileText,
  validateBaseProfileFields,
  validateOvSyncStatus,
} from './profile/model.js'
export { ProfileStore, ProfileStore as OnboardingProfileStore, ONBOARDING_PROFILE_KEY } from './profile/store.js'
export type { MyFishProfileWriteSurface } from './ports.js'
export { parseManagementCommand, executeManagementCommand, isManagementCommand, MANAGEMENT_SYNTAX_REVISION } from './management/commands.js'
export type { InspectPreview } from './management/commands.js'
export { createMemoryDomainStore, createFileDomainStore, PersonaStore } from './persona/store.js'
export { DiaryStore } from './diary/store.js'
export { observeInteraction, INTERACTION_MIN_CODE_POINTS, INTERACTION_DIARY_AUDIENCE } from './diary/ingest.js'
export type { InteractionObservation, InteractionObservationResult } from './ports.js'
export { DiaryDistiller } from './diary/distill.js'
export { ExpressionStore } from './expression/sample.js'
export { selectApprovedForView } from './expression/selector.js'
export { invalidateDerivedSources, derivedDeletionState } from './revocation/derived.js'
export type { DerivedInvalidationResult, DerivedStage, DerivedDeletionState } from './revocation/derived.js'
export { DomainTableStore, MYFISH_DOMAIN_NAME, myFishDomainSpec, openMyFishDomain } from './domain-store.js'
export type { KvTableLike, MyFishDomainSpec, OpenedDomainStore, RecordSchema, StoredRecord, StorageDomainFacility } from './domain-store.js'

/**
 * DSH plugin entry: provides the read-only identity snapshot and the bounded Persona/Diary/Expression ports to the
 * host (`ctx.myFishCore`). The Superagent runtime reads it to bind Brain/Dialogue prompt sections and revisions
 * before their sessions are published (R2 §8.1); R4 adds the durable aggregates, R5 the bounded owner admin view.
 */
export const name = 'dsh-my-fish'

export interface MyFishCoreOptions {
  revision?: string
  /** Durable Domain/KV store; an isolated profile mounts the host `storageDomain` adapter, tests pass their own. */
  storage?: DomainStore
  /** Declared persistence mode; inferred from `storage` when omitted (`injected`), else `memory`. */
  storageMode?: StorageMode
  timeZone?: string
  now?: () => string
}

/** Host surface the plugin entry needs (structural: the real DSH Context satisfies it). */
export interface MyFishHost {
  provide(name: string, value: unknown): unknown
  effect?(setup: () => () => void): unknown
  /**
   * Cordis exposes a service to a plugin only when that plugin declared the dependency (`inject`) or reads it through
   * the reflection accessor `ctx.get`. The core plugin must not force every non-durable host (unit tests, structural
   * fixtures) to inject `storageDomain`, so it reads the facility through `get` when the host has it and only falls
   * back to the plain property on structural hosts.
   */
  get?(name: string): unknown
  /**
   * Cordis injects a dependency only after its provider is available. The real profile mounts the durable
   * `storageDomain` form from an async backend callback, so a plugin applied later can still observe `get` as
   * undefined; waiting through `inject` keeps the profile on the durable path instead of silently using memory.
   */
  inject?(names: string[], mount: (child: MyFishHost) => void): unknown
  storageDomain?: StorageDomainFacility
  logger?: { error?(format: string, ...args: unknown[]): void }
}

export interface MyFishCoreWithStores extends MyFishCore {
  readonly stores: SnapshotStores & { readonly profile: ProfileStore }
}

/**
 * Mounts the core. A real profile has `ctx.storageDomain`: the aggregates open on that durable facility and the
 * service appears only after the open succeeded — while it is absent every consumer fails closed. Without the facility
 * (unit/isolated fixtures) the explicit memory store is used and `storage.mode` says so.
 */
export function apply(ctx: MyFishHost, input?: MyFishCoreOptions): void {
  if (input?.storage !== undefined) {
    ctx.provide('myFishCore', createMyFishCore(input))
    return
  }
  const mount = (facility: StorageDomainFacility): void => {
    void openMyFishDomain(facility).then((opened) => {
      ctx.effect?.(() => () => { void opened.close() })
      ctx.provide('myFishCore', createMyFishCore({ ...input, storage: opened.store, storageMode: 'domain' }))
    }).catch((error: unknown) => {
      // A failed durable open must not fall back to memory silently: management and snapshots stay unavailable.
      ctx.logger?.error?.('dsh-my-fish: durable domain open failed; my-fish stays unavailable (fail closed): %s', String(error))
    })
  }
  const facility = typeof ctx.get === 'function'
    ? ctx.get('storageDomain') as StorageDomainFacility | undefined
    : ctx.storageDomain
  if (facility !== undefined) {
    mount(facility)
    return
  }
  if (typeof ctx.inject === 'function') {
    // The real profile's storage-domain form is provided from an async backend callback, which may land after this
    // synchronous apply; wait for the service instead of taking the memory fallback that is meant for fixtures.
    ctx.inject(['storageDomain'], (child) => {
      const late = typeof child.get === 'function'
        ? child.get('storageDomain') as StorageDomainFacility | undefined
        : child.storageDomain
      if (late !== undefined) mount(late)
    })
    return
  }
  ctx.provide('myFishCore', createMyFishCore({ ...input, storageMode: 'memory' }))
}

function summarize(samples: readonly import('./ports.js').ExpressionSample[]): MyFishStatusView['samples'] {
  return Object.freeze({
    pending: samples.filter((sample) => sample.review === 'pending').length,
    approved: samples.filter((sample) => sample.review === 'approved').length,
    revoked: samples.filter((sample) => sample.review === 'revoked').length,
  })
}

function createAdmin(
  revision: string,
  stores: SnapshotStores,
  storageMode: StorageMode,
  timeZone: string,
  now: () => string,
  profileStore: ProfileStore,
): MyFishAdminSurface {
  const window = (offset: number | undefined, limit: number | undefined, max: number) => ({
    offset: Math.max(0, offset ?? 0),
    limit: Math.min(max, Math.max(1, limit ?? 50)),
  })
  return {
    async status(): Promise<MyFishStatusView> {
      await Promise.all([stores.diary.revision(), stores.expression.revision()])
      const persona = await stores.persona.activeRulesRecord()
      const samples = stores.expression.list()
      const entries = stores.diary.record()
      return Object.freeze({
        revision,
        identityRevision: revision,
        storageMode,
        timeZone,
        personaRevision: persona.rules.length > 0 ? persona.revision : revision,
        personaRuleCount: persona.rules.length,
        diaryRevision: await stores.diary.revision(),
        diaryEntries: entries.filter((entry) => !entry.removed).length,
        diaryRemoved: entries.filter((entry) => entry.removed).length,
        diaryQuota: Object.freeze({ ...stores.diary.quotaState() }),
        samples: summarize(samples),
        mood: 'disabled',
        generatedAt: now(),
      })
    },
    async persona(): Promise<PersonaAdminView> {
      const active = await stores.persona.activeRulesRecord()
      return Object.freeze({ revision: active.revision, rules: Object.freeze([...active.rules]) })
    },
    async profile(): Promise<OnboardingProfileRecord> {
      return profileStore.read()
    },
    async personaHistory(limit?: number): Promise<readonly PersonaHistoryEntry[]> {
      return stores.persona.history(limit)
    },
    async diaryView(query: { audience: ContractAudience; limit?: number; offset?: number }) {
      await stores.diary.revision()
      const { offset, limit } = window(query.offset, query.limit, 100)
      const entries: DiaryAdminEntry[] = stores.diary.record()
        .filter((entry) => entry.audience === query.audience)
        .sort((a, b) => a.event_start < b.event_start ? 1 : a.event_start > b.event_start ? -1 : a.entry_id < b.entry_id ? 1 : -1)
        .slice(offset, offset + limit)
        .map((entry) => Object.freeze({
          entry_id: entry.entry_id,
          layer: entry.layer,
          event_start: entry.event_start,
          event_end: entry.event_end,
          text: entry.text,
          audience: entry.audience,
          uncertainty: entry.uncertainty,
          source_ref_ids: Object.freeze(entry.source_refs.map((ref) => ref.id)),
          parent_entry_ids: Object.freeze([...entry.parent_entry_ids]),
          created_at: entry.created_at,
          day_key: entry.day_key,
          distilled_to: entry.distilled_to,
          removed: entry.removed,
        }))
      return Object.freeze({
        revision: await stores.diary.revision(),
        entries: Object.freeze(entries),
        quota: Object.freeze({ ...stores.diary.quotaState() }),
        limits: Object.freeze({
          daily: DIARY_DAILY_LIMIT,
          entry_code_points: DIARY_ENTRY_MAX_CODE_POINTS,
          injection_tokens: DIARY_INJECTION_TOKEN_BUDGET,
        }),
      })
    },
    async samplesView(query?: { limit?: number; offset?: number }): Promise<SamplesAdminView> {
      await stores.expression.revision()
      const { offset, limit } = window(query?.offset, query?.limit, 100)
      const all = stores.expression.list()
      return Object.freeze({
        summary: summarize(all),
        items: Object.freeze(all.slice(offset, offset + limit).map((sample) => Object.freeze({
          sample_id: sample.sample_id,
          text: sample.text,
          quote_sha256: sample.quote_sha256,
          review: sample.review,
          review_revision: sample.review_revision,
          audience: sample.audience,
          tags: Object.freeze([...sample.tags]),
          source_ref_id: sample.source_ref.id,
          source_generation: sample.source_ref.generation,
          created_at: sample.created_at,
        }))),
      })
    },
    async forgetProgress(): Promise<ForgetProgressView> {
      return Object.freeze(derivedDeletionState(stores))
    },
  }
}

export function createMyFishCore(options?: MyFishCoreOptions): MyFishCoreWithStores {
  const storage = options?.storage ?? createMemoryDomainStore()
  const storageMode: StorageMode = options?.storageMode ?? (options?.storage === undefined ? 'memory' : 'injected')
  const timeZone = options?.timeZone ?? 'Asia/Shanghai'
  const now = options?.now ?? (() => new Date().toISOString())
  const persona = new PersonaStore(storage, { timeZone, now })
  const diary = new DiaryStore(storage, { timeZone, now })
  const expression = new ExpressionStore(storage, { now })
  const profile = new ProfileStore(storage, { now })
  const stores: SnapshotStores & { readonly profile: ProfileStore } = { persona, diary, expression, profile }
  const revision = options?.revision ?? IDENTITY_REVISION
  const management: MyFishManagementSurface = {
    parse(text: string) {
      return parseManagementCommand(text)
    },
    async execute(command, auth) {
      return executeManagementCommand(expression, command, auth)
    },
  }
  const profileWrite: MyFishProfileWriteSurface = {
    save(input, expectedRevision, auth, options) {
      return profile.save(input, expectedRevision, auth, options)
    },
    setStatus(status, expectedRevision, auth, options) {
      return profile.setStatus(status, expectedRevision, auth, options)
    },
    updateOvSync(sync, expectedRevision) {
      return profile.updateOvSync(sync, expectedRevision)
    },
  }
  const observeOwnerInteraction: MyFishCore['observeInteraction'] = async (input) => {
    let persona: { code: string; revision: string | null } | undefined
    if (input.persona_learning !== undefined) {
      try {
        persona = await stores.persona.learnFromInteraction({
          text: input.text,
          source_ref: {
            id: input.inbound_id,
            revision: input.source_revision,
            generation: input.source_generation,
            audience: input.audience,
            purpose: 'persona-behavior-observation',
          },
          source_event_id: input.source_event_id ?? '',
          at: input.persona_learning.received_at ?? input.at,
          policy: {
            enabled: input.persona_learning.enabled,
            ownerId: input.persona_learning.owner_id,
            policyEpoch: input.persona_learning.policy_epoch,
            ...(input.persona_learning.is_current === undefined ? {} : { isCurrent: input.persona_learning.is_current }),
            ...(input.persona_learning.is_source_current === undefined ? {} : { isSourceCurrent: input.persona_learning.is_source_current }),
          },
        })
      } catch {
        // Persona learning is best-effort and cannot suppress the existing diary/sample path or the already-sent reply.
        persona = { code: 'PERSONA_STORE_FAILED', revision: null }
      }
    }
    const diary = await ingestInteraction(stores, input)
    return {
      ...diary,
      ...(persona === undefined ? {} : { persona_code: persona.code, persona_revision: persona.revision }),
    }
  }
  const core: MyFishCoreWithStores = {
    revision,
    storage: Object.freeze({ mode: storageMode }),
    snapshot(input: SnapshotInput) {
      return buildSnapshot(core, input, stores)
    },
    management,
    profileWrite,
    admin: createAdmin(revision, stores, storageMode, timeZone, now, profile),
    observeInteraction: observeOwnerInteraction,
    stores,
  }
  return Object.freeze(core)
}
