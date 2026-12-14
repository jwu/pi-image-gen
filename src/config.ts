/**
 * 插件配置：`<agent-dir>/media-gen/config.json`，可选。文件不存在时全部走内置默认值。
 *
 * 优先级：tool 参数 > 配置文件 > 内置默认。
 */
import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { ImageGenError } from "./util/errors.ts"
import { mediaFilePath } from "./paths.ts"
import { PROVIDER_IDS, type ProviderId } from "./channels/types.ts"

export interface ImageGenConfig {
  defaultModels?: Partial<Record<"image_gen" | "video_gen", string>>
  defaultProviders?: Record<string, string[]>
  /** 兼容旧配置输入，读取后统一为 defaultModels 和 defaultProviders。 */
  defaultProvider?: ProviderId
  defaultModel?: string
  modelChannels?: Record<string, string>
  /** 模型的推荐顺序，排在 `defaultProvider` 之后。 */
  providerOrder?: ProviderId[]
  /** 相对 cwd 的输出目录。 */
  outputDir: string
  timeoutMs: number
  maxConcurrent: number
  magpieOpenAiNative?: boolean
  /** 最多内联几张图片给模型看；多出来的只给路径。 */
  inlineImages: number
  /** 兼容旧配置，将直连渠道的自定义模型加入可选列表。 */
  models?: Partial<Record<ProviderId, string>>
}

export const DEFAULT_OUTPUT_DIR = "generated"

export function defaultConfig(): ImageGenConfig {
  return {
    outputDir: DEFAULT_OUTPUT_DIR,
    timeoutMs: 180_000,
    maxConcurrent: 2,
    inlineImages: 4,
  }
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return mediaFilePath("config.json", env)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseProviderId(value: unknown, field: string): ProviderId {
  if (typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value)) {
    return value as ProviderId
  }
  throw new ImageGenError(`config.json: ${field} must be one of ${PROVIDER_IDS.join(" / ")}.`)
}

function parsePositiveInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new ImageGenError(`config.json: ${field} must be an integer between 1 and ${max}.`)
  }
  return value
}

export function parseConfig(value: unknown, path: string): ImageGenConfig {
  if (!isRecord(value)) throw new ImageGenError(`config.json is not an object: ${path}`)
  const config = defaultConfig()

  const known = new Set([
    "defaultModels",
    "defaultProviders",
    "defaultProvider",
    "defaultModel",
    "modelChannels",
    "providerOrder",
    "outputDir",
    "timeoutMs",
    "maxConcurrent",
    "magpieOpenAiNative",
    "inlineImages",
    "models",
  ])
  for (const key of Object.keys(value)) {
    if (!known.has(key)) throw new ImageGenError(`config.json has an unknown field: ${key}`)
  }

  const validName = (name: string) => /^[^/*\s]+$/.test(name)
  const validChannel = (path: unknown): path is string => {
    if (typeof path !== "string") return false
    const [provider, ...segments] = path.split("/")
    return PROVIDER_IDS.some(id => id === provider) && segments.every(validName)
  }
  const checkModel = (id: unknown, field: string) => {
    if (typeof id !== "string" || (!validName(id) && !validChannel(id))) {
      throw new ImageGenError(`config.json: ${field} must be a short model name or full model ID.`)
    }
    return id
  }
  const defaults = value["defaultModels"]
  if (defaults !== undefined && !isRecord(defaults)) throw new ImageGenError("config.json: defaultModels must be an object.")
  if (value["defaultModel"] !== undefined) {
    config.defaultModels = { image_gen: checkModel(value["defaultModel"], "defaultModel") }
  }
  for (const [tool, id] of Object.entries(defaults ?? {})) {
    if (tool !== "image_gen" && tool !== "video_gen") throw new ImageGenError(`config.json: unknown defaultModels tool: ${tool}.`)
    config.defaultModels ??= {}
    config.defaultModels[tool] = checkModel(id, `defaultModels.${tool}`)
  }

  // Convert old pins to single-choice lists. New entries override matching legacy rules.
  const rules = new Map<string, string[]>()
  const oldOrder = value["providerOrder"]
  if (oldOrder !== undefined && !Array.isArray(oldOrder)) throw new ImageGenError("config.json: providerOrder must be an array.")
  if (value["defaultProvider"] !== undefined || oldOrder !== undefined) {
    const first = value["defaultProvider"] === undefined ? [] : [parseProviderId(value["defaultProvider"], "defaultProvider")]
    const rest = (oldOrder ?? []).map((p, i) => parseProviderId(p, `providerOrder[${i}]`))
    rules.set("*", [...new Set([...first, ...rest, ...PROVIDER_IDS])])
  }
  const legacy = value["modelChannels"]
  if (legacy !== undefined && !isRecord(legacy)) throw new ImageGenError("config.json: modelChannels must be an object.")
  for (const [name, provider] of Object.entries(legacy ?? {})) {
    if (!validName(name) || !validChannel(provider)) throw new ImageGenError("config.json: invalid modelChannels entry.")
    rules.set(name, [provider])
  }
  const providers = value["defaultProviders"]
  if (providers !== undefined && !isRecord(providers)) throw new ImageGenError("config.json: defaultProviders must be an object.")
  for (const [key, list] of Object.entries(providers ?? {})) {
    if (!/^(?:[^/*\s]+\*?|\*)$/.test(key) || !Array.isArray(list) || !list.length ||
        !list.every(validChannel) || new Set(list).size !== list.length) {
      throw new ImageGenError(`config.json: defaultProviders.${key} requires a model name or trailing * and a nonempty array of unique channel paths.`)
    }
    rules.set(key, [...list])
  }
  if (rules.size) config.defaultProviders = Object.fromEntries(rules)
  if (value["outputDir"] !== undefined) {
    const outputDir = value["outputDir"]
    if (typeof outputDir !== "string" || outputDir.trim().length === 0) {
      throw new ImageGenError("config.json: outputDir must be a non-empty string.")
    }
    config.outputDir = outputDir
  }
  if (value["timeoutMs"] !== undefined) {
    const timeoutMs = value["timeoutMs"]
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1000) {
      throw new ImageGenError("config.json: timeoutMs must be a number >= 1000.")
    }
    config.timeoutMs = Math.floor(timeoutMs)
  }
  if (value["magpieOpenAiNative"] !== undefined) {
    if (typeof value["magpieOpenAiNative"] !== "boolean") throw new ImageGenError("config.json: magpieOpenAiNative must be a boolean.")
    config.magpieOpenAiNative = value["magpieOpenAiNative"]
  }
  if (value["maxConcurrent"] !== undefined) {
    config.maxConcurrent = parsePositiveInt(value["maxConcurrent"], "maxConcurrent", 8)
  }
  if (value["inlineImages"] !== undefined) {
    config.inlineImages = parsePositiveInt(value["inlineImages"], "inlineImages", 10)
  }
  if (value["models"] !== undefined) {
    const models = value["models"]
    if (!isRecord(models)) throw new ImageGenError("config.json: models must be an object.")
    config.models = {}
    for (const [key, model] of Object.entries(models)) {
      if (!(PROVIDER_IDS as readonly string[]).includes(key)) {
        throw new ImageGenError(`config.json: models has an unknown channel: ${key}`)
      }
      if (typeof model !== "string" || model.trim().length === 0) {
        throw new ImageGenError(`config.json: models.${key} must be a non-empty string.`)
      }
      config.models[key as ProviderId] = model
    }
  }

  return config
}

/** 读配置。文件不存在时返回默认值；损坏时抛错，**不静默回退**。 */
export async function loadConfig(
  options: { env?: NodeJS.ProcessEnv; path?: string } = {},
): Promise<ImageGenConfig> {
  const env = options.env ?? process.env
  const path = options.path ?? resolveConfigPath(env)
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig()
    throw new ImageGenError("Could not read config.json.")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ImageGenError(`config.json is not valid JSON: ${path}`)
  }
  return parseConfig(parsed, path)
}

/** 临时文件 + rename，避免写一半留下损坏的配置。 */
async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const tempPath = `${path}.${randomBytes(6).toString("hex")}.tmp`
    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await rename(tempPath, path)
  } catch {
    throw new ImageGenError("Could not write config.json.")
  }
}

/** 读-改-写配置；只用于 `/media-gen default` 这类局部修改。 */
export async function updateConfig(
  patch: Partial<ImageGenConfig>,
  options: { env?: NodeJS.ProcessEnv; path?: string } = {},
): Promise<ImageGenConfig> {
  const env = options.env ?? process.env
  const path = options.path ?? resolveConfigPath(env)
  const current = await loadConfig({ env, path })
  const next = parseConfig({ ...current, ...patch }, path)
  await writeJsonAtomically(path, next)
  return next
}
