export const FAST_MODE_RESOURCES = ["image", "font", "stylesheet", "media"];
function compilePattern(pattern, patternIndex) {
    const input = pattern.trim();
    const candidate = input.includes("://") ? input : "https://" + input;
    const url = URL.canParse(candidate) ? new URL(candidate) : null;
    const domain = url?.hostname.replace(/\.$/, "");
    if (!url || !domain || !["http:", "https:"].includes(url.protocol)) {
        throw new TypeError(`Invalid blocked domain at index ${patternIndex}. Expected a hostname, hostname glob or HTTP(S) URL.`);
    }
    if (!domain.includes("*")) {
        return (hostname) => hostname === domain || hostname.endsWith("." + domain);
    }
    // Match the entire hostname. Literal fragments between stars must not overlap.
    const parts = domain.split("*");
    const first = parts.shift();
    const last = parts.pop();
    return (hostname) => {
        if (!hostname.startsWith(first) || !hostname.endsWith(last))
            return false;
        let offset = first.length;
        for (const part of parts) {
            const index = hostname.indexOf(part, offset);
            if (index === -1)
                return false;
            offset = index + part.length;
        }
        return offset <= hostname.length - last.length;
    };
}
export function createDomainMatcher(patterns) {
    const matches = patterns.map(compilePattern);
    return (url) => {
        if (!matches.length)
            return false;
        const hostname = new URL(url).hostname.replace(/\.$/, "");
        return hostname !== "" && matches.some((match) => match(hostname));
    };
}
//# sourceMappingURL=request-filter.js.map