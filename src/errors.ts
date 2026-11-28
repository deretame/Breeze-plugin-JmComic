const HTML_PAGE_RE = /<(?:!doctype|html|head|body|center|h1)\b/i;

/** 4xx/5xx 直接回 HTML 时, 多半是线路/反代错误页, 不能当业务错误透传给 UI. */
export function isHtmlResponse(data: unknown): boolean {
  return typeof data === "string" && HTML_PAGE_RE.test(data);
}

export function resolveServerMessage(data: unknown, fallback: string): string {
  if (typeof data === "string") {
    const text = data.trim();
    return text && !isHtmlResponse(text) ? text : fallback;
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return fallback;
  }

  const map = data as Record<string, unknown>;
  const raw = map.errorMsg ?? map.msg ?? map.message;
  const text = String(raw || "").trim();
  return text && !isHtmlResponse(text) ? text : fallback;
}
