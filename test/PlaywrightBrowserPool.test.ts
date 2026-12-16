import { beforeEach, describe, expect, it, vi } from "vitest";
import { access } from "node:fs/promises";

const mocks = vi.hoisted(() => {
  const page = {
    close: vi.fn().mockResolvedValue(undefined),
    isClosed: vi.fn().mockReturnValue(false),
    on: vi.fn(),
    route: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockReturnValue("about:blank"),
  };
  const context = {
    browser: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn().mockResolvedValue(page),
    pages: vi.fn().mockReturnValue([page]),
    route: vi.fn().mockResolvedValue(undefined),
  };
  const browser = {
    close: vi.fn().mockResolvedValue(undefined),
    contexts: vi.fn().mockReturnValue([context]),
    isConnected: vi.fn().mockReturnValue(true),
    newContext: vi.fn().mockResolvedValue(context),
    off: vi.fn(),
    on: vi.fn(),
  };
  context.browser.mockReturnValue(browser);
  return {
    browser,
    connectOverCDP: vi.fn().mockResolvedValue(browser),
    context,
    launch: vi.fn(),
    patchrightLaunch: vi.fn().mockResolvedValue(browser),
    patchrightLaunchPersistentContext: vi.fn().mockResolvedValue(context),
    page,
  };
});

vi.mock("playwright", () => ({
  chromium: {
    connectOverCDP: mocks.connectOverCDP,
    launch: mocks.launch,
  },
}));

vi.mock("patchright", () => ({
  chromium: {
    connectOverCDP: mocks.connectOverCDP,
    launch: mocks.patchrightLaunch,
    launchPersistentContext: mocks.patchrightLaunchPersistentContext,
  },
}));

vi.mock("playwright-extra", () => ({
  addExtra: vi.fn(() => ({
    launch: mocks.launch,
    use: vi.fn(),
  })),
}));

vi.mock("puppeteer-extra-plugin-stealth", () => ({
  default: vi.fn(() => ({})),
}));

import { PlaywrightBrowserPool } from "../src/browser/PlaywrightBrowserPool.js";

describe("PlaywrightBrowserPool CDP connections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.browser.contexts.mockReturnValue([mocks.context]);
    mocks.browser.isConnected.mockReturnValue(true);
    mocks.context.pages.mockReturnValue([mocks.page]);
    mocks.page.isClosed.mockReturnValue(false);
    mocks.page.url.mockReturnValue("about:blank");
    mocks.patchrightLaunch.mockResolvedValue(mocks.browser);
    mocks.patchrightLaunchPersistentContext.mockResolvedValue(mocks.context);
  });

  it("should attach to the existing default context instead of launching a browser", async () => {
    const cdpEndpoint = "http://127.0.0.1:9222";
    const cdpConnectionOptions = { headers: { Authorization: "Bearer test" }, timeout: 12_345 };
    const pool = new PlaywrightBrowserPool({
      maxBrowsers: 1,
      healthCheckInterval: 0,
      cdpEndpoint,
      cdpConnectionOptions,
    } as any);

    await pool.initialize();
    const page = await pool.acquirePage();
    await pool.releasePage(page);
    await pool.cleanup();

    expect(mocks.connectOverCDP).toHaveBeenCalledWith(cdpEndpoint, cdpConnectionOptions);
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.context.newPage).not.toHaveBeenCalled();
    expect(mocks.context.close).not.toHaveBeenCalled();
    expect(mocks.browser.close).toHaveBeenCalledTimes(1);
    expect(mocks.context.route).toHaveBeenCalledWith("**/*", expect.any(Function));
  });

  it("should force a single browser connection when CDP is configured", async () => {
    const pool = new PlaywrightBrowserPool({
      healthCheckInterval: 0,
      cdpEndpoint: "http://127.0.0.1:9222",
    });

    await pool.initialize();
    await pool.cleanup();

    expect(mocks.connectOverCDP).toHaveBeenCalledTimes(1);
  });

  it("should leave existing non-blank CDP pages untouched", async () => {
    const externalPage = {
      close: vi.fn().mockResolvedValue(undefined),
      isClosed: vi.fn().mockReturnValue(false),
      url: vi.fn().mockReturnValue("https://example.com/already-open"),
    };
    mocks.context.pages.mockReturnValue([externalPage as any]);
    const pool = new PlaywrightBrowserPool({
      maxBrowsers: 1,
      healthCheckInterval: 0,
      cdpEndpoint: "http://127.0.0.1:9222",
    } as any);

    await pool.initialize();
    const enginePage = await pool.acquirePage();
    await pool.releasePage(enginePage);
    await pool.cleanup();

    expect(mocks.context.newPage).toHaveBeenCalledTimes(1);
    expect(mocks.page.close).toHaveBeenCalledTimes(1);
    expect(externalPage.close).not.toHaveBeenCalled();
  });

  it("should reject a CDP browser with no default context without creating one", async () => {
    mocks.browser.contexts.mockReturnValue([]);
    const pool = new PlaywrightBrowserPool({
      maxBrowsers: 1,
      healthCheckInterval: 0,
      cdpEndpoint: "ws://browser.example/devtools/browser/test",
    } as any);

    await expect(pool.initialize()).rejects.toThrow("did not expose a default context");

    expect(mocks.browser.newContext).not.toHaveBeenCalled();
    expect(mocks.context.close).not.toHaveBeenCalled();
    expect(mocks.browser.close).toHaveBeenCalledTimes(1);
  });

  it("should launch Patchright with a persistent native-viewport context", async () => {
    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      launchOptions: {
        executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      },
      maxBrowsers: 1,
      useHeadedMode: true,
    });

    await pool.initialize();
    await pool.cleanup();

    expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledWith(
      expect.stringContaining("purepage-patchright-"),
      expect.objectContaining({
        executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        headless: false,
        viewport: null,
        ignoreHTTPSErrors: true,
      })
    );
    expect(mocks.patchrightLaunch).not.toHaveBeenCalled();
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.context.route).not.toHaveBeenCalled();
  });

  it.each(["browser disconnect", "page crash"] as const)(
    "should close a failed Patchright instance before creating its replacement after %s",
    async (failure) => {
      const events: string[] = [];
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });

      mocks.patchrightLaunchPersistentContext
        .mockImplementationOnce(async () => {
          events.push("launch-first");
          return mocks.context;
        })
        .mockImplementationOnce(async () => {
          events.push("launch-replacement");
          return mocks.context;
        });
      mocks.context.close.mockImplementationOnce(async () => {
        events.push("close-first");
        await closeGate;
      });

      const pool = new PlaywrightBrowserPool({
        browserDriver: "patchright",
        healthCheckInterval: 0,
        maxBrowsers: 1,
      });

      await pool.initialize();
      const firstProfile = mocks.patchrightLaunchPersistentContext.mock.calls[0][0] as string;

      if (failure === "browser disconnect") {
        const disconnectedHandler = mocks.browser.on.mock.calls.find(
          ([event]) => event === "disconnected"
        )?.[1] as (() => void) | undefined;
        expect(disconnectedHandler).toBeDefined();
        disconnectedHandler?.();
        disconnectedHandler?.();
      } else {
        await pool.acquirePage();
        const crashHandler = mocks.page.on.mock.calls.find(([event]) => event === "crash")?.[1] as
          | (() => void)
          | undefined;
        expect(crashHandler).toBeDefined();
        crashHandler?.();
        crashHandler?.();
      }

      await vi.waitFor(() => expect(mocks.context.close).toHaveBeenCalledTimes(1));
      expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(1);
      releaseClose();
      await vi.waitFor(() => expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(2));

      expect(events.indexOf("close-first")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("launch-replacement")).toBeGreaterThan(events.indexOf("close-first"));
      await expect(access(firstProfile)).rejects.toThrow();

      await pool.cleanup();
    }
  );

  it("should make queued acquisitions wait for disconnect recovery", async () => {
    let rejectInFlightPage!: () => void;
    const inFlightPage = new Promise<void>((resolve) => {
      rejectInFlightPage = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    mocks.context.newPage
      .mockImplementationOnce(async () => {
        await inFlightPage;
        throw new Error("browser disconnected during page creation");
      })
      .mockResolvedValueOnce(mocks.page);
    mocks.context.close.mockImplementationOnce(async () => {
      await closeGate;
    });

    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      maxBrowsers: 1,
    });
    await pool.initialize();

    const firstAcquisition = pool.acquirePage();
    const firstResult = firstAcquisition.catch((error: unknown) => error);
    await vi.waitFor(() => expect(mocks.context.newPage).toHaveBeenCalledTimes(1));
    const queuedAcquisition = pool.acquirePage();

    const disconnectedHandler = mocks.browser.on.mock.calls.find(
      ([event]) => event === "disconnected"
    )?.[1] as (() => void) | undefined;
    expect(disconnectedHandler).toBeDefined();
    disconnectedHandler?.();

    rejectInFlightPage();
    await expect(firstResult).resolves.toBeInstanceOf(Error);
    await vi.waitFor(() => expect(mocks.context.close).toHaveBeenCalledTimes(1));

    const queuedResult = vi.fn();
    void queuedAcquisition.then(queuedResult, queuedResult);
    await Promise.resolve();
    expect(queuedResult).not.toHaveBeenCalled();
    expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(1);

    releaseClose();
    await expect(queuedAcquisition).resolves.toBe(mocks.page);
    expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(2);

    await pool.cleanup();
  });

  it("should finish disconnect cleanup without replacement when pool cleanup starts", async () => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    mocks.context.close.mockImplementationOnce(async () => {
      await closeGate;
    });

    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      maxBrowsers: 1,
    });
    await pool.initialize();
    const firstProfile = mocks.patchrightLaunchPersistentContext.mock.calls[0][0] as string;

    const disconnectedHandler = mocks.browser.on.mock.calls.find(
      ([event]) => event === "disconnected"
    )?.[1] as (() => void) | undefined;
    disconnectedHandler?.();
    await vi.waitFor(() => expect(mocks.context.close).toHaveBeenCalledTimes(1));

    const cleanup = pool.cleanup();
    releaseClose();
    await cleanup;

    expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(1);
    await expect(access(firstProfile)).rejects.toThrow();
  });

  it("should reserve replacement capacity across overlapping recovery and health-check creation", async () => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let releaseReplacementLaunch!: () => void;
    const replacementLaunchGate = new Promise<void>((resolve) => {
      releaseReplacementLaunch = resolve;
    });
    let signalCompetingLaunch!: () => void;
    const competingLaunch = new Promise<void>((resolve) => {
      signalCompetingLaunch = resolve;
    });

    mocks.context.close.mockImplementationOnce(async () => {
      await closeGate;
    });
    mocks.patchrightLaunchPersistentContext
      .mockResolvedValueOnce(mocks.context)
      .mockImplementation(async () => {
        if (mocks.patchrightLaunchPersistentContext.mock.calls.length > 2) {
          signalCompetingLaunch();
        }
        await replacementLaunchGate;
        return mocks.context;
      });

    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      maxBrowsers: 1,
    });
    await pool.initialize();

    const disconnectedHandler = mocks.browser.on.mock.calls.find(
      ([event]) => event === "disconnected"
    )?.[1] as (() => void) | undefined;
    disconnectedHandler?.();
    await vi.waitFor(() => expect(mocks.context.close).toHaveBeenCalledTimes(1));

    const overlappingHealthCheck = (pool as unknown as { healthCheck(): Promise<void> }).healthCheck();
    await vi.waitFor(() => expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(2));

    releaseClose();
    await Promise.race([competingLaunch, new Promise((resolve) => setTimeout(resolve, 50))]);
    releaseReplacementLaunch();
    await overlappingHealthCheck;
    const recoveredPage = await pool.acquirePage();

    expect(mocks.patchrightLaunchPersistentContext).toHaveBeenCalledTimes(2);
    expect(pool.getMetrics()).toHaveLength(1);
    expect(pool.getMetrics().length).toBeLessThanOrEqual(1);

    await pool.releasePage(recoveredPage);
    await pool.cleanup();
  });

  it("should close only the persistent context during Patchright cleanup", async () => {
    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      maxBrowsers: 1,
    });

    await pool.initialize();
    await pool.cleanup();

    expect(mocks.context.close).toHaveBeenCalledTimes(1);
    expect(mocks.browser.close).not.toHaveBeenCalled();
  });

  it("should close the browser when persistent-context cleanup fails", async () => {
    mocks.context.close.mockRejectedValueOnce(new Error("context close failed"));
    const pool = new PlaywrightBrowserPool({
      browserDriver: "patchright",
      healthCheckInterval: 0,
      maxBrowsers: 1,
    });

    await pool.initialize();
    await pool.cleanup();

    expect(mocks.context.close).toHaveBeenCalledTimes(1);
    expect(mocks.browser.close).toHaveBeenCalledTimes(1);
  });
});

describe("isolated browser contexts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.launch.mockResolvedValue(mocks.browser);
  });

  it.each([{ browserDriver: "patchright" as const }, { cdpEndpoint: "http://browser.test" }])(
    "should reject shared browsers with isolation %o",
    (config) => {
      expect(() => new PlaywrightBrowserPool({ ...config, isolateBrowserContexts: true })).toThrow(/local Playwright/);
    }
  );

  it("should close isolated contexts even if a page closes first", async () => {
    const pool = new PlaywrightBrowserPool({ maxBrowsers: 1, healthCheckInterval: 0, isolateBrowserContexts: true });
    try {
      await pool.initialize();
      const page = await pool.acquirePage();
      const close = mocks.page.on.mock.calls.find(([event]) => event === "close")![1];
      mocks.page.isClosed.mockReturnValue(true);
      close();
      await pool.releasePage(page);
      expect(mocks.context.close).toHaveBeenCalledOnce();
      expect(mocks.browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ ignoreHTTPSErrors: false }));
    } finally {
      mocks.page.isClosed.mockReturnValue(false);
      await pool.cleanup();
    }
  });

  it("should retire the browser if disposal of an isolated context fails", async () => {
    const pool = new PlaywrightBrowserPool({ maxBrowsers: 1, healthCheckInterval: 0, isolateBrowserContexts: true });
    try {
      await pool.initialize();
      const page = await pool.acquirePage();
      mocks.context.close.mockRejectedValueOnce(new Error("failed to dispose"));
      await pool.releasePage(page);
      await vi.waitFor(() => expect(mocks.browser.close).toHaveBeenCalledOnce());
    } finally {
      await pool.cleanup();
    }
  });

  it.each(["creation", "routing", "transport"])(
    "should keep other renders alive after isolated %s fails",
    async (stage) => {
      const pool = new PlaywrightBrowserPool({ maxBrowsers: 1, healthCheckInterval: 0, isolateBrowserContexts: true });
      const failed = {
        ...mocks.context,
        close: vi.fn().mockResolvedValue(undefined),
        route: vi.fn().mockRejectedValue(new Error("routing failed")),
        routeWebSocket: vi.fn(),
        newPage: vi.fn(async () => ({ ...mocks.page, context: () => failed })),
        newCDPSession: vi.fn().mockRejectedValue(new Error("transport failed")),
      };
      try {
        await pool.initialize();
        const active = await pool.acquirePage();
        if (stage === "creation") mocks.browser.newContext.mockRejectedValueOnce(new Error("creation failed"));
        else mocks.browser.newContext.mockResolvedValueOnce(failed);
        await expect(pool.acquirePage(stage === "transport" ? vi.fn() : undefined)).rejects.toThrow(stage + " failed");
        expect(failed.close).toHaveBeenCalledTimes(stage === "creation" ? 0 : 1);
        expect(mocks.context.close).not.toHaveBeenCalled();
        expect(pool.getMetrics()).toMatchObject([{ activePages: 1, isHealthy: true }]);
        await pool.releasePage(active);
        expect(mocks.context.close).toHaveBeenCalledOnce();
        expect(mocks.launch).toHaveBeenCalledOnce();
      } finally {
        await pool.cleanup();
      }
    }
  );

  it("should apply domain globs before allowing a resource", async () => {
    const pool = new PlaywrightBrowserPool({
      maxBrowsers: 1,
      healthCheckInterval: 0,
      blockedDomains: ["*.assets.test"],
    });
    try {
      await pool.initialize();
      const route = mocks.context.route.mock.calls[0][1];
      const abort = vi.fn();
      await route({
        request: () => ({ url: () => "https://cdn.assets.test/site.js", resourceType: () => "script" }),
        abort,
        continue: vi.fn(),
      });
      const proceed = vi.fn();
      await route({
        request: () => ({ url: () => "https://cdn.assets.test.example/site.js", resourceType: () => "script" }),
        abort,
        continue: proceed,
      });
      expect(abort).toHaveBeenCalledOnce();
      expect(proceed).toHaveBeenCalledOnce();
    } finally {
      await pool.cleanup();
    }
  });
});
