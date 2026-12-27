import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { proto } from "baileys";
import { historyGroup, historySender, openBundle, readHistory } from "../dist/groupHistory.js";
import { buildCloudHistoryEvents, cloudMessage } from "../dist/cloud.js";
import { classify } from "../dist/map.js";

const GROUP = "120363012345678901@g.us";
const sha = (b) => createHash("sha256").update(b).digest();
const varint = (n) => { const o = []; do { o.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return Buffer.from(o); };
const field = (no, b) => Buffer.concat([varint(no * 8 + 2), varint(b.length), b]);
const msg = (id, text, at, key = {}) => Buffer.from(proto.WebMessageInfo.encode({ key: { remoteJid: GROUP, id, participant: "111@lid", ...key }, message: { conversation: text }, messageTimestamp: at }).finish());

/** The file as a phone writes it, per whatsmeow's upload.go: the scheme of any media, its own label. */
function seal(plain, info = "Group History") {
    const mediaKey = randomBytes(32);
    const k = Buffer.from(hkdfSync("sha256", mediaKey, Buffer.alloc(0), info, 112));
    const c = createCipheriv("aes-256-cbc", k.subarray(16, 48), k.subarray(0, 16));
    const body = Buffer.concat([c.update(plain), c.final()]);
    const file = Buffer.concat([body, createHmac("sha256", k.subarray(48, 80)).update(k.subarray(0, 16)).update(body).digest().subarray(0, 10)]);
    return { file, keys: { mediaKey, fileSha256: sha(plain), fileEncSha256: sha(file) } };
}

test("a bundle is opened and read, oldest first, other fields and broken entries ignored", () => {
    const data = Buffer.concat([
        field(1, msg("B", "second", 200)), field(1, msg("A", "first", 100)),
        field(1, Buffer.from([0xff, 0xff])), field(3, msg("C", "a comment", 150)), varint(6 * 8), varint(300),
    ]);
    const { file, keys } = seal(deflateSync(data));
    const read = readHistory(openBundle(file, keys));
    assert.deepEqual(read.map((m) => m.message.conversation), ["first", "second"]);
    assert.deepEqual(readHistory(data, 1).map((m) => m.key.id), ["B"], "the newest are the ones kept");
});

test("a file that was altered, or sealed under another label, is refused", () => {
    const { file, keys } = seal(deflateSync(field(1, msg("A", "x", 1))));
    const bad = Buffer.from(file); bad[0] ^= 1;
    assert.throws(() => openBundle(bad, keys), /hash/);
    assert.throws(() => openBundle(bad, { mediaKey: keys.mediaKey }), /MAC/);
    const other = seal(deflateSync(Buffer.alloc(0)), "WhatsApp History Keys");
    assert.throws(() => openBundle(other.file, other.keys), /MAC/);
    assert.throws(() => openBundle(file, {}), /media key/);
});

test("the group is the chat it came in; from a private chat, the one group every message names", () => {
    const m = (remoteJid) => ({ key: { remoteJid } });
    assert.equal(historyGroup(GROUP, [m("120363999999999999@g.us")]), GROUP);
    assert.equal(historyGroup("40711111111@s.whatsapp.net", [m(GROUP), m(GROUP)]), GROUP);
    assert.equal(historyGroup("40711111111@s.whatsapp.net", [m(GROUP), m("120363999999999999@g.us")]), undefined);
    assert.equal(historyGroup("40711111111@s.whatsapp.net", []), undefined);
});

test("fromMe in a shared history is whoever shared it", () => {
    assert.equal(historySender({ key: { fromMe: true } }, "9@lid"), "9@lid");
    assert.equal(historySender({ key: { fromMe: true, participant: "1@lid" } }, "9@lid"), "1@lid");
    assert.equal(historySender({ key: {} }, "9@lid"), undefined);
});

test("it goes out in Meta's history shape, split so no delivery passes the limit", () => {
    const meta = { displayPhoneNumber: "+40", phoneNumberId: "1", businessAccountId: "2" };
    const items = Array.from({ length: 30 }, (_, i) => {
        const raw = { key: { id: `m${i}` }, message: { conversation: "ă".repeat(300) }, messageTimestamp: 100 + i };
        return { message: cloudMessage(raw, classify(raw.message), { chatJid: GROUP, senderJid: "40711111111@s.whatsapp.net" }), name: "Ana" };
    });
    const events = buildCloudHistoryEvents(GROUP, "40722222222", items, meta, 5_000);
    assert.ok(events.length > 1);
    for (const e of events) assert.ok(Buffer.byteLength(JSON.stringify(e)) < 6_000);
    const values = events.map((e) => { assert.equal(e.entry[0].changes[0].field, "history"); return e.entry[0].changes[0].value; });
    assert.ok(values.every((v) => v.messages === undefined), "never as live messages");
    assert.deepEqual(values.flatMap((v) => v.history[0].threads[0].messages.map((m) => m.id)), items.map((i) => i.message.id));
    assert.deepEqual(values.map((v) => v.history[0].metadata.chunk_order), events.map((_, i) => i + 1));
    assert.equal(values.at(-1).history[0].metadata.progress, 100);
    assert.equal(values[0].history[0].threads[0].id, GROUP);
    assert.deepEqual(values[0].contacts, [{ profile: { name: "Ana" }, wa_id: "40711111111" }]);
    assert.deepEqual(buildCloudHistoryEvents(GROUP, "4", [], meta), []);
});
