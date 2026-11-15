import type { MyFishCore, SnapshotInput } from './ports.js'
import { buildSnapshot } from './snapshot.js'
import { IDENTITY_REVISION } from './prompts.js'

export type {
  Audience,
  DiaryEntry,
  MyFishCore,
  PersonaSnapshot,
  PromptSection,
  Role,
  SnapshotInput,
} from './ports.js'

/**
 * DSH plugin entry: provides the read-only identity snapshot to the host (`ctx.myFishCore`). The Superagent runtime reads
 * it to bind Brain/Dialogue prompt sections and revisions before their sessions are published (R2 §8.1).
 */
export const name = 'dsh-my-fish'

export function apply(ctx: { provide(name: string, value: unknown): unknown }): void {
  ctx.provide('myFishCore', createMyFishCore())
}

export function createMyFishCore(options?: { revision?: string }): MyFishCore {
  const core: MyFishCore = {
    revision: options?.revision ?? IDENTITY_REVISION,
    snapshot(input: SnapshotInput) {
      return buildSnapshot(core, input)
    },
  }

  return Object.freeze(core)
}
