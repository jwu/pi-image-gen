import { chmod, link, lstat, mkdir, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

type FileName = "config.json" | "auth.json"

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["PI_CODING_AGENT_DIR"]
  return override?.trim() ? override : join(homedir(), ".pi", "agent")
}

function overridePath(file: FileName, env: NodeJS.ProcessEnv): string | undefined {
  const suffix = file === "auth.json" ? "AUTH_FILE" : "CONFIG_FILE"
  return [env[`PI_MEDIA_GEN_${suffix}`], env[`PI_IMAGE_GEN_${suffix}`]].find((p) => p?.trim())
}

export function mediaFilePath(file: FileName, env: NodeJS.ProcessEnv): string {
  return overridePath(file, env) ?? join(resolveAgentDir(env), "media-gen", file)
}

async function inspect(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

/** 只在加载扩展时迁移默认文件。显式指定的文件和新目录中已有的文件保持原样。 */
export async function migrateLegacyFiles(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const root = resolveAgentDir(env)
  const legacy = join(root, "image-gen")
  const current = join(root, "media-gen")
  for (const file of ["auth.json", "config.json"] as const) {
    if (overridePath(file, env)) continue
    const source = join(legacy, file)
    const target = join(current, file)
    const dir = await inspect(legacy)
    if (!dir) return
    if (!dir.isDirectory()) throw new Error("Cannot migrate a non-directory image-gen path.")
    const destination = await inspect(current)
    if (destination && !destination.isDirectory()) throw new Error("Cannot migrate into a non-directory media-gen path.")
    if (await inspect(target)) continue
    const old = await inspect(source)
    if (!old) continue
    if (!old.isFile()) throw new Error(`Cannot migrate a non-regular image-gen/${file}.`)
    if (file === "auth.json" && await inspect(`${source}.lock`)) {
      throw new Error("Legacy credentials are locked. Finish the image-gen operation and reload Pi.")
    }
    if (!destination) {
      await mkdir(current, { recursive: true, mode: 0o700 })
      if (!(await lstat(current)).isDirectory()) throw new Error("Expected a media-gen directory.")
    }
    if (process.platform !== "win32") await chmod(current, 0o700)
    // link 原子地创建新路径，两个会话同时升级也不会覆盖另一方的文件。
    try {
      await link(source, target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EEXIST" || (code === "ENOENT" && await inspect(target))) continue
      throw error
    }
    if (process.platform !== "win32") await chmod(target, 0o600)
    await unlink(source)
  }
}
