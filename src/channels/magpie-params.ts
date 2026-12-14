import { ImageGenError } from "../util/errors.ts"
import { codexChannel } from "./codex.ts"
import { grokChannel } from "./grok.ts"
import { openAiImageCapabilities, validateSize } from "./openai.ts"
import type { ChannelCapabilities, GenerateInput, Resolution } from "./types.ts"

// 仅为核实过的完整 ID 使用网关路径，其余模型继续使用 Pi 适配器。
const codex: ChannelCapabilities = {
  ...codexChannel.capabilities,
  magpieApi: "codex",
  maxImages: 4,
  aspectRatios: "custom",
  resolutions: ["auto", "1k", "2k", "4k"],
}
const xai: ChannelCapabilities = {
  ...grokChannel.capabilities,
  magpieApi: "xai",
  supportsWebpReferences: true,
}

export function magpieCapabilities(
  model: { id: string; input: readonly string[] },
  fallback: ChannelCapabilities,
  openAiNative = false,
  xaiNative = true,
): ChannelCapabilities {
  if (/^openai\/gpt-image-2(?:-2026-04-21|\.5-(?:sunburst|flare)(?:-2026-09-08)?|\.6-(?:sunburst|flare))?$/.test(model.id)) {
    return {
      ...openAiImageCapabilities(model.id.slice("openai/".length)),
      magpieApi: "openai",
      ...(openAiNative ? {} : {
        maxImages: 4,
        supportsStreaming: false,
        supportsModeration: false,
        supportsOutputCompression: true,
        localEncoding: true,
        supportsSafetyIdentifier: false,
      }),
      aspectRatios: "custom",
      resolutions: ["auto", "1k", "2k", "4k"],
    }
  }
  if (!xaiNative && (model.id === "xai/grok-imagine-image" || model.id === "xai/grok-imagine-image-2.0")) {
    return model.input.includes("image") ? fallback : { ...fallback, maxReferenceImages: 0 }
  }
  switch (model.id) {
    case "codex/gpt-image-2": return codex
    case "xai/grok-imagine-image": return { ...xai, qualities: [] }
    case "xai/grok-imagine-image-2.0": return xai
    default: return model.input.includes("image") ? fallback : { ...fallback, maxReferenceImages: 0 }
  }
}

/** 兼容 Magpie 的 size 简写，冲突时报错。 */
export function normalizeMagpieSize(input: GenerateInput): GenerateInput {
  const size = input.size
  if (!size || size === "auto") return input
  if (size.includes(":")) {
    if (input.aspectRatio !== undefined) throw new ImageGenError("Specify the ratio once, in size or aspectRatio.")
    return { ...input, size: undefined, aspectRatio: size }
  }
  if (/^(1|1\.5|2|4)k$/i.test(size)) {
    if (input.resolution !== undefined) throw new ImageGenError("Specify the tier once, in size or resolution.")
    return { ...input, size: undefined, resolution: size.toLowerCase() as Resolution }
  }
  if (input.aspectRatio !== undefined || input.resolution !== undefined) {
    throw new ImageGenError("Use an exact pixel size alone, or specify an aspect ratio and resolution.")
  }
  return input
}

/** 对齐 Magpie 0.1.6192 的 tierPixels。直接发送像素可避免网关去掉档位重试。 */
export function codexPixelSize({ size, resolution, aspectRatio }: GenerateInput): string | undefined {
  const ratio = aspectRatio && aspectRatio !== "auto" ? aspectRatio : undefined
  if (!ratio && (!resolution || resolution === "auto")) return size ?? aspectRatio ?? resolution
  const [a, b] = (ratio ?? "1:1").split(":").map(Number) as [number, number]
  if (!Number.isFinite(a / b) || a / b < 1 / 3 || a / b > 3) {
    throw new ImageGenError("aspectRatio must be between 1:3 and 3:1.")
  }
  const edge = resolution === "4k" ? 3840 : resolution === "2k" ? 2048 : 1024
  const width = a >= b ? edge : edge * a / b
  const height = b >= a ? edge : edge * b / a
  const area = width * height
  const scale = Math.sqrt(Math.min(8_294_400, Math.max(655_360, area)) / area)
  const round = scale < 1 ? Math.floor : scale > 1 ? Math.ceil : Math.round
  const px = (v: number) => round(v * scale / 16) * 16
  return validateSize(`${px(width)}x${px(height)}`)
}
