import { isGroupJid, isLidJid, toWaJid } from "./jid.js";

/**
 * An MCP grant can be limited to a few chats, chosen when it is approved —
 * so an agent can be handed "message this bot and this group" instead of the
 * whole account. Pure on purpose, like `oauthRules.ts`: these rules decide a
 * security outcome, so they are unit-tested directly. `session.ts` supplies
 * the candidate jids; `mcp.ts` asks.
 *
 * Fail closed throughout: anything that can't be matched to a listed chat —
 * an unresolved LID, an unknown message id — is outside the scope.
 */

export const MAX_SCOPED_CHATS = 20;

/**
 * Normalise what the operator typed on the approval page. Returns the jids, or
 * throws with the entry that isn't a phone number or group id. An empty or
 * missing list means "no limit" and returns undefined — that is the default,
 * and it is never written to the grant, so old grants keep working untouched.
 */
export function parseScopedChats(input: unknown): string[] | undefined {
    const raw: string[] = Array.isArray(input)
        ? input.map((x) => String(x))
        : typeof input === "string"
          ? input.split(/[\n,;]+/)
          : [];
    const entries = raw.map((s) => s.trim()).filter(Boolean);
    if (!entries.length) return undefined;
    if (entries.length > MAX_SCOPED_CHATS) throw new Error(`at most ${MAX_SCOPED_CHATS} chats`);
    const out: string[] = [];
    for (const e of entries) {
        const jid = toWaJid(e);
        // A LID can't be pinned: the same person is reached by their number, and
        // a LID-only entry would silently stop matching once the mapping resolves.
        if (!jid || isLidJid(jid) || (!isGroupJid(jid) && jid.replace(/\D/g, "").length < 7)) {
            throw new Error(`"${e}" is not a phone number with country code or a group id ending in @g.us`);
        }
        if (!out.includes(jid)) out.push(jid);
    }
    return out;
}

/** Whether any of the jids a chat or message resolves to is on the list. No list means no limit. */
export function inScope(scope: readonly string[] | undefined, candidates: readonly (string | undefined | null)[]): boolean {
    if (!scope) return true;
    return candidates.some((c) => {
        const jid = toWaJid(c);
        return !!jid && scope.includes(jid);
    });
}

/** The ids as a model passes them back (digits for a person, @g.us for a group). */
export function describeScope(scope: readonly string[]): string {
    return scope.map((j) => (isGroupJid(j) ? j : j.replace(/\D/g, ""))).join(", ");
}
