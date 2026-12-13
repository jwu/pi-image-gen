import { describe, expect, test } from "bun:test"
import { assertCapabilities } from "../src/channels/capabilities.ts"
import { availableModels, resolveModel } from "../src/models.ts"
import { defaultConfig } from "../src/config.ts"
import type {
  Channel,
  ChannelCapabilities,
  GenerateInput,
  ProviderId,
} from "../src/channels/types.ts"
import { makeDeps } from "./helpers.ts"

function caps(overrides: Partial<ChannelCapabilities> = {}): ChannelCapabilities {
  return {
    maxImages: 1,
    maxReferenceImages: 5,
    maxReferenceBytes: 40 * 1024 * 1024,
    qualities: ["auto", "low", "medium", "high"],
    supportsModeration: true,
    supportsSize: false,
    supportsBackground: false,
    aspectRatios: [],
    resolutions: [],
    supportsWebpReferences: true,
    ...overrides,
  }
}

function fakeChannel(
  id: ProviderId,
  options: { configured: boolean; capabilities?: Partial<ChannelCapabilities> },
): Channel {
  return {
    id,
    displayName: id,
    loginHint: `login ${id}`,
    capabilities: caps(options.capabilities),
    async isConfigured() {
      return options.configured
    },
    async generate() {
      return { images: [], model: `${id}-model`, upstreamMs: 0 }
    },
  }
}

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
  return { prompt: "p", model: "m", n: 1, references: [], ...overrides }
}

describe("模型目录和路由", () => {
  const channels = [
    fakeChannel("openai", { configured: true }),
    fakeChannel("grok", { configured: false }),
    fakeChannel("codex", { configured: true }),
  ]

  test("同名模型按完整 ID 唯一匹配，配置只影响排序", async () => {
    const models = await availableModels(channels, makeDeps(), defaultConfig())
    expect(models.map((model) => model.id)).toEqual(["codex/gpt-image-2", "openai/gpt-image-2"])
    for (const preference of [{ defaultProvider: "openai" as const }, { providerOrder: ["openai" as const] }]) {
      const sorted = await availableModels(channels, makeDeps(), { ...defaultConfig(), ...preference })
      expect(sorted[0]?.id).toBe("openai/gpt-image-2")
      expect(resolveModel("codex/gpt-image-2", sorted, channels).channel.id).toBe("codex")
    }
  })

  test("未配置和未知模型都返回错误，不切换渠道", async () => {
    const models = await availableModels(channels, makeDeps(), defaultConfig())
    expect(() => resolveModel("grok/grok-imagine-image", models, channels)).toThrow("login grok")
    expect(() => resolveModel("codex/unknown", models, channels)).toThrow("Available models")
    expect(() => resolveModel("codex/gpt-image-2", [], channels)).toThrow("No image models")
  })

  test("旧配置可登记带斜杠的直连模型 ID", async () => {
    const models = await availableModels(channels, makeDeps(), {
      ...defaultConfig(), models: { openai: "custom/image" },
    })
    expect(resolveModel("openai/custom/image", models, channels).modelId).toBe("custom/image")
  })

  test("凭据查询失败不会影响其它渠道", async () => {
    const broken = { ...channels[0]!, async isConfigured() { throw new Error("broken") } }
    const models = await availableModels([broken, channels[2]!], makeDeps(), defaultConfig())
    expect(models.map((model) => model.id)).toEqual(["codex/gpt-image-2"])
  })
})

describe("assertCapabilities", () => {
  const codex = fakeChannel("codex", { configured: true })
  const grok = fakeChannel("grok", {
    configured: true,
    capabilities: { maxImages: 10, qualities: ["auto", "low", "medium"], aspectRatios: ["16:9"] },
  })
  const openai = fakeChannel("openai", {
    configured: true,
    capabilities: {
      maxImages: 10,
      maxReferenceImages: 16,
      supportsSize: true,
      supportsBackground: true,
    },
  })
  const all = [codex, grok, openai]

  test("n 超限时报错并指出谁支持", () => {
    const error = (() => {
      try {
        assertCapabilities(codex, input({ n: 4 }), all)
        throw new Error("should have thrown")
      } catch (e) {
        return e as Error
      }
    })()
    expect(error.message).toContain("codex generates at most 1 image(s)")
    expect(error.message).toContain("Supported by: grok, openai")
  })

  test("没有任何通道支持时明确说明", () => {
    const only = fakeChannel("codex", { configured: true })
    expect(() => assertCapabilities(only, input({ n: 4 }), [only])).toThrow(/No available model supports this request/)
  })

  test("多参数冲突只推荐能满足整个请求的模型", () => {
    expect(() => assertCapabilities(codex, input({ n: 4, size: "1024x1024" }), all))
      .toThrow("Supported by: openai.")
  })

  test("quality 不在通道支持范围时报错", () => {
    expect(() => assertCapabilities(codex, input({ quality: "max" }), all)).toThrow(/quality=max/)
  })

  test("size 给不支持的通道时报错", () => {
    expect(() => assertCapabilities(codex, input({ size: "1024x1024" }), all)).toThrow(/size/)
  })

  test("moderation 只被支持它的通道接受", () => {
    const withMod = fakeChannel("openai", {
      configured: true,
      capabilities: { supportsModeration: true },
    })
    const withoutMod = fakeChannel("codex", {
      configured: true,
      capabilities: { supportsModeration: false },
    })
    const both = [withMod, withoutMod]
    expect(() => assertCapabilities(withMod, input({ moderation: "low" }), both)).not.toThrow()
    expect(() => assertCapabilities(withoutMod, input({ moderation: "low" }), both)).toThrow(
      /moderation/,
    )
  })

  test("aspectRatio 只有 grok 支持", () => {
    expect(() => assertCapabilities(openai, input({ aspectRatio: "16:9" }), all)).toThrow(
      /aspectRatio/,
    )
    expect(() => assertCapabilities(grok, input({ aspectRatio: "16:9" }), all)).not.toThrow()
  })

  test("参考图超过上限时报错", () => {
    const references = Array.from({ length: 6 }, (_, index) => ({
      path: `r${index}.png`,
      bytes: new Uint8Array([1]),
      mimeType: "image/png" as const,
    }))
    expect(() => assertCapabilities(codex, input({ references }), all)).toThrow(/reference image/)
  })

  test("参考图合计字节超过通道上限时报错", () => {
    const tiny: Channel = fakeChannel("codex", {
      configured: true,
      capabilities: { maxReferenceBytes: 10 },
    })
    const references = [
      { path: "a.png", bytes: new Uint8Array(8), mimeType: "image/png" as const },
      { path: "b.png", bytes: new Uint8Array(8), mimeType: "image/png" as const },
    ]
    expect(() => assertCapabilities(tiny, input({ references }), [tiny, openai])).toThrow(
      /reference images must total at most/,
    )
  })

  test("不接受 WebP 参考图的通道直接拒绝", () => {
    const webp = fakeChannel("openai", {
      configured: true,
      capabilities: { supportsWebpReferences: false },
    })
    const references = [{ path: "a.webp", bytes: new Uint8Array([1]), mimeType: "image/webp" as const }]
    expect(() => assertCapabilities(webp, input({ references }), [webp])).toThrow(/WebP/)
  })

  test("合法输入不报错", () => {
    expect(() =>
      assertCapabilities(openai, input({ n: 4, size: "1024x1024", quality: "high" }), all),
    ).not.toThrow()
  })
})
