/**
 * Story A2 checks: admin-entered endpoint URLs can't reach internal addresses.
 *
 * - Address and URL rules (literal private IPs, the metadata IP, odd IPv4
 *   spellings, IPv6 forms).
 * - Save-time DNS: a name resolving (A or AAAA) to a private address is refused.
 * - Request-time DNS: the lookup node:https uses refuses private answers, so a
 *   rebind after saving fails, and no connection is made.
 * - Redirects are failures and are not followed; the response size is capped;
 *   timeouts abort. These use real local sockets.
 *
 * Run with: npx tsx scripts/test-endpoint-safety.ts
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { lookup as realLookup } from "node:dns";
import {
  checkEndpointUrl,
  checkHostResolvesPublic,
  createHttpsTransport,
  createSafeLookup,
  EndpointSafetyError,
  isBlockedAddress,
  safePostJson,
  statusClass,
} from "../amplify/function/shared/endpointSafety.ts";

async function main() {
  /* ---------- addresses ---------- */
  const blocked = [
    "127.0.0.1", "127.8.9.10", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "169.254.0.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.0.192",
    "::1", "::", "fd00:ec2::254", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
    "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2001::1", "not-an-ip",
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `blocked: ${ip}`);
  const allowed = ["104.18.2.115", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::6812:273", "2a00:1450:4001::200e", "::ffff:8.8.8.8"];
  for (const ip of allowed) assert.equal(isBlockedAddress(ip), false, `public: ${ip}`);

  /* ---------- URLs ---------- */
  assert.equal(checkEndpointUrl("https://openrouter.ai/api/v1/chat/completions").ok, true);
  assert.equal(checkEndpointUrl("https://openrouter.ai:443/api/v1/chat/completions").ok, true);
  const refusedUrls: Array<[string, string]> = [
    ["http://openrouter.ai/v1", "invalid_url"],
    ["https://user:pw@openrouter.ai/v1", "invalid_url"],
    ["https://openrouter.ai:8443/v1", "invalid_url"],
    ["https://openrouter.ai/v1#x", "invalid_url"],
    ["not a url", "invalid_url"],
    ["https://169.254.169.254/latest/meta-data/", "blocked_address"],
    ["https://10.0.0.5/v1", "blocked_address"],
    ["https://[::1]/v1", "blocked_address"],
    ["https://[fd00:ec2::254]/", "blocked_address"],
    ["https://[::ffff:a9fe:a9fe]/", "blocked_address"],
    ["https://2852039166/", "blocked_address"], // 169.254.169.254 as one number
    ["https://0251.0376.0251.0376/", "blocked_address"], // octal metadata
    ["https://0x7f000001/", "blocked_address"],
    ["https://localhost/v1", "blocked_address"],
    ["https://LOCALHOST./v1", "blocked_address"],
    ["https://api.localhost/v1", "blocked_address"],
    ["https://metadata.google.internal/", "blocked_address"],
    ["https://printer.local/", "blocked_address"],
    ["https://intranet/", "blocked_address"],
  ];
  for (const [url, type] of refusedUrls) {
    const check = checkEndpointUrl(url);
    assert.equal(check.ok, false, `refused: ${url}`);
    if (!check.ok) assert.equal(check.errorType, type, `error type for ${url}`);
  }

  /* ---------- save-time DNS (A and AAAA) ---------- */
  const records: Record<string, { v4?: string[]; v6?: string[]; fail?: string }> = {
    "public.example": { v4: ["104.18.2.115"], v6: ["2606:4700::1"] },
    "private-a.example": { v4: ["10.1.2.3"] },
    "private-aaaa.example": { v4: ["104.18.2.115"], v6: ["fd00:ec2::254"] },
    "v6only.example": { v6: ["2606:4700::1"] },
    "none.example": {},
    "servfail.example": { fail: "ESERVFAIL" },
  };
  const resolver = {
    resolve4: async (host: string) => {
      const r = records[host];
      if (!r) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
      if (r.fail) throw Object.assign(new Error("fail"), { code: r.fail });
      if (!r.v4) throw Object.assign(new Error("nodata"), { code: "ENODATA" });
      return r.v4;
    },
    resolve6: async (host: string) => {
      const r = records[host];
      if (!r) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
      if (r.fail) throw Object.assign(new Error("fail"), { code: r.fail });
      if (!r.v6) throw Object.assign(new Error("nodata"), { code: "ENODATA" });
      return r.v6;
    },
  };
  assert.equal((await checkHostResolvesPublic("public.example", resolver)).ok, true);
  assert.equal((await checkHostResolvesPublic("v6only.example", resolver)).ok, true);
  for (const [host, type] of [
    ["private-a.example", "blocked_address"],
    ["private-aaaa.example", "blocked_address"],
    ["none.example", "dns_error"],
    ["missing.example", "dns_error"],
    ["servfail.example", "dns_error"],
  ] as const) {
    const result = await checkHostResolvesPublic(host, resolver);
    assert.equal(result.ok, false, `save refused: ${host}`);
    if (!result.ok) assert.equal(result.errorType, type, `error type for ${host}`);
  }

  /* ---------- request-time lookup: refuses private answers, so a rebind fails ---------- */
  let answer: string[] = ["104.18.2.115"];
  const fakeLookup = (_host: string, _opts: unknown, cb: (e: NodeJS.ErrnoException | null, a: Array<{ address: string; family: number }>) => void) =>
    cb(null, answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  const safe = createSafeLookup(fakeLookup as never);
  const lookupOnce = (opts: { all?: boolean; family?: number }) =>
    new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
      safe("rebind.example", opts, (error, address) => resolve({ error, address })),
    );
  let looked = await lookupOnce({ all: true });
  assert.equal(looked.error, null, "public answer passes");
  assert.deepEqual(looked.address, [{ address: "104.18.2.115", family: 4 }], "all:true gets an address list");
  const single = await new Promise<unknown[]>((resolve) => safe("rebind.example", {}, (...args) => resolve(args)));
  assert.deepEqual(single, [null, "104.18.2.115", 4], "without all: (null, address, family)");
  const asNumber = await new Promise<unknown[]>((resolve) => safe("rebind.example", 4 as never, (...args) => resolve(args)));
  assert.deepEqual(asNumber, [null, "104.18.2.115", 4], "family passed as a number");
  const familiesAsked: unknown[] = [];
  const recordingSafe = createSafeLookup(((host: string, opts: { family?: number }, cb: never) => {
    familiesAsked.push(opts.family);
    (fakeLookup as never as (h: string, o: unknown, c: never) => void)(host, opts, cb);
  }) as never);
  await new Promise((resolve) => recordingSafe("rebind.example", { family: "IPv6" as never, all: true }, resolve as never));
  assert.deepEqual(familiesAsked, [6], "the family option reaches the resolver");
  answer = ["104.18.2.115", "fd00:ec2::254"];
  assert.equal((await lookupOnce({ all: true })).error?.code, "EBLOCKEDADDRESS", "public A with a private AAAA is refused");
  answer = ["104.18.2.115"];
  answer = ["127.0.0.1"]; // the record changes after the URL was saved
  looked = await lookupOnce({ all: true });
  assert.equal(looked.error?.code, "EBLOCKEDADDRESS", "rebind to loopback refused");
  answer = ["104.18.2.115", "169.254.169.254"];
  looked = await lookupOnce({});
  assert.equal(looked.error?.code, "EBLOCKEDADDRESS", "any private answer fails the lookup");
  answer = ["fd00:ec2::254"];
  assert.equal((await lookupOnce({ family: 6 })).error?.code, "EBLOCKEDADDRESS");

  // The real https transport with that lookup makes no connection to a private address.
  let connections = 0;
  const tcp = createTcpServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const tcpPort = (tcp.address() as AddressInfo).port;
  answer = ["127.0.0.1"];
  const rebindTransport = createHttpsTransport(safe);
  await assert.rejects(
    () => rebindTransport(new URL(`https://rebind.example:${tcpPort}/v1`), { headers: {}, body: "{}", timeoutMs: 2000, maxBytes: 1000 }),
    (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "blocked_address",
  );
  // A name the real resolver maps to loopback is refused the same way.
  await assert.rejects(
    () => createHttpsTransport()(new URL(`https://localhost:${tcpPort}/v1`), { headers: {}, body: "{}", timeoutMs: 2000, maxBytes: 1000 }),
    (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "blocked_address",
  );
  assert.equal(connections, 0, "no connection reached the private address");
  tcp.close();

  // safePostJson refuses literal private URLs before any lookup.
  await assert.rejects(
    () => safePostJson("https://169.254.169.254/latest/meta-data", { headers: {}, body: "{}", timeoutMs: 1000, maxBytes: 100 }),
    (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "blocked_address",
  );

  /* ---------- production HTTPS transport, end to end ---------- */
  // A self-signed certificate made for this run (no key is kept). The safe
  // lookup is real except that it allows 127.0.0.1, so the request can reach
  // the local server; everything else (node:https, the lookup's callback
  // shape under autoSelectFamily, TLS checks, response handling) is production code.
  // Needs the openssl CLI to make the certificate. CI (amplify.yml) installs
  // it and sets REQUIRE_TLS_TEST=1, so there a missing openssl is a failure.
  // A local run without openssl skips only this block, and says so.
  let hasOpenssl = true;
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    hasOpenssl = false;
  }
  if (!hasOpenssl && process.env.REQUIRE_TLS_TEST === "1") throw new Error("openssl is required for the TLS end-to-end test");
  if (!hasOpenssl) process.stdout.write("SKIPPED: production HTTPS success-path test (openssl not available)\n");
  const certDir = hasOpenssl ? mkdtempSync(join(tmpdir(), "endpoint-safety-")) : "";
  if (hasOpenssl) try {
    // A config file instead of -addext, so OpenSSL 1.0.2 (Amazon Linux 2) and 3.x both work.
    writeFileSync(join(certDir, "req.cnf"), [
      "[req]", "distinguished_name = dn", "x509_extensions = v3", "prompt = no",
      "[dn]", "CN = model.test",
      "[v3]", "subjectAltName = DNS:model.test", "",
    ].join("\n"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", join(certDir, "req.cnf"),
      "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
    ], { stdio: "ignore" });
    const cert = readFileSync(join(certDir, "cert.pem"));
    const tlsServer = createHttpsServer({ key: readFileSync(join(certDir, "key.pem")), cert }, (req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(301, { Location: "https://169.254.169.254/" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"choices":[{"message":{"content":"ok"}}]}');
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    const tlsPort = (tlsServer.address() as AddressInfo).port;
    const toLoopback = (_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: "127.0.0.1", family: 4 }]);
    const allowLoopbackForTest = (address: string) => address !== "127.0.0.1" && isBlockedAddress(address);
    const trustTestCert = ((options: object, callback: never) => httpsRequest({ ...options, ca: cert }, callback)) as never;
    const prodTransport = createHttpsTransport(createSafeLookup(toLoopback as never, allowLoopbackForTest), trustTestCert);
    const okHttps = await prodTransport(new URL(`https://model.test:${tlsPort}/v1/chat/completions`), {
      headers: { "Content-Type": "application/json" }, body: "{}", timeoutMs: 3000, maxBytes: 64 * 1024,
    });
    assert.equal(okHttps.status, 200, "production HTTPS transport completes a request");
    assert.match(okHttps.text, /"ok"/);
    await assert.rejects(
      () => prodTransport(new URL(`https://model.test:${tlsPort}/redirect`), { headers: {}, body: "{}", timeoutMs: 3000, maxBytes: 1000 }),
      (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "redirect",
    );
    // Same server, certificate not trusted: a TLS failure, not a success.
    const untrusted = createHttpsTransport(createSafeLookup(toLoopback as never, allowLoopbackForTest));
    await assert.rejects(
      () => untrusted(new URL(`https://model.test:${tlsPort}/v1`), { headers: {}, body: "{}", timeoutMs: 3000, maxBytes: 1000 }),
      (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "tls_error",
    );
    // And with the real address check, loopback is refused before connecting.
    const strict = createHttpsTransport(createSafeLookup(toLoopback as never), trustTestCert);
    await assert.rejects(
      () => strict(new URL(`https://model.test:${tlsPort}/v1`), { headers: {}, body: "{}", timeoutMs: 3000, maxBytes: 1000 }),
      (error: unknown) => error instanceof EndpointSafetyError && error.errorType === "blocked_address",
    );
    tlsServer.close();
  } finally {
    rmSync(certDir, { recursive: true, force: true });
  }

  /* ---------- redirects, size cap and timeout over real sockets ---------- */
  // These use plain HTTP on 127.0.0.1 with a permissive lookup, to exercise
  // the transport's response handling. Production always uses https + safe lookup.
  const seen: string[] = [];
  const http = createHttpServer((req, res) => {
    seen.push(req.url || "");
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    } else if (req.url === "/redirect-307") {
      res.writeHead(307, { Location: "/ok" });
      res.end();
    } else if (req.url === "/big") {
      res.writeHead(200);
      res.write("x".repeat(40_000));
      res.end("y".repeat(40_000));
    } else if (req.url === "/big-declared") {
      res.writeHead(200, { "Content-Length": "500000" });
      res.end("z");
    } else if (req.url === "/slow") {
      setTimeout(() => res.end("{}"), 3000);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"choices":[]}');
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  const plain = createHttpsTransport(
    ((host: string, opts: unknown, cb: never) => realLookup(host, opts as never, cb)) as never,
    httpRequest as never,
  );
  const post = (path: string, extra: Partial<{ timeoutMs: number; maxBytes: number }> = {}) =>
    plain(new URL(`http://127.0.0.1:${port}${path}`), { headers: { "Content-Type": "application/json" }, body: "{}", timeoutMs: 2000, maxBytes: 64 * 1024, ...extra });
  const typeOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return "ok";
    } catch (error) {
      return error instanceof EndpointSafetyError ? error.errorType : `other:${(error as Error)?.message}`;
    }
  };

  const ok = await post("/ok");
  assert.equal(ok.status, 200);
  assert.equal(ok.text, '{"choices":[]}');
  assert.equal(await typeOf(post("/redirect")), "redirect");
  assert.equal(await typeOf(post("/redirect-307")), "redirect");
  assert.deepEqual(seen.filter((u) => u.startsWith("/latest") || u === "/ok").length, 1, "redirect targets were never requested");
  assert.equal(await typeOf(post("/big")), "response_too_large");
  assert.equal(await typeOf(post("/big-declared")), "response_too_large");
  const slowStart = Date.now();
  assert.equal(await typeOf(post("/slow", { timeoutMs: 300 })), "timeout");
  assert.ok(Date.now() - slowStart < 1500, "timeout aborts promptly");
  http.close();

  assert.equal(statusClass(204), "2xx");
  assert.equal(statusClass(503), "5xx");
  assert.equal(statusClass(0), null);

  process.stdout.write("endpoint safety checks passed\n");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
