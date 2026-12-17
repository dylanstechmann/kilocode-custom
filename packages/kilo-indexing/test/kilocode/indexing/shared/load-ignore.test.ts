import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs, { mkdir, mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { loadIgnore } from "../../../../src/indexing/shared/load-ignore"

describe("loadIgnore", () => {
  let root = ""

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "index-ignore-"))
  })

  afterEach(async () => {
    if (!root) {
      return
    }
    await rm(root, { recursive: true, force: true })
  })

  test("loads root .kilocodeignore in addition to root .gitignore", async () => {
    await writeFile(path.join(root, ".gitignore"), "dist/\n")
    await writeFile(path.join(root, ".kilocodeignore"), "secret/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("dist/out.ts")).toBe(true)
    expect(ig.ignores("secret/key.ts")).toBe(true)
    expect(ig.ignores("src/app.ts")).toBe(false)
  })

  test("preserves existing .gitignore-only behavior when .kilocodeignore is absent", async () => {
    await writeFile(path.join(root, ".gitignore"), "coverage/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("coverage/index.html")).toBe(true)
    expect(ig.ignores("src/app.ts")).toBe(false)
  })

  test("loads nested .kilocodeignore relative to its directory", async () => {
    await mkdir(path.join(root, "pkg", "sub"), { recursive: true })
    await writeFile(path.join(root, "pkg", ".kilocodeignore"), "secret.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/secret.ts")).toBe(true)
    expect(ig.ignores("pkg/sub/secret.ts")).toBe(true)
    expect(ig.ignores("secret.ts")).toBe(false)
    expect(ig.ignores("pkg/open.ts")).toBe(false)
  })

  test("anchors nested patterns that start with slash to the ignore file directory", async () => {
    await mkdir(path.join(root, "pkg", "sub"), { recursive: true })
    await writeFile(path.join(root, "pkg", ".gitignore"), "/secret.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/secret.ts")).toBe(true)
    expect(ig.ignores("pkg/sub/secret.ts")).toBe(false)
  })

  test("matches nested bare directory patterns at any depth", async () => {
    await mkdir(path.join(root, "pkg", "sub"), { recursive: true })
    await writeFile(path.join(root, "pkg", ".gitignore"), "dist/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/dist/file.ts")).toBe(true)
    expect(ig.ignores("pkg/sub/dist/file.ts")).toBe(true)
  })

  test("derives simple prunes when no negation rules are present", async () => {
    await writeFile(path.join(root, ".gitignore"), ".venv/\n/generated-root/\n")
    await mkdir(path.join(root, "pkg"))
    await writeFile(path.join(root, "pkg", ".gitignore"), "generated/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores(".venv/file.ts")).toBe(true)
    expect(ig.ignores("generated-root/file.ts")).toBe(true)
    expect(ig.ignores("pkg/sub/generated/file.ts")).toBe(true)
    expect(ig.ignores("outside/generated/file.ts")).toBe(false)
    expect(ig.watchIgnoreGlobs?.()).toEqual(["**/.venv", "generated-root", "pkg/**/generated"])
  })

  test.each(["!data/", "!d*/", "!DATA/"])("keeps paths re-included by %s visible to the watcher", async (rule) => {
    await writeFile(path.join(root, ".gitignore"), `.venv/\n/pkg/data/\n${rule}\n`)

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/data/file.ts")).toBe(false)
    expect(ig.ignores(".venv/file.ts")).toBe(true)
    expect(ig.watchIgnoreGlobs?.()).toEqual([])
  })

  test.each([".gitignore", ".kilocodeignore"])("keeps nested %s re-includes visible to the watcher", async (name) => {
    await writeFile(path.join(root, ".gitignore"), "/pkg/sub/data/\n")
    await mkdir(path.join(root, "pkg"))
    await writeFile(path.join(root, "pkg", name), "!data/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/sub/data/file.ts")).toBe(false)
    expect(ig.watchIgnoreGlobs?.()).toEqual([])
  })

  test("keeps watcher prunes for unrelated subtrees when a nested ignore file uses negation", async () => {
    await writeFile(path.join(root, ".gitignore"), "/root-only-build/\n")
    await mkdir(path.join(root, "pkgA"), { recursive: true })
    await mkdir(path.join(root, "pkgB"), { recursive: true })
    await writeFile(path.join(root, "pkgA", ".gitignore"), "data/\n!data/keep.ts\n")
    await writeFile(path.join(root, "pkgB", ".gitignore"), "generated/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkgB/sub/generated/out.ts")).toBe(true)
    expect(ig.ignores("root-only-build/out.ts")).toBe(true)
    const globs = ig.watchIgnoreGlobs?.() ?? []
    expect(globs).toContain("root-only-build")
    expect(globs).toContain("pkgB/**/generated")
    expect(globs.some((g) => g.startsWith("pkgA"))).toBe(false)
  })

  test("preserves unrelated root prune globs when root .gitignore has concrete path negations", async () => {
    await writeFile(
      path.join(root, ".gitignore"),
      [
        ".vscode/*",
        "!.vscode/settings.json",
        "!.idea/gradle.xml",
        "tmp",
        "logs/",
        "storybook-static",
        "packages/app/.artifacts/",
      ].join("\n") + "\n",
    )

    const ig = await loadIgnore(root)
    const globs = ig.watchIgnoreGlobs?.() ?? []

    expect(globs).toContain("**/tmp")
    expect(globs).toContain("**/logs")
    expect(globs).toContain("**/storybook-static")
    expect(globs).toContain("packages/app/.artifacts")
    expect(globs.some((g) => g.includes(".vscode") || g.includes(".idea"))).toBe(false)
    expect(ig.ignores(".vscode/settings.json")).toBe(false)
    expect(ig.ignores(".vscode/other.json")).toBe(true)
  })

  test("still drops conflicting root prune glob when a concrete path negation re-includes inside it", async () => {
    await writeFile(path.join(root, ".gitignore"), [".vscode/", "!.vscode/settings.json", "logs/"].join("\n") + "\n")

    const ig = await loadIgnore(root)
    const globs = ig.watchIgnoreGlobs?.() ?? []

    expect(globs).toContain("**/logs")
    expect(globs).not.toContain("**/.vscode")
    expect(globs).not.toContain(".vscode")
  })

  test("lets child ignore files override parent rules with negation", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "*.ts\n")
    await writeFile(path.join(root, "pkg", ".gitignore"), "!keep.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("root.ts")).toBe(true)
    expect(ig.ignores("pkg/drop.ts")).toBe(true)
    expect(ig.ignores("pkg/keep.ts")).toBe(false)
  })

  test("keeps files ignored when a parent directory is ignored", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "pkg/\n")
    await writeFile(path.join(root, "pkg", ".gitignore"), "!keep.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/keep.ts")).toBe(true)
  })

  test("allows descendants when a parent directory is re-included", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "pkg/\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!pkg/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/file.ts")).toBe(false)
  })

  test("keeps explicit file ignores when a parent directory is re-included", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "*.ts\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!pkg/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/file.ts")).toBe(true)
  })

  test("keeps explicit file ignores when a re-included parent also had explicit file rules", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "pkg/\npkg/*.ts\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!pkg/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/file.ts")).toBe(true)
  })

  test("keeps descendants ignored when only a child directory is re-included", async () => {
    await mkdir(path.join(root, "pkg", "sub"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "pkg/\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!pkg/sub/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/sub/file.ts")).toBe(true)
  })

  test("allows child negation after a parent directory is re-included", async () => {
    await mkdir(path.join(root, "pkg"), { recursive: true })
    await writeFile(path.join(root, ".gitignore"), "pkg/\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!pkg/\n")
    await writeFile(path.join(root, "pkg", ".gitignore"), "!keep.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg/keep.ts")).toBe(false)
  })

  test("applies .kilocodeignore after .gitignore in the same directory", async () => {
    await writeFile(path.join(root, ".gitignore"), "*.ts\n")
    await writeFile(path.join(root, ".kilocodeignore"), "!keep.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("drop.ts")).toBe(true)
    expect(ig.ignores("keep.ts")).toBe(false)
  })

  test("ignores the ignore files themselves", async () => {
    await writeFile(path.join(root, ".gitignore"), "dist/\n")
    await writeFile(path.join(root, ".kilocodeignore"), "secret/\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores(".gitignore")).toBe(true)
    expect(ig.ignores(".kilocodeignore")).toBe(true)
  })

  test("keeps ignore files ignored after negation rules", async () => {
    await writeFile(path.join(root, ".kilocodeignore"), "!.gitignore\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores(".gitignore")).toBe(true)
  })

  test("ignores ignore file names even when absent during loading", async () => {
    const ig = await loadIgnore(root)

    expect(ig.ignores(".gitignore")).toBe(true)
    expect(ig.ignores("pkg/.kilocodeignore")).toBe(true)
  })

  test("does not load ignore files from hardcoded ignored folders", async () => {
    await mkdir(path.join(root, "dist"), { recursive: true })
    await writeFile(path.join(root, "dist", ".gitignore"), "*.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("dist/file.ts")).toBe(false)
  })

  test("escapes nested ignore file directory names in generated patterns", async () => {
    await mkdir(path.join(root, "pkg[1]"), { recursive: true })
    await writeFile(path.join(root, "pkg[1]", ".gitignore"), "secret.ts\n")

    const ig = await loadIgnore(root)

    expect(ig.ignores("pkg[1]/secret.ts")).toBe(true)
    expect(ig.ignores("pkg1/secret.ts")).toBe(false)
  })

  test("inherits ancestor .gitignore and .kilocodeignore rules when scoped to a subfolder", async () => {
    await mkdir(path.join(root, "projA", "secret"), { recursive: true })
    await mkdir(path.join(root, "projA", "src"), { recursive: true })
    await writeFile(path.join(root, ".kilocodeignore"), "*.secret.ts\nprojA/secret/\n")
    await writeFile(path.join(root, "projA", ".gitignore"), "generated/\n!keep.secret.ts\n")

    const ig = await loadIgnore(path.join(root, "projA"), root)

    expect(ig.ignores("foo.secret.ts")).toBe(true)
    expect(ig.ignores("secret/key.ts")).toBe(true)
    expect(ig.ignores("generated/out.ts")).toBe(true)
    expect(ig.ignores("keep.secret.ts")).toBe(false)
    expect(ig.ignores("src/app.ts")).toBe(false)
  })

  test("retries transient EIO errors when reading .gitignore", async () => {
    const ignoreFile = path.join(root, ".gitignore")
    await writeFile(ignoreFile, "dist/\n.godot/\n")

    const realReadFile = fs.readFile.bind(fs)
    let attempts = 0
    const spy = spyOn(fs, "readFile").mockImplementation(((filePath: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      if (String(filePath) === ignoreFile && attempts < 2) {
        attempts += 1
        const err = Object.assign(new Error(`EIO: i/o error, open '${ignoreFile}'`), { code: "EIO" })
        return Promise.reject(err)
      }
      if (String(filePath) === ignoreFile) attempts += 1
      return (realReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(filePath, ...rest)
    }) as typeof fs.readFile)

    try {
      const ig = await loadIgnore(root)
      expect(attempts).toBe(3)
      expect(ig.ignores("dist/out.ts")).toBe(true)
      expect(ig.ignores(".godot/cache.bin")).toBe(true)
      expect(ig.ignores("src/main.ts")).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  test("does not retry permanent permission errors when reading .gitignore", async () => {
    const ignoreFile = path.join(root, ".gitignore")
    await writeFile(ignoreFile, "dist/\n")

    let attempts = 0
    const spy = spyOn(fs, "readFile").mockImplementation(((filePath: Parameters<typeof fs.readFile>[0]) => {
      if (String(filePath) === ignoreFile) {
        attempts += 1
        const err = Object.assign(new Error(`EACCES: permission denied, open '${ignoreFile}'`), { code: "EACCES" })
        return Promise.reject(err)
      }
      return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    }) as typeof fs.readFile)

    try {
      await expect(loadIgnore(root)).rejects.toThrow("EACCES")
      expect(attempts).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})
