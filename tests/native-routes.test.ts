import { expect, test } from "bun:test"
import { discoverNativeRoutes, routeWarnings } from "../src/channels/native-routes.ts"
import { availableModels } from "../src/models.ts"
import { defaultConfig } from "../src/config.ts"
import { magpieChannel } from "../src/channels/magpie.ts"
import { jsonResponse, makeDeps, stubFetch } from "./helpers.ts"

const baseUrl = "https://gateway.test/v1"
const models = ["openai/gpt-image-2", "openai/gpt-image-2.6-flare", "xai/grok-imagine-image", "xai/grok-imagine-image-2.0", "codex/gpt-image-2"]
  .map(id => ({ id, baseUrl, input: ["text"] }))
function setup(handler: Parameters<typeof stubFetch>[0]) {
  const { fetch, calls } = stubFetch(handler)
  const deps = makeDeps({ fetch, modelRegistry: {
    async getAvailableOfType() { return models as never },
    async getProviderAuth() { return { auth: { apiKey: "gateway-token" } } },
    async generateImages() { throw new Error("unexpected adapter retry") },
  } })
  return { deps, calls }
}

test("one authenticated catalog check per native provider, with independent fallback and sanitized warnings", async () => {
  const { deps, calls } = setup(url => url.includes("/xai/") ? jsonResponse({ error: "secret" }, 403) : jsonResponse({ data: [] }))
  deps.nativeRoutes = await discoverNativeRoutes(deps, models)
  expect(calls).toHaveLength(2)
  for (const call of calls) {
    expect(call.url).toMatch(/\/magpie\/native\/(openai|xai)\/v1\/models$/)
    expect(call.init?.method).toBe("GET")
    expect(call.init?.redirect).toBe("error")
    expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer gateway-token")
  }
  expect(deps.nativeRoutes.openai?.native).toBe(true)
  expect(deps.nativeRoutes.xai?.native).toBe(false)
  expect(routeWarnings(deps.nativeRoutes)).toHaveLength(1)
  expect(deps.nativeRoutes.xai?.warning).toContain("HTTP 403")
  expect(deps.nativeRoutes.xai?.warning).not.toContain("secret")
  const catalog = await availableModels([magpieChannel], deps, defaultConfig())
  const grok = catalog.find(m => m.modelId.endsWith("2.0"))!
  expect(grok.capabilities.maxImages).toBe(1)
  expect(grok.capabilities.maxReferenceImages).toBe(0)
  expect(grok.capabilities.magpieApi).toBeUndefined()
})

test("manual OpenAI preferences, malformed replies and unrelated providers", async () => {
  const { deps, calls } = setup(() => new Response("private", { status: 200 }))
  const openai = models.slice(0, 2)
  expect(await discoverNativeRoutes(deps, models.slice(-1))).toEqual({})
  expect(await discoverNativeRoutes(deps, openai, false)).toEqual({ openai: { native: false } })
  expect(calls).toHaveLength(0)
  const forced = await discoverNativeRoutes(deps, openai, true)
  expect(forced.openai?.native).toBe(true)
  expect(forced.openai?.warning).toContain("explicitly required")
  const auto = await discoverNativeRoutes(deps, openai)
  expect(auto.openai?.native).toBe(false)
  expect(auto.openai?.warning).not.toContain("private")
})

test("probe timeout warns without a generation request", async () => {
  const { deps, calls } = setup((_url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
  }))
  const routes = await discoverNativeRoutes(deps, models.slice(0, 1))
  expect(routes.openai?.warning).toContain("timeout")
  expect(calls.map(c => c.init?.method)).toEqual(["GET"])
}, 6000)

test("a native image failure after successful discovery never repeats the POST", async () => {
  const { deps, calls } = setup((_url, init) => init?.method === "GET" ? jsonResponse({ data: [] }) : jsonResponse({ error: { message: "private" } }, 403))
  deps.nativeRoutes = await discoverNativeRoutes(deps, models.slice(0, 1))
  deps.magpieOpenAiNative = deps.nativeRoutes.openai?.native
  await expect(magpieChannel.generate({ model: "openai/gpt-image-2", prompt: "test", references: [], n: 1 }, deps))
    .rejects.toThrow(/OpenAI native request failed.*No retry was sent/)
  expect(calls.map(c => c.init?.method)).toEqual(["GET", "POST"])
})
