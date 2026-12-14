import type { ImageApi, ImageModel, ImagesContext } from "@earendil-works/pi-ai"
import { toDataUrl } from "../util/image.ts"
import { assertCapabilities } from "./capabilities.ts"
import { magpieCapabilities } from "./magpie-params.ts"
import { generateOpenAiImages } from "./openai.ts"
import { sendAndParse } from "./request.ts"
import { ImageGenError, mapUpstreamFailure, summarizeUpstreamBody } from "../util/errors.ts"
import { MAX_UPSTREAM_RESPONSE_BYTES, readErrorBody, readLimitedBytes, withTimeout } from "../util/limits.ts"
import { parseImageResponse, parseUsage } from "./response.ts"
import type { Channel, ChannelDeps, GenerateInput, GenerateOutput } from "./types.ts"

const MAGPIE_PROVIDER = "magpie-images"
const LOGIN_HINT = "Enable image models in Magpie (Settings → Images) and reload Pi."

export async function getMagpieModels(deps: ChannelDeps, signal?: AbortSignal) {
  return await deps.modelRegistry?.getAvailableOfType("image", MAGPIE_PROVIDER, { signal }) ?? []
}

/** 图片和视频共用 Pi 注册的网关，认证与地址始终来自同一 provider。 */
export async function magpieGateway(deps: ChannelDeps, signal: AbortSignal, modelBaseUrl?: string) {
  const resolved = await deps.modelRegistry?.getProviderAuth(MAGPIE_PROVIDER).catch(() => undefined)
  signal.throwIfAborted()
  const auth = resolved?.auth
  if (!auth) return undefined
  const headers = new Headers()
  for (const [key, value] of Object.entries(auth.headers ?? {})) {
    if (value !== null) headers.set(key, value)
  }
  if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`)
  if (!headers.has("Authorization")) return undefined
  const base = auth.baseUrl ?? modelBaseUrl ?? (await getMagpieModels(deps, signal))[0]?.baseUrl
  signal.throwIfAborted()
  return base ? { base: base.replace(/\/+$/, ""), headers } : undefined
}

async function generateViaGateway(
  api: "codex" | "xai" | "openai",
  model: ImageModel<ImageApi>,
  input: GenerateInput,
  deps: ChannelDeps,
  signal: AbortSignal,
): Promise<GenerateOutput> {
  const gateway = await magpieGateway(deps, signal, model.baseUrl)
  if (!gateway) throw new ImageGenError(LOGIN_HINT)
  const { base, headers } = gateway
  headers.set("Content-Type", "application/json")
  const route = api === "xai" ? "/magpie/native/xai/v1" : ""
  const refs = input.references.map((ref) => toDataUrl(ref.mimeType, ref.bytes))
  const endpoint = refs.length ? "edits" : "generations"
  const payload = api === "openai" ? {
    model: model.id,
    size: input.size,
    quality: input.quality,
    complexity: input.complexity,
    background: input.background,
    output_format: input.outputCompression === undefined ? input.outputFormat : "png",
    images: refs.length ? refs.map((image_url) => ({ image_url })) : undefined,
    mask: input.mask ? { image_url: toDataUrl(input.mask.mimeType, input.mask.bytes) } : undefined,
    markup: input.markup ? { image_url: toDataUrl(input.markup.mimeType, input.markup.bytes) } : undefined,
  } : api === "codex" ? {
    model: model.id,
    size: input.size,
    background: input.background,
    quality: input.quality,
    images: refs.length ? refs : undefined,
  } : {
    model: model.id.slice("xai/".length),
    aspect_ratio: input.aspectRatio,
    quality: input.quality,
    user: input.safetyIdentifier,
    resolution: input.resolution,
    image: refs.length === 1 ? { url: refs[0] } : undefined,
    images: refs.length > 1 ? refs.map((url) => ({ url })) : undefined,
  }
  const { body, upstreamMs } = await sendAndParse({
    deps, signal, provider: "magpie",
    url: `${base}${route}/images/${endpoint}`,
    init: {
      method: "POST", headers,
      body: JSON.stringify({ ...payload, prompt: input.prompt, n: input.n, response_format: "b64_json" }),
    },
    maxBytes: MAX_UPSTREAM_RESPONSE_BYTES * input.n,
  })
  signal.throwIfAborted()
  return {
    model: model.id, upstreamMs, usage: parseUsage(body),
    images: parseImageResponse(body, { rejectModeration: api === "xai" }).map((image) => image.bytes),
  }
}

export const magpieChannel: Channel = {
  id: "magpie",
  displayName: "Magpie Images",
  loginHint: LOGIN_HINT,
  capabilities: {
    maxImages: 1,
    maxReferenceImages: 5,
    maxReferenceBytes: 40 * 1024 * 1024,
    qualities: [],
    supportsModeration: false,
    supportsSize: false,
    supportsBackground: false,
    aspectRatios: [],
    resolutions: [],
    supportsWebpReferences: false,
  },

  async isConfigured(deps) {
    return (await getMagpieModels(deps)).length > 0
  },

  async generate(input, deps, signal) {
    const registry = deps.modelRegistry
    if (registry === undefined) throw new ImageGenError(LOGIN_HINT)

    const timeout = withTimeout(deps.timeoutMs, signal)
    let native: string | undefined
    try {
      const models = await getMagpieModels(deps, timeout.signal)
      timeout.signal.throwIfAborted()
      const model = models.find((candidate) => candidate.id === input.model)
      if (model === undefined) {
        if (models.length === 0) throw new ImageGenError(LOGIN_HINT)
        throw new ImageGenError(`Magpie model ${input.model} is unavailable. Available models: ${models.map((candidate) => `magpie/${candidate.id}`).join(", ")}.`)
      }
      const capabilities = magpieCapabilities(model, magpieChannel.capabilities, deps.magpieOpenAiNative, deps.nativeRoutes?.xai?.native)
      const selected = { id: `magpie/${model.id}`, capabilities }
      const prepared = assertCapabilities(selected, input, models.map((candidate) => ({
        id: `magpie/${candidate.id}`, capabilities: magpieCapabilities(candidate, magpieChannel.capabilities, deps.magpieOpenAiNative, deps.nativeRoutes?.xai?.native),
      })))
      if (capabilities.magpieApi === "openai" && deps.magpieOpenAiNative) {
        const gateway = await magpieGateway(deps, timeout.signal, model.baseUrl)
        if (!gateway) throw new ImageGenError(LOGIN_HINT)
        const headers = Object.fromEntries(gateway.headers)
        delete headers["content-type"]
        native = "OpenAI"
        const result = await generateOpenAiImages(
          { ...prepared, model: model.id.slice("openai/".length), moderation: prepared.moderation ?? "auto" },
          deps, timeout.signal, `${gateway.base}/magpie/native/openai/v1`, headers, "magpie",
        )
        return { ...result, model: model.id }
      }
      if (capabilities.magpieApi) {
        if (capabilities.magpieApi === "xai") native = "xAI"
        return await generateViaGateway(capabilities.magpieApi, model, prepared, deps, timeout.signal)
      }

      const context: ImagesContext = {
        input: [
          { type: "text", text: input.prompt },
          ...input.references.map((reference) => ({
            type: "image" as const,
            mimeType: reference.mimeType,
            data: Buffer.from(reference.bytes).toString("base64"),
          })),
        ],
      }
      const startedAt = deps.now()
      // Pi's provider adapter returns an error result even when its fetch throws.
      let upstreamError: ImageGenError | undefined
      const fetchWithLimit = (async (url, init) => {
        try {
          const response = await deps.fetch(url, { ...init, redirect: "error", signal: timeout.signal })
          if (!response.ok) {
            throw mapUpstreamFailure({
              status: response.status,
              ...summarizeUpstreamBody(await readErrorBody(response)),
              upstreamMs: deps.now() - startedAt,
            }, "magpie")
          }
          const bytes = await readLimitedBytes(response, MAX_UPSTREAM_RESPONSE_BYTES)
          return new Response(Buffer.from(bytes), { status: response.status, headers: response.headers })
        } catch (error) {
          if (error instanceof ImageGenError) upstreamError = error
          throw error
        }
      }) as typeof fetch
      const result = await registry.generateImages(model, context, { signal: timeout.signal, fetch: fetchWithLimit })
      const upstreamMs = deps.now() - startedAt
      timeout.signal.throwIfAborted()
      if (upstreamError !== undefined) throw upstreamError
      if (result.stopReason !== "stop") {
        throw new ImageGenError("Magpie image generation failed. Check the model and account in Magpie.", { upstreamMs })
      }
      const images = parseImageResponse({
        data: result.output.flatMap((block) => block.type === "image" ? [{ b64_json: block.data }] : []),
      }).map((image) => image.bytes)
      const usage = result.usage
      return {
        images,
        model: model.id,
        upstreamMs,
        ...(usage !== undefined ? { usage: { input: usage.input, output: usage.output, total: usage.totalTokens } } : {}),
      }
    } catch (error) {
      if (signal?.aborted === true) throw new ImageGenError("The request was cancelled.")
      if (native) {
        const detail = timeout.timedOut() ? "The request timed out." : error instanceof ImageGenError ? error.message : "Request failed."
        throw new ImageGenError(`Magpie ${native} native request failed. ${detail} No retry was sent. Run /media-gen to check the route.`,
          error instanceof ImageGenError ? error : {})
      }
      if (timeout.timedOut()) throw new ImageGenError("The request timed out.")
      throw error
    } finally {
      timeout.dispose()
    }
  },
}
