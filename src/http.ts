const API_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const API_REQUEST_BODY_HEADERS = ["Content-Encoding", "Content-Language", "Content-Location", "Content-Type"];
const MAX_API_REDIRECTS = 5;

/**
 * fetch() wrapper for API calls: follows a bounded number of redirects manually and
 * strips credential headers when a redirect leaves the original origin.
 */
export async function fetchWithCredentialRedirects(
  url: string,
  init: RequestInit,
  credentialHeaders: readonly string[],
): Promise<Response> {
  let current = new URL(url);
  const source = new URL(url);
  let requestInit = init;

  for (let redirects = 0; ; redirects++) {
    const response = await fetch(current, { ...requestInit, redirect: "manual" });
    if (!API_REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    if (redirects >= MAX_API_REDIRECTS) {
      throw new Error(`Too many API redirects from ${source.origin}`);
    }

    const next = new URL(location, current);
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`API redirect from ${current.origin} must use HTTP(S)`);
    }
    const method = requestInit.method?.toUpperCase() ?? "GET";
    if (
      ((response.status === 301 || response.status === 302) && method === "POST")
      || (response.status === 303 && method !== "GET" && method !== "HEAD")
    ) {
      const headers = new Headers(requestInit.headers);
      for (const name of API_REQUEST_BODY_HEADERS) headers.delete(name);
      const { body: _body, ...withoutBody } = requestInit;
      requestInit = { ...withoutBody, method: "GET", headers };
    }
    if (next.origin !== current.origin) {
      const headers = new Headers(requestInit.headers);
      for (const name of credentialHeaders) headers.delete(name);
      requestInit = { ...requestInit, headers };
    }
    current = next;
  }
}
