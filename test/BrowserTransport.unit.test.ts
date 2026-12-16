// @vitest-environment node
import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { expect, it, vi } from "vitest";
import { installTransport } from "../src/browser/transport.js";

it("should reject incomplete request bodies before dispatch", async () => {
  const session = Object.assign(new EventEmitter(), { send: vi.fn().mockResolvedValue(undefined) });
  const page = Object.assign(new EventEmitter(), { context: () => ({ newCDPSession: async () => session }) });
  const send = vi.fn(async () => new Response("OK"));
  await installTransport(page as unknown as Page, send, () => false);
  const [pause] = session.listeners("Fetch.requestPaused");
  await pause({
    requestId: "upload",
    request: { url: "https://library.test/upload", method: "POST", headers: {}, hasPostData: true },
    resourceType: "Fetch",
  });
  expect(send).not.toHaveBeenCalled();
  expect(session.send).toHaveBeenCalledWith("Fetch.failRequest", expect.objectContaining({ requestId: "upload" }));
});
