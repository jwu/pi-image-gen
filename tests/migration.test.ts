import { afterEach, beforeEach, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ImageGenAuthStore, resolveAuthFilePath } from "../src/auth/store.ts"
import { loadConfig, resolveConfigPath } from "../src/config.ts"
import { migrateLegacyFiles } from "../src/paths.ts"

let root: string
let legacy: string
let current: string
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-media-gen-migration-"))
  legacy = join(root, "image-gen")
  current = join(root, "media-gen")
  env = { PI_CODING_AGENT_DIR: root } as NodeJS.ProcessEnv
  await mkdir(legacy)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("并发首次加载和后续重载保留旧版登录、配置和权限", async () => {
  const old = new ImageGenAuthStore({ filePath: join(legacy, "auth.json") })
  await old.set("openai", { type: "api_key", key: "mock-key" })
  await writeFile(join(legacy, "config.json"), JSON.stringify({ defaultProvider: "grok" }))
  await writeFile(join(legacy, "untouched"), "kept")
  await Promise.all([migrateLegacyFiles(env), migrateLegacyFiles(env)])
  const store = new ImageGenAuthStore({ filePath: resolveAuthFilePath(env) })
  expect(await store.read("openai")).toEqual({ type: "api_key", key: "mock-key" })
  expect((await loadConfig({ env })).defaultProvider).toBe("grok")
  expect(await readFile(join(legacy, "untouched"), "utf8")).toBe("kept")
  for (const name of ["auth.json", "config.json"]) {
    expect(await lstat(join(legacy, name)).catch(() => null)).toBeNull()
    if (process.platform !== "win32") expect((await lstat(join(current, name))).mode & 0o777).toBe(0o600)
  }
  if (process.platform !== "win32") expect((await lstat(current)).mode & 0o777).toBe(0o700)
  await store.delete("openai")
  await migrateLegacyFiles(env)
  expect(await store.read("openai")).toBeUndefined()
})

test("新目录已有配置时只移动缺少的文件，原始内容不变", async () => {
  await mkdir(current)
  await writeFile(join(current, "config.json"), "{}")
  await writeFile(join(legacy, "config.json"), "old")
  await writeFile(join(legacy, "auth.json"), "invalid JSON")
  await migrateLegacyFiles(env)
  expect(await readFile(resolveConfigPath(env), "utf8")).toBe("{}")
  expect(await readFile(join(legacy, "config.json"), "utf8")).toBe("old")
  expect(await readFile(resolveAuthFilePath(env), "utf8")).toBe("invalid JSON")
})

test("显式环境变量跳过迁移，优先使用新变量，兼容旧变量", async () => {
  env["PI_IMAGE_GEN_CONFIG_FILE"] = join(root, "old-config.json")
  env["PI_IMAGE_GEN_AUTH_FILE"] = join(root, "old-auth.json")
  expect(resolveConfigPath(env)).toBe(join(root, "old-config.json"))
  expect(resolveAuthFilePath(env)).toBe(join(root, "old-auth.json"))
  env["PI_MEDIA_GEN_AUTH_FILE"] = join(root, "new-auth.json")
  env["PI_MEDIA_GEN_CONFIG_FILE"] = join(root, "new-config.json")
  expect(resolveAuthFilePath(env)).toBe(join(root, "new-auth.json"))
  expect(resolveConfigPath(env)).toBe(join(root, "new-config.json"))
  await writeFile(join(legacy, "auth.json"), "old")
  await writeFile(join(legacy, "config.json"), "old")
  await migrateLegacyFiles(env)
  expect(await lstat(current).catch(() => null)).toBeNull()
  expect(await readFile(join(legacy, "auth.json"), "utf8")).toBe("old")
})

test("旧凭据被锁定时保留原件", async () => {
  await writeFile(join(legacy, "auth.json"), "locked")
  await writeFile(join(legacy, "auth.json.lock"), "")
  await expect(migrateLegacyFiles(env)).rejects.toThrow(/locked/)
  expect(await readFile(join(legacy, "auth.json"), "utf8")).toBe("locked")
})

test("拒绝将符号链接迁移为凭据库", async () => {
  await symlink(join(root, "other"), join(legacy, "auth.json"))
  await expect(migrateLegacyFiles(env)).rejects.toThrow(/non-regular/)
  expect(await lstat(current).catch(() => null)).toBeNull()
})
