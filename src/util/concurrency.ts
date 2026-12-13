import { ImageGenError } from "./errors.ts"

let activeGenerations = 0

/**
 * 同时最多 `limit` 个生成任务，超出**直接报错不排队**。
 * pi 侧已用 `executionMode: "sequential"` 保证同批工具调用串行，这里防的是 codemode 之类的并行入口。
 */
export async function withSlot<T>(limit: number, fn: () => Promise<T>): Promise<T> {
  if (activeGenerations >= limit) {
    throw new ImageGenError(`Already ${limit} generation task(s) in flight. Try again shortly.`)
  }
  activeGenerations += 1
  try {
    return await fn()
  } finally {
    activeGenerations -= 1
  }
}

/** 仅供测试：重置闸门计数。 */
export function resetConcurrencyForTests(): void {
  activeGenerations = 0
}
