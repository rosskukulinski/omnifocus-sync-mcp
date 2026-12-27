import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../src/config.js";
import { Database } from "../src/ofocus/database.js";
import { OmniFocusService } from "../src/ofocus/service.js";
import { WebDavClient, WebDavTimeoutError } from "../src/webdav/client.js";

const TIMEOUT_MS = 200;

/** A loopback server that logs each request's method, then hands it to `handler`. */
async function serve(t: TestContext, handler: http.RequestListener) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.method!);
    req.resume();
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, requests };
}

const clientFor = (baseUrl: string) =>
  new WebDavClient({ baseUrl, username: "someuser", password: "s3cret", timeoutMs: TIMEOUT_MS });

/** Run `op`, which must time out in under 2 s, and return its error. */
async function timesOut(op: () => Promise<unknown>): Promise<Error> {
  const start = performance.now();
  const err = await op().then(
    () => assert.fail("expected a timeout"),
    (e: Error) => e,
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  return err;
}

test("a server that never answers times out, naming the method and path but no credentials", async (t) => {
  const { baseUrl } = await serve(t, () => {});
  const err = await timesOut(() => clientFor(baseUrl).get(`${baseUrl}/db/file.zip`));
  assert.ok(err instanceof WebDavTimeoutError);
  assert.equal(err.message, "GET /db/file.zip timed out after 200 ms");
});

test("a server that stalls part-way through the body times out", async (t) => {
  const { baseUrl } = await serve(t, (_req, res) => {
    res.writeHead(200, { "Content-Length": "100" });
    res.write("only the start");
  });
  const err = await timesOut(() => clientFor(baseUrl).get(`${baseUrl}/db/file.zip`));
  assert.ok(err instanceof WebDavTimeoutError);
  assert.match(err.message, /^GET \/db\/file\.zip timed out/);
});

test("a stall after the auth challenge times out, and the error leaks no credentials", async (t) => {
  const { baseUrl, requests } = await serve(t, (req, res) => {
    if (req.headers.authorization) return; // stall once authenticated
    res.writeHead(401, { "WWW-Authenticate": 'Digest realm="r", nonce="n", qop="auth"' }).end();
  });
  const err = await timesOut(() => clientFor(baseUrl).get(`${baseUrl}/db/file.zip`));
  assert.ok(err instanceof WebDavTimeoutError);
  assert.doesNotMatch(err.message, /s3cret|someuser|Digest/);
  assert.equal(requests.length, 2);
});

test("a response within the deadline is returned whole", async (t) => {
  const { baseUrl } = await serve(t, (_req, res) => {
    res.write("first ");
    setTimeout(() => res.end("second"), 20);
  });
  assert.equal((await clientFor(baseUrl).get(`${baseUrl}/x`)).toString(), "first second");
});

test("a timed-out transaction upload is sent once and reported as outcome unknown", async (t) => {
  const { baseUrl, requests } = await serve(t, () => {});
  const service = new OmniFocusService({
    username: "test",
    password: "test",
    passphrase: "test",
    syncBaseUrl: baseUrl,
    database: "OmniFocus.ofocus",
    ofocusUrl: `${baseUrl}/test/OmniFocus.ofocus/`,
    clientName: "test",
    clientStateFile: path.join(os.tmpdir(), `ofsm-test-${crypto.randomUUID()}.json`),
    readOnly: false,
    httpTimeoutMs: TIMEOUT_MS,
  });
  const s = service as unknown as Record<string, unknown>;
  s.initialized = true;
  s.cache = {
    db: new Database(),
    listing: { transactions: [], clientFiles: [], encrypted: false },
    headTail: "bbbbbbbbbbb",
  };

  const err = await timesOut(() => service.addTask({ name: "Buy milk" }));

  assert.match(err.message, /^PUT \/test\/OmniFocus\.ofocus\/\S+\.zip timed out after 200 ms\./);
  assert.match(err.message, /outcome is unknown.*before retrying/);
  await sleep(2 * TIMEOUT_MS); // long enough for a retry to show up
  assert.deepEqual(requests, ["PUT"]);
  assert.equal(s.cache, null, "the next operation reloads the database");
});

test("OMNIFOCUS_HTTP_TIMEOUT_MS: default, override, and bad values", (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  process.env.OMNIFOCUS_SYNC_USERNAME = "test";
  process.env.OMNIFOCUS_SYNC_PASSWORD = "test";
  const withTimeout = (v: string) => {
    process.env.OMNIFOCUS_HTTP_TIMEOUT_MS = v;
    return loadConfig().httpTimeoutMs;
  };
  delete process.env.OMNIFOCUS_HTTP_TIMEOUT_MS;
  assert.equal(loadConfig().httpTimeoutMs, 30_000);
  assert.equal(withTimeout(""), 30_000);
  assert.equal(withTimeout("120000"), 120_000);
  for (const bad of ["0", "-1", "1.5", "30s", "2147483648"]) {
    assert.throws(() => withTimeout(bad), /OMNIFOCUS_HTTP_TIMEOUT_MS must be/, bad);
  }
});
