/**
 * Leaving a group: the WhatsApp stanza, how to read its reply, and what HTTP
 * status each outcome becomes. Pure on purpose — `session.ts` does the I/O.
 *
 * Why the stanza is built here instead of calling Baileys' `groupLeave`:
 * that helper discards the reply, and its `query` answers a timeout with
 * `undefined` rather than throwing (rc14, `waitForMessage`). So a leave that
 * never reached WhatsApp — or one WhatsApp refused inside the `<leave>` element
 * rather than with a top-level `<error>` — resolved as success. A bot that is
 * told "left" while still in the group then marks itself absent and stops
 * answering a group it is still in, which is the one outcome worse than an
 * honest failure. The node below is byte-for-byte what `groupLeave` sends.
 */

export type BinaryNode = {
    tag: string;
    attrs: Record<string, string>;
    content?: BinaryNode[] | unknown;
};

/** The IQ Baileys' `groupLeave(jid)` sends (lib/Socket/groups.js). */
export function leaveStanza(jid: string): BinaryNode {
    return {
        tag: "iq",
        attrs: { type: "set", xmlns: "w:g2", to: "@g.us" },
        content: [{ tag: "leave", attrs: {}, content: [{ tag: "group", attrs: { id: jid } }] }],
    };
}

/**
 * A group id a leave can be addressed to, after `toWaJid`. The same shape
 * consumers guard on, so nothing reaches WhatsApp that a consumer would not
 * itself call a group.
 */
export function isLeavableGroupJid(jid: string): boolean {
    return /^[\d-]{10,31}@g\.us$/.test(jid);
}

/** A leave WhatsApp refused or never answered; `code` is WhatsApp's own, when it gave one. */
export class LeaveError extends Error {
    constructor(
        message: string,
        readonly code?: number
    ) {
        super(message);
        this.name = "LeaveError";
    }
}

const children = (n: BinaryNode | undefined): BinaryNode[] =>
    Array.isArray(n?.content) ? (n!.content as BinaryNode[]) : [];

/**
 * Throw unless the reply confirms the leave.
 *
 * A top-level `<error>` never gets here — Baileys' `query` already throws it as
 * a Boom carrying the code in `data`. What is left is: no reply at all (the
 * swallowed timeout), and a per-group `error` attribute, the shape WhatsApp uses
 * for per-item failures in the sibling participant calls.
 */
export function assertLeft(reply: unknown, jid: string): void {
    if (!reply || typeof reply !== "object" || !("tag" in reply)) {
        throw new LeaveError("no reply from WhatsApp to the leave request");
    }
    const leave = children(reply as BinaryNode).find((c) => c.tag === "leave");
    const group = children(leave).find((c) => c.tag === "group" && (!c.attrs?.id || c.attrs.id === jid));
    const err = group?.attrs?.error;
    if (err) {
        const code = Number(err);
        throw new LeaveError(`WhatsApp refused the leave (${err})`, Number.isFinite(code) ? code : undefined);
    }
}

/** Thrown when the number has no live socket — a 503, not WhatsApp's answer. */
export class NotConnectedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NotConnectedError";
    }
}

/**
 * WhatsApp's codes for "this number is not in that group": 403 `forbidden`
 * (not a participant), 404 `item-not-found` (no such group), 406
 * `not-acceptable` (malformed or gone). They are XMPP stanza-error codes, the
 * same ones `groupMetadata` throws for a group we were removed from.
 */
const NOT_MEMBER_CODES = new Set([403, 404, 406]);

/**
 * WhatsApp's own code off a failure, if it carries one.
 *
 * Baileys puts the stanza's code in `data` (`assertNodeErrorFree`), leaving
 * `output.statusCode` at Boom's default 500 — so keying on `statusCode` alone
 * would read every refusal as a gateway fault. Nor is `statusCode` read as a
 * fallback: Baileys' connection errors use it for their own disconnect reasons
 * (428 closed, 408 timed out), which are 502s, not "not a member".
 */
export function waErrorCode(e: unknown): number | undefined {
    if (e instanceof LeaveError) return e.code;
    const anyE = e as { data?: unknown } | null;
    if (typeof anyE?.data === "number" && Number.isFinite(anyE.data)) return anyE.data;
    return undefined;
}

/**
 * WhatsApp answered that this number is not in the group (already left,
 * removed, or no such group). An answer, not a fault: it is what every lookup
 * of a group we left gets, so it must not log as an error or be papered over
 * with a cached roster.
 */
export function isNotMember(e: unknown): boolean {
    if (e instanceof NotConnectedError) return false;
    const code = waErrorCode(e);
    return code !== undefined && NOT_MEMBER_CODES.has(code);
}

export const NOT_MEMBER_MESSAGE = "not a member of this group";

/** HTTP status and message for a failed leave. */
export function leaveFailure(e: unknown): { status: number; message: string } {
    if (e instanceof NotConnectedError) return { status: 503, message: e.message };
    if (isNotMember(e)) {
        return { status: 404, message: NOT_MEMBER_MESSAGE };
    }
    return { status: 502, message: e instanceof Error ? e.message : String(e) };
}
