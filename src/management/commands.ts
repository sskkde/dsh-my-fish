import type { ContractAudience, InspectPreviewResult, ManagementAuthContext, ManagementReceipt, MyFishManagementCommand } from '../ports.js'
import type { ExpressionStore } from '../expression/sample.js'

/**
 * Owner management commands (R4 详案 §8.4): a versioned parser and executor for the trusted owner-private control
 * channel. Control messages never create Tickets, never count as learning evidence, never become canonical captures
 * and never trigger a Brain decision — the SA trusted intake (§8.4/R4D-03) is the only caller.
 */
export const MANAGEMENT_SYNTAX_REVISION = 'mgmt-v1'

export type ParseResult = {
  ok: true
  command: MyFishManagementCommand
} | {
  ok: false
  code: 'NOT_A_COMMAND' | 'UNKNOWN_VERB' | 'MISSING_ARGUMENT' | 'BAD_SHA256' | 'BAD_TIMESTAMP' | 'TRAILING_INPUT'
}

const SHA256_RE = /^[0-9a-f]{64}$/u
/** Strict approved syntax: `myfish <verb> <args…>`; an orphan "确认" is never a command. */
const PREFIX = 'myfish '

export function parseManagementCommand(text: string): ParseResult {
  const trimmed = text.trim()
  if (!trimmed.startsWith(PREFIX)) return { ok: false, code: 'NOT_A_COMMAND' }
  const parts = trimmed.slice(PREFIX.length).trim().split(/\s+/u)
  const [verb, ...args] = parts
  switch (verb) {
    case 'inspect-sample': {
      if (args.length === 0) return { ok: true, command: { verb: 'inspect-sample-pending' } }
      if (args.length !== 1) return { ok: false, code: 'TRAILING_INPUT' }
      return { ok: true, command: { verb: 'inspect-sample', sample_id: args[0]! } }
    }
    case 'approve-sample': {
      if (args.length < 4) return { ok: false, code: 'MISSING_ARGUMENT' }
      if (args.length > 4) return { ok: false, code: 'TRAILING_INPUT' }
      const [sample_id, quote_sha256, review_revision, expires_at] = args as [string, string, string, string]
      if (!SHA256_RE.test(quote_sha256)) return { ok: false, code: 'BAD_SHA256' }
      if (Number.isNaN(new Date(expires_at).getTime())) return { ok: false, code: 'BAD_TIMESTAMP' }
      return { ok: true, command: { verb: 'approve-sample', sample_id, quote_sha256, review_revision, expires_at } }
    }
    case 'revoke-sample': {
      if (args.length < 3) return { ok: false, code: 'MISSING_ARGUMENT' }
      if (args.length > 3) return { ok: false, code: 'TRAILING_INPUT' }
      const [sample_id, expected_revision, expires_at] = args as [string, string, string]
      if (Number.isNaN(new Date(expires_at).getTime())) return { ok: false, code: 'BAD_TIMESTAMP' }
      return { ok: true, command: { verb: 'revoke-sample', sample_id, expected_revision, expires_at } }
    }
    default:
      return { ok: false, code: 'UNKNOWN_VERB' }
  }
}

export type InspectPreview = InspectPreviewResult

/**
 * Executes one parsed management command inside the core. `auth` arrives ONLY from the SA trusted intake layer
 * (verified owner private message); the core never derives authority from message content. Approve/revoke CAS-update
 * the review state and return structured receipts; inspect returns a bounded preview without mutating anything.
 */
export async function executeManagementCommand(
  expression: ExpressionStore,
  command: MyFishManagementCommand,
  auth: ManagementAuthContext,
): Promise<InspectPreview | ManagementReceipt | { ok: false; code: string }> {
  // The trusted intake must present a genuine owner private context; anything else is refused before any state change.
  if (auth.actor !== 'owner' || auth.audience !== 'owner_private') return { ok: false, code: 'AUTH_NOT_OWNER_PRIVATE' }
  if (typeof auth.sourceEventRef !== 'string' || auth.sourceEventRef.length === 0) return { ok: false, code: 'AUTH_EVENT_REF_MISSING' }
  if (auth.policyEpoch < 0 || !Number.isSafeInteger(auth.policyEpoch)) return { ok: false, code: 'AUTH_EPOCH_INVALID' }
  switch (command.verb) {
    case 'inspect-sample-pending': {
      const pending = expression.inspectPending()
      return previewOf('inspect-sample-pending', pending.sample)
    }
    case 'inspect-sample': {
      const found = expression.inspect(command.sample_id)
      return previewOf('inspect-sample', found.sample)
    }
    case 'approve-sample':
      return expression.approve(command.sample_id, {
        quoteSha256: command.quote_sha256,
        reviewRevision: command.review_revision,
        audience: 'owner_private',
        expiresAt: command.expires_at,
      }, auth)
    case 'revoke-sample':
      return expression.revoke(command.sample_id, {
        expectedRevision: command.expected_revision,
        expiresAt: command.expires_at,
      }, auth)
  }
}

function previewOf(verb: InspectPreview['verb'], sample: ReturnType<ExpressionStore['inspect']>['sample']): InspectPreview {
  if (sample === null) {
    return { verb, sample_id: null, quote_sha256: null, source_ref: null, review_revision: null, audience: null, text: null }
  }
  return {
    verb,
    sample_id: sample.sample_id,
    quote_sha256: sample.quote_sha256,
    source_ref: `${sample.source_ref.id}@${sample.source_ref.generation}`,
    review_revision: sample.review_revision,
    audience: sample.audience,
    text: sample.text,
  }
}

/** True when a message is management control traffic — such messages must NOT be captured or learned from. */
export function isManagementCommand(text: string): boolean {
  return parseManagementCommand(text).ok
}
