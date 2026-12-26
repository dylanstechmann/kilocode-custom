import * as fs from "node:fs"

export interface ContainerProbe {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  existsSync?: (filePath: string) => boolean
  readFileSync?: (filePath: string, encoding: BufferEncoding) => string
}

export function safeReadText(
  filePath: string,
  readFile: (p: string, enc: BufferEncoding) => string,
): string | undefined {
  try {
    return readFile(filePath, "utf8")
  } catch {
    return undefined
  }
}

export function isLinuxContainer(probe?: ContainerProbe): boolean {
  const platform = probe?.platform ?? process.platform
  if (platform !== "linux") return false
  const env = probe?.env ?? process.env
  const exists = probe?.existsSync ?? fs.existsSync
  const readFile = probe?.readFileSync ?? fs.readFileSync

  if (exists("/.dockerenv") || exists("/run/.containerenv")) return true
  if (env.container && env.container.trim() !== "") return true

  const cgroup = safeReadText("/proc/1/cgroup", readFile) ?? safeReadText("/proc/self/cgroup", readFile)
  if (cgroup && /(?:docker|containerd|kubepods|lxc|podman)/i.test(cgroup)) return true

  return false
}
