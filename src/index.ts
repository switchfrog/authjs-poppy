import { createPoppy, metadataPath, staleHeaders, type PoppyOptions } from "poppy-core";

export type { PoppyOptions };

const cacheOverrides = [
  "CDN-Cache-Control",
  "Cloudflare-CDN-Cache-Control",
  "Vercel-CDN-Cache-Control",
  "Netlify-CDN-Cache-Control",
  "Surrogate-Control",
];
const encoder = new TextEncoder();

export interface NodeRequest {
  originalUrl: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  headersDistinct?: Record<string, string[] | undefined>;
}

export interface NodeResponse {
  readonly headersSent: boolean;
  statusCode: number;
  removeHeader(name: string): void;
  setHeader(name: string, value: string): unknown;
  vary(name: string): unknown;
  end(body?: string): unknown;
}

export type JoinHandler = (request: Request) => Response | Promise<Response>;
export type JoinHandlers = Record<"page" | "authorize" | "submit", JoinHandler>;

export interface Poppy {
  fetch(request: Request): Response | undefined;
  next(request: Request): Response | undefined;
  handle<T extends { request: Request }>(input: {
    event: T;
    resolve: (event: T) => Response | Promise<Response>;
  }): Response | Promise<Response>;
  express(req: NodeRequest, res: NodeResponse, next: () => void): void;
  /** Run before Auth.js. Your §6 handlers own Session checks, one-time codes and cookie precedence. */
  browserSession(
    handlers: JoinHandlers,
    adapter?: "next",
  ): (request: Request) => Promise<Response | undefined>;
}

function hasSuffix(request: Request) {
  // URL.search and URL.hash hide bare ? and # delimiters.
  return /[?#]/.test(request.url);
}

function publicHost(value: string) {
  // Only strip a single default port: example.com:8443:443 must never match example.com:8443.
  return value.toLowerCase().replace(/^([^:]+):443$/, "$1");
}

function requestHost(request: Request, url: URL, next: boolean) {
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const raw = request.headers.get("host");
  if (raw === null) return next ? undefined : publicHost(url.host);
  const header = publicHost(raw);
  // Next reconstructs the URL using its bind address. Only the original Host names the site.
  if (next || header === publicHost(url.host)) return header;
  // URL drops :80 on an HTTP hop even when it identifies a distinct HTTPS resource.
  if (url.protocol === "http:" && !url.port && header === url.host + ":80") return header;
}

/** Mount before Auth.js. Unowned paths fall through without reading the session. */
export function poppy(options: PoppyOptions): Poppy {
  const core = createPoppy(options);
  const { join, hosts, document } = core.config;
  // Auth.js can dispatch joins on a separate host, and framework routers can decode paths first.
  if (join) {
    const path = decodeURI(join.path);
    if (path === metadataPath || core.paths.includes(path))
      throw new TypeError("web.browser_session_endpoint overlaps discovery");
    if (hosts.includes(join.domain)) {
      for (const link of Object.values(document.supported_versions ?? {})) {
        const target = decodeURI(new URL(link).pathname);
        if (target === path || target === `${path === "/" ? "" : path}/authorize`)
          throw new TypeError("supported_versions overlaps browser join");
      }
    }
  }

  function web(request: Request, next: boolean) {
    const suffix = hasSuffix(request);
    if (!next && !suffix) return core.fetch(request);
    const url = new URL(request.url);
    const { headers, method } = request;
    const result = core.respond({
      path: url.pathname,
      method,
      host: suffix ? undefined : requestHost(request, url, next),
      ifMatch: headers.get("if-match"),
      ifNoneMatch: headers.get("if-none-match"),
    });
    if (result) return new Response(result.body, result);
  }

  const express: Poppy["express"] = (req, res, next) => {
    if (res.headersSent) return next();
    const { originalUrl, headers, method } = req;
    // Node accepts absolute-form targets and collapses duplicate Host fields.
    const absolute = /^https?:\/\/([^/?#]*)(\/.*)$/i.exec(originalUrl);
    const raw = absolute?.[2] ?? originalUrl;
    const path = raw.split(/[?#]/, 1)[0];
    const result = core.respond({
      path,
      // Express needs the GET byte length on HEAD, even though the response has no body.
      method: method === "HEAD" ? "GET" : method,
      host: path === raw ? (req.headersDistinct?.host ?? headers.host) : undefined,
      authority: absolute?.[1],
      ifMatch: headers["if-match"]?.toString(),
      ifNoneMatch: headers["if-none-match"]?.toString(),
    });
    if (!result) return next();
    res.removeHeader("Set-Cookie");
    for (const key of staleHeaders) res.removeHeader(key);
    if (result.body !== null)
      res.setHeader("Content-Length", String(encoder.encode(result.body).length));
    res.statusCode = result.status;
    for (const [name, value] of Object.entries(result.headers)) {
      if (name === "Vary") res.vary(value);
      else res.setHeader(name, value);
    }
    res.end(method === "HEAD" ? undefined : (result.body ?? undefined));
  };

  const browserSession: Poppy["browserSession"] = (handlers, adapter) => {
    if (!join) throw new TypeError("Set web.browser_session_endpoint first");
    const { domain: host, path } = join;
    const authorizePath = path === "/" ? "/authorize" : `${path}/authorize`;
    const { page, authorize, submit } = handlers ?? {};
    for (const [name, handler] of Object.entries({ page, authorize, submit })) {
      if (typeof handler !== "function")
        throw new TypeError(`browserSession.${name} must be a function`);
    }
    return async (request: Request) => {
      const url = new URL(request.url);
      const isAuthorize = url.pathname === authorizePath;
      if (!isAuthorize && url.pathname !== path) return;
      const authority = requestHost(request, url, adapter === "next");
      // A different site may serve its homepage at the join endpoint's path.
      if (authority && authority !== host) return;
      if (!authority || hasSuffix(request))
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      const isPage = request.method === "GET" && !isAuthorize;
      if (!isPage && request.method !== "POST")
        return new Response(null, {
          status: 405,
          headers: { Allow: isAuthorize ? "POST" : "GET, POST", "Cache-Control": "no-store" },
        });
      const handle = isAuthorize ? authorize : isPage ? page : submit;
      const response = await handle(request);
      const headers = new Headers(response.headers);
      for (const key of cacheOverrides) headers.delete(key);
      headers.set("Cache-Control", "no-store");
      const location = headers.get("Location");
      // NextURL needs an absolute redirect, and request.url can point at the internal listener.
      if (location && response.status === 303)
        headers.set("Location", new URL(location, `https://${host}`).href);
      if (isPage) {
        headers.append("Content-Security-Policy", "frame-ancestors 'none'");
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
      }
      return new Response(response.body, { status: response.status, headers });
    };
  };

  return {
    fetch: (request: Request) => web(request, false),
    next: (request: Request) => web(request, true),
    handle: ({ event, resolve }) => web(event.request, false) ?? resolve(event),
    express,
    browserSession,
  };
}
