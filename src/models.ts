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
  return [...new Set([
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
): Promise<ImageModelDefinition[]> {
  const order = recommendationOrder(config)
  const sorted = [...channels].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  const groups = await Promise.all(sorted.map(async (channel): Promise<ImageModelDefinition[]> => {
    const define = (modelId: string, capabilities = channel.capabilities) => ({
      id: `${channel.id}/${modelId}`, modelId, channel, capabilities,
    })
    if (channel.id === "magpie") {
      const models = await getMagpieModels(deps, signal).catch(() => [])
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
  return groups.flat()
}

export function shortName(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1)
}

/** Full IDs always win. A saved channel is pinned even when that account goes offline. */
export function selectedId(name: string, models: readonly ImageModelDefinition[], config: Pick<ImageGenConfig, "modelChannels">): string {
  if (name.includes("/")) return name
  const channels = config.modelChannels
  if (channels && Object.hasOwn(channels, name)) return `${channels[name]}/${name}`
  return models.find(m => shortName(m.id) === name)?.id ?? name
}

export function selectionSummary(models: readonly ImageModelDefinition[], config: Pick<ImageGenConfig, "modelChannels" | "defaultModel">): string[] {
  const lines: string[] = []
  const show = (name: string) => {
    const id = selectedId(name, models, config)
    return models.some(m => m.id === id) ? id : `${id} (unavailable)`
  }
  if (config.defaultModel) lines.push(`Default image model: ${show(config.defaultModel)}`)
  const names = new Set([...models.map(m => shortName(m.id)), ...Object.keys(config.modelChannels ?? {})])
  for (const name of names) {
    if (Object.hasOwn(config.modelChannels ?? {}, name) || models.filter(m => shortName(m.id) === name).length > 1) {
      lines.push(`${name} → ${show(name)}`)
    }
  }
  return lines
}

export function resolveModel(
  id: string,
  models: readonly ImageModelDefinition[],
  channels: readonly Channel[],
  config: Pick<ImageGenConfig, "modelChannels"> = {},
): ImageModelDefinition {
  id = selectedId(id, models, config)
  const model = models.find((candidate) => candidate.id === id)
  if (model) return model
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
