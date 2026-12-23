import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { ExpressAuth } from "@auth/express";
import express from "express";
import { poppy } from "authjs-poppy";

const run = promisify(execFile);
const organization = { name: "Books", domain: "books.example" };
const issuer = "https://id.example";

async function listen(t: TestContext, server: http.Server | https.Server) {
  t.after(() => server[Symbol.asyncDispose]());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return `127.0.0.1:${address.port}`;
}

test("ExpressAuth and app-owned metadata keep their cookies; discovery does not", async (t) => {
  const app = express();
  const domain = await listen(t, http.createServer(app));
  app.use((req, res, next) => {
    if (req.headers.cookie) res.cookie("rotated", "private").set("ETag", '"app"');
    next();
  });
  app.use(poppy({ organization: { ...organization, domain } }).express);
  app.use("/auth", ExpressAuth({ secret: crypto.randomUUID(), providers: [], trustHost: true }));
  app.get("/.well-known/oauth-protected-resource", (_, res) => res.send("app-owned"));
  const url = "http://" + domain;
  const csrf = await fetch(url + "/auth/csrf");
  assert((await csrf.json()).csrfToken);
  assert.match(csrf.headers.get("set-cookie")!, /authjs.csrf-token/);
  const headers = { cookie: "session=a" };
  const appRoute = await fetch(url + "/.well-known/oauth-protected-resource", { headers });
  assert.equal(await appRoute.text(), "app-owned");
  assert.match(appRoute.headers.get("set-cookie")!, /rotated=/);
  const doc = await fetch(url + "/.well-known/poppy.json", { headers });
  assert.equal(doc.status, 200);
  assert.equal(doc.headers.has("set-cookie"), false);
  assert.equal(doc.headers.has("etag"), false);
  assert.equal(doc.headers.get("cache-control"), "no-store");
});

test("Express serves only the configured RFC 9728 resource paths before Auth.js", async (t) => {
  const app = express();
  const domain = await listen(t, http.createServer(app));
  const resource = `https://${domain}/mcp`;
  app.use(
    poppy({
      organization: { ...organization, domain },
      apis: [{ type: "mcp", url: resource, description: "Search" }],
      oauth: { issuer, resourcePaths: ["/orders"] },
    }).express,
  );
  app.use((_, res) => res.redirect("/auth/signin"));
  const metadata = `http://${domain}/.well-known/oauth-protected-resource`;
  for (const path of ["/mcp", "/orders"]) {
    const doc = await fetch(metadata + path);
    assert.equal(doc.status, 200);
    assert.equal(doc.headers.get("cache-control"), "no-store");
    assert.equal(doc.headers.get("vary"), "Host");
    assert.deepEqual(await doc.json(), {
      resource: `https://${domain}${path}`,
      authorization_servers: [issuer],
    });
  }
  assert.equal((await fetch(metadata + "/other", { redirect: "manual" })).status, 302);
});

test("Express replaces stale framing, matches HEAD byte length and respects flushed responses", async (t) => {
  const app = express();
  const domain = await listen(t, http.createServer(app));
  app.use((req, res, next) => {
    if (req.headers["x-flush"]) res.status(202).flushHeaders();
    else
      res.vary("Origin").set({
        "Content-Length": "7",
        "Last-Modified": new Date(0).toUTCString(),
        "CDN-Cache-Control": "public",
      });
    next();
  });
  app.use(poppy({ organization: { name: "Café", domain } }).express);
  app.use((_, res) => res.end("already sent"));
  const url = `http://${domain}/.well-known/poppy.json`;
  const get = await fetch(url);
  const bytes = await get.arrayBuffer();
  assert.equal(JSON.parse(new TextDecoder().decode(bytes)).organization.name, "Café");
  const head = await fetch(url, { method: "HEAD" });
  for (const response of [get, head]) {
    assert.equal(response.headers.get("content-length"), String(bytes.byteLength));
    assert.equal(response.headers.has("cdn-cache-control"), false);
    assert.equal(response.headers.has("last-modified"), false);
    assert.equal(response.headers.get("vary"), "Origin, Host");
  }
  const cached = await fetch(url, { headers: { "If-None-Match": "*" } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.has("content-length"), false);
  const flushed = await fetch(url, { headers: { "x-flush": "1" } });
  assert.equal(flushed.status, 202);
  assert.equal(await flushed.text(), "already sent");
});

test("HTTP and trusted HTTPS conformance", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "authjs-poppy-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cert = join(cwd, "server.crt");
  const key = join(cwd, "server.key");
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  const tls = { cert: await readFile(cert), key: await readFile(key) };
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: cert };
  for (const scheme of ["http", "https"]) {
    for (const mode of ["none", "configured", "disabled"]) {
      const app = express();
      const host = await listen(
        t,
        scheme === "https" ? https.createServer(tls, app) : http.createServer(app),
      );
      const url = `${scheme}://${host}`;
      app.use(
        poppy({
          organization,
          manageOAuthRoute: true,
          hosts: [organization.domain, "shop.example:8443", host],
          oauth: mode === "none" ? undefined : { issuer, disabled: mode === "disabled" },
        }).express,
      );
      const args = [
        "--url",
        url,
        "--host",
        organization.domain,
        "--allow-host",
        "shop.example:8443",
        "--oauth",
        mode,
      ];
      if (mode !== "none") args.push("--issuer", issuer);
      const result = await run("poppy-conformance", args, { env });
      t.diagnostic(`${scheme} ${mode}: ${result.stdout.trim()}`);
      if (scheme === "https" && mode === "none" && process.env.POPPY_VALIDATOR) {
        const official = await run(
          "poppy-conformance",
          ["--url", url, "--run-official-validator"],
          {
            env: { ...env, POPPY_VALIDATOR_ALLOW_PRIVATE: "1" },
          },
        );
        t.diagnostic(official.stdout.trim());
      }
    }
  }
});
