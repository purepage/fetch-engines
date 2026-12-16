export const FAST_MODE_RESOURCES = ["image", "font", "stylesheet", "media"];
export function matchesBlockedDomain(url, patterns) {
    if (!patterns.length)
        return false;
    const hostname = new URL(url).hostname;
    return patterns.some((pattern) => {
        const domain = pattern.toLowerCase();
        if (!domain.includes("*"))
            return hostname.includes(domain);
        const parts = domain.split("*");
        let offset = 0;
        for (const part of parts) {
            const index = hostname.indexOf(part, offset);
            if (index === -1)
                return false;
            offset = index + part.length;
        }
        return true;
    });
}
//# sourceMappingURL=request-filter.js.map