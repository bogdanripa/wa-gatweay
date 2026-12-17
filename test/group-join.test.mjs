import { test } from "node:test";
import assert from "node:assert/strict";
import { Boom } from "@hapi/boom";

import {
    JoinAnnouncements,
    JoinError,
    inviteCodeOf,
    inviteStanza,
    isAlreadyMember,
    joinFailure,
    readInviteInfo,
    readJoin,
} from "../dist/groupJoin.js";
import { NotConnectedError } from "../dist/groupLeave.js";

const GROUP = "120363012345678901@g.us";
const CODE = "AbCdEfGhIjKlMnOpQrStUv";

/** What Baileys' assertNodeErrorFree throws for a top-level <error code=… text=…/>. */
const stanzaError = (code, text) => new Boom(text, { data: code });

test("the code is read from a link, from the sentence WhatsApp wraps it in, and bare", () => {
    assert.equal(inviteCodeOf(`https://chat.whatsapp.com/${CODE}`), CODE);
    assert.equal(inviteCodeOf(`chat.whatsapp.com/${CODE}`), CODE);
    assert.equal(inviteCodeOf(`https://chat.whatsapp.com/invite/${CODE}`), CODE);
    assert.equal(inviteCodeOf(`https://chat.whatsapp.com/${CODE}?mode=ems_copy_t`), CODE);
    assert.equal(inviteCodeOf(`Follow this link to join my WhatsApp group: https://chat.whatsapp.com/${CODE}`), CODE);
    assert.equal(inviteCodeOf(`  ${CODE}\n`), CODE);
});

test("anything that is not an invite is no code — it would be sent to WhatsApp as a join", () => {
    for (const bad of [
        "",
        "join my group",
        "https://example.com/" + CODE,
        "https://notchat.whatsapp.com/" + CODE,
        "https://chat.whatsapp.com/",
        "https://chat.whatsapp.com/short",
        "https://wa.me/40712345678",
        GROUP,
        "two words " + CODE,
        undefined,
        null,
        42,
        { invite: CODE },
    ]) {
        assert.equal(inviteCodeOf(bad), undefined, String(bad));
    }
});

test("the stanzas are the ones Baileys sends for an invite", () => {
    assert.deepEqual(inviteStanza(CODE, "get"), {
        tag: "iq",
        attrs: { type: "get", xmlns: "w:g2", to: "@g.us" },
        content: [{ tag: "invite", attrs: { code: CODE } }],
    });
    assert.equal(inviteStanza(CODE, "set").attrs.type, "set");
});

test("invite info: the group's id, name, size and whether admins approve joins", () => {
    const reply = {
        tag: "iq",
        attrs: { type: "result" },
        content: [
            {
                tag: "group",
                attrs: { id: "120363012345678901", subject: "Ski trip", size: "14", creation: "1700000000" },
                content: [{ tag: "participant", attrs: { jid: "40712345678@s.whatsapp.net" } }],
            },
        ],
    };
    assert.deepEqual(readInviteInfo(reply), { jid: GROUP, subject: "Ski trip", size: 14, approval: false });

    const gated = structuredClone(reply);
    delete gated.content[0].attrs.size;
    gated.content[0].content.push({ tag: "membership_approval_mode", attrs: {}, content: [{ tag: "group_join", attrs: { state: "on" } }] });
    assert.deepEqual(readInviteInfo(gated), { jid: GROUP, subject: "Ski trip", size: 1, approval: true });
});

test("invite info: no reply, or a reply with no group, is a failure", () => {
    assert.throws(() => readInviteInfo(undefined), JoinError);
    assert.throws(() => readInviteInfo({ tag: "iq", attrs: {} }), JoinError);
    assert.throws(() => readInviteInfo({ tag: "iq", attrs: {}, content: [{ tag: "group", attrs: {} }] }), JoinError);
});

test("a join reply naming the group is a join", () => {
    assert.deepEqual(readJoin({ tag: "iq", attrs: { type: "result" }, content: [{ tag: "group", attrs: { jid: GROUP } }] }), {
        jid: GROUP,
        pending: false,
    });
});

test("a membership approval request is a request, not a join", () => {
    assert.deepEqual(
        readJoin({ tag: "iq", attrs: { type: "result" }, content: [{ tag: "membership_approval_request", attrs: { jid: GROUP } }] }),
        { jid: GROUP, pending: true }
    );
});

test("no reply is not a join — Baileys' query returns undefined on timeout", () => {
    assert.throws(() => readJoin(undefined), JoinError);
    // A bare ack names no group: nothing proves we are in one.
    assert.throws(() => readJoin({ tag: "iq", attrs: { type: "result" } }), JoinError);
    assert.equal(joinFailure(catchOf(() => readJoin(undefined))).status, 502);
});

test("each refusal has its status and its one word", () => {
    const of = (e) => {
        const { status, reason } = joinFailure(e);
        return [status, reason];
    };
    // A link that was reset: the lookup says gone, the accept says not-authorized.
    assert.deepEqual(of(stanzaError(410, "gone")), [410, "revoked_link"]);
    assert.deepEqual(of(stanzaError(401, "not-authorized")), [410, "revoked_link"]);
    // A code WhatsApp does not know.
    assert.deepEqual(of(stanzaError(406, "not-acceptable")), [404, "invalid_link"]);
    assert.deepEqual(of(stanzaError(404, "item-not-found")), [404, "invalid_link"]);
    // …or cannot read at all: what a made-up code got from WhatsApp, live.
    assert.deepEqual(of(stanzaError(400, "bad-request")), [404, "invalid_link"]);
    assert.deepEqual(of(stanzaError(403, "forbidden")), [403, "not_allowed"]);
    assert.deepEqual(of(stanzaError(419, "resource-limit")), [409, "group_full"]);
    assert.deepEqual(of(stanzaError(429, "rate-overlimit")), [429, "rate_limited"]);
    assert.deepEqual(of(new NotConnectedError('session "a" not connected (status: connecting)')), [503, "not_connected"]);
    // Anything else is a 502 that says what WhatsApp said, with its code.
    const other = joinFailure(stanzaError(500, "internal-server-error"));
    assert.deepEqual([other.status, other.reason, other.message], [502, "failed", "internal-server-error (500)"]);
    // Baileys' own connection errors carry a disconnect reason in statusCode, never WhatsApp's answer.
    assert.deepEqual(of(new Boom("Connection Closed", { statusCode: 428 })), [502, "failed"]);
    assert.deepEqual(of(new Boom("Not Found-ish", { statusCode: 404 })), [502, "failed"]);
    assert.deepEqual(of("string"), [502, "failed"]);
});

test("conflict is 'already in the group', and nothing else is", () => {
    assert.equal(isAlreadyMember(stanzaError(409, "conflict")), true);
    assert.equal(isAlreadyMember(stanzaError(403, "forbidden")), false);
    assert.equal(isAlreadyMember(new Boom("Conflict-ish", { statusCode: 409 })), false);
    assert.equal(isAlreadyMember(undefined), false);
});

test("a join is announced once: ours first, WhatsApp's dropped", () => {
    const j = new JoinAnnouncements();
    j.begin(GROUP, 1000);
    assert.equal(j.claim(GROUP, 2000), true);
    assert.equal(j.claim(GROUP, 2500), false);
});

test("a join is announced once: WhatsApp's first, ours dropped", () => {
    const j = new JoinAnnouncements();
    j.begin(GROUP, 1000);
    // The notification lands before the accept's reply does.
    assert.equal(j.claim(GROUP, 1200), true);
    assert.equal(j.claim(GROUP, 1300), false);
});

test("with no join in flight every event goes out — an ordinary add is never dropped", () => {
    const j = new JoinAnnouncements();
    assert.equal(j.claim(GROUP), true);
    assert.equal(j.claim(GROUP), true);
    // A refused join, or one waiting for an admin, leaves nothing behind.
    j.begin(GROUP, 1000);
    j.cancel(GROUP);
    assert.equal(j.claim(GROUP, 1100), true);
    assert.equal(j.claim(GROUP, 1200), true);
});

test("the window closes: a later add to the same group is its own event", () => {
    const j = new JoinAnnouncements(60_000);
    j.begin(GROUP, 1000);
    assert.equal(j.claim(GROUP, 2000), true);
    // Removed and added back by an admin ten minutes on.
    assert.equal(j.claim(GROUP, 600_000), true);
    assert.equal(j.claim(GROUP, 600_001), true);
});

function catchOf(fn) {
    try {
        fn();
    } catch (e) {
        return e;
    }
    throw new Error("did not throw");
}
