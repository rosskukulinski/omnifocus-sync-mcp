import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fc from "fast-check";
import {
  DocumentKey,
  decryptFile,
  encryptFile,
  marshalSlots,
  parseSlots,
  Slot,
  SlotType,
} from "../src/crypto/index.js";
import { Database } from "../src/ofocus/database.js";
import { buildAddTask, buildUpdateTask } from "../src/ofocus/writer.js";
import { parseDigestChallenge } from "../src/webdav/digest.js";

// FUZZ_RUNS raises the number of cases per property, e.g. FUZZ_RUNS=50000 npm test.
// The crypto properties run a fifth as many.
const RUNS = Number(process.env.FUZZ_RUNS ?? 1000);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("FUZZ_RUNS must be a positive integer");
const CRYPTO_RUNS = Math.ceil(RUNS / 5);

// ---- XML text ----

/** XML 1.0 `Char`, written out by code point, independently of the writer's regex. */
function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    cp >= 0x10000
  );
}

// Iterating a string yields whole code points, and lone surrogates on their own.
const sanitized = (s: string) => [...s].filter((c) => isXmlChar(c.codePointAt(0)!)).join("");

/** What the parser gives back for text we wrote. */
const readBack = (s: string) => sanitized(s).replace(/\r\n?/g, "\n").trim();

function assertXmlChars(xml: string): void {
  for (const c of xml) {
    const cp = c.codePointAt(0)!;
    assert.ok(isXmlChar(cp), `forbidden U+${cp.toString(16).padStart(4, "0")} in the XML`);
  }
}

/** Text weighted towards what breaks XML: controls, surrogates, whitespace, markup. */
const xmlText = fc
  .array(
    fc.oneof(
      fc.integer({ min: 0, max: 0x1f }).map((c) => String.fromCharCode(c)),
      fc.integer({ min: 0xd800, max: 0xdfff }).map((c) => String.fromCharCode(c)),
      fc.integer({ min: 0, max: 0xffff }).map((c) => String.fromCharCode(c)),
      fc.integer({ min: 0x10000, max: 0x10ffff }).map((c) => String.fromCodePoint(c)),
      fc.constantFrom("\ufffe", "\uffff", "\ufeff", "\u00a0", "\r\n", " ", "&", "<", ">", '"', "'"),
      fc.constantFrom("]]>", "<![CDATA[", "<!--", "&amp;", "&lt;", "&#0;", "&#x1b;", "</name>", "</note>"),
      fc.string(),
    ),
    { maxLength: 12 },
  )
  .map((parts) => parts.join(""));

test("characters XML forbids never reach the transaction", () => {
  const dirty = "a\u0000b\u000bc\u001bd\ud800e\udc00f\ufffeg\uffffh";
  const add = buildAddTask({ name: dirty, note: dirty });
  const update = buildUpdateTask(add.id, { name: dirty, note: dirty });
  for (const xml of [add.xml, update]) {
    assertXmlChars(xml);
    assert.ok(xml.includes("<name>abcdefgh</name>"), xml);
    assert.ok(xml.includes("<note>abcdefgh</note>"), xml);
  }
});

test("valid text is written unchanged apart from escaping", () => {
  const valid = "tab\there\nnew line\r\n👩‍👩‍👧 é \u007f\u0085\ufffd ]]> & <b> \"q\" 'a'";
  const escaped =
    "tab\there\nnew line\r\n👩‍👩‍👧 é \u007f\u0085\ufffd ]]&gt; &amp; &lt;b&gt; &quot;q&quot; 'a'";
  const add = buildAddTask({ name: valid, note: valid });
  const update = buildUpdateTask(add.id, { name: valid, note: valid });
  for (const xml of [add.xml, update]) {
    assert.ok(xml.includes(`<name>${escaped}</name>`), xml);
    assert.ok(xml.includes(`<note>${escaped}</note>`), xml);
  }
});

test("property: buildAddTask text reads back sanitized, trimmed and newline-normalized", () => {
  fc.assert(
    fc.property(xmlText, xmlText, (name, note) => {
      const { xml, id } = buildAddTask({ name, note });
      assertXmlChars(xml);
      const db = new Database();
      db.applyTransaction(xml);
      assert.equal(db.tasks.size, 1);
      assert.equal(db.tasks.get(id)!.name, readBack(name));
      assert.equal(db.tasks.get(id)!.note, readBack(note) || null);
    }),
    { numRuns: RUNS },
  );
});

test("property: buildUpdateTask text reads back the same way", () => {
  fc.assert(
    fc.property(xmlText, fc.option(xmlText), (name, note) => {
      const { xml, id } = buildAddTask({ name: "before", note: "before", flagged: true });
      const db = new Database();
      db.applyTransaction(xml);
      const update = buildUpdateTask(id, { name, note });
      assertXmlChars(update);
      db.applyTransaction(update);
      assert.equal(db.tasks.size, 1);
      assert.equal(db.tasks.get(id)!.name, readBack(name));
      assert.equal(db.tasks.get(id)!.note, readBack(note ?? "") || null);
      assert.equal(db.tasks.get(id)!.flagged, true);
    }),
    { numRuns: RUNS },
  );
});

// ---- key slots ----

const slotContents = fc
  .oneof(
    { weight: 9, arbitrary: fc.integer({ min: 0, max: 16 }) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: 255 }) }, // the length byte's full range
  )
  .chain((units) => fc.uint8Array({ minLength: units * 4, maxLength: units * 4 }))
  .map((bytes) => Buffer.from(bytes));
const slot: fc.Arbitrary<Slot> = fc.record(
  { type: fc.integer({ min: 1, max: 6 }), id: fc.integer({ min: 0, max: 0xffff }), contents: slotContents },
  { noNullPrototype: true },
);
const slotList = fc.array(slot, { maxLength: 6 });

/** parseSlots, or null when it rejects the input as truncated. Anything else fails. */
function parseOrTruncated(blob: Buffer): Slot[] | null {
  try {
    return parseSlots(blob);
  } catch (e) {
    assert.ok(e instanceof Error && !(e instanceof RangeError), String(e));
    assert.match(e.message, /^Truncated key slot/);
    return null;
  }
}

test("truncated slot blobs are rejected with a clear error", () => {
  const blob = marshalSlots([
    { type: SlotType.ActiveAES_CTR_HMAC, id: 3, contents: crypto.randomBytes(32) },
  ]);
  assert.throws(() => parseSlots(blob.subarray(0, 1)), /^Error: Truncated key slot header/);
  assert.throws(() => parseSlots(blob.subarray(0, 3)), /^Error: Truncated key slot header/);
  assert.throws(() => parseSlots(blob.subarray(0, 4)), /^Error: Truncated key slot 3/);
  assert.throws(() => parseSlots(blob.subarray(0, 35)), /^Error: Truncated key slot 3/);
  assert.equal(parseSlots(blob.subarray(0, 36)).length, 1);
});

test("property: slots survive marshal and parse", () => {
  fc.assert(
    fc.property(slotList, (slots) => {
      assert.deepEqual(parseSlots(marshalSlots(slots)), slots);
    }),
    { numRuns: RUNS },
  );
});

test("property: a truncated slot blob never yields a short slot", () => {
  fc.assert(
    fc.property(slotList, fc.nat(), (slots, n) => {
      const blob = marshalSlots(slots);
      const parsed = parseOrTruncated(blob.subarray(0, n % (blob.length + 1)));
      // A cut between two slots can't be told from a shorter list.
      if (parsed) assert.deepEqual(parsed, slots.slice(0, parsed.length));
    }),
    { numRuns: RUNS },
  );
});

test("property: arbitrary bytes parse to whole slots or a clear error", () => {
  fc.assert(
    fc.property(fc.uint8Array({ maxLength: 128 }), (bytes) => {
      const blob = Buffer.from(bytes);
      const parsed = parseOrTruncated(blob);
      if (!parsed) return;
      let off = 0;
      for (const s of parsed) {
        assert.equal(s.contents.length, 4 * blob[off + 1]);
        off += 4 + s.contents.length;
      }
      assert.ok(off === blob.length || blob[off] === 0, "stopped before the end of the slots");
    }),
    { numRuns: RUNS },
  );
});

// ---- encrypted files ----

const FILE = "20260101000000=aaa+bbb.zip";
const HEADER_LEN = 32; // magic (20) + info length (2) + slot id (2) + padding (8)
const docKey = new DocumentKey([
  { type: SlotType.ActiveAES_CTR_HMAC, id: 7, contents: crypto.randomBytes(32) },
]);

/** Mostly small files, some around the 64 KiB segment boundary. */
const plaintext = fc.oneof(
  { weight: 9, arbitrary: fc.uint8Array({ maxLength: 300 }).map((bytes) => Buffer.from(bytes)) },
  { weight: 1, arbitrary: fc.integer({ min: 65530, max: 65542 }).map((n) => Buffer.alloc(n, "abc")) },
);

/** Half of all positions land in the header, the rest anywhere in the file. */
const position = fc.oneof(fc.integer({ min: 0, max: HEADER_LEN - 1 }), fc.nat());

function assertRejected(data: Buffer): void {
  assert.throws(
    () => decryptFile(docKey, FILE, data),
    (e) => {
      assert.ok(e instanceof Error && !(e instanceof RangeError), String(e));
      assert.match(
        e.message,
        /is not encrypted|^Truncated encrypted|^Malformed encrypted|^Unexpected per-file key info|^No key slot|^Non-zero header padding|shorter than its header|MAC mismatch/,
      );
      return true;
    },
  );
}

test("every truncated or damaged file header is rejected with a clear error", () => {
  const enc = encryptFile(docKey, FILE, Buffer.from("hello"));
  for (let n = 0; n < enc.length; n++) assertRejected(enc.subarray(0, n));
  assert.throws(() => decryptFile(docKey, FILE, enc.subarray(0, 21)), /Truncated encrypted file header/);
  assert.throws(() => decryptFile(docKey, FILE, enc.subarray(0, 23)), /Truncated encrypted file header/);
  const noInfo = Buffer.from(enc);
  noInfo.writeUInt16BE(0, 20);
  assert.throws(() => decryptFile(docKey, FILE, noInfo), /Malformed encrypted file header/);
});

test("property: files survive encrypt and decrypt", () => {
  fc.assert(
    fc.property(plaintext, (plain) => {
      assert.ok(decryptFile(docKey, FILE, encryptFile(docKey, FILE, plain)).equals(plain));
    }),
    { numRuns: CRYPTO_RUNS },
  );
});

test("property: any flipped bit is rejected with a clear error", () => {
  fc.assert(
    fc.property(plaintext, position, fc.integer({ min: 0, max: 7 }), (plain, pos, bit) => {
      const enc = encryptFile(docKey, FILE, plain);
      enc[pos % enc.length] ^= 1 << bit;
      assertRejected(enc);
    }),
    { numRuns: CRYPTO_RUNS },
  );
});

test("property: any truncation is rejected with a clear error", () => {
  fc.assert(
    fc.property(plaintext, position, (plain, pos) => {
      const enc = encryptFile(docKey, FILE, plain);
      assertRejected(enc.subarray(0, pos % enc.length));
    }),
    { numRuns: CRYPTO_RUNS },
  );
});

// ---- digest challenge ----

/** Arbitrary strings, and "Digest ..." headers made of plausible pieces. */
const challengeHeader = fc.oneof(
  xmlText,
  fc
    .array(
      fc.oneof(
        fc.constantFrom("realm=", "nonce=", "qop=", '"', ",", " ", "=", "\n", "__proto__=", "constructor="),
        fc.string({ maxLength: 8 }),
        fc.string({ maxLength: 8 }).map((s) => `realm="${s}"`),
        fc.string({ maxLength: 8 }).map((s) => `nonce="${s}"`),
      ),
      { maxLength: 12 },
    )
    .map((parts) => "Digest " + parts.join("")),
);

test("property: parseDigestChallenge never throws", () => {
  fc.assert(
    fc.property(challengeHeader, (header) => {
      const challenge = parseDigestChallenge(header);
      if (challenge === null) return;
      assert.ok(typeof challenge.realm === "string" && challenge.realm !== "");
      assert.ok(typeof challenge.nonce === "string" && challenge.nonce !== "");
    }),
    { numRuns: RUNS },
  );
});
