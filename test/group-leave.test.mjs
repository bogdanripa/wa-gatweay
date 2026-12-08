import { test } from "node:test";
import assert from "node:assert/strict";
import { Boom } from "@hapi/boom";

import {
    LeaveError,
    NotConnectedError,
    assertLeft,
    isLeavableGroupJid,
    isNotMember,
    leaveFailure,
    leaveStanza,
} from "../dist/groupLeave.js";

const GROUP = "120363012345678901@g.us";

/** What Baileys' assertNodeErrorFree throws for a top-level <error code=… text=…/>. */
const stanzaError = (code, text) => new Boom(text, { data: code });

test("leave stanza is the one Baileys' groupLeave sends", () => {
    assert.deepEqual(leaveStanza(GROUP), {
        tag: "iq",
        attrs: { type: "set", xmlns: "w:g2", to: "@g.us" },
        content: [{ tag: "leave", attrs: {}, content: [{ tag: "group", attrs: { id: GROUP } }] }],
    });
});

test("only group ids are leavable", () => {
    assert.equal(isLeavableGroupJid(GROUP), true);
    assert.equal(isLeavableGroupJid("40712345678-1600000000@g.us"), true);
    assert.equal(isLeavableGroupJid("40712345678@s.whatsapp.net"), false);
    assert.equal(isLeavableGroupJid("139556506575001@lid"), false);
    assert.equal(isLeavableGroupJid("123@g.us"), false);
    assert.equal(isLeavableGroupJid(""), false);
});

test("a confirmed reply passes", () => {
    assert.doesNotThrow(() =>
        assertLeft({ tag: "iq", attrs: { type: "result" }, content: [{ tag: "leave", attrs: {}, content: [{ tag: "group", attrs: { id: GROUP } }] }] }, GROUP)
    );
    // A bare result with no children is WhatsApp's plain ack.
    assert.doesNotThrow(() => assertLeft({ tag: "iq", attrs: { type: "result" } }, GROUP));
});

test("no reply is not success — Baileys' query returns undefined on timeout", () => {
    assert.throws(() => assertLeft(undefined, GROUP), LeaveError);
    assert.equal(leaveFailure(catchOf(() => assertLeft(undefined, GROUP))).status, 502);
});

test("a per-group error attribute is a refusal, with its code", () => {
    const reply = { tag: "iq", attrs: {}, content: [{ tag: "leave", attrs: {}, content: [{ tag: "group", attrs: { id: GROUP, error: "403" } }] }] };
    const e = catchOf(() => assertLeft(reply, GROUP));
    assert.ok(e instanceof LeaveError);
    assert.equal(e.code, 403);
    assert.deepEqual(leaveFailure(e), { status: 404, message: "not a member of this group" });
});

test("status mapping", () => {
    // Not a member / no such group / gone — WhatsApp's stanza codes, carried in Boom's `data`.
    for (const code of [403, 404, 406]) {
        assert.deepEqual(leaveFailure(stanzaError(code, "forbidden")), { status: 404, message: "not a member of this group" });
    }
    // No socket: retryable, and says so.
    assert.equal(leaveFailure(new NotConnectedError('session "a" not connected (status: connecting)')).status, 503);
    // Anything else WhatsApp says is a 502…
    assert.equal(leaveFailure(stanzaError(500, "internal-server-error")).status, 502);
    assert.equal(leaveFailure(stanzaError(429, "rate-overlimit")).status, 502);
    // …including Baileys' own connection errors, whose statusCode is a disconnect reason, not a stanza code.
    assert.equal(leaveFailure(new Boom("Connection Closed", { statusCode: 428 })).status, 502);
    assert.equal(leaveFailure(new Boom("Not Found-ish", { statusCode: 404 })).status, 502);
    assert.equal(leaveFailure(new Error("boom")).status, 502);
    assert.equal(leaveFailure("string").status, 502);
});

function catchOf(fn) {
    try {
        fn();
    } catch (e) {
        return e;
    }
    throw new Error("did not throw");
}

// GEP-216: GET /groups/:id on a group we left. groupMetadata throws the same
// stanza errors the leave does; those are "not a member", and nothing else is.
test("a group lookup WhatsApp refuses as forbidden is 'not a member'", () => {
    for (const code of [403, 404, 406]) assert.equal(isNotMember(stanzaError(code, "forbidden")), true);
    assert.equal(isNotMember(new LeaveError("WhatsApp refused the leave (403)", 403)), true);
});

test("connection trouble and other refusals are not 'not a member'", () => {
    assert.equal(isNotMember(new NotConnectedError('session "a" not connected (status: connecting)')), false);
    assert.equal(isNotMember(stanzaError(429, "rate-overlimit")), false);
    assert.equal(isNotMember(stanzaError(500, "internal-server-error")), false);
    // Boom's statusCode is Baileys' own disconnect reason, never WhatsApp's answer.
    assert.equal(isNotMember(new Boom("Not Found-ish", { statusCode: 404 })), false);
    assert.equal(isNotMember(new Error("forbidden")), false);
    assert.equal(isNotMember(undefined), false);
});
