import type { Page } from "playwright";
import type { FetchTransport } from "../types.js";
/**
 * The context stays offline. Only responses supplied here reach the page.
 * Chromium pauses each redirect hop, whereas Playwright routes only see
 * the initial request in a chain.
 */
export declare function installTransport(page: Page, send: FetchTransport, isBlocked: (url: string, resourceType: string) => boolean): Promise<void>;
//# sourceMappingURL=transport.d.ts.map