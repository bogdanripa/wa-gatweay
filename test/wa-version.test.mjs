// Which WhatsApp Web build the gateway presents itself as (waVersion.ts).
//
// WhatsApp retired the build baked into Baileys and refused every handshake
// with a 405, for every number, for 17 hours (2026-12-01).
import { test, describe } from "node:test";
import assert from "node:assert/strict";

process.env.WA_MONGO_URL ||= "mongodb://127.0.0.1:1/unused";   // config loads; nothing connects
process.env.WA_LOG_LEVEL ||= "silent";
const { WaVersionProvider, VERSION_TTL_MS, isWaVersion, sameVersion, CLIENT_VERSION_REFUSED } = await import("../dist/waVersion.js");

const NOW = [2, 3000, 1056755207], NEXT = [2, 3000, 1060000000], BAKED = [2, 3000, 1043857760];
function setup(answers, timeoutMs = 50) {
    const x = { now: 1_000_000, calls: [] };
    const sources = Object.entries(answers).map(([name, fn]) => ({ name, fetch: async () => { x.calls.push(name); return typeof fn === "function" ? fn() : fn; } }));
    return { x, p: new WaVersionProvider(sources, () => x.now, timeoutMs) };
}

describe("the build to connect as", () => {
    test("what WhatsApp serves now, asked once and remembered for a while", async () => {
        const { x, p } = setup({ whatsapp: { version: NOW, isLatest: true }, baileys: { version: BAKED, isLatest: true } });
        assert.deepEqual(await p.current(), NOW);
        assert.deepEqual(await p.current(), NOW);
        x.now += VERSION_TTL_MS - 1;
        assert.deepEqual(await p.current(), NOW);
        assert.deepEqual(x.calls, ["whatsapp"], "one lookup, and the second source never needed");
        x.now += 2;
        await p.current();
        assert.deepEqual(x.calls, ["whatsapp", "whatsapp"], "asked again once it has aged");
    });

    test("numbers reconnecting in the same instant share one lookup", async () => {
        const { x, p } = setup({ whatsapp: () => new Promise(r => setTimeout(() => r({ version: NOW, isLatest: true }), 10)) });
        const got = await Promise.all([p.current(), p.current(), p.current()]);
        assert.deepEqual(got, [NOW, NOW, NOW]);
        assert.deepEqual(x.calls, ["whatsapp"]);
    });

    test("a failed fetch comes back as the baked-in build marked not-latest: that is not an answer", async () => {
        // Both Baileys helpers do this instead of throwing.
        const { x, p } = setup({ whatsapp: { version: BAKED, isLatest: false, error: {} }, baileys: { version: NOW, isLatest: true } });
        assert.deepEqual(await p.current(), NOW);
        assert.deepEqual(x.calls, ["whatsapp", "baileys"]);
    });

    test("a source that throws, hangs or answers nonsense is passed over", async () => {
        for (const bad of [() => { throw new Error("dns"); }, () => new Promise(() => {}), null, { version: [2, 3000], isLatest: true }, { version: "2.3000.1", isLatest: true }, { version: [2, 3000, -1], isLatest: true }]) {
            const { p } = setup({ whatsapp: bad, baileys: { version: NOW, isLatest: true } });
            assert.deepEqual(await p.current(), NOW);
        }
    });

    test("nothing to be learned anywhere: the build that last connected, or else Baileys' own", async () => {
        const down = { whatsapp: null, baileys: null };
        const fresh = setup(down);
        assert.equal(await fresh.p.current(), undefined, "undefined leaves it to Baileys — and never throws");
        const seen = setup(down);
        seen.p.connected(NOW);
        assert.deepEqual(await seen.p.current(), NOW);
        assert.equal(seen.x.calls.length, 2);
        await seen.p.current();
        assert.equal(seen.x.calls.length, 4, "a fallback is not cached: the next connect asks again");
    });
});

describe("when WhatsApp refuses a build", () => {
    test("it is forgotten at once, so the very next attempt asks what the current one is", async () => {
        let serving = NOW;
        const { x, p } = setup({ whatsapp: () => ({ version: serving, isLatest: true }) });
        assert.deepEqual(await p.current(), NOW);
        serving = NEXT;                       // rotated inside the cache window
        assert.deepEqual(await p.current(), NOW, "still cached");
        p.refused(NOW);
        assert.deepEqual(await p.current(), NEXT);
        assert.equal(x.calls.length, 2);
    });

    test("a refused build is not kept as the fallback either", async () => {
        const { p } = setup({ whatsapp: null });
        p.connected(NOW);
        p.refused(NOW);
        assert.equal(await p.current(), undefined);
    });

    test("an old socket's refusal does not throw away a newer build learned since", async () => {
        const { x, p } = setup({ whatsapp: { version: NEXT, isLatest: true } });
        await p.current();
        p.refused(NOW);
        await p.current();
        assert.equal(x.calls.length, 1);
    });

    test("refused with no build of our own (Baileys' was used): ask next time", async () => {
        let n = 0;
        const { p } = setup({ whatsapp: () => (++n === 1 ? null : { version: NOW, isLatest: true }) });
        assert.equal(await p.current(), undefined);
        p.refused(undefined);
        assert.deepEqual(await p.current(), NOW);
    });
});

test("small things", () => {
    assert.equal(CLIENT_VERSION_REFUSED, 405);
    assert.equal(isWaVersion(NOW), true);
    for (const v of [null, [], [2, 3000], [0, 0, 0], ["2", "3000", "1"], [2, 3000, 1.5]]) assert.equal(isWaVersion(v), false);
    assert.equal(sameVersion(NOW, [...NOW]), true);
    assert.equal(sameVersion(NOW, NEXT), false);
    assert.equal(sameVersion(undefined, undefined), false);
});
