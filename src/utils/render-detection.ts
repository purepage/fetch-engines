import { HTMLElement, NodeType, parse } from "node-html-parser";

export interface HtmlRenderAssessment {
  htmlLength: number;
  visibleTextLength: number;
  titleLength: number;
  scriptCount: number;
  headingCount: number;
  hasMainLike: boolean;
  hasRootContainer: boolean;
  hasEmptyRootContainer: boolean;
  hasNoscriptEnableJs: boolean;
  qualityScore: number;
  renderLikelyNeededScore: number;
  renderLikelyNeeded: boolean;
}

export interface SerializedContentAssessment {
  textLength: number;
  titleLength: number;
  qualityScore: number;
}

// Soft-block / challenge page detection
const SOFT_BLOCK_TITLE_REGEX =
  /just a moment|attention required|access denied|please wait|one more step|checking your browser|security check|you have been blocked|blocked by|are you a robot/i;

const SOFT_BLOCK_BODY_REGEX =
  /checking your browser|verify you.{0,10}(?:are |'re )?(?:not a )?(?:ro)?bot|verify you.{0,10}human|please complete the security check|cf-challenge|captcha-container|hcaptcha|recaptcha|cf-turnstile|enable (?:javascript|cookies) to (?:continue|access|view)|automated (?:access|request)|bot detect|suspicious activity|unusual traffic|too many requests|rate limit exceeded|we need to verify/i;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function readHtmlSignals(html: string) {
  const root = parse(html.replace(/^\s*<!doctype\b[^>]*>/i, ""), {
    comment: false,
    blockTextElements: { script: true, style: true, noscript: true, title: true },
  });
  const text: string[] = [];
  let title: HTMLElement | undefined;
  let scriptCount = 0;
  let headingCount = 0;
  let hasMainLike = false;
  let hasRootContainer = false;
  let hasEmptyRootContainer = false;
  let hasNoscriptEnableJs = false;

  // Walk in document order without recursing through deeply nested pages.
  const pending = root.childNodes.slice().reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (!(node instanceof HTMLElement)) {
      if (node.nodeType === NodeType.TEXT_NODE) text.push(node.text);
      continue;
    }

    const tag = node.tagName;
    if (tag === "SCRIPT") {
      scriptCount++;
      continue;
    }
    if (tag === "STYLE" || tag === "SVG") continue;
    if (tag === "NOSCRIPT") {
      hasNoscriptEnableJs ||= /enable javascript|requires javascript|javascript to run/i.test(node.rawText);
      continue;
    }
    if (tag === "TITLE") title ??= node;
    if (tag === "H1" || tag === "H2" || tag === "H3") headingCount++;
    if (tag === "MAIN" || tag === "ARTICLE") hasMainLike = true;
    if ((tag === "DIV" || tag === "MAIN" || tag === "SECTION") && /^(?:root|app)\b/i.test(node.id)) {
      hasRootContainer = true;
      if (
        tag === "DIV" &&
        node.childNodes.every((child) => child.nodeType === NodeType.TEXT_NODE && !child.rawText.trim())
      ) {
        hasEmptyRootContainer = true;
      }
    }

    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }

  return {
    visibleTextLength: collapseWhitespace(text.join(" ")).length,
    title,
    scriptCount,
    headingCount,
    hasMainLike,
    hasRootContainer,
    hasEmptyRootContainer,
    hasNoscriptEnableJs,
  };
}

function stripMarkdownToVisibleText(markdown: string): string {
  return collapseWhitespace(
    markdown
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`[^`]*`/g, " ")
      .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[*_~>-]/g, " ")
  );
}

function scoreTextSignals(textLength: number, titleLength: number, hasMainLike: boolean, headingCount: number): number {
  let score = 0;
  score += Math.min(6, Math.floor(textLength / 120));
  score += Math.min(2, Math.floor(titleLength / 12));
  if (hasMainLike) score += 2;
  if (headingCount > 0) score += 1;
  return score;
}

export function assessHtmlRenderNeed(html: string): HtmlRenderAssessment {
  const htmlLength = html.length;
  const {
    visibleTextLength,
    title,
    scriptCount,
    headingCount,
    hasMainLike,
    hasRootContainer,
    hasEmptyRootContainer,
    hasNoscriptEnableJs,
  } = readHtmlSignals(html);
  const titleLength = collapseWhitespace(title?.text ?? "").length;

  let renderLikelyNeededScore = 0;
  if (titleLength === 0) renderLikelyNeededScore += 3;
  if (visibleTextLength < 80) renderLikelyNeededScore += 3;
  if (hasEmptyRootContainer) renderLikelyNeededScore += 3;
  if (hasNoscriptEnableJs) renderLikelyNeededScore += 2;
  if (htmlLength < 2000) renderLikelyNeededScore += 1;
  if (scriptCount >= 3 && visibleTextLength < 200) renderLikelyNeededScore += 1;
  if (hasRootContainer && visibleTextLength < 160) renderLikelyNeededScore += 1;
  if (!hasMainLike && headingCount === 0 && visibleTextLength < 120) renderLikelyNeededScore += 1;

  let qualityScore = scoreTextSignals(visibleTextLength, titleLength, hasMainLike, headingCount);
  if (hasEmptyRootContainer) qualityScore -= 3;
  if (titleLength === 0) qualityScore -= 2;
  if (visibleTextLength < 80) qualityScore -= 2;

  return {
    htmlLength,
    visibleTextLength,
    titleLength,
    scriptCount,
    headingCount,
    hasMainLike,
    hasRootContainer,
    hasEmptyRootContainer,
    hasNoscriptEnableJs,
    qualityScore,
    renderLikelyNeededScore,
    renderLikelyNeeded: renderLikelyNeededScore >= 4,
  };
}

/**
 * Detect if an HTTP response is a soft-block page (Cloudflare challenge, CAPTCHA,
 * "verify you're human", etc.) that looks like a real HTML document but contains no
 * actual page content.
 */
export function isSoftBlockPage(html: string): boolean {
  // Most pages contain no challenge markers and need no extra parse.
  const bodyMatch = SOFT_BLOCK_BODY_REGEX.test(html);
  if (!bodyMatch && !SOFT_BLOCK_TITLE_REGEX.test(html)) return false;
  const { visibleTextLength, title } = readHtmlSignals(html);
  // Genuine content pages produce substantial text; soft blocks rarely exceed ~1500 visible chars.
  if (visibleTextLength > 1500) return false;
  return bodyMatch || SOFT_BLOCK_TITLE_REGEX.test(title?.rawText ?? "");
}

export function assessSerializedContent(
  content: string,
  contentType: "html" | "markdown"
): SerializedContentAssessment {
  if (contentType === "html") {
    const assessment = assessHtmlRenderNeed(content);
    return {
      textLength: assessment.visibleTextLength,
      titleLength: assessment.titleLength,
      qualityScore: assessment.qualityScore,
    };
  }

  const visibleText = stripMarkdownToVisibleText(content);
  const firstHeadingMatch = content.match(/^#[^\S\r\n]+(\S.*)$/m);
  const titleLength = collapseWhitespace(firstHeadingMatch?.[1] || "").length;

  return {
    textLength: visibleText.length,
    titleLength,
    qualityScore: scoreTextSignals(visibleText.length, titleLength, false, firstHeadingMatch ? 1 : 0),
  };
}

export function isRenderedContentMeaningfullyBetter(
  baseline: SerializedContentAssessment,
  candidate: SerializedContentAssessment
): boolean {
  if (candidate.qualityScore >= baseline.qualityScore + 2) return true;
  if (candidate.textLength >= Math.max(200, baseline.textLength * 2)) return true;
  if (candidate.titleLength > 0 && baseline.titleLength === 0 && candidate.textLength >= baseline.textLength)
    return true;
  return false;
}
