import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

process.env.WA_MONGO_URL ||= "mongodb://127.0.0.1:1/unused";

const { parseScopedChats, inScope, describeScope, MAX_SCOPED_CHATS } = await import("../dist/chatScope.js");
const { makeMcpRouter } = await import("../dist/mcp.js");

const BOT = "40711111111@s.whatsapp.net";
const GROUP = "120363012345678901@g.us";

test("parseScopedChats: empty means no limit, entries normalise to jids", () => {
    assert.equal(parseScopedChats(undefined), undefined);
    assert.equal(parseScopedChats([]), undefined);
    assert.equal(parseScopedChats(" \n "), undefined);
    assert.deepEqual(parseScopedChats(["+40 711 111 111", GROUP, "40711111111"]), [BOT, GROUP]);
    assert.deepEqual(parseScopedChats(`40711111111\n${GROUP}`), [BOT, GROUP]);
});

test("parseScopedChats: refuses what can't be pinned to a chat", () => {
    assert.throws(() => parseScopedChats(["hello"]), /not a phone number/);
    assert.throws(() => parseScopedChats(["123"]), /not a phone number/);
    assert.throws(() => parseScopedChats(["139556506575001@lid"]), /not a phone number/);
    assert.throws(() => parseScopedChats(Array.from({ length: MAX_SCOPED_CHATS + 1 }, (_, i) => `4071000${1000 + i}`)), /at most/);
});

test("inScope: no scope allows everything; a scope fails closed", () => {
    assert.equal(inScope(undefined, ["40799999999"]), true);
    const scope = [BOT, GROUP];
    assert.equal(inScope(scope, ["40711111111"]), true);
    assert.equal(inScope(scope, [GROUP]), true);
    assert.equal(inScope(scope, ["139556506575001@lid", BOT]), true, "any resolved form may match");
    assert.equal(inScope(scope, ["40799999999"]), false);
    assert.equal(inScope(scope, ["139556506575001@lid"]), false, "an unresolved LID is outside");
    assert.equal(inScope(scope, []), false, "an unknown message is outside");
    assert.equal(inScope(scope, [undefined, null, ""]), false);
    assert.equal(describeScope(scope), `40711111111, ${GROUP}`);
});

/** The real MCP router over a fake session that records what was sent. */
async function serve(grant) {
    const app = express();
    app.use(express.json());
    app.use(makeMcpRouter({ byTokenOrNull: () => null }, { grantForAccessToken: async () => grant }, {}));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const call = async (name, args) => {
        const res = await fetch(`${base}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        const json = await res.json();
        return { isError: !!json.result?.isError, text: json.result?.content?.map((c) => c.text).join("\n") || "" };
    };
    return { call, close: () => srv.close() };
}

function fakeSession() {
    const sent = [];
    const messages = { "m-bot": BOT, "m-other": "40799999999@s.whatsapp.net" };
    return {
        sent,
        id: "me",
        me: { name: "Me" },
        chatJidsOf: async (input) => [String(input).includes("@") ? input : `${String(input).replace(/\D/g, "")}@s.whatsapp.net`],
        chatJidsOfMessage: async (id) => (messages[id] ? [messages[id]] : []),
        sendCloud: async (req) => {
            sent.push(req.to);
            return { messageId: "x" };
        },
        listChats: async () => [
            { chat_id: "40711111111", name: "Bot", is_group: false, last_message_at: new Date().toISOString(), unread: 0 },
            { chat_id: "40799999999", name: "Someone", is_group: false, last_message_at: new Date().toISOString(), unread: 0 },
            { chat_id: GROUP, name: "Noi", is_group: true, last_message_at: new Date().toISOString(), unread: 0 },
        ],
        react: async () => {},
        checkNumbers: async (p) => p.map((phone) => ({ phone, on_whatsapp: true })),
    };
}

test("a chat-limited grant sends only to its chats, and sees only them", async () => {
    const session = fakeSession();
    const { call, close } = await serve({ session, chats: [BOT, GROUP] });
    try {
        assert.equal((await call("send_message", { to: "40711111111", text: "hi" })).isError, false);
        assert.equal((await call("send_message", { to: GROUP, text: "hi" })).isError, false);
        const refused = await call("send_message", { to: "40799999999", text: "hi" });
        assert.equal(refused.isError, true);
        assert.match(refused.text, /outside what this connection may use/);
        assert.deepEqual(session.sent, [BOT, GROUP], "the refused send never reached WhatsApp");

        const list = await call("list_chats", {});
        assert.match(list.text, /Bot/);
        assert.match(list.text, /Noi/);
        assert.doesNotMatch(list.text, /Someone/);

        assert.equal((await call("react", { message_id: "m-bot", emoji: "👍" })).isError, false);
        assert.equal((await call("react", { message_id: "m-other", emoji: "👍" })).isError, true);
        assert.equal((await call("react", { message_id: "unknown", emoji: "👍" })).isError, true);
        assert.equal((await call("check_number", { phones: ["40733333333"] })).isError, true);
    } finally {
        close();
    }
});

test("an unlimited grant behaves as before", async () => {
    const session = fakeSession();
    const { call, close } = await serve({ session });
    try {
        assert.equal((await call("send_message", { to: "40799999999", text: "hi" })).isError, false);
        assert.match((await call("list_chats", {})).text, /Someone/);
        assert.equal((await call("check_number", { phones: ["40733333333"] })).isError, false);
    } finally {
        close();
    }
});
