import { describe, expect, test } from "bun:test"
import {
  findPlaywrightChromium,
  hasSystemChrome,
  hasUserNamespaceSandbox,
  isLinuxContainer,
  isUnsandboxedPublicAllowed,
  options,
  probeUserNamespaceSandbox,
} from "../../src/services/browser-automation/browser-runtime"

const hostProbe = {
  platform: "linux" as const,
  existsSync: () => false,
  readFileSync: () => "",
  userNamespaceSandbox: true,
  systemChromeAvailable: true,
  playwrightExecutablePath: null,
}

const unprivilegedContainerProbe = {
  platform: "linux" as const,
  existsSync: (p: string) => p === "/.dockerenv",
  readFileSync: () => "",
  userNamespaceSandbox: false,
  systemChromeAvailable: false,
  playwrightExecutablePath: null,
}

describe("browser runtime isolation", () => {
  test("removes proxy settings and secrets while preserving normal environment values on capable host", () => {
    const env = Object.freeze({
      PATH: "/usr/bin",
      HOME: "/home/test",
      LANG: "en_US.UTF-8",
      HTTP_PROXY: "http://proxy.invalid:8080",
      HTTPS_PROXY: "http://proxy.invalid:8080",
      ALL_PROXY: "socks5://proxy.invalid:1080",
      NO_PROXY: "",
      http_proxy: "http://proxy.invalid:8080",
      Https_Proxy: "http://proxy.invalid:8080",
      npm_config_proxy: "http://proxy.invalid:8080",
      GLOBAL_AGENT_HTTP_PROXY: "http://proxy.invalid:8080",
      API_KEY: "test-key",
      KILO_BROWSER_BROKER_TOKEN: "test-token",
      DATABASE_PASSWORD: "test-password",
    })
    const config = options(true, 9222, env, hostProbe)
    expect(config.env).toEqual({ PATH: "/usr/bin", HOME: "/home/test", LANG: "en_US.UTF-8" })
    expect(env.HTTP_PROXY).toBe("http://proxy.invalid:8080")
    expect(config.chromiumSandbox).toBe(true)
    expect(config.headless).toBe(true)
    expect(config.channel).toBe("chrome")
    expect(config.args).not.toContain("--no-sandbox")
  })

  test("forces direct Chromium networking without disabling localhost bypass on capable host", () => {
    const config = options(true, 9222, {}, hostProbe)
    expect(config.args).toEqual([
      "--no-proxy-server",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=9222",
    ])
    expect(config.args?.some((arg) => arg.includes("<-loopback>"))).toBe(false)
  })

  test("uses the same proxy isolation for installed Playwright Chromium on capable host", () => {
    const config = options(false, undefined, { http_proxy: "http://proxy.invalid", PATH: "/bin" }, hostProbe)
    expect(config.channel).toBeUndefined()
    expect(config.chromiumSandbox).toBe(true)
    expect(config.env).toEqual({ PATH: "/bin" })
    expect(config.args).toEqual(["--no-proxy-server"])
  })

  test("disables Chromium sandbox and adds --no-sandbox only when Linux user-namespace sandbox is unavailable", () => {
    const containerConfig = options(
      false,
      9222,
      { HOME: "/home/vscode" },
      {
        ...unprivilegedContainerProbe,
        playwrightExecutablePath: "/home/vscode/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome",
      },
    )
    expect(containerConfig.chromiumSandbox).toBe(false)
    expect(containerConfig.args).toEqual([
      "--no-proxy-server",
      "--no-sandbox",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=9222",
    ])
    expect(containerConfig.executablePath).toBe("/home/vscode/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome")

    const macConfig = options(true, undefined, {}, { platform: "darwin", userNamespaceSandbox: false })
    expect(macConfig.chromiumSandbox).toBe(true)
    expect(macConfig.args).toEqual(["--no-proxy-server"])
  })

  test("detects Linux containers and user-namespace sandbox availability accurately", () => {
    expect(
      isLinuxContainer({
        platform: "linux",
        env: {},
        existsSync: (p) => p === "/.dockerenv",
        readFileSync: () => "",
      }),
    ).toBe(true)
    expect(
      isLinuxContainer({
        platform: "linux",
        env: {},
        existsSync: () => false,
        readFileSync: (p) => (p === "/proc/1/cgroup" ? "0::/docker/abc123\n" : ""),
      }),
    ).toBe(true)
    expect(
      isLinuxContainer({
        platform: "linux",
        env: {},
        existsSync: () => false,
        readFileSync: () => "0::/user.slice/user-1000.slice\n",
      }),
    ).toBe(false)
    expect(
      hasUserNamespaceSandbox({
        platform: "linux",
        existsSync: () => false,
        readFileSync: (p) => (p === "/proc/sys/kernel/unprivileged_userns_clone" ? "0\n" : ""),
      }),
    ).toBe(false)
    expect(
      hasUserNamespaceSandbox({
        platform: "linux",
        existsSync: () => false,
        readFileSync: () => "",
      }),
    ).toBe(true)
  })

  test("discovers newest Playwright Chromium or headless shell when default path is absent", () => {
    const existing = new Set([
      "/home/vscode/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
      "/home/vscode/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome",
      "/home/vscode/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
    ])
    const found = findPlaywrightChromium(
      { HOME: "/home/vscode" },
      {
        platform: "linux",
        existsSync: (p) => existing.has(p),
        readdirSync: () => ["chromium-1243", "chromium-1247", "chromium_headless_shell-1247", "firefox-1572"],
      },
    )
    expect(found).toEqual({
      executablePath: "/home/vscode/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome",
      kind: "chromium",
    })

    const headlessOnly = new Set([
      "/home/vscode/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
    ])
    expect(
      findPlaywrightChromium(
        { HOME: "/home/vscode" },
        {
          platform: "linux",
          existsSync: (p) => headlessOnly.has(p),
          readdirSync: () => ["chromium-1247", "chromium_headless_shell-1247"],
        },
      ),
    ).toEqual({
      executablePath:
        "/home/vscode/.cache/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
      kind: "chromium-headless-shell",
    })

    expect(
      hasSystemChrome(
        {},
        {
          platform: "linux",
          existsSync: (p) => p === "/opt/google/chrome/chrome",
        },
      ),
    ).toBe(true)
    expect(
      hasSystemChrome(
        {},
        {
          platform: "linux",
          existsSync: () => false,
        },
      ),
    ).toBe(false)
  })

  test("prefers probe.env consistently across runtime helpers and probes userns asynchronously", async () => {
    expect(
      hasSystemChrome(
        { CHROME_PATH: "/missing/chrome" },
        {
          platform: "linux",
          env: { CHROME_PATH: "/custom/chrome" },
          existsSync: (p) => p === "/custom/chrome",
        },
      ),
    ).toBe(true)

    expect(
      findPlaywrightChromium(
        { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/missing/pw" },
        {
          platform: "linux",
          env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/custom/pw" },
          existsSync: (p) => p === "/custom/pw",
        },
      ),
    ).toEqual({ executablePath: "/custom/pw", kind: "chromium" })

    const cfg = options(
      true,
      undefined,
      { LANG: "from-arg" },
      { ...hostProbe, env: { LANG: "from-probe", API_KEY: "secret" } },
    )
    expect(cfg.env).toEqual({ LANG: "from-probe" })

    expect(isUnsandboxedPublicAllowed({ KILO_BROWSER_ALLOW_UNSANDBOXED_PUBLIC: "1" })).toBe(true)
    expect(
      isUnsandboxedPublicAllowed(
        { KILO_BROWSER_ALLOW_UNSANDBOXED_PUBLIC: "1" },
        { env: { KILO_BROWSER_ALLOW_UNSANDBOXED_PUBLIC: "0" } },
      ),
    ).toBe(false)

    expect(
      await probeUserNamespaceSandbox({
        platform: "linux",
        existsSync: (p) => p === "/.dockerenv",
        readFileSync: () => "",
      }),
    ).toBe(false)
    expect(
      await probeUserNamespaceSandbox({
        platform: "linux",
        existsSync: () => false,
        readFileSync: () => "",
      }),
    ).toBe(true)
  })
})
