/**
 * Executable architecture & contract guards for dsh-my-fish.
 * Replaces prose rules in AGENTS.md / README.md with automated verification.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createMyFishCore,
  DEFAULT_BRAIN_PROMPT,
  DEFAULT_DIALOGUE_PROMPT,
  mapAudience,
} from '../src/index.js'
import {
  DIARY_DAILY_LIMIT,
  DIARY_ENTRY_MAX_CODE_POINTS,
  DIARY_INJECTION_TOKEN_BUDGET,
  DIARY_MONTH_AGE_DAYS,
  DIARY_WEEK_AGE_DAYS,
} from '../src/diary/model.js'
import { RULE_CATEGORIES } from '../src/persona/model.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')
const ALLOWED_NODE_IMPORTS = new Set(['node:crypto', 'node:fs', 'node:path'])
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?['"]([^'"]+)['"]/g
const FORBIDDEN_RUNTIME_CALL_RE = /\b(?:fetch|spawn|exec|execSync|execFile|execFileSync)\s*\(/
const SECRET_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9]{24,}|\b(?:119\.28|101\.96|47\.81)\.\d+\.\d+\b)/

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

describe('dsh-my-fish architecture & contract guards', () => {
  it('declares zero runtime dependencies (does not bundle host runtime, channels, or memory clients)', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
    const deps = pkg.dependencies as Record<string, string> | undefined
    expect(deps === undefined || Object.keys(deps).length === 0).toBe(true)
  })

  it('restricts src/ imports to relative modules and allowed Node built-ins (no host loop, network, or subprocess)', () => {
    const violations: string[] = []
    for (const file of listTsFiles(SRC)) {
      const rel = relative(ROOT, file)
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(IMPORT_RE)) {
        const spec = match[1]!
        if (spec.startsWith('.')) continue
        if (!ALLOWED_NODE_IMPORTS.has(spec)) {
          violations.push(`${rel}: forbidden import ${spec}`)
        }
      }
      if (FORBIDDEN_RUNTIME_CALL_RE.test(text)) {
        violations.push(`${rel}: forbidden network/subprocess call`)
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps role prompt personhood and Dialogue-only diary/expression isolation intact', async () => {
    expect(DEFAULT_BRAIN_PROMPT.startsWith('你是')).toBe(true)
    expect(DEFAULT_DIALOGUE_PROMPT.startsWith('我是')).toBe(true)

    const core = createMyFishCore({ now: () => '2026-12-13T12:00:00Z' })
    const brain = core.snapshot({ role: 'brain', audience: 'private', at: '2026-12-13T12:00:00Z' })
    expect(brain.sections.map((section) => section.id)).not.toContain('diary')
    expect(brain.sections.map((section) => section.id)).not.toContain('expression-samples')
    expect(brain.diary).toEqual([])
    expect(brain.expressionSamples).toEqual([])
    expect(brain.moodRevision).toBe('mood-disabled-v1')
    expect(brain.moodAsOf).toBeNull()

    const status = await core.admin.status()
    expect(status.mood).toBe('disabled')
    expect(status.timeZone).toBe('Asia/Shanghai')
  })

  it('fails closed on unknown or already-mapped contract audiences', () => {
    expect(mapAudience('group')).toEqual({ ok: true, audience: 'group' })
    expect(mapAudience('private')).toEqual({ ok: true, audience: 'owner_private' })
    expect(mapAudience('task')).toEqual({ ok: true, audience: 'task_private' })
    for (const invalid of ['owner_private', 'task_private', 'dm', '', null, undefined, 42]) {
      expect(mapAudience(invalid)).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
    }
  })

  it('locks low-risk persona categories and diary quotas in code', () => {
    expect([...RULE_CATEGORIES]).toEqual(['verbosity', 'tone', 'format', 'interaction_preference'])
    expect(DIARY_DAILY_LIMIT).toBe(3)
    expect(DIARY_ENTRY_MAX_CODE_POINTS).toBe(300)
    expect(DIARY_INJECTION_TOKEN_BUDGET).toBe(1200)
    expect(DIARY_WEEK_AGE_DAYS).toBe(7)
    expect(DIARY_MONTH_AGE_DAYS).toBe(30)
  })

  it('contains no hardcoded secrets, host IPs, or danger-full-access grants in src/', () => {
    const violations: string[] = []
    for (const file of listTsFiles(SRC)) {
      const rel = relative(ROOT, file)
      const text = readFileSync(file, 'utf8')
      if (SECRET_RE.test(text)) violations.push(`${rel}: secret/IP pattern`)
      if (text.includes('danger-full-access')) violations.push(`${rel}: danger-full-access forbidden in core`)
    }
    expect(violations).toEqual([])
  })

  it('enforces post-ablation context budget (no redundant component AGENTS.md files)', () => {
    expect(existsSync(join(ROOT, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(ROOT, '.codeartsdoer/AGENTS.md'))).toBe(false)
  })
})
