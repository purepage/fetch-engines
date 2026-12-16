// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { HybridEngine } from "../src/index.js";

const origin = "https://library.test";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const engines: HybridEngine[] = [];

function createEngine() {
  const engine = new HybridEngine({
    playwrightLaunchOptions: { executablePath, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] },
    playwrightOnlyPatterns: ["library.test"],
    useHttpFallback: false,
    spaRenderDelayMs: 0,
    simulateHumanBehavior: false,
    markdown: false,
    defaultFastMode: false,
    poolBlockedDomains: ["*.assets.test"],
    maxBrowsers: 1,
    maxRetries: 0,
  });
  engines.push(engine);
  return engine;
}

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.cleanup()));
});

describe.runIf(process.env.OFFLINE_BROWSER === "1")("offline Chromium transport", () => {
  it("should render permitted resources, intercept redirects and omit denied content", async () => {
    const send = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (init.redirect !== "manual") throw new Error("Expected single-hop requests");
      if (path === "/start") return Response.redirect(origin + "/article");
      if (path === "/article")
        return new Response(
          `<title>Fixture</title><main><h1>Library opening hours</h1></main>
        <script src="https://cdn.assets.test/site.js"></script>
        <script src="https://cdn.assets.test.example/site.js"></script>
        <script src="/script"></script>`,
          { headers: { "content-type": "text/html" } }
        );
      if (path === "/site.js") return new Response("", { headers: { "content-type": "text/javascript" } });
      if (path === "/script")
        return new Response(
          `Promise.all([
        fetch("/text").then(r=>r.text()),
        fetch("/bytes", {method:"POST",body:new Uint8Array([0,255,128])}).then(r=>r.text()),
        fetch("/denied").then(()=>"unexpected").catch(()=>"blocked")
      ]).then(values=>document.title=values.join(" "))`,
          { headers: { "content-type": "text/javascript" } }
        );
      if (path === "/bytes") {
        const bytes = await new Response(init.body).bytes();
        return new Response(bytes.join(","));
      }
      if (path === "/text") return Response.redirect(origin + "/value");
      if (path === "/value") return new Response("rendered");
      throw new Error("Denied");
    });
    const result = await createEngine().fetchHTML(origin + "/start", { fetch: send, spaMode: true });
    const requests = send.mock.calls.map(([url]) => url);
    expect(requests).not.toContain("https://cdn.assets.test/site.js");
    expect(requests).toContain("https://cdn.assets.test.example/site.js");
    expect(result).toMatchObject({ title: "rendered 0,255,128 blocked", url: origin + "/article" });
    expect(send.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
      expect.arrayContaining(["/start", "/article", "/script", "/text", "/value", "/denied"])
    );
  });

  it("should stop a denied document redirect and release the page", async () => {
    const engine = createEngine();
    const send = vi.fn(async (url: string) => {
      if (url === origin + "/start") return Response.redirect(origin + "/denied");
      throw new Error("Denied");
    });
    await expect(engine.fetchContent(origin + "/start", { fetch: send })).rejects.toThrow();
    expect(send.mock.calls.map(([url]) => url)).toEqual([origin + "/start", origin + "/denied"]);
    expect(engine.getMetrics()[0].activePages).toBe(0);
  });

  it("should isolate repeated and overlapping content renders and discard browser state", async () => {
    const engine = createEngine();
    const render = (title: string) =>
      engine.fetchContent(origin + "/content", {
        fetch: async () =>
          new Response(
            `<main><h1>Library opening hours</h1></main><script>document.title=localStorage.getItem("previous") || "${title}";localStorage.setItem("previous","old")</script>`,
            { headers: { "content-type": "text/html" } }
          ),
      });
    const results = await Promise.all([render("first"), render("second")]);
    results.push(await render("third"));
    expect(results.map((result) => result.title)).toEqual(["first", "second", "third"]);
    expect(engine.getMetrics()[0].activePages).toBe(0);
  });
});
