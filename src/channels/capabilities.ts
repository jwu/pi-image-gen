/** 按所选模型的实际能力校验，建议的替代模型也必须能满足整次请求。 */
import type { ImageModelDefinition } from "../models.ts"
import { ImageGenError } from "../util/errors.ts"
import { formatBytes } from "../util/image.ts"
import { codexPixelSize, normalizeMagpieSize } from "./magpie-params.ts"
import { validateSize } from "./openai.ts"
import type { GenerateInput } from "./types.ts"

type ModelCapabilities = Pick<ImageModelDefinition, "id" | "capabilities">

function prepareInput(model: ModelCapabilities, raw: GenerateInput): string | GenerateInput {
  try {
    const input = model.capabilities.magpieApi ? normalizeMagpieSize(raw) : raw
    const reason = unsupportedOption(model, input)
    if (reason) return reason
    if (input.size !== undefined) validateSize(input.size)
    if (model.capabilities.magpieApi === "codex") {
      return { ...input, size: codexPixelSize(input), aspectRatio: undefined, resolution: undefined }
    }
    return input
  } catch (error) {
    if (error instanceof ImageGenError) return error.message
    throw error
  }
}

function unsupportedOption(model: ModelCapabilities, input: GenerateInput): string | undefined {
  const { id, capabilities: caps } = model
  if (!Number.isInteger(input.n) || input.n < 1) return "n must be a positive integer."
  if (input.n > caps.maxImages) {
    return `${id} generates at most ${caps.maxImages} image(s) per request (asked for n=${input.n}).`
  }
  if (input.references.length > caps.maxReferenceImages) {
    if (caps.maxReferenceImages === 0) return `${id} accepts text only.`
    return `${id} accepts at most ${caps.maxReferenceImages} reference image(s) (got ${input.references.length}).`
  }
  const referenceBytes = input.references.reduce((total, ref) => total + ref.bytes.byteLength, 0)
  if (referenceBytes > caps.maxReferenceBytes) {
    return `${id} reference images must total at most ${formatBytes(caps.maxReferenceBytes)} (currently ${formatBytes(referenceBytes)}).`
  }
  if (!caps.supportsWebpReferences && input.references.some((ref) => ref.mimeType === "image/webp")) {
    return `${id} does not accept WebP reference images. Convert them to PNG or JPEG first.`
  }
  if (input.quality !== undefined && !caps.qualities.includes(input.quality)) {
    return `${id} does not support quality=${input.quality}.`
  }
  const parameters = {
    size: caps.supportsSize,
    moderation: caps.supportsModeration,
    background: caps.supportsBackground,
    aspectRatio: caps.aspectRatios.length > 0,
    resolution: caps.resolutions.length > 0,
  }
  for (const key of Object.keys(parameters) as (keyof typeof parameters)[]) {
    if (input[key] !== undefined && !parameters[key]) return `${id} does not support the ${key} parameter.`
  }
  if (input.resolution !== undefined && !caps.resolutions.includes(input.resolution)) {
    return `${id} does not support resolution=${input.resolution}. Choose ${caps.resolutions.join("|")}.`
  }
  if (input.aspectRatio !== undefined) {
    if (caps.aspectRatios === "custom") {
      if (input.aspectRatio !== "auto" && !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(input.aspectRatio)) {
        return `${id} expects an aspectRatio like 16:9.`
      }
    } else if (!caps.aspectRatios.includes(input.aspectRatio)) {
      return `${id} does not support aspectRatio=${input.aspectRatio}. Choose ${caps.aspectRatios.join("|")}.`
    }
    if (caps.magpieApi === "xai" && input.references.length === 1) {
      return `${id} uses the reference image's aspect ratio for single-image edits. Omit aspectRatio.`
    }
    if (caps.magpieApi === "codex" && input.resolution === "auto" && input.aspectRatio !== "auto") {
      return `${id} needs a numeric resolution for a fixed ratio. Omit resolution for 1k.`
    }
  }
  return undefined
}

export function assertCapabilities(
  model: ModelCapabilities,
  input: GenerateInput,
  all: readonly ModelCapabilities[],
): GenerateInput {
  const result = prepareInput(model, input)
  if (typeof result === "string") {
    const alternatives = all.filter((candidate) => typeof prepareInput(candidate, input) !== "string")
    const hint = alternatives.length === 0
      ? "No available model supports this request."
      : `Supported by: ${alternatives.map((candidate) => candidate.id).join(", ")}.`
    throw new ImageGenError(`${result} ${hint}`)
  }
  return result
}
