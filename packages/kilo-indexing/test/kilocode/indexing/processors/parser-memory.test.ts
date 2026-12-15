import { afterEach, describe, expect, test } from "bun:test"
import { CodeParser, resetTreeSitterDisabledForTests } from "../../../../src/indexing/processors/parser"

afterEach(() => resetTreeSitterDisabledForTests())

const source = Array.from({ length: 30 }, (_, index) => `export const value${index} = ${index} // padding to make the line long enough`).join("\n")

function parserWith(parse: () => unknown, captures: () => unknown) {
  const parser = new CodeParser([".ts"])
  ;(parser as unknown as { loadedParsers: unknown }).loadedParsers = {
    ts: { parser: { parse }, query: { captures } },
  }
  return parser
}

describe("CodeParser tree-sitter memory safety", () => {
  test("frees every parsed tree, including when the query throws", async () => {
    let deleted = 0
    const tree = { rootNode: {}, delete: () => (deleted += 1) }
    const ok = parserWith(
      () => tree,
      () => [],
    )
    const blocks = await ok.parseFile("a.ts", { content: source, fileHash: "h" })
    expect(deleted).toBe(1)
    expect(blocks.length).toBeGreaterThan(0)

    const failing = parserWith(
      () => tree,
      () => {
        throw new Error("query exploded")
      },
    )
    const fallback = await failing.parseFile("b.ts", { content: source, fileHash: "h" })
    expect(deleted).toBe(2)
    expect(fallback.length).toBeGreaterThan(0)
  })

  test("after a WebAssembly abort the worker keeps indexing with line chunking and stops calling tree-sitter", async () => {
    let parses = 0
    const parser = parserWith(
      () => {
        parses += 1
        throw new Error("Aborted(). Build with -sASSERTIONS for more info.")
      },
      () => [],
    )

    const first = await parser.parseFile("a.ts", { content: source, fileHash: "h1" })
    expect(first.length).toBeGreaterThan(0)
    expect(parses).toBe(1)

    const second = await parser.parseFile("b.ts", { content: source, fileHash: "h2" })
    expect(second.length).toBeGreaterThan(0)
    expect(parses).toBe(1) // tree-sitter is no longer touched after the abort
  })
})
