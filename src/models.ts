import { chooseModel, providerRank, providerRule, shortName, type ModelChoice } from "./preferences.ts"
import type { ImageGenConfig } from "./config.ts"
import { magpieCapabilities } from "./channels/magpie-params.ts"
import { openAiImageCapabilities } from "./channels/openai.ts"
import { getMagpieModels } from "./channels/magpie.ts"
import { PROVIDER_IDS, type Channel, type ChannelCapabilities, type ChannelDeps } from "./channels/types.ts"
import { ImageGenError } from "./util/errors.ts"

export interface ImageModelDefinition {
  /** 对外的完整 ID。modelId 保留上游 ID 里的所有斜杠。 */
  id: string
  modelId: string
  channel: Channel
  capabilities: ChannelCapabilities
}

const DIRECT_MODELS = {
  codex: ["gpt-image-2"],
  grok: ["grok-imagine-image-2.0", "grok-imagine-image"],
  openai: ["gpt-image-2"],
}

export function recommendationOrder(config: ImageGenConfig) {
  const global = config.defaultProviders?.["*"] ?? []
  return [...new Set([
    ...global.flatMap(path => PROVIDER_IDS.filter(id => path.split("/")[0] === id)),
    ...(config.defaultProvider ? [config.defaultProvider] : []),
    ...(config.providerOrder ?? []),
    ...PROVIDER_IDS,
  ])]
}

/** 按推荐顺序列出已配置的模型。通道缺少凭据时不影响其它通道。 */
export async function availableModels(
  channels: readonly Channel[],
  deps: ChannelDeps,
  config: ImageGenConfig,
  signal?: AbortSignal,
  registeredImages?: Awaited<ReturnType<typeof getMagpieModels>>,
): Promise<ImageModelDefinition[]> {
  const order = recommendationOrder(config)
  const sorted = [...channels].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  const groups = await Promise.all(sorted.map(async (channel): Promise<ImageModelDefinition[]> => {
    const define = (modelId: string, capabilities = channel.capabilities) => ({
      id: `${channel.id}/${modelId}`, modelId, channel, capabilities,
    })
    if (channel.id === "magpie") {
      const models = registeredImages ?? await getMagpieModels(deps, signal).catch(() => [])
      return models.map((model) => define(model.id, magpieCapabilities(model, channel.capabilities, deps.magpieOpenAiNative, deps.nativeRoutes?.xai?.native)))
    }
    if (!await channel.isConfigured(deps).catch(() => false)) return []
    const ids = new Set(DIRECT_MODELS[channel.id])
    const custom = config.models?.[channel.id]?.trim()
    if (custom && custom !== "auto") ids.add(custom)
    return [...ids].map((id) => {
      if (channel.id === "openai") return define(id, openAiImageCapabilities(id, channel.capabilities))
      if (channel.id === "grok" && id !== "grok-imagine-image-2.0") return define(id, { ...channel.capabilities, qualities: [] })
      return define(id)
    })
  }))
  const models = groups.flat()
  // Reorder only the positions occupied by each short name, preserving unrelated models.
  const slots = new Map<string, number[]>()
  models.forEach(({ id }, i) => {
    const name = shortName(id)
    if (!slots.has(name)) slots.set(name, [])
    slots.get(name)!.push(i)
  })
  for (const [name, indices] of slots) {
    const rule = providerRule(name, config)
    if (!rule || indices.length < 2) continue
    const ranked = indices.map(i => models[i]!).sort((a, b) => providerRank(a.id, rule) - providerRank(b.id, rule))
    indices.forEach((index, i) => { models[index] = ranked[i]! })
  }
  return models
}

type Preferences = Pick<ImageGenConfig, "defaultModels" | "defaultProviders">

export function selectionSummary(models: readonly ImageModelDefinition[], config: Preferences): string[] {
  const lines: string[] = []
  const ids = models.map(m => m.id)
  const show = (name: string) => {
    try {
      const choice = chooseModel(name, ids, config)
      return choice.id + (choice.needsConfirmation ? " (paid fallback requires confirmation)" : choice.warning ? " (fallback)" : "")
    } catch (error) {
      if (!(error instanceof ImageGenError)) throw error
      const first = name.includes("/") ? undefined : providerRule(name, config)?.[0]
      return `${first ? first + "/" : ""}${name} (unavailable)`
    }
  }
  const defaultName = config.defaultModels?.image_gen
  if (defaultName) lines.push(`Default image model: ${show(defaultName)}`)
  const names = ids.map(shortName)
  for (const name of new Set(names)) {
    if (names.indexOf(name) !== names.lastIndexOf(name) || providerRule(name, config)) {
      lines.push(`${name} → ${show(name)}`)
    }
  }
  return lines
}

export function resolveModel(
  id: string,
  models: readonly ImageModelDefinition[],
  channels: readonly Channel[],
  config: Preferences = {},
): ImageModelDefinition & Omit<ModelChoice, "id"> {
  const choice = id.includes("/") ? { id } : chooseModel(id, models.map(m => m.id), config)
  id = choice.id
  const model = models.find((candidate) => candidate.id === id)
  if (model) return { ...model, ...choice }
  const provider = id.split("/", 1)[0]
  const channel = channels.find((candidate) => candidate.id === provider)
  const hint = channel && !models.some((candidate) => candidate.channel.id === provider)
    ? ` ${channel.loginHint.replace(/\.$/, "")}.` : ""
  const available = models.length > 0
    ? `Available models: ${models.map((candidate) => candidate.id).join(", ")}.`
    : "No image models are configured. Run /media-gen to check setup."
  throw new ImageGenError(`Image model ${id} is unavailable.${hint} ${available}`)
}

/** 工具描述与 /media-gen 使用相同的参数清单。 */
export function describeModel({ id, capabilities: caps }: ImageModelDefinition): string {
  const options = [`n=1${caps.maxImages > 1 ? `-${caps.maxImages}` : ""}`]
  if (caps.maxReferenceImages > 0) {
    const formats = caps.supportsWebpReferences ? "PNG/JPEG/WebP" : "PNG/JPEG"
    options.push(`references (up to ${caps.maxReferenceImages} ${formats})`)
  } else {
    options.push("text only")
  }
  if (caps.supportsSize) options.push("size")
  if (caps.qualities.length) options.push(`quality=${caps.qualities.join("|")}`)
  if (caps.supportsBackground) options.push("background")
  if (caps.supportsModeration) options.push("moderation")
  if (caps.supportsMask) options.push("mask")
  if (caps.supportsMarkup) options.push("markup")
  if (caps.outputFormats?.length) options.push(`outputFormat=${caps.outputFormats.join("|")}`)
  if (caps.supportsOutputCompression) options.push("outputCompression")
  if (caps.supportsSafetyIdentifier) options.push("safetyIdentifier")
  if (caps.supportsComplexity) options.push("complexity")
  if (caps.supportsStreaming) options.push("stream, partialImages=0-3")
  if (caps.magpieApi === "openai" && caps.supportsStreaming) options.push("requires native Magpie OpenAI API access")
  if (caps.aspectRatios === "custom") options.push("aspectRatio=auto or W:H (1:3 to 3:1)")
  else if (caps.aspectRatios.length) options.push(`aspectRatio=${caps.aspectRatios.join("|")}`)
  if (caps.resolutions.length) options.push(`resolution=${caps.resolutions.join("|")}`)
  if (caps.aspectRatios === "custom") options.push("use pixels alone or ratio + tier (defaults to 1k for a ratio, 1:1 for a tier)")
  if (caps.magpieApi === "xai") options.push("requires Magpie xAI API key")
  if (caps.singleReferenceKeepsRatio) options.push("omit ratio with one reference")
  if (caps.localEncoding) options.push("local output encoding available")
  return `${id} — ${options.join(", ")}`
}
