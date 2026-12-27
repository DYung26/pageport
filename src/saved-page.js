const GITHUB_HOSTNAME = "github.com";

export function normalizeWebPageUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;

    if (url.hostname === GITHUB_HOSTNAME) {
      const pathSegments = url.pathname.split("/");
      if (pathSegments[1]) pathSegments[1] = pathSegments[1].toLowerCase();
      if (pathSegments[2]) pathSegments[2] = pathSegments[2].toLowerCase();
      url.pathname = pathSegments.join("/");
    }

    return url.href;
  } catch {
    return null;
  }
}

export function findSavedPageByUrl(pages, value) {
  const url = normalizeWebPageUrl(value);
  if (!url) return null;
  return pages.find((page) => normalizeWebPageUrl(page.url) === url) ?? null;
}
