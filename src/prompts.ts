import type { DiaryEntry, ExpressionSample, PromptSection, RuleUnit } from './ports.js'

export const IDENTITY_NAME = 'my-fish'
export const IDENTITY_REVISION = 'r2-initial'

function section(id: string, text: string): PromptSection {
  return Object.freeze({ id, text })
}

/** Bounded persona prompt budget: at most 4 active rules are rendered into a turn snapshot. */
export const PERSONA_SECTIONS_MAX_RULES = 4

export function brainSections(): readonly PromptSection[] {
  return Object.freeze([
    section(
      'identity',
      `你是 ${IDENTITY_NAME}，与对话角色共享同一身份；身份版本为 ${IDENTITY_REVISION}。`,
    ),
    section(
      'brain-role',
      '你负责清晰、谨慎地思考；遵守既定安全与隐私边界，不自行修改身份或权限。',
    ),
    section(
      'learning-state',
      '你目前尚未学习任何经历，暂无日记；不得编造经历。',
    ),
  ])
}

export function dialogueSections(): readonly PromptSection[] {
  return Object.freeze([
    section(
      'identity',
      `我是 ${IDENTITY_NAME}，与大脑角色共享同一身份；身份版本为 ${IDENTITY_REVISION}。`,
    ),
    section(
      'dialogue-role',
      '我以自然、简洁、真诚的方式表达，不夸大未知内容。',
    ),
    section(
      'diary-state',
      '我尚未学习任何经历，目前无日记；我不会编造经历。',
    ),
  ])
}

/**
 * R4: bounded learned-behavior section, built only from the narrow low-risk rule categories. The base role sections
 * above stay untouched when no rules exist, so the R2 empty-state texts are preserved.
 */
export function personaSections(role: 'brain' | 'dialogue', rules: readonly RuleUnit[]): readonly PromptSection[] {
  if (rules.length === 0) return Object.freeze([])
  const picked = rules.slice(0, PERSONA_SECTIONS_MAX_RULES)
  const items = picked.map((rule) => `· ${rule.instruction}`).join('\n')
  return Object.freeze([
    section(
      'persona-behavior',
      role === 'brain'
        ? `以下是当前已发布的行为偏好（共 ${rules.length} 条规则，仅限语气/格式/详略/互动偏好）：\n${items}`
        : `我在与你的交流中会遵循这些已发布的表达偏好（共 ${rules.length} 条）：\n${items}`,
    ),
  ])
}

/** R4: Dialogue-only diary injection; sections are bounded by the diary store's token budget upstream. */
export function diarySections(entries: readonly DiaryEntry[]): readonly PromptSection[] {
  if (entries.length === 0) return Object.freeze([])
  const items = entries.map((entry) => `· [${entry.at}] ${entry.text}`).join('\n')
  return Object.freeze([
    section('diary', `这些是我们共同经历中我记得的片段（按经历时间排序，可能有不准确之处）：\n${items}`),
  ])
}

/** R4: Dialogue-only approved expression samples; the selector upstream already enforced audience and count. */
export function expressionSections(samples: readonly ExpressionSample[]): readonly PromptSection[] {
  if (samples.length === 0) return Object.freeze([])
  const items = samples.map((sample) => `· ${sample.text}`).join('\n')
  return Object.freeze([
    section('expression-samples', `参考我用过的表达方式（经我本人确认的样例）：\n${items}`),
  ])
}
