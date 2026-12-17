/**
 * Joining a group from an invite link: the WhatsApp stanzas, how to read their
 * replies, and what HTTP status each outcome becomes. Pure on purpose —
 * `session.ts` does the I/O.
 *
 * The stanzas are built here instead of calling Baileys' `groupAcceptInvite`
 * for the reason `groupLeave.ts` gives: its `query` answers a timeout with
 * `undefined` rather than throwing, and the helper then returns
 * `result?.attrs.jid` — `undefined` — for a join that never happened. It also
 * reads only a `<group>` child, so a group whose admins approve new members
 * (the reply is a `<membership_approval_request>`) looks like the same nothing.
 * A bot has to be able to tell the person who sent the link which of the three
 * it was: in, waiting for an admin, or not in.
 */

import { LeaveError, NotConnectedError, type BinaryNode } from "./groupLeave.js";

const LINK = /(?:^|[^\w.-])(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]{16,40})(?![A-Za-z0-9_-])/i;
const BARE = /^[A-Za-z0-9_-]{16,40}$/;

/**
 * The invite code in what a caller sent: a `chat.whatsapp.com` link (alone, or
 * inside the sentence WhatsApp wraps it in when a link is shared from the
 * app), or the bare code. Undefined when there is none — never a guess, since
 * whatever comes back is sent to WhatsApp as a join.
 */
export function inviteCodeOf(input: unknown): string | undefined {
    if (typeof input !== "string") return undefined;
    const s = input.trim();
    if (!s || s.length > 2000) return undefined;
    const link = LINK.exec(s);
    if (link) return link[1];
    return BARE.test(s) ? s : undefined;
}

/**
 * The IQ Baileys sends for an invite (lib/Socket/groups.js): `get` reads what
 * the link points at (`groupGetInviteInfo`), `set` accepts it
 * (`groupAcceptInvite`).
 */
export function inviteStanza(code: string, type: "get" | "set"): BinaryNode {
    return {
        tag: "iq",
        attrs: { type, xmlns: "w:g2", to: "@g.us" },
        content: [{ tag: "invite", attrs: { code } }],
    };
}

/** A join WhatsApp refused or never answered; `code` is WhatsApp's own, when it gave one. */
export class JoinError extends Error {
    constructor(
        message: string,
        readonly code?: number
    ) {
        super(message);
        this.name = "JoinError";
    }
}

const children = (n: BinaryNode | undefined): BinaryNode[] =>
    Array.isArray(n?.content) ? (n!.content as BinaryNode[]) : [];

const isNode = (reply: unknown): reply is BinaryNode => !!reply && typeof reply === "object" && "tag" in reply;

const groupJid = (id: string): string => (id.includes("@") ? id : `${id}@g.us`);

export type InviteInfo = {
    jid: string;
    subject: string;
    /** Members, as WhatsApp counts them; 0 when the reply did not say. */
    size: number;
    /** Admins approve whoever asks to join: accepting only files a request. */
    approval: boolean;
};

/**
 * What an invite points at, from the reply to the `get`.
 *
 * A revoked or mistyped link never gets here — WhatsApp answers those with a
 * top-level `<error>`, which Baileys' `query` throws. What is left to refuse is
 * no reply at all, and a reply with no group in it.
 */
export function readInviteInfo(reply: unknown): InviteInfo {
    if (!isNode(reply)) throw new JoinError("no reply from WhatsApp about the invite");
    const group = children(reply).find((c) => c.tag === "group");
    const id = group?.attrs?.id || group?.attrs?.jid;
    if (!group || !id) throw new JoinError("WhatsApp's reply about the invite names no group");
    const size = Number(group.attrs.size);
    return {
        jid: groupJid(id),
        subject: group.attrs.subject || "",
        size: Number.isFinite(size) && size > 0 ? size : children(group).filter((c) => c.tag === "participant").length,
        approval: children(group).some((c) => c.tag === "membership_approval_mode"),
    };
}

/**
 * The outcome of the `set`: in the group, or a request an admin has to approve.
 * Anything else — no reply, a reply naming neither — is not a join.
 */
export function readJoin(reply: unknown): { jid: string; pending: boolean } {
    if (!isNode(reply)) throw new JoinError("no reply from WhatsApp to the join request");
    const kids = children(reply);
    const waiting = kids.find((c) => c.tag === "membership_approval_request");
    if (waiting?.attrs?.jid) return { jid: groupJid(waiting.attrs.jid), pending: true };
    const group = kids.find((c) => c.tag === "group");
    const id = group?.attrs?.jid || group?.attrs?.id;
    if (id) return { jid: groupJid(id), pending: false };
    throw new JoinError("WhatsApp's reply to the join request names no group");
}

/** WhatsApp's own code off a failed join, if it carries one (see `waErrorCode` in groupLeave.ts). */
export function joinErrorCode(e: unknown): number | undefined {
    if (e instanceof JoinError || e instanceof LeaveError) return e.code;
    const anyE = e as { data?: unknown } | null;
    if (typeof anyE?.data === "number" && Number.isFinite(anyE.data)) return anyE.data;
    return undefined;
}

/** WhatsApp's `conflict`: the number is in that group already. */
export const isAlreadyMember = (e: unknown): boolean => joinErrorCode(e) === 409;

/**
 * Why a join did not happen, as one stable word a consumer can branch on. The
 * message beside it is for a person; the word is the contract.
 */
export type JoinRefusal =
    | "invalid_link"
    | "revoked_link"
    | "not_allowed"
    | "group_full"
    | "rate_limited"
    | "not_connected"
    | "failed";

/**
 * HTTP status, reason and message for a failed join.
 *
 * The codes are XMPP stanza errors, read off Boom's `data` like every other
 * refusal here. 401 `not-authorized` and 410 `gone` are both what a link that
 * was reset or revoked gets (the accept answers one, the lookup the other);
 * 404 and 406 are a code WhatsApp does not know, and 400 `bad-request` is what
 * a code it cannot even read gets (seen live for a made-up one, 2026-12-17):
 * to the person holding the link all three are "this link is not valid".
 * 403 is WhatsApp declining this number in particular — removed by an admin,
 * or not allowed in.
 */
export function joinFailure(e: unknown): { status: number; reason: JoinRefusal; message: string } {
    if (e instanceof NotConnectedError) return { status: 503, reason: "not_connected", message: e.message };
    const code = joinErrorCode(e);
    switch (code) {
        case 401:
        case 410:
            return { status: 410, reason: "revoked_link", message: "this invite link was reset or revoked" };
        case 400:
        case 404:
        case 406:
            return { status: 404, reason: "invalid_link", message: "this invite link is not valid" };
        case 403:
            return { status: 403, reason: "not_allowed", message: "WhatsApp does not let this number join that group" };
        case 419:
            return { status: 409, reason: "group_full", message: "that group is full" };
        case 429:
            return { status: 429, reason: "rate_limited", message: "WhatsApp is rate-limiting joins for this number; try later" };
    }
    const said = e instanceof Error ? e.message : String(e);
    return { status: 502, reason: "failed", message: code ? `${said} (${code})` : said };
}

/**
 * One group event per join, whoever gets there first.
 *
 * WhatsApp usually tells the joining device about its own join — as a group
 * that is new to it, or as an `add` naming it — and that notification can land
 * before or after the reply to the accept. The gateway also announces the join
 * itself, because "usually" is not a promise and a consumer that never hears
 * about the group never greets it. A consumer that greets on "I was just
 * added" must not hear it twice, so whichever of the two is second is dropped.
 */
export class JoinAnnouncements {
    private pending = new Map<string, { at: number; announced: boolean }>();

    constructor(private readonly windowMs = 60_000) {}

    /** A join by link is being sent for this group. */
    begin(jid: string, now = Date.now()): void {
        for (const [k, v] of this.pending) if (now - v.at > this.windowMs) this.pending.delete(k);
        this.pending.set(jid, { at: now, announced: false });
    }

    /** The join did not happen (refused, or waiting for an admin): nothing to announce. */
    cancel(jid: string): void {
        this.pending.delete(jid);
    }

    /**
     * About to send a "this number just joined" event for the group — WhatsApp's
     * own or the gateway's. False when the other one already went out. A group
     * with no join in flight always announces: that is an ordinary add.
     */
    claim(jid: string, now = Date.now()): boolean {
        const p = this.pending.get(jid);
        if (!p || now - p.at > this.windowMs) {
            this.pending.delete(jid);
            return true;
        }
        if (p.announced) return false;
        p.announced = true;
        return true;
    }
}
