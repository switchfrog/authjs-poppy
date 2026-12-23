# authjs-poppy

Serve [Personal Agent Protocol (Poppy 1.0)](https://personalagentprotocol.org/docs/1.0/spec) discovery and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) OAuth metadata before Auth.js or NextAuth.js runs. An agent asking for `/.well-known/poppy.json` wants JSON, not your sign-in page or a rotated session cookie.

```sh
npm install authjs-poppy
```

For Node.js 22.18+ and Web Fetch runtimes. Using Next.js without Auth.js? [next-poppy](https://github.com/switchfrog/next-poppy) serves discovery from App Router route handlers instead. Pick one owner for the well-known routes.

Jump to [SvelteKit, Express, or Fetch](#sveltekit-express-and-fetch) if you’re not using Next.js.

## NextAuth.js (`next-auth`)

For NextAuth v5 (`next-auth@beta`) on Next.js 16, create `proxy.ts`:

```ts
import type { NextProxy } from "next/server";
import { poppy } from "authjs-poppy";
import { auth } from "@/auth";

const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
});
const authenticate = auth as unknown as NextProxy;
const oauthMetadata = /^\/\.well-known\/oauth-protected-resource(?:\/|$)/;

export const proxy: NextProxy = (request, event) => {
  const response = discovery.next(request);
  if (response) return response;
  if (oauthMetadata.test(request.nextUrl.pathname)) return undefined;
  return authenticate(request, event);
};

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"],
};
```

On Next.js 15, use `middleware.ts`, `NextMiddleware` and a named `middleware` export instead. On NextAuth v4, use `withAuth` from `next-auth/middleware` as `authenticate`.

Always call `discovery.next(request)` here rather than `discovery.fetch(request)`: Next.js can rewrite `request.url` to its internal `localhost` bind address in production, and `discovery.next` validates the incoming `Host` header directly.

The matcher skips `/api/*`, including NextAuth’s own routes. Put a browser join at `/poppy/join`, not `/api/poppy/join`. If you use a route allowlist, include `/.well-known/poppy.json`, `/.well-known/oauth-protected-resource/:path*` and `/poppy/join/:path*`.

Without an issuer, `manageOAuthRoute: true` returns a JSON `404` at `/.well-known/oauth-protected-resource` instead of falling through to a catch-all. The `oauthMetadata` guard lets your app handle any remaining resource paths without a sign-in redirect.

## Local testing and HTTPS

For a quick discovery check against the Next.js dev server, send your configured `Host` header with `curl`:

```sh
curl -i -H 'Host: example.com' http://127.0.0.1:3000/.well-known/poppy.json
```

Expect `200` JSON with `"web": {}`, `Cache-Control: no-store`, and `Vary: Host`; unlisted hosts (including bare `http://localhost:3000`) get a JSON `404`.

Use HTTPS for browser joins. Adding `127.0.0.1:3000` to `hosts` won’t make secure cookies work over plain HTTP or change the HTTPS origin used for metadata and redirects. Start a TLS listener such as `npx next dev --experimental-https --hostname 127.0.0.1` and allowlist that address in development only.

`hosts` **replaces** `[organization.domain]` (include `organization.domain` to keep serving both) and rejects `localhost` or `:443`—Poppy requires a dotted hostname or canonical IPv4 address. When probing local TLS with a custom CA from Node or `poppy-conformance`, set `NODE_EXTRA_CA_CERTS=/path/to/rootCA.pem`.

## SvelteKit, Express, and Fetch

Mount `discovery` ahead of session middleware, Auth.js, and catch-all routes:

```ts
// SvelteKit (@auth/sveltekit) — src/hooks.server.ts
import { SvelteKitAuth } from "@auth/sveltekit";
import GitHub from "@auth/sveltekit/providers/github";
import { sequence } from "@sveltejs/kit/hooks";
import { poppy } from "authjs-poppy";

const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
});
const { handle: authHandle } = SvelteKitAuth({
  secret: process.env.AUTH_SECRET!,
  trustHost: true,
  providers: [GitHub],
});

export const handle = sequence(discovery.handle, authHandle);
```

```ts
// Express (@auth/express) — before express-session, ExpressAuth, and SPA catch-alls
import express from "express";
import { ExpressAuth } from "@auth/express";
import GitHub from "@auth/express/providers/github";
import { poppy } from "authjs-poppy";

const app = express();
const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
});

app.use(discovery.express);
app.use(
  "/auth",
  ExpressAuth({
    secret: process.env.AUTH_SECRET!,
    trustHost: true,
    providers: [GitHub],
  }),
);
```

```ts
// Standard Fetch (@auth/core, Hono, Cloudflare Workers)
import { Auth, type AuthConfig } from "@auth/core";
import GitHub from "@auth/core/providers/github";
import { poppy } from "authjs-poppy";

const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
});
const authConfig: AuthConfig = {
  secret: process.env.AUTH_SECRET!,
  trustHost: true,
  providers: [GitHub],
};

export async function handleFetch(
  request: Request,
  app: (req: Request) => Response | Promise<Response>,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  return (
    discovery.fetch(request) ??
    (pathname.startsWith("/auth/") ? await Auth(request, authConfig) : await app(request))
  );
}
```

In Express, mount order is mandatory: middlewares such as `express-session` and `cookie-session` write `Set-Cookie` inside `res.writeHead`, after `discovery.express` finishes. If an earlier middleware already queued `Set-Cookie` on `res`, `discovery.express` strips it along with inherited `ETag`, `Last-Modified`, encoding, and CDN cache-control headers, sets `Cache-Control: no-store`, and appends `Host` to `Vary`.

`discovery.handle` and `discovery.fetch` check that `Host` and `request.url` agree. On SvelteKit `adapter-node` with multiple `hosts`, don't pin `ORIGIN` to one domain or requests for the others will return `404`. Behind a reverse proxy, preserve the incoming `Host` header (`X-Forwarded-Host` and `Forwarded` are ignored).

## Advertising APIs, scoped RFC 9728 metadata, and options

Auth.js handles browser login and does not act as an OAuth 2.0 authorization server. If you run an authorization server for agents alongside Auth.js, configure `oauth` and any `apis`:

```ts
import { poppy, type PoppyOptions } from "authjs-poppy";

const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  hosts: ["example.com", "www.example.com"], // replaces [organization.domain]
  apis: [
    { type: "openapi", url: "https://api.example.com/openapi.json", description: "Order lookup" },
    { type: "mcp", url: "https://example.com/mcp", description: "Catalog search" },
  ],
  oauth: {
    issuer: "https://id.example.com",
    scopes_supported: ["orders:read"],
    scopes: { "orders:read": "Read your order history" },
    scope_hints: { "orders:read": { changes: "none", personal_data: true } },
    resourcePaths: ["/v1/orders"],
  },
} satisfies PoppyOptions);
```

### Path-scoped RFC 9728 metadata

Setting `oauth` enables `manageOAuthRoute` automatically. Alongside `/.well-known/poppy.json` and root `/.well-known/oauth-protected-resource` (`resource: "https://<host>"`), `authjs-poppy` automatically serves path-scoped RFC 9728 metadata for:

- **Same-host `mcp` APIs:** `apis: [{ type: "mcp", url: "https://example.com/mcp", ... }]` automatically serves `/.well-known/oauth-protected-resource/mcp` with `resource: "https://example.com/mcp"`. Managed same-host MCP URLs must use a lowercase host, no query string, and no trailing slash on the root (`https://example.com` or `https://example.com/mcp`).
- **Additional resource paths:** Each entry in `oauth.resourcePaths` (such as `"/v1/orders"`) serves `/.well-known/oauth-protected-resource/v1/orders` with `resource: "https://<host>/v1/orders"`.

Your OAuth authorization server's metadata must list each protected resource URL (root and path-scoped, without trailing slashes) in `protected_resources`. If your app or MCP SDK already serves `/.well-known/oauth-protected-resource`, set `manageOAuthRoute: false` and omit `oauth.scopes_supported` and `oauth.resourcePaths`. Set `oauth.disabled: true` to keep issuer metadata published while adding `auth.disabled: true` to `poppy.json`.

## Other discovery options

The exported `PoppyOptions` type describes the public document. Keep secrets out of it. Invalid settings throw at startup.

| Option | Use it to |
| --- | --- |
| `organization.logo_uri` | Supply an HTTPS logo URL. |
| `enabled: false` | Return JSON `404` on managed discovery and metadata routes. |
| `web.disabled: true` | Advertise API-only access. List an API or agent and omit the browser join endpoint. |
| `oauth.disabled: true` | Keep the issuer published while pausing agent sign-in. Omit scope lists, descriptions and hints. |
| `agent.protocols` | List `{ type, endpoint, description }` entries. UCP Ask needs `extensions.ucp: [{ version: "1" }]` and the single serving host’s `/.well-known/ucp`. |
| `tasks.endpoint` | Advertise an HTTPS task endpoint. |
| `extensions` | Map extension names to versioned entries, e.g. `{ "example.com/search": [{ version: "1" }] }`. |
| `supported_versions` | Link another version to a distinct document on the same host, e.g. `{ "0.4": "https://example.com/poppy-0.4.json" }`. |

## Browser session handoff (`browserSession`)

Only advertise `web.browser_session_endpoint` if you implement [Poppy §6 browser join](https://personalagentprotocol.org/docs/1.0/spec#web-browsing)—an Auth.js `/api/auth/signin` or session URL is not a join endpoint. Set `web.unscoped: true` whenever `poppy:browser-sign-in` grants full Auth.js account access.

`browserSession({ page, authorize, submit }, adapter?)` wraps three Web `Request -> Response` handlers into a Fetch dispatcher (`(request: Request) => Promise<Response | undefined>`) that returns `undefined` on unrelated paths. It forces `Cache-Control: no-store`, strips CDN cache overrides, adds `Content-Security-Policy: frame-ancestors 'none'` and `Cross-Origin-Opener-Policy: same-origin` on `page`, preserves multiple `Set-Cookie` headers, and resolves `303` `Location` headers against `https://<host>`.

### Next.js (`proxy.ts` / `middleware.ts`)

Run `join(request)` **before Auth.js** and pass `"next"` as the second argument (omitting `"next"` on standard Fetch runtimes checks both `Host` and `request.url`):

```ts
const discovery = poppy({
  organization: { name: "Example", domain: "example.com" },
  manageOAuthRoute: true,
  web: {
    browser_session_endpoint: "https://example.com/poppy/join",
    unscoped: true,
  },
});
const join = discovery.browserSession({ page, authorize, submit }, "next");

export const proxy: NextProxy = async (request, event) => {
  const response = discovery.next(request) ?? (await join(request));
  if (response) return response;
  if (oauthMetadata.test(request.nextUrl.pathname)) return undefined;
  return authenticate(request, event);
};
```

### Express

`discovery.express` serves discovery only. `browserSession` takes a Web `Request`, not Express’s `(req, res, next)`. Mount a Fetch bridge on both join paths before body parsers, session middleware and `ExpressAuth`. Preserve the public URL, original Host, cookies and request body. Forward the status, body, `Location` and each `Set-Cookie` separately; joining cookies with commas breaks the handoff.

### Handler responsibilities (§6)

Your three handlers own the §6 session proof, one-time code, and cookie checks:

1. `page` (`GET /poppy/join`): issue a short-lived, one-time form code bound to a `__Host-` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`).
2. `authorize` (`POST /poppy/join/authorize`): check `Poppy-Version` (§3.4), verify `Poppy-Session` (matching proof `htu` against your configured public `https://<host>/poppy/join/authorize` URL rather than an internal `localhost` listener URL), and validate any access token before authorizing the code. Signed-in joins require `poppy:browser-sign-in`.
3. `submit` (`POST /poppy/join`): consume the code on the first attempt, verify the binding cookie and authorization, clear the binding cookie, mint the session cookie, and return a `303` redirect (relative targets like `Location: /` resolve to `https://<host>/`). Cap the session cookie lifetime so it cannot outlive the Poppy Session (Auth.js defaults to 30 days). A signed-in join replaces an existing browser login; a signed-out join preserves it.

## Verification and contributing

Probe a running server with [`poppy-conformance`](https://github.com/switchfrog/poppy-conformance):

```sh
# Guest / issuerless config (with manageOAuthRoute: true)
npx poppy-conformance --url http://127.0.0.1:3000 --host example.com

# With OAuth and multiple allowed hosts
npx poppy-conformance --url http://127.0.0.1:3000 --host example.com \
  --allow-host www.example.com --issuer https://id.example.com
```

Match flags to your configuration so probes assert the right routes:

- `--issuer <https-url>`: required when `oauth` is configured (add `--oauth disabled` when `oauth.disabled: true`).
- `--allow-host <authority>`: repeatable; test every extra domain in `hosts`.
- `--skip-oauth-route`: pass when `manageOAuthRoute` is `false` and `/.well-known/oauth-protected-resource` is unowned.
- `NODE_EXTRA_CA_CERTS=/path/to/rootCA.pem`: trust a local dev certificate when `--url` uses `https://`.

Requires Node.js 22.18+:

```sh
npm test
npm run check:package
```

## License

[MIT](https://github.com/switchfrog/authjs-poppy/blob/main/LICENSE)
