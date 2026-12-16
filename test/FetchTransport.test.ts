// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { FetchEngine, HybridEngine } from "../src/index.js";

const url = "https://library.test/article";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("per-call transport", () => {
  it("should keep concurrent retries on their original transport and preserve bytes", async () => {
    const ordinary = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", ordinary);
    const engine = new HybridEngine();
    const pdf = (byte: number) => new Response(Uint8Array.of(byte), { headers: { "content-type": "application/pdf" } });
    const first = vi.fn().mockRejectedValueOnce(new Error("Interrupted")).mockResolvedValueOnce(pdf(255));
    const second = vi.fn(async () => pdf(0));
    const results = await Promise.all([first, second].map((fetch) => engine.fetchContent(url, { fetch })));
    expect(results.map((r) => r.content)).toEqual([Buffer.from([255]), Buffer.from([0])]);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledOnce();
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("should pass headers and a timeout signal to HTML requests and stop on 404", async () => {
    const ordinary = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", ordinary);
    const send = vi.fn(async () => new Response(null, { status: 404 }));
    const engine = new HybridEngine({ headers: { accept: "text/html" } });
    await expect(engine.fetchHTML(url, { fetch: send, headers: { lang: "en" } })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(send).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        headers: expect.objectContaining({ accept: "text/html", lang: "en" }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("should return the requested URL for synthetic HTML", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    const result = await new FetchEngine().fetchHTML(url, {
      fetch: async () => new Response("<title>Article</title>", { headers: { "content-type": "text/html" } }),
    });
    expect(result).toMatchObject({ url, title: "Article" });
  });

  it.each(["fetchHTML", "fetchContent"] as const)(
    "should keep %s HTTP fallback separate from the ordinary cache",
    async (method) => {
      const get = vi
        .spyOn(axios, "get")
        .mockResolvedValue({ data: "ordinary", config: { url }, headers: { "content-type": "text/xml" }, status: 200 });
      const engine = new HybridEngine({ playwrightOnlyPatterns: ["library.test"], markdown: false });
      const send = vi.fn(async () => new Response("<feed/>", { headers: { "content-type": "text/xml" } }));
      expect((await engine[method](url)).content).toBe("ordinary");
      expect((await engine[method](url, { fetch: send })).content).toBe("<feed/>");
      expect((await engine[method](url)).content).toBe("ordinary");
      expect(get).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    }
  );
});

describe("transport configuration", () => {
  it.each([{ browserDriver: "patchright" as const }, { cdpEndpoint: "https://browser.test" }])(
    "should reject isolated contexts at construction for %o",
    (config) => {
      expect(() => new HybridEngine({ ...config, isolateBrowserContexts: true })).toThrow(
        expect.objectContaining({ code: "ERR_BROWSER_CONFIG" })
      );
    }
  );

  it("should accept an explicitly undefined optional domain list for HTTP callers", async () => {
    const engine = new HybridEngine({ poolBlockedDomains: undefined });
    const fetch = async () => new Response("Article");
    await expect(engine.fetchContent(url, { fetch })).resolves.toMatchObject({ content: "Article" });
  });

  it.each([{ browserDriver: "patchright" as const }, { cdpEndpoint: "https://browser.test" }])(
    "should report incompatible auto-render configuration instead of returning a shell for %o",
    async (config) => {
      const engine = new HybridEngine(config);
      const send = vi.fn(
        async () => new Response("<html><body>Loading…</body></html>", { headers: { "content-type": "text/html" } })
      );
      await expect(engine.fetchHTML(url, { fetch: send, spaMode: true })).rejects.toMatchObject({
        code: "ERR_BROWSER_CONFIG",
      });
      expect(send).toHaveBeenCalledOnce();
      expect(engine.getMetrics()).toHaveLength(0);
    }
  );

  it.each([{ browserDriver: "patchright" as const }, { cdpEndpoint: "https://browser.test" }])(
    "should fail before opening an unsupported browser %o",
    async (config) => {
      const engine = new HybridEngine({ ...config, playwrightOnlyPatterns: ["library.test"], useHttpFallback: false });
      await expect(engine.fetchContent(url, { fetch: vi.fn() })).rejects.toMatchObject({ code: "ERR_BROWSER_CONFIG" });
      expect(engine.getMetrics()).toHaveLength(0);
    }
  );
});
