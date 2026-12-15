/**
 * `image_gen` 工具：schema、执行与结果组装。
 *
 * 按会话中可用的模型更新描述与参数，执行时再检查一次。
 */
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { keyText } from "@earendil-works/pi-coding-agent"
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai"
import { Text } from "@earendil-works/pi-tui"
import { Type, type Static } from "typebox"
import { PROVIDER_IDS, type Channel, type ChannelDeps } from "./channels/types.ts"
import { shortName } from "./preferences.ts"
import { describeModel, selectionSummary, type ImageModelDefinition } from "./models.ts"
import { runGeneration, type GenerationResult } from "./runner.ts"
import { loadConfig, type ImageGenConfig } from "./config.ts"
import { detectImageMime } from "./util/image.ts"
import { ImageGenError } from "./util/errors.ts"
import type { ImageGenAuthStore } from "./auth/store.ts"

const QUALITIES = ["auto", "low", "medium", "high", "xhigh", "max"] as const
const BACKGROUNDS = ["auto", "transparent", "opaque"] as const
const RESOLUTIONS = ["auto", "1k", "1.5k", "2k", "4k", "1K", "1.5K", "2K", "4K"] as const
const MODERATIONS = ["auto", "low"] as const

/**
 * 与 `@earendil-works/pi-ai` 的 StringEnum 等价，但返回本地 typebox 的 schema。
 * pi-ai 的版本返回 pi-schema 的 Schema，和这里 `Type.Optional()` 混用会让 Static
 * 推导丢成 unknown；用 Type.Unsafe 保留字面量类型，同时仍生成 Google 兼容的
 * `{ type: "string", enum: [...] }`。
 */
function stringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string },
) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options })
}

type Preferences = Pick<ImageGenConfig, "defaultModels" | "defaultProviders">

function description(models: readonly ImageModelDefinition[], warnings: readonly string[], config: Preferences): string {
  const list = models.length > 0
    ? models.map((model) => `- ${describeModel(model)}`).join("\n")
    : "No models discovered yet. Run /media-gen to check available models and sign-in options."
  return `Generate or edit images. ${config.defaultModels?.image_gen ? "Omit model unless the user chooses one." : "Choose a model."} Use short names for channel preferences. Only override with a full ID when the user specifies a channel. Never bypass a declined paid fallback.
${selectionSummary(models, config).join("\n")}
Models are listed in preference order. Only pass the generation options listed for that model.
${list}${warnings.map(w => `\nWarning: ${w}`).join("")}

All models accept outputPath and returnImage. Images are saved under ./generated/ by default.
An unavailable model or unsupported option fails without switching models or channels.`
}

function parametersFor(models: readonly ImageModelDefinition[], config: Preferences = {}) {
  const ids = models.map(model => model.id)
  const model = Type.String({
    pattern: `^(?:(${PROVIDER_IDS.join("|")})/(?:[^/\\s]+/)*)?[^/\\s]+$`,
    ...(ids.length ? { enum: [...new Set([...ids, ...ids.map(shortName)])] } : {}),
    description: "Short model name or exact channel/model ID, e.g. magpie/codex/gpt-image-2.",
  })
  return Type.Object(
    {
      prompt: Type.String({
        minLength: 1,
        maxLength: 12_000,
        description: "What to draw. Be specific about subject, style, composition, and lighting.",
      }),
      model: config.defaultModels?.image_gen ? Type.Optional(model) : model,
      n: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 10,
          description: "Number of images within the selected model’s limit.",
        }),
      ),
      size: Type.Optional(
        Type.String({
          description:
            '"auto" or "WxH" for models listing size. Sides <= 3840, multiples of 16, ratio 1:3-3:1. Magpie also accepts a listed aspectRatio or resolution as size.',
        }),
      ),
      quality: Type.Optional(
        stringEnum(QUALITIES, {
          description: "Choose a quality listed for the selected model.",
        }),
      ),
      background: Type.Optional(
        stringEnum(BACKGROUNDS, {
          description: "Transparent backgrounds require PNG or WebP output.",
        }),
      ),
      moderation: Type.Optional(
        stringEnum(MODERATIONS, {
          description:
            'OpenAI Images moderation, low or auto. Defaults to auto via Magpie and low for direct OpenAI.',
        }),
      ),
      aspectRatio: Type.Optional(
        Type.String({ description: 'Choose a listed aspect ratio, e.g. "16:9".' }),
      ),
      resolution: Type.Optional(stringEnum(RESOLUTIONS, { description: "Choose a listed tier. Both K and k are accepted." })),
      references: Type.Optional(
        Type.Array(Type.String(), {
          maxItems: 16,
          description:
            "Reference image paths for models with image input. Relative paths resolve from the working directory.",
        }),
      ),
      reference_images: Type.Optional(Type.Array(Type.String(), {
        maxItems: 16, description: "Magpie alias for references. Use one field only.",
      })),
      markup: Type.Optional(Type.String({ minLength: 1, description: "Transparent PNG with edit annotations matching the first reference. Cannot combine with mask." })),
      mask: Type.Optional(Type.String({ minLength: 1, description: "Edit mask PNG under 4 MiB, same size as first reference. Transparent pixels mark the edit area." })),
      outputFormat: Type.Optional(stringEnum(["png", "jpeg", "webp"] as const, { description: "Requested output encoding. outputPath alone does not select the format." })),
      outputCompression: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: "Requires outputFormat=jpeg or webp." })),
      complexity: Type.Optional(stringEnum(["low", "medium", "high"] as const, { description: "Image planning effort on supported models." })),
      safetyIdentifier: Type.Optional(Type.String({ minLength: 1, description: "Optional pseudonymous user identifier. Omit personal information." })),
      stream: Type.Optional(Type.Boolean({ description: "Stream generation or edits. Only final images are saved." })),
      partialImages: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Preview count for stream=true. Set 1–3 to request previews." })),
      outputPath: Type.Optional(
        Type.String({
          description:
            "Where to write the image: a directory, or a file path ending in .png/.jpg/.webp. Defaults to <cwd>/generated/.",
        }),
      ),
      returnImage: Type.Optional(
        Type.Boolean({
          description: "Return the image inline so you can see it. Defaults to true.",
        }),
      ),
    },
    { additionalProperties: false },
  )
}

const Parameters = parametersFor([])

const UsageSchema = Type.Object({
  input: Type.Optional(Type.Integer()),
  output: Type.Optional(Type.Integer()),
  total: Type.Optional(Type.Integer()),
})

const DetailsSchema = Type.Object({
  paths: Type.Array(Type.String()),
  sizes: Type.Array(Type.Union([Type.String(), Type.Null()])),
  provider: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  imageCount: Type.Integer(),
  upstreamMs: Type.Optional(Type.Integer()),
  warnings: Type.Array(Type.String()),
  usage: Type.Optional(UsageSchema),
})

export interface ImageGenDetails {
  paths: string[]
  sizes?: (string | null)[]
  provider?: string
  model?: string
  imageCount: number
  upstreamMs?: number
  warnings: string[]
  usage?: { input?: number; output?: number; total?: number }
  error?: string
  code?: string
  requestId?: string
}

export interface ImageGenToolOptions {
  waitForDiscovery?: () => Promise<void>
  channels: readonly Channel[]
  store: ImageGenAuthStore
  createDeps: (ctx: ExtensionContext, config: ImageGenConfig) => ChannelDeps
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

type ImageGenParams = Static<typeof Parameters>

/** 折叠时提示词预览的最大字符数。 */
const COLLAPSED_PROMPT_CHARS = 80
/** 折叠时结果卡片里展示的最大路径条数。 */
const COLLAPSED_RESULT_PATHS = 3
/** 展开/收起工具输出的键位（默认 ctrl+o；鼠标点击走同一状态）。 */
const EXPAND_KEY = "app.tools.expand" as const

function expandHint(theme: Theme): string {
  return theme.fg("dim", ` (${keyText(EXPAND_KEY)} to expand)`)
}

function truncateInline(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`
}

function firstPromptLine(prompt: string): string {
  const breakIndex = prompt.search(/\r?\n/)
  const line = breakIndex === -1 ? prompt : prompt.slice(0, breakIndex)
  return line.trim()
}

/** 折叠态只保留 `image_gen "提示词首行" (ctrl+o to expand)` 一行。 */
function formatCallCollapsed(args: ImageGenParams, theme: Theme): string {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
  const preview = truncateInline(firstPromptLine(prompt), COLLAPSED_PROMPT_CHARS)
  const renderedPrompt = preview.length > 0 ? ` ${theme.fg("accent", `"${preview}"`)}` : ""
  return `${theme.fg("toolTitle", theme.bold("image_gen"))}${renderedPrompt}${expandHint(theme)}`
}

/** 展开态显示完整提示词（保留换行）与非默认参数。 */
function formatCallExpanded(args: ImageGenParams, theme: Theme): string {
  const prompt = typeof args.prompt === "string" ? args.prompt.replace(/\r/g, "").trim() : ""
  const lines = [theme.fg("toolTitle", theme.bold("image_gen"))]
  if (prompt.length > 0) {
    for (const line of prompt.split("\n")) lines.push(theme.fg("toolOutput", line))
  }
  const params = expandedParamLines(args)
  if (params.length > 0) {
    lines.push("")
    for (const param of params) lines.push(theme.fg("muted", `  ${param}`))
  }
  return lines.join("\n")
}

function expandedParamLines(args: ImageGenParams): string[] {
  const lines: string[] = []
  const push = (label: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return
    if (Array.isArray(value)) {
      if (value.length === 0) return
      lines.push(`${label}: ${value.join(", ")}`)
      return
    }
    lines.push(`${label}: ${String(value)}`)
  }
  push("model", args.model)
  push("n", args.n)
  push("size", args.size)
  push("quality", args.quality)
  push("background", args.background)
  push("moderation", args.moderation)
  push("aspectRatio", args.aspectRatio)
  push("resolution", args.resolution)
  push("references", args.references ?? args.reference_images)
  push("mask", args.mask)
  push("markup", args.markup)
  push("outputFormat", args.outputFormat)
  push("outputCompression", args.outputCompression)
  push("stream", args.stream)
  push("partialImages", args.partialImages)
  push("complexity", args.complexity)
  push("outputPath", args.outputPath)
  return lines
}

function formatResultSummary(details: ImageGenDetails, theme: Theme): string {
  const parts = [`${details.imageCount} image${details.imageCount === 1 ? "" : "s"}`]
  if (details.model) parts.push(`with ${details.model}`)
  if (details.upstreamMs !== undefined) parts.push(`in ${formatSeconds(details.upstreamMs)}`)
  return theme.fg("success", parts.join(" "))
}

function formatResultError(details: ImageGenDetails, fallback: string, theme: Theme): string {
  const message = details.error ?? fallback
  const diagnostics: string[] = []
  if (details.code !== undefined) diagnostics.push(`code=${details.code}`)
  if (details.requestId !== undefined) diagnostics.push(`requestId=${details.requestId}`)
  const suffix = diagnostics.length > 0 ? theme.fg("dim", ` [${diagnostics.join(" ")}]`) : ""
  return `${theme.fg("error", message.length > 0 ? message : "image generation failed")}${suffix}`
}

function formatImageGenResult(
  details: ImageGenDetails | undefined,
  output: string,
  expanded: boolean,
  isError: boolean,
  theme: Theme,
): string {
  if (details === undefined) {
    return theme.fg("error", output.length > 0 ? output : "image_gen: missing details")
  }
  if (isError || details.error !== undefined) {
    return formatResultError(details, output, theme)
  }

  const lines = [formatResultSummary(details, theme)]
  const paths = details.paths.map((path, i) => details.sizes?.[i] ? `${path} (${details.sizes[i]})` : path)
  if (expanded) {
    for (const path of paths) lines.push(theme.fg("toolOutput", path))
    for (const warning of details.warnings) lines.push(theme.fg("warning", `Warning: ${warning}`))
    const total = details.usage?.total
    if (total !== undefined) lines.push(theme.fg("dim", `Upstream usage: ${total} tokens`))
    return lines.join("\n")
  }

  for (const path of paths.slice(0, COLLAPSED_RESULT_PATHS)) {
    lines.push(theme.fg("toolOutput", path))
  }
  const hiddenPaths = details.paths.length - COLLAPSED_RESULT_PATHS
  if (hiddenPaths > 0) {
    const noun = hiddenPaths === 1 ? "path" : "paths"
    lines.push(theme.fg("muted", `... (${hiddenPaths} more ${noun}, ${keyText(EXPAND_KEY)} to expand)`))
  }
  if (details.warnings.length > 0) {
    const count = details.warnings.length
    const noun = count === 1 ? "warning" : "warnings"
    lines.push(theme.fg("warning", `${count} ${noun} (${keyText(EXPAND_KEY)} to expand)`))
  }
  return lines.join("\n")
}

function successText(result: GenerationResult, inlineCount: number): string {
  const lines: string[] = []
  lines.push(
    `Generated ${result.images.length} image(s) with ${result.model} in ${formatSeconds(result.upstreamMs)}:`,
  )
  for (const image of result.images) lines.push(`- ${image.path}${image.size ? ` (${image.size})` : ""}`)
  if (result.images.length > inlineCount) {
    lines.push(
      `(Only the first ${inlineCount} image(s) are inlined; the rest are at the paths listed above - use the read tool to view them.)`,
    )
  }
  if (result.usage?.total !== undefined) lines.push(`Upstream usage: ${result.usage.total} tokens.`)
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`)
  return lines.join("\n")
}

function errorText(error: ImageGenError): string {
  const diagnostics: string[] = []
  if (error.code !== undefined) diagnostics.push(`code=${error.code}`)
  if (error.requestId !== undefined) diagnostics.push(`requestId=${error.requestId}`)
  if (error.upstreamMs !== undefined) diagnostics.push(`upstreamMs=${error.upstreamMs}`)
  return diagnostics.length > 0 ? `${error.message} [${diagnostics.join(" ")}]` : error.message
}

/** `structuredContent` 是 JsonValue：不能带 `undefined`，所以逐字段挑有值的。 */
function structuredFrom(result: GenerationResult): JsonObject {
  const usage = result.usage
  let compactUsage: JsonObject | undefined
  if (usage !== undefined) {
    compactUsage = {}
    if (usage.input !== undefined) compactUsage.input = usage.input
    if (usage.output !== undefined) compactUsage.output = usage.output
    if (usage.total !== undefined) compactUsage.total = usage.total
    if (Object.keys(compactUsage).length === 0) compactUsage = undefined
  }

  const structured: Record<string, JsonValue> = {
    paths: result.images.map((image) => image.path),
    sizes: result.images.map((image) => image.size ?? null),
    provider: result.provider,
    model: result.model,
    imageCount: result.images.length,
    upstreamMs: result.upstreamMs,
    warnings: result.warnings,
  }
  if (compactUsage !== undefined) structured.usage = compactUsage
  return structured
}

export function registerImageGenTool(
  pi: ExtensionAPI,
  options: ImageGenToolOptions,
  models: readonly ImageModelDefinition[] = [],
  warnings: readonly string[] = [],
  config: Preferences = {},
): void {
  pi.registerTool({
    name: "image_gen",
    label: "Generate Image",
    description: description(models, warnings, config),
    promptSnippet:
      "Generate or edit images using the configured model and channel preferences.",
    parameters: parametersFor(models, config),
    outputSchema: DetailsSchema,
    // 通道内有并发闸门，同批调用串行执行。
    executionMode: "sequential",
    annotations: { openWorldHint: true, readOnlyHint: false, idempotentHint: false },

    // 折叠显示提示词首行，展开显示完整提示词与非默认参数；
    // ctrl+o（app.tools.expand）与鼠标点击共用同一个 expanded 状态。
    renderCall(args, theme, context) {
      const text = context.expanded
        ? formatCallExpanded(args, theme)
        : formatCallCollapsed(args, theme)
      return new Text(text, 0, 0)
    },

    renderResult(result, options, theme, context) {
      if (options.isPartial) {
        const progress = result.content.find((item) => item.type === "text")
        return new Text(theme.fg("warning", progress?.text ?? "Generating image(s)..."), 0, 0)
      }
      const textBlock = result.content.find((block) => block.type === "text")
      const output = textBlock?.type === "text" ? textBlock.text : ""
      const details = result.details as ImageGenDetails | undefined
      const text = formatImageGenResult(details, output, options.expanded, context.isError, theme)
      return new Text(text, 0, 0)
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if ("provider" in params) {
        return failure(new ImageGenError("Use model: provider/model and remove the separate provider field."))
      }
      const prompt = params.prompt.trim()
      if (prompt.length === 0) {
        return failure(new ImageGenError("prompt must not be empty."))
      }

      let config: ImageGenConfig
      try {
        config = await loadConfig()
      } catch (error) {
        return failure(toImageGenError(error))
      }

      try {
        await options.waitForDiscovery?.()
        const deps = options.createDeps(ctx, config)
        const result = await runGeneration({
          request: {
            prompt,
            model: params.model,
            ...(params.n !== undefined ? { n: params.n } : {}),
            ...(params.size !== undefined ? { size: params.size } : {}),
            ...(params.quality !== undefined ? { quality: params.quality } : {}),
            ...(params.background !== undefined ? { background: params.background } : {}),
            ...(params.moderation !== undefined ? { moderation: params.moderation } : {}),
            ...(params.aspectRatio !== undefined ? { aspectRatio: params.aspectRatio } : {}),
            ...(params.resolution !== undefined ? { resolution: params.resolution } : {}),
            ...(params.references !== undefined ? { references: params.references } : {}),
            ...(params.reference_images !== undefined ? { reference_images: params.reference_images } : {}),
            ...(params.markup !== undefined ? { markup: params.markup } : {}),
            ...(params.mask !== undefined ? { mask: params.mask } : {}),
            ...(params.outputFormat !== undefined ? { outputFormat: params.outputFormat } : {}),
            ...(params.outputCompression !== undefined ? { outputCompression: params.outputCompression } : {}),
            ...(params.stream !== undefined ? { stream: params.stream } : {}),
            ...(params.partialImages !== undefined ? { partialImages: params.partialImages } : {}),
            ...(params.complexity !== undefined ? { complexity: params.complexity } : {}),
            ...(params.safetyIdentifier !== undefined ? { safetyIdentifier: params.safetyIdentifier } : {}),
            ...(params.outputPath !== undefined ? { outputPath: params.outputPath } : {}),
          },
          cwd: ctx.cwd,
          confirmPaidFallback: async warning => ctx.hasUI && ctx.ui.confirm("Use a paid API?", warning, { signal }),
          notifyFallback: warning => { if (ctx.hasUI) ctx.ui.notify(warning, "warning") },
          onPartialImage: ({ index, image }) => {
            const mimeType = detectImageMime(image)
            if (!onUpdate || !mimeType) return
            onUpdate({
              content: [
                { type: "text", text: `Generating image(s)… preview ${index}` },
                ...(params.returnImage === false || config.inlineImages === 0 ? [] : [
                  { type: "image" as const, data: Buffer.from(image).toString("base64"), mimeType },
                ]),
              ],
              details: { paths: [], warnings: [], imageCount: 0 },
            })
          },
          config,
          channels: options.channels,
          deps,
          ...(signal !== undefined ? { signal } : {}),
        })

        const inlineCount = params.returnImage === false ? 0 : config.inlineImages
        const content: Array<
          { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: successText(result, inlineCount) }]
        for (const image of result.images.slice(0, inlineCount)) {
          content.push({
            type: "image",
            data: Buffer.from(image.bytes).toString("base64"),
            mimeType: image.mimeType,
          })
        }

        const details: ImageGenDetails = {
          paths: result.images.map((image) => image.path),
          sizes: result.images.map((image) => image.size ?? null),
          provider: result.provider,
          model: result.model,
          imageCount: result.images.length,
          upstreamMs: result.upstreamMs,
          warnings: result.warnings,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
        }

        return {
          content,
          details,
          structuredContent: structuredFrom(result),
        }
      } catch (error) {
        return failure(toImageGenError(error))
      }
    },
  })
}

function toImageGenError(error: unknown): ImageGenError {
  if (error instanceof ImageGenError) return error
  return new ImageGenError("Image generation failed. Try again shortly.")
}

function failure(error: ImageGenError) {
  const details: ImageGenDetails = {
    paths: [],
    imageCount: 0,
    warnings: [],
    error: error.message,
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error.upstreamMs !== undefined ? { upstreamMs: error.upstreamMs } : {}),
  }
  return {
    content: [{ type: "text" as const, text: errorText(error) }],
    details,
    isError: true,
  }
}

export { Parameters as ImageGenParameters, DetailsSchema as ImageGenDetailsSchema }
