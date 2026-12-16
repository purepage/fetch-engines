import { describe, expect, it } from "vitest";
import { createDomainMatcher } from "../src/browser/request-filter.js";

describe("browser domain filters", () => {
  it.each([
    ["books.test", "books.test", true],
    ["books.test", "shop.books.test", true],
    ["books.test", "ebooks.test", false],
    ["books.test", "books.test.example", false],
    ["*.assets.test", "cdn.assets.test", true],
    ["*.assets.test", "assets.test", false],
    ["*.assets.test", "cdn.assets.test.example", false],
    ["cdn*.test", "cdn2.test", true],
    ["cdn*.test", "othercdn2.test", false],
    ["a*a.test", "a.test", false],
    ["https://Books.test/path", "books.test", true],
    ["bücher.test", "xn--bcher-kva.test", true],
    ["*.bücher.test", "cdn.bücher.test", true],
    ["books.test.", "books.test", true],
    ["books.test", "books.test.", true],
  ] as const)("should compare %s to %s by hostname (%s)", (pattern, hostname, expected) => {
    expect(createDomainMatcher([pattern])(`https://${hostname}/article`)).toBe(expected);
  });

  it("should match nothing when the list is empty", () => {
    expect(createDomainMatcher([])("https://books.test")).toBe(false);
  });

  it.each(["ftp://books.test", "invalid host", "", "https://."])(
    "should identify the invalid pattern at configuration time for %j",
    (pattern) => {
      const configure = () => createDomainMatcher(["books.test", pattern, "assets.test"]);
      expect(configure).toThrow(TypeError);
      expect(configure).toThrow(/index 1.*hostname/i);
    }
  );

  it("should reject an invalid request URL when matching a hostname", () => {
    const matches = createDomainMatcher(["books.test"]);
    expect(() => matches("invalid url")).toThrow(TypeError);
  });
});
