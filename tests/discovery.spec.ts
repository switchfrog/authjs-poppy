import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "@auth/core";
import { encode } from "@auth/core/jwt";
import suite from "poppy-conformance/vectors/config-vectors.json" with { type: "json" };
import { poppy, type PoppyOptions } from "authjs-poppy";

const organization = { name: "Books", domain: "books.example" };
const origin = "https://books.example";
const discovery = origin + "/.well-known/poppy.json";
const metadata = origin + "/.well-known/oauth-protected-resource";
const issuer = "https://id.example";

test("all 50 publisher configuration vectors", () => {
  assert(suite.vectors.length >= 50);
  for (const { id, valid, config } of suite.vectors) {
    const parse = () => poppy(config as PoppyOptions);
    if (valid) assert.doesNotThrow(parse, id);
    else assert.throws(parse, TypeError, id);
  }
});

test("discovery snapshots only validated public declarations", async () => {
  const scopes = { read: "See orders" };
  const scope_hints = { read: { changes: "none", personal_data: true } } as const;
  const agent = {
    protocols: [
      { type: "poppy", description: "Returns", endpoint: origin + "/chat", access: "signed_in" },
    ],
  } as const;
  const tasks = { endpoint: origin + "/tasks" };
  const extensions = { "books.example/stock": [{ version: "1", genres: ["fiction"] }] };
  const { fetch } = poppy({
    organization,
    agent,
    tasks,
    extensions,
    oauth: { issuer, scopes, scope_hints, scopes_supported: [] },
  });
  scopes.read = "Changed";
  extensions["books.example/stock"][0].genres.push("Changed");
  assert.deepEqual(await fetch(new Request(discovery))?.json(), {
    protocol_version: "1.0",
    organization,
    web: {},
    agent,
    tasks,
    extensions: { "books.example/stock": [{ version: "1", genres: ["fiction"] }] },
    auth: { issuer, scopes: { read: "See orders" }, scope_hints },
  });
  assert.deepEqual(await fetch(new Request(metadata))?.json(), {
    resource: origin,
    authorization_servers: [issuer],
  });
});

test("invalid authorities, ambiguous URLs and non-data inputs fail at startup", () => {
  for (const options of [
    { hosts: [] },
    { hosts: ["999.99.99.99"] },
    { hosts: ["127.1"] },
    { hosts: ["0x7f.0.0.1"] },
    { oauth: { issuer: issuer + ":443" } },
    { apis: [{ type: "mcp", url: origin + "/mcp#fragment", description: "Stock" }] },
    {
      agent: {
        protocols: [{ type: "poppy", endpoint: origin, description: "Help", access: "signed_in" }],
      },
    },
    { extensions: { links: [{ version: "1", nested: { toJSON: () => "not data" } }] } },
    { oauth: { issuer, secret: "not a public declaration" } },
  ])
    assert.throws(() => poppy({ organization, ...options } as PoppyOptions), TypeError);
});

test("Fetch respects authority, ownership, methods and preconditions on both routes", async () => {
  const { fetch, next } = poppy({ organization, oauth: { issuer } });
  for (const url of [discovery, metadata]) {
    for (const [method, headers, status] of [
      ["GET", { host: "BOOKS.EXAMPLE:443", "x-forwarded-host": "bad.example" }, 200],
      ["GET", { host: "books.example:443:443" }, 404],
      ["GET", { host: "bad.example", "x-forwarded-host": "books.example" }, 404],
      ["POST", {}, 405],
      ["OPTIONS", {}, 405],
      ["GET", { "if-match": "*" }, 200],
      ["GET", { "if-match": '"unknown"', "if-none-match": "*" }, 412],
      ["HEAD", { "if-none-match": "*" }, 304],
      ["HEAD", {}, 200],
    ] as const) {
      const response = fetch(new Request(url, { method, headers }))!;
      assert.equal(response.status, status);
      assert.equal(response.headers.get("vary"), "Host");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      if (status === 405) assert.equal(response.headers.get("allow"), "GET, HEAD");
      if (status >= 400) assert.equal(response.headers.get("cache-control"), "no-store");
      if (method === "HEAD") assert.equal(await response.text(), "");
    }
  }
  const proxy = new Request(discovery.replace(origin, "http://localhost:3000"), {
    headers: { host: organization.domain },
  });
  assert.equal(next(proxy)?.status, 200);
  assert.equal(fetch(proxy)?.status, 404);
  assert.equal(next(new Request(discovery))?.status, 404);
  assert.equal(poppy({ organization }).fetch(new Request(metadata)), undefined);
  assert.equal(
    poppy({ organization, manageOAuthRoute: true }).fetch(new Request(metadata))?.status,
    404,
  );
  assert.equal(
    poppy({ organization, oauth: { issuer }, manageOAuthRoute: false }).fetch(
      new Request(metadata),
    ),
    undefined,
  );
  assert.equal(fetch(new Request(discovery + "/")), undefined);
  assert.equal(fetch(new Request(discovery + "?other"))?.status, 404);
});

test("join and version documents cannot shadow each other or discovery", () => {
  for (const browser_session_endpoint of [
    "https://join.example/.well-known/poppy.json",
    origin + "/.well-known/poppy%2Ejson",
    origin + "/.well-known/oauth-protected-resource",
  ]) {
    assert.throws(
      () => poppy({ organization, web: { browser_session_endpoint } }),
      /browser_session_endpoint/,
    );
  }
  for (const suffix of ["/join", "/j%6fin?version=2", "/join/authorize", "/join/authorize?"]) {
    const supported_versions = { "2.0": origin + suffix };
    const web = { browser_session_endpoint: origin + "/join" };
    assert.throws(() => poppy({ organization, web, supported_versions }), /supported_versions/);
    assert.doesNotThrow(() =>
      poppy({
        organization,
        web: { browser_session_endpoint: "https://join.example/join" },
        supported_versions,
      }),
    );
  }
});

test("real Auth.js session refresh stays on the private route", async () => {
  const secret = crypto.randomUUID();
  const salt = "__Secure-authjs.session-token";
  const token = await encode({ secret, salt, token: { sub: "42", name: "Reader" } });
  const { handle } = poppy({ organization });
  const run = (url: string) =>
    handle({
      event: { request: new Request(url, { headers: { cookie: `${salt}=${token}` } }) },
      resolve: ({ request }) => Auth(request, { secret, providers: [], trustHost: true }),
    });
  const session = await run(origin + "/auth/session");
  assert.equal((await session.json()).user.name, "Reader");
  assert.match(session.headers.get("set-cookie")!, /authjs.session-token=/);
  const doc = await run(discovery);
  assert.equal(doc.headers.has("set-cookie"), false);
  assert.equal(doc.headers.get("cache-control"), "no-store");
  assert.equal(doc.headers.get("vary"), "Host");
  assert.deepEqual(await doc.json(), { protocol_version: "1.0", organization, web: {} });
});

test("browser join dispatches only §6 calls, protects the form and keeps both submit cookies", async () => {
  const endpoint = origin + "/join";
  const handlers = {
    page: () =>
      new Response("form", {
        headers: { "CDN-Cache-Control": "public", "Set-Cookie": "binding=a" },
      }),
    authorize: async (req: Request) =>
      new Response(null, { status: (await req.json()).code === "abc" ? 204 : 400 }),
    submit: () =>
      new Response(null, {
        status: 303,
        headers: [
          ["Location", "/"],
          ["Set-Cookie", "binding=; Max-Age=0"],
          ["Set-Cookie", "session=b"],
        ],
      }),
  };
  const bind = (browser_session_endpoint: string) =>
    poppy({ organization, web: { browser_session_endpoint } }).browserSession(handlers);
  assert.equal(await bind("https://join.example")(new Request(origin)), undefined);
  assert.equal(await bind("https://join.example")(new Request(origin + "/?page=2")), undefined);
  for (const browser_session_endpoint of [discovery, metadata]) {
    assert.throws(
      () => poppy({ organization, manageOAuthRoute: true, web: { browser_session_endpoint } }),
      /browser_session_endpoint/,
    );
  }
  const join = bind(endpoint);
  const page = (await join(new Request(endpoint)))!;
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.has("cdn-cache-control"), false);
  assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  for (const url of [origin, endpoint]) {
    assert.equal(
      (await bind(url)(new Request(url + "/authorize", { method: "POST", body: '{"code":"abc"}' })))
        ?.status,
      204,
    );
  }
  const submit = (await join(new Request(endpoint, { method: "POST" })))!;
  assert.equal(submit.status, 303);
  assert.equal(submit.headers.get("location"), origin + "/");
  assert.equal(submit.headers.get("cache-control"), "no-store");
  assert.deepEqual(submit.headers.getSetCookie(), ["binding=; Max-Age=0", "session=b"]);
  assert.equal((await join(new Request(endpoint + "/authorize")))?.status, 405);
  const port = origin + ":8443/join";
  assert.equal(
    (await bind(port)(new Request(port, { headers: { host: "books.example:443" } })))?.status,
    404,
  );
  assert.equal(await join(new Request(origin + "/auth/session")), undefined);
});

test("join snapshots handlers, rejects conflicting Fetch hosts and resolves Next redirects publicly", async () => {
  const { browserSession } = poppy({
    organization,
    web: { browser_session_endpoint: origin + "/join" },
  });
  const page = () => new Response("form");
  const submit = () => new Response(null, { status: 303, headers: { Location: "/orders" } });
  assert.throws(() => Reflect.apply(browserSession, null, [{ page, submit }]), /authorize/);
  const handlers = { page, submit, authorize: () => new Response(null, { status: 204 }) };
  const fetchJoin = browserSession(handlers);
  const nextJoin = browserSession(handlers, "next");
  handlers.page = () => new Response("changed");
  assert.equal(await (await fetchJoin(new Request(origin + "/join")))?.text(), "form");
  const headers = { host: "BOOKS.EXAMPLE:443" };
  const rewritten = new Request("http://localhost:3000/join", { method: "POST", headers });
  assert.equal((await fetchJoin(rewritten))?.status, 404);
  assert.equal((await nextJoin(rewritten))?.headers.get("location"), origin + "/orders");
  assert.equal((await nextJoin(new Request(origin + "/join")))?.status, 404);
  for (const dispatch of [fetchJoin, nextJoin]) {
    assert.equal(
      (await dispatch(new Request("file://books.example/join", { headers })))?.status,
      404,
    );
    assert.equal((await dispatch(new Request(origin + "/join?", { headers })))?.status, 404);
  }
});
