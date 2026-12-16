// Import chromium directly from playwright
import {
  chromium as playwrightChromiumLauncher,
  Browser as PlaywrightBrowserType,
  ChromiumBrowser as PlaywrightChromiumBrowserInstanceType,
  BrowserContext,
  Page,
  Route,
  LaunchOptions,
  BrowserType as PlaywrightBrowserLauncherType,
} from "playwright";
import { createDomainMatcher, FAST_MODE_RESOURCES } from "./request-filter.js";
import { installTransport } from "./transport.js";
import type { FetchTransport, BrowserMetrics, CDPConnectionOptions, PlaywrightBrowserDriver } from "../types.js";
import UserAgent from "user-agents";
import { v4 as uuidv4 } from "uuid";
import PQueue from "p-queue";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Import addExtra from playwright-extra
import { addExtra } from "playwright-extra";
// Import PuppeteerExtraPlugin type (base type for stealth plugin)
import type { PuppeteerExtraPlugin } from "puppeteer-extra-plugin";

// Interface to describe the augmented Chromium LAUNCHER from playwright-extra
// It extends the generic BrowserType launcher and adds the .use() method.
interface AugmentedChromiumLauncher extends PlaywrightBrowserLauncherType<PlaywrightChromiumBrowserInstanceType> {
  use(plugin: PuppeteerExtraPlugin): this;
}

let augmentedLauncher: AugmentedChromiumLauncher;
let stealthPlugin: PuppeteerExtraPlugin;

// Asynchronous function to load dependencies (now mainly for stealth plugin)
async function loadDependencies() {
  if (!augmentedLauncher) {
    // addExtra takes the original launcher and returns an augmented version.
    // The original playwrightChromiumLauncher is of type BrowserType<ChromiumBrowser>.
    // addExtra itself doesn't change this base type in a way TS immediately understands for .use,
    // so we cast after applying the plugin.
    const tempLauncher = addExtra(playwrightChromiumLauncher);
    stealthPlugin = (await import("puppeteer-extra-plugin-stealth")).default();
    tempLauncher.use(stealthPlugin); // Apply plugin
    augmentedLauncher = tempLauncher as AugmentedChromiumLauncher; // Cast to our augmented type
  }
}

async function loadPatchrightLauncher(): Promise<AugmentedChromiumLauncher> {
  const { chromium } = await import("patchright");
  return chromium as unknown as AugmentedChromiumLauncher;
}

// Define structure for browser instance managed by this pool -- THIS INTERFACE IS NO LONGER USED AND CAN BE REMOVED
/*
interface PlaywrightBrowserInstance {
  id: string;
  browser: PlaywrightBrowserType;
  context: BrowserContext;
  pages: Set<Page>;
  metrics: BrowserMetrics;
  isHealthy: boolean;
  disconnectedHandler: () => void;
}
*/

class ManagedBrowserInstance {
  public readonly id: string;
  public browser!: PlaywrightBrowserType;
  private context?: BrowserContext;
  private readonly isolatedContexts = new Map<Page, BrowserContext>();
  public readonly pages: Set<Page> = new Set();
  public readonly metrics: BrowserMetrics;
  public isHealthy: boolean = true;
  private disconnectedHandler?: () => void;

  private readonly useHeadedMode: boolean;
  private readonly isDomainBlocked: (url: string) => boolean;
  private readonly blockedResourceTypes: string[];
  private readonly proxyConfig?: { server: string; username?: string; password?: string };
  private readonly onDisconnect: (instanceId: string) => void;
  private readonly launchOptions?: LaunchOptions;
  private readonly cdpEndpoint?: string;
  private readonly cdpConnectionOptions?: CDPConnectionOptions;
  private readonly browserDriver: PlaywrightBrowserDriver;
  private readonly isolateBrowserContexts: boolean;
  private readonly connectedOverCDP: boolean;
  private persistentUserDataDir?: string;

  constructor(config: {
    useHeadedMode: boolean;
    isDomainBlocked: (url: string) => boolean;
    blockedResourceTypes: string[];
    proxyConfig?: { server: string; username?: string; password?: string };
    onDisconnect: (instanceId: string) => void;
    launchOptions?: LaunchOptions;
    cdpEndpoint?: string;
    cdpConnectionOptions?: CDPConnectionOptions;
    browserDriver: PlaywrightBrowserDriver;
    isolateBrowserContexts: boolean;
  }) {
    this.id = uuidv4();
    this.useHeadedMode = config.useHeadedMode;
    this.isDomainBlocked = config.isDomainBlocked;
    this.blockedResourceTypes = config.blockedResourceTypes;
    this.proxyConfig = config.proxyConfig;
    this.onDisconnect = config.onDisconnect;
    this.launchOptions = config.launchOptions;
    this.cdpEndpoint = config.cdpEndpoint;
    this.cdpConnectionOptions = config.cdpConnectionOptions;
    this.browserDriver = config.browserDriver;
    this.isolateBrowserContexts = config.isolateBrowserContexts;
    this.connectedOverCDP = Boolean(config.cdpEndpoint);

    const now = new Date();
    this.metrics = {
      id: this.id,
      pagesCreated: 0,
      activePages: 0,
      lastUsed: now,
      errors: 0,
      createdAt: now,
      isHealthy: true,
    };
  }

  async initialize(): Promise<void> {
    const defaultLaunchArgs = [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-accelerated-2d-canvas",
      "--no-first-run",
      "--no-zygote",
      "--disable-gpu",
      "--mute-audio",
      "--disable-background-networking",
    ];

    // Patchright already adjusts Chromium's launch flags, so avoid adding the
    // standard pool's automation-oriented defaults on that path.
    const mergedLaunchOptions: LaunchOptions =
      this.browserDriver === "patchright"
        ? {
            headless: !this.useHeadedMode,
            proxy: this.proxyConfig,
            ...this.launchOptions,
          }
        : {
            headless: !this.useHeadedMode,
            args: [...defaultLaunchArgs],
            proxy: this.proxyConfig,
            ...this.launchOptions,
          };

    // If user-provided launchOptions include args, ensure they are merged, not just replaced.
    // User args should ideally be additive or replace specific conflicting args intelligently.
    // For simplicity, we'll concatenate and de-duplicate, giving preference to user args for duplicates if any.
    if (this.browserDriver === "playwright" && this.launchOptions?.args) {
      mergedLaunchOptions.args = Array.from(new Set([...defaultLaunchArgs, ...this.launchOptions.args]));
    }
    // Explicitly set headless from this.launchOptions if provided, otherwise default based on this.useHeadedMode
    if (this.launchOptions && typeof this.launchOptions.headless === "boolean") {
      mergedLaunchOptions.headless = this.launchOptions.headless;
    }

    const directLauncher =
      this.browserDriver === "patchright" ? await loadPatchrightLauncher() : playwrightChromiumLauncher;

    if (this.cdpEndpoint) {
      this.browser = await directLauncher.connectOverCDP(this.cdpEndpoint, this.cdpConnectionOptions);
      const defaultContext = this.browser.contexts()[0];
      if (!defaultContext) {
        throw new Error("The CDP browser did not expose a default context.");
      }
      this.context = defaultContext;
    } else {
      if (this.browserDriver === "playwright") {
        await loadDependencies();
      }
      const launchDriver = this.browserDriver === "patchright" ? directLauncher : augmentedLauncher;
      if (this.browserDriver === "patchright") {
        this.persistentUserDataDir = await mkdtemp(join(tmpdir(), "purepage-patchright-"));
        const persistentOptions = {
          ...mergedLaunchOptions,
          viewport: null,
          ignoreHTTPSErrors: true,
        } as Parameters<typeof launchDriver.launchPersistentContext>[1];
        this.context = await launchDriver.launchPersistentContext(this.persistentUserDataDir, persistentOptions);
        const persistentBrowser = this.context.browser();
        if (!persistentBrowser) {
          throw new Error("The Patchright persistent context did not expose its browser.");
        }
        this.browser = persistentBrowser;
      } else {
        this.browser = await launchDriver.launch(mergedLaunchOptions);
        if (!this.isolateBrowserContexts) this.context = await this.createContext("shared");
      }
    }

    if (this.browserDriver === "playwright" && this.context) {
      await this.context.route("**/*", (route: Route) => this.routeRequest(route));
    }

    this.disconnectedHandler = () => {
      if (this.isHealthy) {
        this.isHealthy = false;
        this.metrics.isHealthy = false;
        console.warn(`ManagedBrowserInstance ${this.id} disconnected unexpectedly.`);
        this.onDisconnect(this.id); // Notify pool
      }
    };
    this.browser.on("disconnected", this.disconnectedHandler);
    this.isHealthy = true; // Mark as healthy after successful initialization
  }

  private createContext(mode: "shared" | "isolated" | "offline"): Promise<BrowserContext> {
    return this.browser.newContext({
      userAgent: new UserAgent().toString(),
      viewport: {
        width: 1280 + Math.floor(Math.random() * 120),
        height: 720 + Math.floor(Math.random() * 80),
      },
      javaScriptEnabled: true,
      ignoreHTTPSErrors: mode === "shared",
      offline: mode === "offline",
      serviceWorkers: mode === "shared" ? "allow" : "block",
    });
  }

  private isBlocked(url: string, resourceType: string): boolean {
    return this.isDomainBlocked(url) || this.blockedResourceTypes.includes(resourceType);
  }

  private async routeRequest(route: Route): Promise<void> {
    const request = route.request();
    const url = request.url();
    const resourceType = request.resourceType();
    try {
      if (this.isBlocked(url, resourceType)) {
        await route.abort("aborted");
      } else {
        await route.continue();
      }
    } catch (routeError: unknown) {
      const message = routeError instanceof Error ? routeError.message : String(routeError);
      console.debug(
        `Error in ManagedBrowserInstance (${this.id}) route interceptor for URL ${url}: ${message}. Request continued.`,
        routeError instanceof Error ? routeError : undefined
      );
      await route.continue();
    }
  }

  canCreateMorePages(maxPagesPerContext: number): boolean {
    return this.isHealthy && this.pages.size < maxPagesPerContext;
  }

  async acquirePage(send?: FetchTransport, fastMode = false): Promise<Page> {
    if (!this.isHealthy) {
      throw new Error(`Browser instance ${this.id} is not healthy.`);
    }
    const perCall = Boolean(send) || this.isolateBrowserContexts;
    let isolated: BrowserContext | undefined;
    try {
      if (perCall) {
        isolated = await this.createContext(send ? "offline" : "isolated");
        if (send) {
          await isolated.routeWebSocket("**/*", (socket) => socket.close());
        } else {
          await isolated.route("**/*", (route) => this.routeRequest(route));
        }
      }
      const context = isolated ?? this.context;
      if (!context) throw new Error("Missing browser context");
      const reusableBlankPage = this.connectedOverCDP
        ? context.pages().find((candidate) => candidate.url() === "about:blank" && !this.pages.has(candidate))
        : undefined;
      const page = reusableBlankPage || (await context.newPage());
      if (send) {
        await installTransport(
          page,
          send,
          (url, type) => this.isBlocked(url, type) || (fastMode && FAST_MODE_RESOURCES.includes(type))
        );
      }
      if (isolated) this.isolatedContexts.set(page, isolated);
      this.pages.add(page);
      this.metrics.pagesCreated++;
      this.metrics.activePages = this.pages.size;
      this.metrics.lastUsed = new Date();

      page.on("close", () => {
        // Keep ownership until releasePage disposes the whole context.
        if (this.isolatedContexts.has(page)) return;
        this.pages.delete(page);
        this.metrics.activePages = this.pages.size;
        this.metrics.lastUsed = new Date();
      });

      page.on("crash", () => {
        if (!this.isHealthy) return;
        console.warn(`Page crashed in instance ${this.id}, URL: ${page.url()}`);
        this.metrics.errors++;
        if (!this.isolatedContexts.has(page)) this.pages.delete(page);
        this.metrics.activePages = this.pages.size;
        this.isHealthy = false; // Mark instance as unhealthy due to page crash
        this.metrics.isHealthy = false;
        this.onDisconnect(this.id); // Trigger pool's handling for unhealthy instance
      });

      return page;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      let retire = !perCall || !this.browser.isConnected();
      if (isolated) {
        try {
          await isolated.close();
        } catch {
          retire = true;
        }
      }
      console.error(`Failed to create new page in instance ${this.id}: ${message}`, error);
      // Failed per-call setup does not invalidate other pages on this browser.
      this.metrics.errors++;
      if (this.isHealthy && retire) {
        this.isHealthy = false;
        this.metrics.isHealthy = false;
        this.onDisconnect(this.id);
      }
      throw new Error(`Failed to create new page in instance ${this.id}: ${message}`);
    }
  }

  async releasePage(page: Page): Promise<void> {
    if (!this.pages.has(page)) return;
    const isolated = this.isolatedContexts.get(page);
    this.isolatedContexts.delete(page);
    if (isolated || !page.isClosed()) {
      try {
        if (isolated) await isolated.close();
        else await page.close();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Error closing page in instance ${this.id}: ${message}`, error);
        this.metrics.errors++;
        if (isolated && this.isHealthy) {
          // A failed disposal leaves the context alive. Retire its owner.
          this.isHealthy = false;
          this.metrics.isHealthy = false;
          this.pages.delete(page);
          this.onDisconnect(this.id);
        }
      }
    }
    this.pages.delete(page);
    this.metrics.activePages = this.pages.size;
    this.metrics.lastUsed = new Date();
  }

  checkHealth(now: Date, maxBrowserAgeMs: number, maxIdleTimeMs: number): { shouldRemove: boolean; reason: string } {
    if (!this.isHealthy) {
      return { shouldRemove: true, reason: "already marked unhealthy" };
    }
    if (!this.browser.isConnected()) {
      this.isHealthy = false;
      this.metrics.isHealthy = false;
      return { shouldRemove: true, reason: "browser disconnected" };
    }
    if (
      !this.connectedOverCDP &&
      maxBrowserAgeMs > 0 &&
      now.getTime() - this.metrics.createdAt.getTime() > maxBrowserAgeMs
    ) {
      return { shouldRemove: true, reason: "max age reached" };
    }
    if (
      !this.connectedOverCDP &&
      this.pages.size === 0 &&
      maxIdleTimeMs > 0 &&
      now.getTime() - this.metrics.lastUsed.getTime() > maxIdleTimeMs
    ) {
      return { shouldRemove: true, reason: "idle timeout" };
    }
    return { shouldRemove: false, reason: "" };
  }

  async close(reason?: string): Promise<void> {
    this.isHealthy = false;
    this.metrics.isHealthy = false;
    console.log(`Closing browser instance ${this.id}, reason: ${reason || "cleanup"}`);
    if (this.browser) {
      if (this.disconnectedHandler) {
        this.browser.off("disconnected", this.disconnectedHandler);
      }
      await Promise.allSettled(Array.from(this.pages).map((page) => this.releasePage(page)));
      this.pages.clear();
      let contextClosed = false;
      if (!this.connectedOverCDP && this.context) {
        try {
          await this.context.close();
          contextClosed = true;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`Error closing context for instance ${this.id}: ${message}`, error);
        }
      }
      if (!this.persistentUserDataDir || !contextClosed) {
        try {
          await this.browser.close();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`Error closing browser for instance ${this.id}: ${message}`, error);
        }
      }
    }
    if (this.persistentUserDataDir) {
      try {
        await rm(this.persistentUserDataDir, { recursive: true, force: true });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Error removing Patchright profile ${this.persistentUserDataDir}: ${message}`);
      } finally {
        this.persistentUserDataDir = undefined;
      }
    }
  }
}

/**
 * Manages a pool of Playwright Browser instances for efficient reuse.
 */
export class PlaywrightBrowserPool {
  private pool: Set<ManagedBrowserInstance> = new Set();
  private readonly maxBrowsers: number;
  private readonly maxPagesPerContext: number;
  private readonly maxBrowserAge: number;
  private readonly healthCheckInterval: number;
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private readonly maxIdleTime: number;
  private isCleaningUp: boolean = false;
  private readonly useHeadedMode: boolean;
  private readonly isDomainBlocked: (url: string) => boolean;
  private readonly blockedResourceTypes: string[];
  private readonly proxyConfig?: {
    server: string;
    username?: string;
    password?: string;
  };
  private readonly launchOptions?: LaunchOptions;
  private readonly cdpEndpoint?: string;
  private readonly cdpConnectionOptions?: CDPConnectionOptions;
  private readonly browserDriver: PlaywrightBrowserDriver;
  private readonly isolateBrowserContexts: boolean;

  private static readonly DEFAULT_BLOCKED_DOMAINS: string[] = [
    "doubleclick.net",
    "google-analytics.com",
    "googletagmanager.com",
    "googlesyndication.com",
    "googleadservices.com",
    "adservice.google.com",
    "facebook.net",
    "fbcdn.net",
    "connect.facebook.net",
    "ads-twitter.com",
    "platform.twitter.com",
    "analytics.tiktok.com",
    "ads.tiktok.com",
    "amazon-adsystem.com",
    "adnxs.com",
    "criteo.com",
    "scorecardresearch.com",
    "quantserve.com",
    "rubiconproject.com",
    "pubmatic.com",
    "taboola.com",
    "outbrain.com",
  ];
  private static readonly DEFAULT_BLOCKED_RESOURCE_TYPES = ["image", "font", "media", "websocket"];

  // The acquireQueue is used to serialize all page acquisition requests.
  // With concurrency: 1, it ensures that operations for finding/creating browser instances
  // and then acquiring a page from an instance are processed one at a time.
  // This prevents race conditions when checking pool capacity, creating new browser instances,
  // or selecting an instance from the pool, thus maintaining a consistent state for the pool.
  private readonly acquireQueue: PQueue = new PQueue({ concurrency: 1 });
  // Every capacity check and browser launch runs through this queue. Holding
  // the reservation until the initialized instance is added prevents recovery,
  // acquisition, initialization, and health checks from overfilling the pool.
  private readonly creationQueue: PQueue = new PQueue({ concurrency: 1 });
  private readonly pendingRecoveryInstances: Set<ManagedBrowserInstance> = new Set();
  private recoveryBarrier: Promise<void> | null = null;

  constructor(
    config: {
      maxBrowsers?: number;
      maxPagesPerContext?: number;
      maxBrowserAge?: number;
      healthCheckInterval?: number;
      useHeadedMode?: boolean;
      blockedDomains?: string[];
      blockedResourceTypes?: string[];
      proxy?: { server: string; username?: string; password?: string };
      maxIdleTime?: number;
      launchOptions?: LaunchOptions;
      cdpEndpoint?: string;
      cdpConnectionOptions?: CDPConnectionOptions;
      browserDriver?: PlaywrightBrowserDriver;
      isolateBrowserContexts?: boolean;
    } = {}
  ) {
    this.maxBrowsers = config.cdpEndpoint ? 1 : (config.maxBrowsers ?? 2);
    this.maxPagesPerContext = config.maxPagesPerContext ?? 6;
    this.maxBrowserAge = config.maxBrowserAge ?? 20 * 60 * 1000;
    this.healthCheckInterval = config.healthCheckInterval ?? 60 * 1000;
    this.useHeadedMode = config.useHeadedMode ?? false;
    this.maxIdleTime = config.maxIdleTime ?? 5 * 60 * 1000;
    this.isDomainBlocked = createDomainMatcher(
      config.blockedDomains && config.blockedDomains.length > 0
        ? config.blockedDomains
        : PlaywrightBrowserPool.DEFAULT_BLOCKED_DOMAINS
    );
    this.blockedResourceTypes =
      config.blockedResourceTypes && config.blockedResourceTypes.length > 0
        ? config.blockedResourceTypes
        : PlaywrightBrowserPool.DEFAULT_BLOCKED_RESOURCE_TYPES;
    this.proxyConfig = config.proxy;
    this.launchOptions = config.launchOptions;
    this.cdpEndpoint = config.cdpEndpoint;
    this.cdpConnectionOptions = config.cdpConnectionOptions;
    this.browserDriver = config.browserDriver ?? "playwright";
    this.isolateBrowserContexts = config.isolateBrowserContexts ?? false;
    if (this.isolateBrowserContexts && (this.cdpEndpoint || this.browserDriver !== "playwright")) {
      throw new Error("Isolated contexts require a local Playwright browser");
    }
  }

  public async initialize(): Promise<void> {
    if (this.browserDriver === "playwright" && !this.cdpEndpoint) {
      await loadDependencies();
    }
    if (this.isCleaningUp) return;
    await this.ensureMinimumInstances();
    this.scheduleHealthCheck();
  }

  private scheduleHealthCheck(): void {
    if (this.isCleaningUp) return;
    if (this.healthCheckTimer) {
      clearTimeout(this.healthCheckTimer);
    }
    if (this.healthCheckInterval > 0) {
      this.healthCheckTimer = setTimeout(() => {
        this.healthCheck().catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            `Scheduled PlaywrightBrowserPool health check process encountered an error: ${message}`,
            err instanceof Error ? err : undefined
          );
        });
      }, this.healthCheckInterval);
    }
  }

  private async ensureMinimumInstances(): Promise<void> {
    return this.creationQueue.add(async () => {
      if (this.isCleaningUp) return;
      let initializationError: unknown;
      while (!this.isCleaningUp && this.pool.size < this.maxBrowsers) {
        try {
          await this.createBrowserInstanceWithReservedCapacity();
        } catch (error: unknown) {
          initializationError = error;
          break;
        }
      }
      if (this.pool.size === 0 && initializationError) {
        throw initializationError;
      }
    }) as Promise<void>;
  }

  private async createBrowserInstanceIfCapacity(): Promise<ManagedBrowserInstance | null> {
    return this.creationQueue.add(async () => {
      if (this.isCleaningUp || this.pool.size >= this.maxBrowsers) return null;
      return this.createBrowserInstanceWithReservedCapacity();
    }) as Promise<ManagedBrowserInstance | null>;
  }

  private async createBrowserInstanceWithReservedCapacity(): Promise<ManagedBrowserInstance> {
    if (this.browserDriver === "playwright" && !this.cdpEndpoint) {
      await loadDependencies();
    }
    const instance = new ManagedBrowserInstance({
      useHeadedMode: this.useHeadedMode,
      isDomainBlocked: this.isDomainBlocked,
      blockedResourceTypes: this.blockedResourceTypes,
      proxyConfig: this.proxyConfig,
      launchOptions: this.launchOptions,
      cdpEndpoint: this.cdpEndpoint,
      cdpConnectionOptions: this.cdpConnectionOptions,
      browserDriver: this.browserDriver,
      isolateBrowserContexts: this.isolateBrowserContexts,
      onDisconnect: (instanceId) => {
        this.handleUnexpectedDisconnect(instanceId);
      },
    });
    try {
      await instance.initialize();
    } catch (error: unknown) {
      await instance.close("initialization failed");
      throw error;
    }
    if (this.isCleaningUp) {
      await instance.close("pool cleanup during initialization");
      throw new Error("Pool is shutting down.");
    }
    this.pool.add(instance);
    return instance;
  }

  private handleUnexpectedDisconnect(instanceId: string): void {
    if (this.isCleaningUp) return;

    const instanceToRemove = [...this.pool].find((instance) => instance.id === instanceId);
    if (!instanceToRemove) return;

    // Release pool capacity before queued acquisitions get a chance to inspect
    // it. The recovery barrier below keeps those acquisitions from racing the
    // asynchronous close and replacement.
    this.pool.delete(instanceToRemove);
    this.pendingRecoveryInstances.add(instanceToRemove);
    console.warn(`Removed disconnected instance ${instanceId} from pool.`);
    this.startRecovery();
  }

  private startRecovery(): void {
    if (this.recoveryBarrier) return;

    const recovery = this.recoverDisconnectedInstances().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error recovering disconnected browser instances: ${message}`, error);
    });
    this.recoveryBarrier = recovery;

    void recovery.then(() => {
      if (this.recoveryBarrier !== recovery) return;
      this.recoveryBarrier = null;
      if (this.pendingRecoveryInstances.size > 0) {
        this.startRecovery();
      }
    });
  }

  private async recoverDisconnectedInstances(): Promise<void> {
    while (this.pendingRecoveryInstances.size > 0) {
      const instancesToClose = [...this.pendingRecoveryInstances];
      this.pendingRecoveryInstances.clear();
      await Promise.allSettled(
        instancesToClose.map((instance) => instance.close(`instance ${instance.id} disconnected`))
      );
    }

    if (!this.isCleaningUp) {
      await this.ensureMinimumInstances();
    }
  }

  private async waitForRecovery(): Promise<void> {
    while (this.recoveryBarrier) {
      await this.recoveryBarrier;
    }
  }

  public acquirePage(send?: FetchTransport, fastMode = false): Promise<Page> {
    return this.acquireQueue.add(async () => {
      await this.waitForRecovery();
      if (this.isCleaningUp) {
        throw new Error("Pool is shutting down.");
      }

      let bestInstance: ManagedBrowserInstance | null = null;

      // Try to find an existing healthy instance that can create more pages
      for (const instance of this.pool) {
        if (instance.canCreateMorePages(this.maxPagesPerContext)) {
          if (!bestInstance || instance.pages.size < bestInstance.pages.size) {
            bestInstance = instance;
          }
        }
      }

      // If no suitable existing instance, reserve capacity and create one.
      // The creation queue rechecks capacity after any overlapping launch.
      if (!bestInstance) {
        try {
          bestInstance = await this.createBrowserInstanceIfCapacity();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Failed to create new browser instance during page acquisition: ${message}`, error);
          // Don't re-throw immediately, try checking existing pool members again in case one became available
        }
      }

      // If still no instance (either creation failed or pool was full and no suitable instance found), re-check pool
      // This also covers the case where createBrowserInstance succeeded and bestInstance is now set.
      if (!bestInstance) {
        for (const instance of this.pool) {
          if (instance.canCreateMorePages(this.maxPagesPerContext)) {
            if (!bestInstance || instance.pages.size < bestInstance.pages.size) {
              bestInstance = instance;
            }
          }
        }
      }

      if (!bestInstance) {
        // After all attempts, if still no instance, then throw.
        throw new Error("Failed to acquire Playwright page: No available or creatable healthy browser instance.");
      }

      // Now, bestInstance should be a valid ManagedBrowserInstance
      try {
        const page = await bestInstance.acquirePage(send, fastMode);
        // page.on('close') and page.on('crash') are handled within ManagedBrowserInstance.acquirePage()
        return page;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `Failed to acquire page from instance ${bestInstance.id} (it might have become unhealthy): ${message}`,
          error
        );
        throw new Error(`Failed to acquire page from instance ${bestInstance.id}: ${message}`); // Re-throw to signal failure to the caller
      }
    }) as Promise<Page>;
  }

  private async healthCheck(): Promise<void> {
    if (this.isCleaningUp) return;

    const now = new Date();
    const instancesToRemove: ManagedBrowserInstance[] = [];

    for (const instance of this.pool) {
      const healthStatus = instance.checkHealth(now, this.maxBrowserAge, this.maxIdleTime);
      if (healthStatus.shouldRemove) {
        // Mark for removal, but don't modify the set while iterating
        instancesToRemove.push(instance);
        console.log(`Instance ${instance.id} marked for removal due to health check: ${healthStatus.reason}`);
      } else {
        // Ensure instance.isHealthy and metrics.isHealthy are up-to-date if checkHealth didn't mark for removal
        // (e.g. if it was previously unhealthy but now browser.isConnected() is true again - unlikely but good to be robust)
        instance.isHealthy = instance.browser.isConnected();
        instance.metrics.isHealthy = instance.isHealthy;
      }
    }

    // Close and remove unhealthy/aged/idle instances
    if (instancesToRemove.length > 0) {
      const removalPromises = instancesToRemove.map(
        (instance) => this.closeAndRemoveInstance(instance, `health check: ${instance.metrics.id} failed`) // Using metrics.id in reason might be redundant
      );
      await Promise.allSettled(removalPromises);
    }

    try {
      await this.ensureMinimumInstances(); // Ensure minimum instances after potential removals
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error ensuring minimum instances during health check: ${message}`, error);
    }
    this.scheduleHealthCheck(); // Reschedule the next health check
  }

  private async closeAndRemoveInstance(instance: ManagedBrowserInstance, reason?: string): Promise<void> {
    const removed = this.pool.delete(instance);
    if (!removed) return; // Instance was not in the pool or already removed

    // The ManagedBrowserInstance is responsible for its own internal cleanup, including listeners.
    await instance.close(reason);
  }

  public async releasePage(page: Page): Promise<void> {
    if (!page) return;

    let ownerInstance: ManagedBrowserInstance | undefined;
    for (const instance of this.pool) {
      if (instance.pages.has(page)) {
        ownerInstance = instance;
        break;
      }
    }

    if (ownerInstance) {
      try {
        // ManagedBrowserInstance.releasePage will handle closing the page and updating its own metrics.
        await ownerInstance.releasePage(page);
      } catch (error: unknown) {
        // If releasePage in ManagedBrowserInstance itself throws (e.g., error during page.close()),
        // that method should handle marking the instance as unhealthy if necessary.
        // Log here for pool-level visibility.
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Error while instance ${ownerInstance.id} was releasing page: ${message}`, error);
        // The instance's own error handling (e.g. in acquirePage or crash handler) should trigger onDisconnect
        // if the instance becomes critically unhealthy.
      }
    } else if (!page.isClosed()) {
      // Page not found in any managed instance, try to close it as a orphaned page.
      try {
        await page.close();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Error closing an orphaned page (not found in any pool instance): ${message}`, error);
      }
    }
  }

  public async cleanup(): Promise<void> {
    if (this.isCleaningUp) return;
    this.isCleaningUp = true;

    if (this.healthCheckTimer) {
      clearTimeout(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
    this.acquireQueue.clear();
    await this.acquireQueue.onIdle();
    await this.waitForRecovery();
    await this.creationQueue.onIdle();

    // Create a copy of the pool to iterate over, as closeAndRemoveInstance modifies the original set.
    const instancesToClose = Array.from(this.pool);
    const closePromises = instancesToClose.map((instance) => this.closeAndRemoveInstance(instance, "pool cleanup"));

    this.pool.clear(); // Clear the main pool set immediately
    await Promise.allSettled(closePromises);
    this.isCleaningUp = false;
  }

  public getMetrics(): BrowserMetrics[] {
    return [...this.pool].map((instance) => instance.metrics);
  }
}
