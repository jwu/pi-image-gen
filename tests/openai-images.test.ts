import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { magpieChannel } from "../src/channels/magpie.ts"
import { openaiChannel } from "../src/channels/openai.ts"
import { readOpenAiImageStream } from "../src/channels/openai-stream.ts"
import type { GenerateInput } from "../src/channels/types.ts"
import { defaultConfig, parseConfig } from "../src/config.ts"
import { availableModels, describeModel } from "../src/models.ts"
import { runGeneration } from "../src/runner.ts"
import { jsonBody, jsonResponse, makeDeps, pngBase64, stubFetch } from "./helpers.ts"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const ref = { path: "cat.png", mimeType: "image/png" as const, bytes: new Uint8Array(Buffer.from(png, "base64")) }
const input: GenerateInput = { model: "openai/gpt-image-2", prompt: "cat", n: 1, references: [] }
const ids = ["gpt-image-2", "gpt-image-2-2026-04-21", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare-2026-09-08", "gpt-image-2.5-sunburst-2026-09-08", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]
function gateway(native = false) {
  const http = stubFetch(() => jsonResponse({ data: [{ b64_json: png }] }))
  const deps = makeDeps({ fetch: http.fetch, magpieOpenAiNative: native, modelRegistry: {
    async getAvailableOfType() {
      return ids.map(id => ({ id: `openai/${id}`, baseUrl: "https://gateway.test/v1", input: ["text"] })) as never
    },
    async getProviderAuth() { return { auth: { apiKey: "gateway-key" } } },
    async generateImages() { throw new Error("Unexpected Pi fallback") },
  } })
  return { deps, calls: http.calls }
}

test("all eight Magpie OpenAI IDs use the standard Images route with truthful capabilities", async () => {
  const { deps, calls } = gateway()
  const models = await availableModels([magpieChannel], deps, defaultConfig())
  expect(models).toHaveLength(8)
  for (const model of models) {
    const description = describeModel(model)
    expect(description).toContain("n=1-4")
    expect(description).toContain("mask")
    expect(description).not.toMatch(/moderation|stream|safetyIdentifier/)
    expect(description.includes("markup")).toBe(/2\.[56]/.test(model.id))
    expect(description.includes("xhigh")).toBe(model.id.includes("2.5"))
    expect(description.includes("complexity")).toBe(model.id.includes("2.6"))
    await magpieChannel.generate({ ...input, model: model.modelId, size: "16:9", resolution: "2k", n: 3,
      quality: "high", background: "opaque", outputFormat: "webp" }, deps)
    expect(calls.at(-1)?.url).toBe("https://gateway.test/v1/images/generations")
    expect(jsonBody(calls.at(-1)?.init)).toEqual({ model: model.modelId, prompt: "cat", n: 3,
      size: "2048x1152", quality: "high", background: "opaque", output_format: "webp", response_format: "b64_json" })
  }
})

test("Magpie edits send references and masks or markup to the edits endpoint", async () => {
  const { deps, calls } = gateway()
  const cwd = await mkdtemp(join(tmpdir(), "pi-image-edits-"))
  try {
    await writeFile(join(cwd, "cat.png"), ref.bytes)
    const transparent = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="
    await writeFile(join(cwd, "mask.png"), Buffer.from(transparent, "base64"))
    await expect(runGeneration({ cwd, config: defaultConfig(), channels: [magpieChannel], deps,
      request: { model: "magpie/openai/gpt-image-2", prompt: "cat", references: ["cat.png"], mask: "cat.png" } })).rejects.toThrow(/transparent/)
    expect(calls).toHaveLength(0)
    const result = await runGeneration({ cwd, config: defaultConfig(), channels: [magpieChannel], deps,
      request: { model: "magpie/openai/gpt-image-2", prompt: "cat", references: ["cat.png"], mask: "mask.png", outputFormat: "jpeg" } })
    expect(result.images[0]?.mimeType).toBe("image/jpeg")
    expect(calls[0]?.url).toBe("https://gateway.test/v1/images/edits")
    const image = { image_url: `data:image/png;base64,${png}` }
    expect(jsonBody(calls[0]?.init)).toMatchObject({ images: [image], mask: { image_url: `data:image/png;base64,${transparent}` } })
    await magpieChannel.generate({ ...input, model: "openai/gpt-image-2.6-flare", references: [ref], markup: ref, complexity: "high" }, deps)
    expect(jsonBody(calls[1]?.init)).toMatchObject({ markup: image, complexity: "high" })
  } finally { await rm(cwd, { recursive: true, force: true }) }
})

test("the standard Magpie route rejects dropped fields, invalid combinations and unavailable options before POST", async () => {
  const { deps, calls } = gateway()
  for (const fields of [{ n: 5 }, { moderation: "auto" }, { outputCompression: 10, outputFormat: "png" },
    { stream: true }, { partialImages: 1 }, { quality: "max" }, { mask: ref }, { safetyIdentifier: "id" },
    { background: "transparent", outputFormat: "jpeg" }, { complexity: "low" }, { references: [ref], markup: ref },
    { references: [ref], mask: { ...ref, bytes: new Uint8Array(16) } },
    { model: "openai/gpt-image-2.5-flare", references: [ref], mask: ref, markup: ref }]) {
    await expect(magpieChannel.generate({ ...input, ...fields } as GenerateInput, deps)).rejects.toThrow()
  }
  expect(calls).toHaveLength(0)
})

test("native forwarding is opt-in, uses gateway auth and preserves multipart fields", async () => {
  expect(parseConfig({ magpieOpenAiNative: true }, "test").magpieOpenAiNative).toBe(true)
  expect(() => parseConfig({ magpieOpenAiNative: 1 }, "test")).toThrow()
  const { deps, calls } = gateway(true)
  await magpieChannel.generate({ ...input, n: 5, references: [ref], mask: ref, outputFormat: "webp", outputCompression: 0 }, deps)
  expect(calls[0]?.url).toBe("https://gateway.test/v1/magpie/native/openai/v1/images/edits")
  expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer gateway-key")
  const form = calls[0]?.init?.body as FormData
  expect(form.get("model")).toBe("gpt-image-2")
  expect(form.get("moderation")).toBe("auto")
  expect(form.get("output_compression")).toBe("0")
  expect(form.get("mask")).toBeInstanceOf(Blob)
  expect(form.getAll("image[]")).toHaveLength(1)
  for (const fields of [{ outputCompression: 12 }, { partialImages: 2 }, { stream: true, partialImages: 4 }]) {
    await expect(magpieChannel.generate({ ...input, ...fields }, deps)).rejects.toThrow()
  }
  expect(calls).toHaveLength(1)
})

function stream(text: string) {
  return new Response(new ReadableStream({ start(controller) {
    for (let index = 0; index < text.length; index += 7) controller.enqueue(new TextEncoder().encode(text.slice(index, index + 7)))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream; charset=utf-8" } })
}

test("streaming generation and edits report previews separately from finals and preserve usage", async () => {
  for (const edit of [false, true]) {
    const type = edit ? "image_edit" : "image_generation"
    const http = stubFetch(() => stream(`: ping\r\n\r\ndata: {"type":"${type}.partial_image","b64_json":"${pngBase64()}"}\r\n\r\ndata: {"type":"${type}.completed","b64_json":"${png}","usage":{"total_tokens":10}}\n\ndata: [DONE]\n\n`))
    const previews: number[] = []
    const result = await openaiChannel.generate({ ...input, model: "gpt-image-2", references: edit ? [ref] : [],
      stream: true, partialImages: 1, safetyIdentifier: "abc", outputFormat: "jpeg", outputCompression: 75,
      onPartialImage: event => { previews.push(event.index) } }, makeDeps({ env: { OPENAI_API_KEY: "k" }, fetch: http.fetch }))
    expect(result.images).toEqual([ref.bytes])
    expect(result.usage?.total).toBe(10)
    expect(previews).toEqual([1])
    const init = http.calls[0]?.init
    expect(new Headers(init?.headers).get("accept")).toBe("text/event-stream")
    if (edit) expect((init?.body as FormData).get("partial_images")).toBe("1")
    else expect(jsonBody(init)).toMatchObject({ stream: true, partial_images: 1, safety_identifier: "abc", output_compression: 75 })
  }
})

test("SSE refuses invalid, oversized and failed streams without exposing upstream text", async () => {
  await expect(readOpenAiImageStream(stream("data: broken"), 100, undefined)).rejects.toThrow(/invalid/)
  await expect(readOpenAiImageStream(stream("data: [DONE]"), 5, undefined)).rejects.toThrow(/large/)
  await expect(readOpenAiImageStream(stream('data: {"type":"error","message":"private"}'), 100, undefined)).rejects.toThrow("The upstream image stream failed.")
})
