import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ImageGenError } from "../src/util/errors.ts"
import { prepareVideoPath, saveVideo } from "../src/video/file.ts"

const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex")
const headers = { "content-type": "video/mp4" }
let dir: string
let path: string
let controller: AbortController

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "video-file-"))
  path = join(dir, "clip.mp4")
  controller = new AbortController()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("prepares absolute output paths and generates unique directory filenames", async () => {
  const first = await prepareVideoPath(dir, "generated")
  expect(first).toStartWith(join(dir, "generated") + "/")
  expect(first).toEndWith(".mp4")
  expect(await prepareVideoPath(dir, "other", "generated")).not.toBe(first)
  expect(await prepareVideoPath(dir, "other", "sub/clip.MP4")).toBe(join(dir, "sub/clip.MP4"))
  expect(await readdir(join(dir, "sub"))).toEqual([])
  expect(await prepareVideoPath(dir, "other", path)).toBe(path)
})

test("rejects invalid files and dangling symlinks before submission", async () => {
  await symlink("missing", path)
  for (const target of [" ", "clip.mov", path]) {
    await expect(prepareVideoPath(dir, "out", target)).rejects.toBeInstanceOf(ImageGenError)
  }
})

test("saves a split ftyp header and subsequent chunks in a private file", async () => {
  const stream = new ReadableStream({
    start(source) {
      for (const byte of mp4) source.enqueue(Uint8Array.of(byte))
      source.close()
    },
  })
  const response = new Response(stream, {
    headers: { "content-type": "Video/MP4; codecs=avc1", "content-length": String(mp4.length) },
  })
  expect(await saveVideo(response, path, controller.signal)).toBe(mp4.length)
  expect(await readFile(path)).toEqual(mp4)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(await readdir(dir)).toEqual(["clip.mp4"])
})

test("a file created after preflight survives publication", async () => {
  await prepareVideoPath(dir, "out", path)
  await writeFile(path, "original")
  await expect(prepareVideoPath(dir, "out", path)).rejects.toBeInstanceOf(ImageGenError)
  await expect(saveVideo(new Response(mp4, { headers }), path, controller.signal))
    .rejects.toBeInstanceOf(ImageGenError)
  expect(await readFile(path, "utf8")).toBe("original")
  expect(await readdir(dir)).toEqual(["clip.mp4"])
})

test("rejects invalid media, truncated headers and invalid or mismatched lengths", async () => {
  for (const response of [
    new Response(null, { headers }),
    new Response(mp4),
    new Response(mp4, { headers: { "content-type": "text/html" } }),
    new Response(Buffer.alloc(24), { headers }),
    new Response(Buffer.from("00000010667479706176696600000000", "hex"), { headers }),
    new Response(mp4.subarray(0, 8), { headers }),
    new Response(mp4.subarray(0, 20), { headers }),
    ...["23", "25", "invalid", "536870913"].map(length =>
      new Response(mp4, { headers: { ...headers, "content-length": length } }),
    ),
  ]) {
    await expect(saveVideo(response, path, controller.signal)).rejects.toBeInstanceOf(ImageGenError)
    expect(await readdir(dir)).toEqual([])
  }
})

test("limits actual bytes even without a declared length", async () => {
  const stream = new ReadableStream({
    start(source) {
      source.enqueue(mp4)
      source.enqueue(new Uint8Array(512 * 1024 * 1024))
      source.close()
    },
  })
  await expect(saveVideo(new Response(stream, { headers }), path, controller.signal))
    .rejects.toThrow("512 MiB")
  expect(await readdir(dir)).toEqual([])
})

test("cancels a stalled download and removes the temporary file", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start(source) { source.enqueue(mp4) },
    pull() { setTimeout(() => controller.abort(new Error("secret")), 5) },
    cancel() { cancelled = true },
  })
  const saving = saveVideo(new Response(stream, { headers }), path, controller.signal)
  await expect(saving).rejects.toThrow("Video download cancelled.")
  expect(cancelled).toBe(true)
  expect(await readdir(dir)).toEqual([])
})

test("stream errors are sanitized and never publish partial bytes", async () => {
  const stream = new ReadableStream({
    start(source) { source.enqueue(mp4) },
    pull(source) { source.error(new Error("secret")) },
  })
  await expect(saveVideo(new Response(stream, { headers }), path, controller.signal))
    .rejects.toThrow("Video download failed.")
  expect(await readdir(dir)).toEqual([])
})
