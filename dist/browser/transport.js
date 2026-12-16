import { DEFAULT_HTTP_TIMEOUT, MAX_REDIRECTS } from "../constants.js";
/**
 * The context stays offline. Only responses supplied here reach the page.
 * Chromium pauses each redirect hop, whereas Playwright routes only see
 * the initial request in a chain.
 */
export async function installTransport(page, send, isBlocked) {
    const session = await page.context().newCDPSession(page);
    const redirects = new Map();
    const lifetime = new AbortController();
    page.on("close", () => lifetime.abort());
    session.on("Fetch.requestPaused", async ({ requestId, request, resourceType, redirectedRequestId }) => {
        try {
            const count = redirectedRequestId ? (redirects.get(redirectedRequestId) ?? 0) : 0;
            if (redirectedRequestId)
                redirects.delete(redirectedRequestId);
            if (count > MAX_REDIRECTS || isBlocked(request.url, resourceType.toLowerCase())) {
                throw new Error("Request blocked");
            }
            let body = request.postData;
            if (request.postDataEntries?.length) {
                const parts = request.postDataEntries.map(({ bytes }) => {
                    if (bytes === undefined)
                        throw new Error("Incomplete request body");
                    return Buffer.from(bytes, "base64");
                });
                body = Buffer.concat(parts);
            }
            else if (request.hasPostData && body === undefined) {
                throw new Error("Missing request body");
            }
            const headers = new Headers(request.headers);
            headers.delete("host");
            headers.delete("content-length");
            const response = await send(request.url, {
                method: request.method,
                headers,
                body,
                redirect: "manual",
                signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT)]),
            });
            if (response.redirected) {
                await response.body?.cancel();
                throw new Error("Transport must return redirects without following them");
            }
            // Fetch returns decoded bytes. Chromium must not decode them a second time.
            const responseHeaders = [];
            response.headers.forEach((value, name) => {
                if (!["content-encoding", "content-length", "transfer-encoding"].includes(name)) {
                    responseHeaders.push({ name, value });
                }
            });
            const redirect = [301, 302, 303, 307, 308].includes(response.status);
            if (redirect) {
                redirects.set(requestId, count + 1);
                await response.body?.cancel();
            }
            await session.send("Fetch.fulfillRequest", {
                requestId,
                responseCode: response.status,
                responseHeaders,
                body: redirect ? "" : Buffer.from(await response.arrayBuffer()).toString("base64"),
            });
        }
        catch {
            // A closing page may have already detached the session.
            await session.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => { });
        }
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}
//# sourceMappingURL=transport.js.map