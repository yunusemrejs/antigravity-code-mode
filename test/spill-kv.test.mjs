import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KvStore } from "../src/store/kv-store.mjs";
import { SpillStore } from "../src/store/spill-store.mjs";

describe("SpillStore & KvStore", () => {
  it("stores oversized payloads under $ref:<hex>, scrubs secrets, and paginates/queries via inspect", () => {
    const store = new SpillStore({ ttlMs: 60_000, maxEntries: 4, maxTotalBytes: 20_000 });
    const payload = {
      secret: "ghp_1234567890abcdef1234567890",
      items: Array.from({ length: 50 }, (_, i) => ({
        id: i,
        name: `item-${i}`,
        tag: i % 2 === 0 ? "even" : "odd",
      })),
    };

    const putRes = store.put(payload, { maxOutputBytes: 1024 });
    assert.match(putRes.handleId, /^\$ref:[a-f0-9]+$/);
    assert.equal(putRes.shapeSummary.kind, "object");
    assert.ok(putRes.preview.length <= 1024);
    assert.ok(!putRes.preview.includes("ghp_1234567890"));

    const page1 = store.inspect({ handleId: putRes.handleId, offset: 0, limit: 120 });
    assert.equal(page1.offset, 0);
    assert.equal(page1.slice.length, 120);
    assert.equal(page1.truncated, true);
    assert.ok(!page1.slice.includes("ghp_1234567890"));

    const jqItem = store.inspect({ handleId: putRes.handleId, jqPath: "$.items[3].name" });
    assert.equal(jqItem.slice, "item-3");

    const jqWild = store.inspect({ handleId: putRes.handleId, jqPath: ".items[0..2][*].id" });
    const sliced = store.inspect({ handleId: putRes.handleId, jqPath: ".items[0..2]" });
    assert.deepEqual(JSON.parse(sliced.slice).map((x) => x.id), [0, 1]);
    assert.deepEqual(JSON.parse(jqWild.slice), [0, 1]);

    // Disallow prototype properties in jqPath
    assert.throws(() => store.inspect({ handleId: putRes.handleId, jqPath: ".__proto__" }));
  });

  it("enforces TTL expiry and FIFO eviction in SpillStore", async () => {
    const store = new SpillStore({ ttlMs: 40, maxEntries: 2, maxTotalBytes: 10_000 });
    const r1 = store.put("first-payload");
    const r2 = store.put("second-payload");
    const r3 = store.put("third-payload");

    // r1 should be evicted due to maxEntries: 2
    assert.equal(store.get(r1.handleId), null);
    assert.ok(store.get(r2.handleId));
    assert.ok(store.get(r3.handleId));

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(store.get(r2.handleId), null);
    assert.throws(() => store.inspect({ handleId: r3.handleId }), {
      code: "ERR_SPILL_NOT_FOUND",
    });
  });

  it("supports KvStore get/set/del/list, TTL expiry, size caps, and __proto__ safety", async () => {
    const kv = new KvStore({
      ttlMs: 60_000,
      maxEntries: 3,
      maxValueBytes: 256,
      maxTotalBytes: 512,
    });

    assert.deepEqual(kv.set("alpha", { count: 1 }), { ok: true });
    assert.deepEqual(kv.get("alpha"), { count: 1 });

    // __proto__ key must not pollute Object.prototype
    kv.set("__proto__", { polluted: true });
    assert.equal(({}).polluted, undefined);
    assert.deepEqual(kv.get("__proto__"), { polluted: true });

    // Reject unserializable and oversized values
    assert.throws(() => kv.set("fn", () => {}), { code: "ERR_INVALID_KV_VALUE" });
    assert.throws(() => kv.set("big", "x".repeat(300)), { code: "ERR_KV_VALUE_TOO_LARGE" });

    // Eviction on maxEntries: 3
    kv.set("k1", 1);
    kv.set("k2", 2);
    assert.equal(kv.list().length, 3);
    assert.equal(kv.get("alpha"), null);

    // TTL expiry
    kv.set("ephemeral", "soon-gone", 0.04);
    assert.equal(kv.get("ephemeral"), "soon-gone");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(kv.get("ephemeral"), null);

    assert.deepEqual(kv.del("k2"), { deleted: true });
    assert.deepEqual(kv.del("k2"), { deleted: false });
  });
});
