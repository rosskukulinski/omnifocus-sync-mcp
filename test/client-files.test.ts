import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { Database } from "../src/ofocus/database.js";
import { OmniFocusService } from "../src/ofocus/service.js";
import { OmniFocusStore } from "../src/ofocus/store.js";
import type { DavEntry, WebDavClient } from "../src/webdav/client.js";
import type { Config } from "../src/config.js";

const BASE = "http://127.0.0.1:9/test/OmniFocus.ofocus/";
const ME = "myClient001";
const OTHER = "appClient01";
const TXN = "00000000000000=aaaaaaaaaaa+bbbbbbbbbbb.zip";
const mine = (stamp: string) => `${stamp}=${ME}.client`;

/** An in-memory WebDAV folder with just what OmniFocusStore uses. */
class FakeDav {
  files = new Map<string, Uint8Array>();
  failDeletes = new Set<string>();
  /** PUTs of names ending in this fail; the file isn't stored. */
  failPuts: string | null = null;
  failList = false;

  constructor(names: string[] = []) {
    for (const n of names) this.files.set(n, new Uint8Array());
  }

  private nameOf(url: string): string {
    return url.slice(url.lastIndexOf("/") + 1);
  }

  async propfind(): Promise<DavEntry[]> {
    if (this.failList) throw new Error("PROPFIND -> 503");
    const dir = { href: "/test/OmniFocus.ofocus/", name: "OmniFocus.ofocus", isCollection: true };
    const files = [...this.files.keys()].map((name) => ({
      href: `/test/OmniFocus.ofocus/${name}`,
      name,
      isCollection: false,
    }));
    return [dir, ...files];
  }

  async put(url: string, body: Uint8Array): Promise<void> {
    const name = this.nameOf(url);
    if (this.failPuts && name.endsWith(this.failPuts)) throw new Error(`PUT ${name} -> 503`);
    this.files.set(name, body);
  }

  async get(url: string): Promise<Buffer> {
    const body = this.files.get(this.nameOf(url));
    if (!body) throw new Error(`GET ${this.nameOf(url)} -> 404`);
    return Buffer.from(body);
  }

  async delete(url: string): Promise<void> {
    const name = this.nameOf(url);
    if (this.failDeletes.has(name)) throw new Error(`DELETE ${name} -> 503`);
    this.files.delete(name);
  }

  async exists(url: string): Promise<boolean> {
    return this.files.has(this.nameOf(url));
  }
}

const storeOn = (dav: FakeDav) => new OmniFocusStore(dav as unknown as WebDavClient, BASE);
const sorted = (xs: Iterable<string>) => [...xs].sort();

test("pruneClientFiles keeps the new registration and deletes only this client's older ones", async () => {
  const keep = mine("20261226080000");
  const others = [`20261226073945=${OTHER}.client`, `20261226075427=${OTHER}.client`];
  const dav = new FakeDav([TXN, mine("20261226054141"), mine("20261226054208"), keep, ...others]);

  const deleted = await storeOn(dav).pruneClientFiles(ME, keep);

  assert.deepEqual(sorted(deleted), [mine("20261226054141"), mine("20261226054208")]);
  assert.deepEqual(sorted(dav.files.keys()), sorted([TXN, keep, ...others]));
});

test("pruneClientFiles deletes nothing unless the new registration is on the server", async () => {
  const dav = new FakeDav([mine("20261226054141")]);
  assert.deepEqual(await storeOn(dav).pruneClientFiles(ME, mine("20261226080000")), []);
  assert.deepEqual(sorted(dav.files.keys()), [mine("20261226054141")]);
});

test("pruneClientFiles leaves a newer registration from the same client alone", async () => {
  const keep = mine("20261226080000");
  const newer = mine("20261226080005");
  const dav = new FakeDav([keep, newer]);
  assert.deepEqual(await storeOn(dav).pruneClientFiles(ME, keep), []);
  assert.deepEqual(sorted(dav.files.keys()), sorted([keep, newer]));
});

test("pruneClientFiles only matches this exact client id", async () => {
  const keep = mine("20261226080000");
  const lookalikes = [
    `20261226054141=x${ME}.client`, // another id that ends with ours
    `20261226054141=${ME}x.client`, // another id that starts with ours
    `20261226054141=${ME}.client.bak`, // not a client file
  ];
  const dav = new FakeDav([keep, ...lookalikes]);
  assert.deepEqual(await storeOn(dav).pruneClientFiles(ME, keep), []);
  assert.equal(dav.files.size, 4);
});

test("a failed delete is skipped, not thrown, and the next prune retries it", async () => {
  const [old1, old2, keep] = [mine("20261226054141"), mine("20261226054208"), mine("20261226080000")];
  const dav = new FakeDav([old1, old2, keep]);
  dav.failDeletes.add(old1);
  assert.deepEqual(await storeOn(dav).pruneClientFiles(ME, keep), [old2]);

  dav.failDeletes.clear();
  const keep2 = mine("20261226080100");
  dav.files.set(keep2, new Uint8Array());
  assert.deepEqual(sorted(await storeOn(dav).pruneClientFiles(ME, keep2)), sorted([old1, keep]));
  assert.deepEqual(sorted(dav.files.keys()), [keep2]);
});

// ---- through a real service commit ----

function serviceOn(dav: FakeDav): { service: OmniFocusService; clientId: string } {
  const config: Config = {
    username: "test",
    password: "test",
    passphrase: "test",
    syncBaseUrl: "http://127.0.0.1:9",
    database: "OmniFocus.ofocus",
    ofocusUrl: BASE,
    clientName: "test",
    clientStateFile: path.join(os.tmpdir(), `ofsm-test-${crypto.randomUUID()}.json`),
    readOnly: false,
    httpTimeoutMs: 1000,
  };
  const service = new OmniFocusService(config);
  const s = service as unknown as Record<string, unknown>;
  s.store = storeOn(dav);
  s.initialized = true;
  s.cache = {
    db: new Database(),
    listing: { transactions: [], clientFiles: [], encrypted: false },
    headTail: "bbbbbbbbbbb",
  };
  const clientId = (s.clientState as { clientId: string }).clientId;
  return { service, clientId };
}

test("a commit leaves exactly one registration for this client and touches no other client's", async () => {
  const dav = new FakeDav([TXN, `20200101000000=${OTHER}.client`]);
  const { service, clientId } = serviceOn(dav);
  const stale = [`20200101000000=${clientId}.client`, `20200101000100=${clientId}.client`];
  for (const n of stale) dav.files.set(n, new Uint8Array());

  await service.addTask({ name: "Buy milk" });

  const names = [...dav.files.keys()];
  const ours = names.filter((n) => n.endsWith(`=${clientId}.client`));
  assert.equal(ours.length, 1);
  assert.ok(ours[0] > stale[1], "the survivor is the registration this commit wrote");
  assert.ok(names.includes(`20200101000000=${OTHER}.client`));
  const newTxns = names.filter((n) => n.endsWith(".zip") && n !== TXN);
  assert.equal(newTxns.length, 1);
  assert.match(newTxns[0], /=bbbbbbbbbbb\+[^.]+\.zip$/);
});

test("a commit still succeeds when cleaning up old registrations fails", async () => {
  const dav = new FakeDav([TXN]);
  const { service, clientId } = serviceOn(dav);
  dav.files.set(`20200101000000=${clientId}.client`, new Uint8Array());
  const realPut = dav.put.bind(dav);
  dav.put = async (url: string, body: Uint8Array) => {
    await realPut(url, body);
    if (url.endsWith(".client")) dav.failList = true; // the prune's listing fails
  };

  const { id } = await service.addTask({ name: "Buy milk" });

  assert.ok(id);
  assert.equal([...dav.files.keys()].filter((n) => n.endsWith(`=${clientId}.client`)).length, 2);
});

// ---- half-failed commits ----

const EMPTY_TXN = zipSync({
  "contents.xml": strToU8('<omnifocus xmlns="http://www.omnigroup.com/namespace/OmniFocus/v2"/>'),
});

/** `[parent, tail]` of every delta transaction on the server, in upload order. */
const deltas = (dav: FakeDav) =>
  [...dav.files.keys()]
    .filter((n) => n.endsWith(".zip") && n !== TXN)
    .map((n) => n.slice(n.indexOf("=") + 1, -".zip".length).split("+"));

test("a failed registration upload is a warning, and the next write descends from the new transaction", async (t) => {
  const dav = new FakeDav();
  dav.files.set(TXN, EMPTY_TXN);
  const { service, clientId } = serviceOn(dav);
  const warn = t.mock.method(console, "error", () => {});
  const stdout = t.mock.method(console, "log", () => {});
  dav.failPuts = ".client";

  const first = await service.addTask({ name: "Buy milk" });

  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /change was saved.*registration failed.*503/);
  assert.equal(stdout.mock.callCount(), 0);

  dav.failPuts = null;
  const second = await service.addTask({ name: "Buy bread" });

  const [a, b] = deltas(dav);
  assert.equal(deltas(dav).length, 2);
  assert.equal(a[0], "bbbbbbbbbbb");
  assert.equal(b[0], a[1], "the second transaction's parent is the first one's tail");
  assert.deepEqual(sorted((await service.db()).tasks.keys()), sorted([first.id, second.id]));
  assert.equal([...dav.files.keys()].filter((n) => n.endsWith(`=${clientId}.client`)).length, 1);
});

test("a failed transaction upload is an error, and the next operation reloads the database", async () => {
  const dav = new FakeDav();
  dav.files.set(TXN, EMPTY_TXN);
  const { service } = serviceOn(dav);
  const before = await service.db();
  dav.failPuts = ".zip";

  await assert.rejects(service.addTask({ name: "Buy milk" }), /503/);

  assert.deepEqual([...dav.files.keys()], [TXN], "nothing was registered for a failed write");
  // Meanwhile another client synced; the next write must see and follow it.
  dav.files.set("20260101000000=bbbbbbbbbbb+ccccccccccc.zip", EMPTY_TXN);
  dav.failPuts = null;
  assert.notEqual(await service.db(), before);
  await service.addTask({ name: "Buy milk" });
  assert.equal(deltas(dav).at(-1)![0], "ccccccccccc");
});
