import type { ImageGenConfig } from "./config.ts"
import { ImageGenError } from "./util/errors.ts"

type Preferences = Pick<ImageGenConfig, "defaultProviders">

export function shortName(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1)
}

/** One rule wins. Never append a broader rule to an explicitly limited list. */
export function providerRule(name: string, config: Preferences): string[] | undefined {
  const rules = config.defaultProviders
  if (!rules) return undefined
  if (Object.hasOwn(rules, name)) return rules[name]
  let best = ""
  for (const rule of Object.keys(rules)) {
    if (rule.endsWith("*") && rule.length > best.length && name.startsWith(rule.slice(0, -1))) best = rule
  }
  return best ? rules[best] : undefined
}

export interface ModelChoice {
  id: string
  warning?: string
  needsConfirmation?: boolean
}

function subscription(provider: string) {
  return provider === "codex" || provider === "magpie/codex" || provider === "grok"
}

export function providerRank(id: string, rule: readonly string[]): number {
  const provider = id.slice(0, id.lastIndexOf("/"))
  const index = rule.findIndex(path => provider === path || (!path.includes("/") && provider.startsWith(path + "/")))
  return index < 0 ? rule.length : index
}

export function chooseModel(name: string, ids: readonly string[], config: Preferences): ModelChoice {
  const exact = name.includes("/")
  const candidates = ids.filter(id => exact ? id === name : shortName(id) === name)
  const rule = exact ? undefined : providerRule(name, config)
  if (!rule && candidates[0]) return { id: candidates[0] }
  if (rule) {
    const id = candidates.sort((a, b) => providerRank(a, rule) - providerRank(b, rule))[0]
    const index = id ? providerRank(id, rule) : rule.length
    if (id && index < rule.length) {
      if (!index) return { id }
      const selected = id.slice(0, id.lastIndexOf("/"))
      const skipped = rule.slice(0, index)
      const needsConfirmation = skipped.some(subscription) && !subscription(selected)
      return {
        id, needsConfirmation,
        warning: `Unavailable for ${name}: ${skipped.join(", ")}. Selected ${id}.${needsConfirmation ? " This may incur API charges instead of using a subscription." : ""}`,
      }
    }
  }
  const target = rule ? `${rule[0]}/${name}` : name
  const choices = candidates.length ? ` Available alternatives: ${candidates.join(", ")}.` : ""
  throw new ImageGenError(`Model ${target} is unavailable.${choices} Run /media-gen to check available models and preferences.`)
}
