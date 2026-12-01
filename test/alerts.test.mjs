// Telling the operator a number is down (alerts.ts): quiet, but not once.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

process.env.WA_MONGO_URL ||= "mongodb://127.0.0.1:1/unused";   // config loads; nothing connects
process.env.WA_LOG_LEVEL ||= "silent";
const { ConnectionWatcher, GRACE_MS, FIRST_REMINDER_MS, REMINDER_EVERY_MS } = await import("../dist/alerts.js");

const MIN = 60_000, HOUR = 60 * MIN;
function setup(sessions) {
    const sent = [];
    const watcher = new ConnectionWatcher({ all: () => sessions }, { enabled: true, send: async (text) => { sent.push(text); } });
    let now = 1_000_000;
    return { sent, sessions, sweep: (advance = 0) => { now += advance; watcher.sweep(now); }, watcher };
}
const number = (over = {}) => ({ id: "gepetel", status: "connected", paired: true, lastError: undefined, lastCloseCode: undefined, ...over });

describe("a dropped connection", () => {
    test("that fixes itself inside the grace period says nothing", () => {
        const s = number();
        const { sent, sweep } = setup([s]);
        sweep();
        s.status = "connecting"; sweep(30_000); sweep(GRACE_MS - 60_000);
        s.status = "connected"; sweep(30_000);
        assert.deepEqual(sent, []);
    });

    test("that lasts is reported once, then again after an hour, then every six — and its recovery is announced", () => {
        const s = number();
        const { sent, sweep } = setup([s]);
        sweep();
        s.status = "connecting"; s.lastError = "Connection Failure";
        sweep(30_000); sweep(GRACE_MS);
        assert.equal(sent.length, 1);
        assert.match(sent[0], /^⚠️ gepetel has been disconnected for ~3 minutes/);
        for (let i = 0; i < 100; i++) sweep(30_000);            // 50 quiet minutes
        assert.equal(sent.length, 1, "not every sweep, not every few minutes");
        sweep(FIRST_REMINDER_MS);
        assert.equal(sent.length, 2);
        assert.match(sent[1], /^⏰ Still down\. ⚠️ gepetel has been disconnected for ~\d+ (minutes|hours)/);
        sweep(REMINDER_EVERY_MS - MIN); assert.equal(sent.length, 2);
        sweep(MIN); assert.equal(sent.length, 3);
        sweep(REMINDER_EVERY_MS); assert.equal(sent.length, 4);
        assert.match(sent[3], /disconnected for ~1[34] hours/);
        s.status = "connected"; sweep(30_000);
        assert.match(sent[4], /^✅ gepetel is back/);
        // The next outage starts from the top.
        s.status = "connecting"; sweep(30_000); sweep(GRACE_MS);
        assert.match(sent[5], /^⚠️ gepetel has been disconnected for ~3 minutes/);
    });

    test("WhatsApp refusing the client version is named for what it is", () => {
        const s = number();
        const { sent, sweep } = setup([s]);
        sweep();
        s.status = "connecting"; s.lastCloseCode = 405;
        sweep(30_000); sweep(GRACE_MS);
        assert.match(sent[0], /^🔴 gepetel: WhatsApp is refusing this gateway's client version/);
        assert.match(sent[0], /affects every number at once/);
        assert.match(sent[0], /the Baileys library needs updating/);
    });
});

describe("after a restart", () => {
    test("a linked number that never connects in the new process is an outage, not an unpaired number", () => {
        // The gateway restarted into the outage — the obvious thing to try —
        // and, having "never connected", every number was treated as unpaired.
        const s = number({ status: "connecting" });
        const { sent, sweep } = setup([s]);
        sweep(); sweep(GRACE_MS - MIN);
        assert.deepEqual(sent, [], "a normal boot gets the same grace");
        sweep(MIN);
        assert.equal(sent.length, 1);
        assert.match(sent[0], /gepetel has been disconnected/);
    });

    test("a linked number that comes straight back up says nothing, not even 'is back'", () => {
        const s = number({ status: "connecting" });
        const { sent, sweep } = setup([s]);
        sweep(); s.status = "connected"; sweep(30_000);
        assert.deepEqual(sent, []);
    });

    test("a number nobody has linked is still not an incident, however long it waits for its QR", () => {
        const s = number({ id: "new", status: "awaiting-pairing", paired: false });
        const { sent, sweep } = setup([s]);
        sweep();
        // Between QR codes an unlinked number passes through "connecting" too.
        for (let i = 0; i < 40; i++) { s.status = i % 3 ? "awaiting-pairing" : "connecting"; sweep(MIN); }
        sweep(2 * HOUR);
        assert.deepEqual(sent, []);
    });
});

describe("what never fixes itself", () => {
    test("unlinked or displaced: said at once, and again if nobody acts", () => {
        const s = number();
        const { sent, sweep } = setup([s]);
        sweep();
        s.status = "logged-out"; sweep(30_000);
        assert.match(sent[0], /^🔴 gepetel was unlinked from WhatsApp/);
        sweep(FIRST_REMINDER_MS);
        assert.match(sent[1], /^⏰ Still down\. 🔴 gepetel was unlinked/);
    });

    test("a drop that turns terminal is reported again, because the advice changes", () => {
        const s = number();
        const { sent, sweep } = setup([s]);
        sweep();
        s.status = "connecting"; sweep(30_000); sweep(GRACE_MS);
        s.status = "conflict"; sweep(30_000);
        assert.equal(sent.length, 2);
        assert.match(sent[1], /lost its device slot/);
    });

    test("nothing is said while the process is shutting down", () => {
        const s = number();
        const { sent, sweep, watcher } = setup([s]);
        sweep(); watcher.stop();
        s.status = "logged-out"; sweep(HOUR);
        assert.deepEqual(sent, []);
    });
});
