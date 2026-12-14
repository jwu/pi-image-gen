import { expect, test } from "bun:test"
import { parseConfig } from "../src/config.ts"
import { chooseModel, providerRule } from "../src/preferences.ts"

const providers = {
  "*": ["openai"],
  "gpt-*": ["codex"],
  "gpt-image-*": ["magpie/openai"],
  "gpt-image-2": ["magpie/codex", "codex", "magpie/openai"],
  "grok-*": ["magpie/xai", "grok"],
}
const config = parseConfig({ defaultProviders: providers }, "config.json")

test("精确、最长前缀、全局规则独立于配置顺序，完整 ID 优先", () => {
  for (const rules of [providers, Object.fromEntries(Object.entries(providers).reverse())]) {
    const prefs = { defaultProviders: rules }
    expect(providerRule("gpt-image-2", prefs)).toEqual(providers["gpt-image-2"])
    expect(providerRule("gpt-image-2.6", prefs)).toEqual(["magpie/openai"])
    expect(providerRule("gpt-other", prefs)).toEqual(["codex"])
    expect(providerRule("other", prefs)).toEqual(["openai"])
    expect(providerRule("grok-imagine-video", prefs)).toEqual(providers["grok-*"])
  }
  const ids = ["openai/gpt-image-2", "magpie/openai/gpt-image-2", "magpie/codex/gpt-image-2"]
  expect(chooseModel("gpt-image-2", ids, config)).toEqual({ id: ids[2]! })
  expect(chooseModel(ids[0]!, ids, config)).toEqual({ id: ids[0]! })
  expect(() => chooseModel("codex/gpt-image-2", ids, config)).toThrow("unavailable")
  expect(() => chooseModel("gpt-image-2", ids.slice(0, 1), config)).toThrow("Available alternatives: openai/gpt-image-2")
  expect(chooseModel("gpt-image-2", ids, {})).toEqual({ id: ids[0]! })
})

test("只匹配同名模型并区分订阅与付费回退", () => {
  expect(chooseModel("gpt-image-2", ["magpie/codex/other", "codex/gpt-image-2"], config)).toMatchObject({
    id: "codex/gpt-image-2", needsConfirmation: false,
  })
  expect(chooseModel("gpt-image-2", ["magpie/openai/gpt-image-2"], config).needsConfirmation).toBe(true)
  expect(chooseModel("grok-imagine-image", ["grok/grok-imagine-image"], config).warning).toContain("magpie/xai")
})

test("配置校验拒绝空列表、重复项、非法通配符和工具名", () => {
  for (const defaultProviders of [[], { "": ["grok"] }, { "a*b": ["grok"] }, { "**": ["codex"] }, { "*": [] },
    { "*": "codex" }, { "*": ["magpie/xai", "magpie/xai"] }, { "*": ["xai"] }, { "*": ["magpie/"] }]) {
    expect(() => parseConfig({ defaultProviders }, "config.json")).toThrow("defaultProviders")
  }
  for (const defaultModels of [null, { image_gen: "gpt-*" }, { video_gen: "" }, { other: "foo" }]) {
    expect(() => parseConfig({ defaultModels }, "config.json")).toThrow("defaultModels")
  }
})
