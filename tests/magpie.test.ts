import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ImageApi, ImageModel } from "@earendil-works/pi-ai"
import { availableModels, describeModel } from "../src/models.ts"
import { magpieChannel } from "../src/channels/magpie.ts"
import type { Channel, ChannelDeps, GenerateInput } from "../src/channels/types.ts"
import { defaultConfig } from "../src/config.ts"
import { runGeneration } from "../src/runner.ts"
import { jsonBody, jsonResponse, makeDeps, PNG_BYTES, pngBase64, stubFetch } from "./helpers.ts"

function imageModel(id: string, input: ImageModel<ImageApi>["input"]): ImageModel<ImageApi> {
  return {
    id,
    input,
    type: "image",
    api: "magpie-images",
    provider: "magpie-images",
    name: id,
    baseUrl: "https://magpie.example.test/v1",
    output: ["image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

const codex = imageModel("codex/gpt-image-2", ["text"])
const grok = imageModel("xai/grok-imagine-image", ["text", "image"])
const grok2 = imageModel("xai/grok-imagine-image-2.0", ["text"])
const generic = imageModel("other/gpt-image-2", ["text", "image"])
const textOnly = imageModel("other/text", ["text"])
const reference = { path: "reference.png", mimeType: "image/png" as const, bytes: PNG_BYTES }
const input: GenerateInput = { prompt: "A cat", n: 1, model: codex.id, references: [] }

function registry(models: ImageModel<ImageApi>[]) {
  const calls: Array<{ model: string; input: unknown }> = []
  const modelRegistry: NonNullable<ChannelDeps["modelRegistry"]> = {
    async getAvailableOfType(type, provider) {
      expect(String(type)).toBe("image")
      expect(provider).toBe("magpie-images")
      return models as never
    },
    async getProviderAuth(provider) {
      expect(provider).toBe("magpie-images")
      return { auth: { apiKey: "gateway-token" } }
    },
    async generateImages(model, context, options) {
      expect(options?.apiKey).toBeUndefined()
      expect(options?.signal?.aborted).toBe(false)
      calls.push({ model: model.id, input: context.input })
      return {
        api: model.api,
        provider: model.provider,
        model: model.id,
        output: [{ type: "image", mimeType: "image/png", data: pngBase64() }],
        stopReason: "stop",
        timestamp: 0,
      }
    },
  }
  const http = stubFetch(() => jsonResponse({ data: [{ b64_json: pngBase64() }] }))
  return { deps: makeDeps({ modelRegistry, fetch: http.fetch }), calls, requests: http.calls }
}

const directChannel: Channel = {
  ...magpieChannel,
  id: "codex",
  async isConfigured() { return true },
  async generate() { throw new Error("Unexpected direct generation") },
}
const channels = [directChannel, magpieChannel]

test("routes the full Magpie ID even when a direct channel is preferred", async () => {
  const { deps, calls, requests } = registry([grok, codex])
  const cwd = await mkdtemp(join(tmpdir(), "pi-media-gen-magpie-"))
  try {
    const result = await runGeneration({
      request: { prompt: input.prompt, model: `magpie/${grok.id}` },
      cwd, config: { ...defaultConfig(), defaultProvider: "codex" }, channels, deps,
    })
    expect(result.provider).toBe("magpie")
    expect(result.model).toBe(`magpie/${grok.id}`)
    expect(await readFile(result.images[0]!.path)).toEqual(Buffer.from(PNG_BYTES))
    expect(calls).toHaveLength(0)
    expect(requests[0]?.url).toBe("https://magpie.example.test/v1/magpie/native/xai/v1/images/generations")
    expect(jsonBody(requests[0]?.init)).toEqual({
      prompt: input.prompt, model: "grok-imagine-image", n: 1, response_format: "b64_json",
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test("advertises model-specific input capabilities and rejects an unavailable Magpie route", async () => {
  const { deps } = registry([codex, grok])
  const models = await availableModels(channels, deps, defaultConfig())
  expect(models.map((model) => model.id)).toEqual([
    "magpie/codex/gpt-image-2", "magpie/xai/grok-imagine-image", "codex/gpt-image-2",
  ])
  expect(describeModel(models[0]!)).toContain("n=1-4")
  expect(describeModel(models[0]!)).toContain("resolution=auto|1k|2k|4k")
  expect(describeModel(models[1]!)).toContain("resolution=1k|1.5k|2k")
  expect(describeModel(models[1]!)).not.toContain("quality")
  expect(describeModel(models[1]!)).toContain("references")
  await expect(runGeneration({
    request: { prompt: "test", model: "magpie/codex/gpt-image-2" },
    cwd: "/unused", config: defaultConfig(), channels, deps: registry([]).deps,
  })).rejects.toThrow("unavailable")
})

test("rejects incompatible Magpie requests before generation and suggests full IDs", async () => {
  const { deps, calls, requests } = registry([codex, grok])
  const cwd = await mkdtemp(join(tmpdir(), "pi-media-gen-magpie-"))
  try {
    await writeFile(join(cwd, "ref.png"), PNG_BYTES)
    const options = { cwd, config: defaultConfig(), channels, deps }
    const request = { prompt: "test", model: "magpie/codex/gpt-image-2" }
    await expect(runGeneration({ ...options, request: { ...request, references: ["ref.png"], resolution: "1.5k" } }))
      .rejects.toThrow("magpie/xai/grok-imagine-image")
    await expect(runGeneration({ ...options, request: { ...request, size: "1024x1024", resolution: "4K" } }))
      .rejects.toThrow("exact pixel size alone")
    await expect(runGeneration({ ...options, request: { ...request, references: [], reference_images: ["ref.png"] } }))
      .rejects.toThrow("Supply reference images once")
    expect(requests).toHaveLength(0)
    expect(calls).toHaveLength(0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test("checks the explicitly requested Magpie model for reference support", async () => {
  const { deps, calls } = registry([textOnly, generic])
  const request = { ...input, model: generic.id, references: [reference] }
  const output = await magpieChannel.generate(request, deps)
  expect(output.model).toBe(generic.id)
  expect(calls[0]?.input).toEqual([
    { type: "text", text: input.prompt },
    { type: "image", mimeType: "image/png", data: pngBase64() },
  ])
  await expect(magpieChannel.generate({ ...request, model: textOnly.id }, deps)).rejects.toThrow(generic.id)
  await expect(magpieChannel.generate({ ...request, size: "1024x1024" }, deps)).rejects.toThrow("size")
  await expect(magpieChannel.generate({ ...input, model: "auto" }, deps)).rejects.toThrow("Available models")
  expect(calls).toHaveLength(1)
})

test("Magpie Codex edit uses registry auth, exact pixels and reports the observed output", async () => {
  const { deps, calls } = registry([codex])
  const cwd = await mkdtemp(join(tmpdir(), "pi-media-gen-codex-edit-"))
  const png = new Uint8Array([...PNG_BYTES, 0, 0, 4, 0, 0, 0, 4, 0])
  const http = stubFetch(() => jsonResponse({ data: [{ b64_json: pngBase64(png) }], usage: { total_tokens: 14 } }))
  deps.fetch = http.fetch
  try {
    await writeFile(join(cwd, "ref.png"), PNG_BYTES)
    const result = await runGeneration({
      cwd, config: defaultConfig(), channels, deps,
      request: {
        model: `magpie/${codex.id}`, prompt: "edit", reference_images: ["ref.png"],
        n: 4, size: "16:9", resolution: "4K", quality: "high", background: "transparent",
      },
    })
    expect(calls).toHaveLength(0)
    expect(http.calls).toHaveLength(1)
    const { url, init } = http.calls[0]!
    expect(url).toBe("https://magpie.example.test/v1/images/edits")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer gateway-token")
    expect(init?.redirect).toBe("error")
    expect(jsonBody(init)).toEqual({
      model: codex.id, prompt: "edit", n: 4, size: "3840x2160", quality: "high", background: "transparent",
      images: [`data:image/png;base64,${pngBase64()}`], response_format: "b64_json",
    })
    expect(result.images[0]?.size).toBe("1024x1024")
    expect(result.warnings.join(" ")).toContain("3840x2160 was returned at 1024x1024")
    expect(result.warnings.join(" ")).toContain("only 1")
    expect(result.usage).toEqual({ total: 14 })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test("Magpie Codex resolves tiers within GPT Image 2 limits and keeps explicit sizes", async () => {
  const { deps, requests } = registry([codex])
  for (const [options, expected] of [
    [{ size: "4K" }, "2880x2880"],
    [{ resolution: "4k", aspectRatio: "9:16" }, "2160x3840"],
    [{ resolution: "2k", aspectRatio: "2:1" }, "2048x1024"],
    [{ aspectRatio: "1:1" }, "1024x1024"],
    [{ size: "1536x1024" }, "1536x1024"],
    [{ resolution: "auto" }, "auto"],
  ] as const) {
    await magpieChannel.generate({ ...input, ...options }, deps)
    const call = requests.at(-1)!
    expect(call.url).toBe("https://magpie.example.test/v1/images/generations")
    expect(jsonBody(call.init).size).toBe(expected)
    expect(jsonBody(call.init)).not.toHaveProperty("resolution")
  }
})

test("both Magpie xAI models forward native parameters and distinguish single and multi-image edits", async () => {
  const { deps, requests, calls } = registry([grok, grok2])
  const image = { url: `data:image/png;base64,${pngBase64()}` }
  for (const model of [grok, grok2]) {
    const request = { ...input, model: model.id, resolution: "1.5k" as const }
    const common = { model: model.id.slice(4), prompt: input.prompt, resolution: "1.5k", n: 1, response_format: "b64_json" }
    await magpieChannel.generate({ ...request, n: 10, size: "21:9" }, deps)
    expect(jsonBody(requests.at(-1)?.init)).toEqual({ ...common, n: 10, aspect_ratio: "21:9" })
    await magpieChannel.generate({ ...request, references: [reference] }, deps)
    expect(requests.at(-1)?.url).toEndWith("/v1/magpie/native/xai/v1/images/edits")
    expect(jsonBody(requests.at(-1)?.init)).toEqual({ ...common, image })
    await magpieChannel.generate({ ...request, aspectRatio: "3:4", references: [reference, reference] }, deps)
    expect(jsonBody(requests.at(-1)?.init)).toEqual({ ...common, aspect_ratio: "3:4", images: [image, image] })
  }
  expect(calls).toHaveLength(0)
})

test("Magpie xAI 2.0 forwards quality and user while keeping encoding options local", async () => {
  const { deps, requests } = registry([grok, grok2])
  for (const references of [[], [reference]]) {
    await magpieChannel.generate({ ...input, references, model: grok2.id, quality: "medium", safetyIdentifier: "anon",
      outputFormat: "jpeg", outputCompression: 70 }, deps)
    const body = jsonBody(requests.at(-1)?.init)
    expect(body).toMatchObject({ model: "grok-imagine-image-2.0", quality: "medium", user: "anon" })
    expect(body).not.toHaveProperty("output_format")
    expect(body).not.toHaveProperty("output_compression")
  }
  await expect(magpieChannel.generate({ ...input, model: grok.id, quality: "low" }, deps)).rejects.toThrow(/quality/)
  expect(requests).toHaveLength(2)
})

test("unsupported options and ambiguous sizes make no HTTP or adapter calls", async () => {
  const { deps, requests, calls } = registry([codex, grok2])
  for (const options of [
    { n: 5 }, { n: 0 }, { aspectRatio: "4:1" }, { size: "4k", resolution: "1k" },
    { size: "16:9", aspectRatio: "1:1" }, { moderation: "low" }, { quality: "max" },
    { model: grok2.id, references: [reference], aspectRatio: "16:9" },
    { model: grok2.id, quality: "high" }, { model: grok2.id, background: "opaque" },
    { model: grok2.id, resolution: "4k" }, { model: grok2.id, size: "1024x1024" },
  ] satisfies Partial<GenerateInput>[]) {
    await expect(magpieChannel.generate({ ...input, ...options }, deps)).rejects.toThrow()
  }
  expect(requests).toHaveLength(0)
  expect(calls).toHaveLength(0)
})

test("missing credentials and upstream failures never fall back to another API", async () => {
  const { deps, calls } = registry([codex, grok])
  const http = stubFetch(() => jsonResponse({ error: { message: "secret" } }, 401))
  deps.fetch = http.fetch
  deps.modelRegistry!.getProviderAuth = async () => undefined
  await expect(magpieChannel.generate(input, deps)).rejects.toThrow("Enable image models")
  expect(http.calls).toHaveLength(0)
  deps.modelRegistry!.getProviderAuth = async () => ({ auth: {
    baseUrl: "https://gateway.example.test/magpie/v1/", headers: { Authorization: "Bearer resolved" },
  } })
  await expect(magpieChannel.generate({ ...input, model: grok.id }, deps)).rejects.toThrow("magpie credentials")
  expect(http.calls[0]?.url).toBe("https://gateway.example.test/magpie/v1/magpie/native/xai/v1/images/generations")
  expect(http.calls).toHaveLength(1)
  expect(calls).toHaveLength(0)
})
