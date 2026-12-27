import type { proto } from "baileys";
import { isGroupJid, toChatId, toUserId } from "./jid.js";
import type { Classification, ResolvedIds, ResolvedMedia } from "./map.js";

/**
 * WhatsApp Cloud API compatible shapes.
 *
 * The point of this file is that someone already running against Meta's Cloud
 * API can change their base URL and stop. Same request bodies, same response
 * envelope, same webhook nesting — so their existing parsing code, whatever
 * language it is in, keeps working untouched.
 *
 * Where Meta and this gateway genuinely differ, the difference is capability,
 * not format:
 *
 *   - Meta's Groups API only addresses groups the business itself created, with
 *     the business as admin. A linked-device client has no such restriction, so
 *     `recipient_type: "group"` here works for any group the number is in.
 *   - Meta's group ids are opaque tokens ("Y2FwaV9ncm91cDo…") minted by its
 *     Groups API. There is no equivalent, so ids here are WhatsApp's own group
 *     ids. They are still just strings you echo back.
 *   - Meta requires an approved template to open a conversation outside the
 *     24-hour service window. That window does not exist here.
 *
 * Everything in this file is pure, for the same reason `map.ts` is: the shapes
 * are the contract, and a contract you cannot unit-test is a contract you find
 * out about in production.
 */

/** Thrown for a body Meta itself would reject. Routes turn it into a 400. */
export class CloudRequestError extends Error {
    constructor(
        message: string,
        readonly code = 100,
        readonly details?: string
    ) {
        super(message);
    }
}

/** Meta's error envelope, so existing error handling keeps matching. */
export function buildCloudError(e: CloudRequestError | Error) {
    const err = e instanceof CloudRequestError ? e : new CloudRequestError(e.message, 500);
    return {
        error: {
            message: err.message,
            type: "OAuthException",
            code: err.code,
            error_data: err.details ? { details: err.details } : undefined,
            fbtrace_id: undefined,
        },
    };
}

export type CloudSendKind =
    | { type: "text"; body: string; previewUrl: boolean; mentions?: string[] }
    // `media` is a string (URL, data: URI or base64) from the Cloud API, or the
    // bytes themselves from an MCP upload — never a path. `mimetype` is set
    // only by an upload, which has sniffed it.
    | { type: "image"; media: MediaInput; caption?: string }
    | { type: "audio"; media: MediaInput; mimetype?: string }
    | { type: "video"; media: MediaInput; caption?: string; mimetype?: string }
    | { type: "document"; media: MediaInput; caption?: string; filename?: string; mimetype?: string }
    | { type: "sticker"; media: string }
    | { type: "reaction"; messageId: string; emoji: string }
    | { type: "location"; latitude: number; longitude: number; name?: string; address?: string }
    | { type: "poll"; name: string; options: string[]; selectableCount: number }
    | { type: "read"; messageId: string; typing: boolean };

export type MediaInput = string | Buffer;

export interface CloudSendRequest {
    to: string;
    recipientType: "individual" | "group";
    kind: CloudSendKind;
    /**
     * The id of the message this one replies to — Meta's `context.message_id`.
     * WhatsApp renders it as a quote above the message, on any message type.
     */
    replyTo?: string;
}

/** `id` or `link` — Meta accepts either; only `link` means anything here. */
function mediaRef(o: any, type: string): string {
    const link = o?.link ?? o?.id;
    if (!link || typeof link !== "string") {
        throw new CloudRequestError(
            `(#100) Missing or invalid parameter: ${type}.link is required`,
            100,
            `Provide ${type}.link with an https URL, a data: URI, or base64.`
        );
    }
    return link;
}

/**
 * Parse a Cloud API send request.
 *
 * Deliberately strict about `messaging_product`, exactly as Meta is: getting a
 * clear "expected whatsapp" beats a silent success when someone points a
 * half-configured client at this.
 */
/**
 * Outbound @-mentions — an extension, since Meta's Cloud API has none.
 *
 * `mentions` is a top-level array on a text send, mirroring the inbound
 * `mentions[]` on a received message: each entry is a phone number, either as a
 * bare string or as `{ phone }`, and every `@<digits>` in the body naming one of
 * them renders as a real, tappable tag. Only ids WhatsApp is handed here become
 * tags — the body is never pattern-matched, so a number somebody typed is not
 * turned into a mention by accident.
 *
 * Tolerant on purpose: a consumer that never sends the field, or sends an empty
 * one, gets exactly the behaviour it had before the field existed — including
 * the parsed shape, which is why the key is absent rather than empty.
 */
function parseMentions(raw: any): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const entry of raw) {
        const value = typeof entry === "string" || typeof entry === "number" ? entry : entry?.phone ?? entry?.wa_id;
        const digits = String(value ?? "").replace(/\D/g, "");
        if (digits && !out.includes(digits)) out.push(digits);
    }
    return out;
}

export function parseCloudSendRequest(body: any): CloudSendRequest {
    if (!body || typeof body !== "object") {
        throw new CloudRequestError("(#100) Invalid parameter", 100, "Body must be a JSON object.");
    }
    const req = parseCloudSendBody(body);
    // A reply, in Meta's shape: `context: { message_id }`. `context.id` is taken
    // too, because that is the field the inbound event carries and a bot that
    // echoes what it received back is the obvious client.
    const ctx = body.context;
    const replyTo = ctx && typeof ctx === "object" ? String(ctx.message_id ?? ctx.id ?? "").trim() : "";
    return replyTo ? { ...req, replyTo } : req;
}

function parseCloudSendBody(body: any): CloudSendRequest {
    if (body.messaging_product !== "whatsapp") {
        throw new CloudRequestError(
            "(#100) Missing or invalid parameter: messaging_product",
            100,
            'messaging_product must be "whatsapp".'
        );
    }

    // Mark-as-read and typing indicators are a status update, not a message, and
    // carry no `to` at all — Meta overloads the same endpoint for them.
    if (body.status === "read") {
        if (!body.message_id) {
            throw new CloudRequestError(
                "(#100) Missing or invalid parameter: message_id",
                100,
                "A status update requires the message_id being marked read."
            );
        }
        return {
            to: "",
            recipientType: "individual",
            kind: {
                type: "read",
                messageId: String(body.message_id),
                typing: !!body.typing_indicator,
            },
        };
    }

    const to = String(body.to ?? "").trim();
    if (!to) {
        throw new CloudRequestError(
            "(#100) Missing or invalid parameter: to",
            100,
            "Provide the recipient's phone number, or a group id with recipient_type group."
        );
    }

    const recipientType = body.recipient_type === "group" ? "group" : "individual";
    const type = String(body.type ?? "text");
    const content = body[type];

    switch (type) {
        case "text": {
            const text = content?.body;
            if (typeof text !== "string" || !text) {
                throw new CloudRequestError(
                    "(#100) Missing or invalid parameter: text.body",
                    100,
                    "text.body must be a non-empty string."
                );
            }
            // preview_url defaults to false in Meta's API.
            const mentions = parseMentions(body.mentions ?? content?.mentions);
            return {
                to,
                recipientType,
                kind: {
                    type: "text",
                    body: text,
                    previewUrl: !!content?.preview_url,
                    ...(mentions.length ? { mentions } : {}),
                },
            };
        }
        case "image":
            return { to, recipientType, kind: { type: "image", media: mediaRef(content, "image"), caption: content?.caption } };
        case "audio":
            return { to, recipientType, kind: { type: "audio", media: mediaRef(content, "audio") } };
        case "video":
            return { to, recipientType, kind: { type: "video", media: mediaRef(content, "video"), caption: content?.caption } };
        case "document":
            return {
                to,
                recipientType,
                kind: {
                    type: "document",
                    media: mediaRef(content, "document"),
                    caption: content?.caption,
                    filename: content?.filename,
                },
            };
        case "sticker":
            return { to, recipientType, kind: { type: "sticker", media: mediaRef(content, "sticker") } };
        case "reaction": {
            if (!content?.message_id) {
                throw new CloudRequestError(
                    "(#100) Missing or invalid parameter: reaction.message_id",
                    100,
                    "reaction.message_id must be the id of the message being reacted to."
                );
            }
            // An empty emoji removes the reaction — that is Meta's behaviour too.
            return {
                to,
                recipientType,
                kind: { type: "reaction", messageId: String(content.message_id), emoji: String(content.emoji ?? "") },
            };
        }
        case "location": {
            const lat = Number(content?.latitude);
            const lng = Number(content?.longitude);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
                throw new CloudRequestError(
                    "(#100) Missing or invalid parameter: location.latitude/longitude",
                    100,
                    "Both latitude and longitude must be numbers."
                );
            }
            return {
                to,
                recipientType,
                kind: { type: "location", latitude: lat, longitude: lng, name: content?.name, address: content?.address },
            };
        }
        // Not a Meta type — Meta's Cloud API cannot send a poll at all. WhatsApp
        // can, this gateway can, and refusing to express that would mean anyone
        // adopting the Cloud shape silently loses polls and falls back to
        // posting a numbered list as text. Extended here for the same reason the
        // `message_polls` webhook field exists on the receive side.
        case "poll": {
            const name = content?.name;
            const options: string[] = (content?.options || [])
                .map((o: any) => String(o ?? "").trim())
                .filter(Boolean);
            if (typeof name !== "string" || !name || options.length < 2) {
                throw new CloudRequestError(
                    "(#100) Missing or invalid parameter: poll",
                    100,
                    "poll.name must be a non-empty string and poll.options at least two entries."
                );
            }
            // `selectable_count` is WhatsApp's own encoding: how many options one
            // person may pick. It passes straight through to the protocol, so it
            // expresses things neither Meta nor the older APIs can — "choose up
            // to 2 of 5" is just `2`.
            //
            // `allow_multiple_answers` is accepted as a convenience for clients
            // written against the boolean, and means "as many as there are".
            // Deliberately NOT the inverted `0 means unlimited` convention: 0 is
            // indistinguishable from "unset" and reads as a bug at every call site.
            const raw = content?.selectable_count;
            let selectableCount: number;
            if (raw !== undefined && raw !== null && raw !== "") {
                selectableCount = Number(raw);
                if (!Number.isInteger(selectableCount) || selectableCount < 1) {
                    throw new CloudRequestError(
                        "(#100) Missing or invalid parameter: poll.selectable_count",
                        100,
                        "selectable_count is how many options one person may pick: at least 1."
                    );
                }
                if (selectableCount > options.length) {
                    throw new CloudRequestError(
                        "(#100) Missing or invalid parameter: poll.selectable_count",
                        100,
                        `selectable_count (${selectableCount}) cannot exceed the ${options.length} options given.`
                    );
                }
            } else {
                selectableCount = content?.allow_multiple_answers ? options.length : 1;
            }

            return { to, recipientType, kind: { type: "poll", name, options, selectableCount } };
        }
        case "template":
            throw new CloudRequestError(
                "(#100) Unsupported parameter: template",
                100,
                "Templates exist to open a conversation outside Meta's 24-hour service " +
                    "window. This gateway has no such window — send the message directly as text."
            );
        default:
            throw new CloudRequestError(
                `(#100) Missing or invalid parameter: type`,
                100,
                `"${type}" is not a supported message type here. Supported: text, image, ` +
                    `audio, video, document, sticker, reaction, location, poll.`
            );
    }
}

/**
 * Meta's send response. `contacts[].input` echoes exactly what was sent, which
 * clients do rely on to correlate.
 */
export function buildCloudSendResponse(input: string, waId: string, messageId?: string) {
    return {
        messaging_product: "whatsapp",
        contacts: [{ input, wa_id: waId }],
        messages: [{ id: messageId || "" }],
    };
}

export interface CloudMetadata {
    /** The linked number in display form, as Meta shows it. */
    displayPhoneNumber: string;
    /** Stable per-number id, the analogue of Meta's phone_number_id. */
    phoneNumberId: string;
    /** Analogue of Meta's WhatsApp Business Account id. */
    businessAccountId: string;
}

/** The `entry[].changes[]` envelope every Cloud webhook is wrapped in. */
function envelope(meta: CloudMetadata, field: string, value: Record<string, any>) {
    return {
        object: "whatsapp_business_account",
        entry: [
            {
                id: meta.businessAccountId,
                changes: [
                    {
                        value: {
                            messaging_product: "whatsapp",
                            metadata: {
                                display_phone_number: meta.displayPhoneNumber,
                                phone_number_id: meta.phoneNumberId,
                            },
                            ...value,
                        },
                        field,
                    },
                ],
            },
        ],
    };
}

/**
 * An inbound message, in Cloud API shape.
 *
 * `group_id` on the message and the participant's number in `from` is exactly
 * how Meta represents a group message, so a client written against its Groups
 * API reads this without changes.
 */
export function buildCloudMessageEvent(
    waMessage: proto.IWebMessageInfo,
    cls: Classification,
    ids: ResolvedIds,
    meta: CloudMetadata,
    media?: ResolvedMedia
): Record<string, any> | null {
    const message = cloudMessage(waMessage, cls, ids, media);
    if (!message) return null;

    const value: Record<string, any> = { messages: [message] };
    if (ids.senderName) {
        value.contacts = [{ profile: { name: ids.senderName }, wa_id: message.from }];
    }
    return envelope(meta, "messages", value);
}

/** One message object, the element of `messages[]`. Null for a kind that is never forwarded. */
export function cloudMessage(
    waMessage: proto.IWebMessageInfo,
    cls: Classification,
    ids: ResolvedIds,
    media?: ResolvedMedia
): Record<string, any> | null {
    if (cls.kind === "skip") return null;

    const chatId = toChatId(ids.chatJid);
    const isGroup = isGroupJid(chatId);
    const from = toUserId(ids.senderJid);

    const message: Record<string, any> = {
        from,
        id: waMessage.key?.id || "",
        timestamp: String(Number(waMessage.messageTimestamp) || Math.floor(Date.now() / 1000)),
    };
    if (isGroup) message.group_id = chatId;
    // Meta's own shape for a reply, and set only when there is one. Added before
    // the type switch so it applies to every kind of message, not just text.
    if (ids.context) message.context = ids.context;
    // Extensions, both additive. Meta models neither, because Meta has no LIDs —
    // but a consumer that only ever sees phone numbers has no way through the
    // migration when those stop being available.
    if (ids.senderLid) message.from_lid = ids.senderLid;
    if (ids.mentions?.length) message.mentions = ids.mentions;

    switch (cls.kind) {
        case "text":
            message.type = "text";
            message.text = { body: cls.text || "" };
            break;
        case "reaction":
            // Meta's inbound shape exactly: the emoji plus the id of the message
            // it lands on. An empty emoji means the reaction was removed.
            message.type = "reaction";
            message.reaction = {
                message_id: cls.reaction?.messageId || "",
                emoji: cls.reaction?.emoji || "",
            };
            break;
        case "image":
            message.type = "image";
            message.image = { link: media?.link, caption: cls.caption, mime_type: "image/jpeg" };
            break;
        case "gif":
            // Meta has no GIF type; WhatsApp itself ships them as video.
            message.type = "video";
            message.video = { link: media?.link, caption: cls.caption, mime_type: "video/mp4" };
            break;
        case "voice":
            message.type = "audio";
            message.audio = { link: media?.link, voice: true, mime_type: "audio/ogg" };
            break;
        case "audio":
            message.type = "audio";
            message.audio = { link: media?.link, voice: false, mime_type: "audio/ogg" };
            break;
        case "document":
            // Meta's shape: an `id`, never a link. The bytes stay on WhatsApp
            // until someone asks, which is the whole point — a gateway on a
            // Raspberry Pi should not be quietly warehousing everybody's files.
            message.type = "document";
            message.document = {
                id: message.id,
                filename: cls.document?.filename,
                mime_type: cls.document?.mimetype,
                sha256: cls.document?.sha256,
                file_size: cls.document?.size,
                caption: cls.caption,
            };
            break;
        case "contacts":
            // Meta's inbound shape for shared contact cards.
            message.type = "contacts";
            message.contacts = (cls.contacts || []).map((c) => ({
                name: { formatted_name: c.name },
                phones: c.phones.map((ph) => ({ phone: ph.phone, ...(ph.waId ? { wa_id: ph.waId } : {}), ...(ph.type ? { type: ph.type } : {}) })),
                ...(c.emails.length ? { emails: c.emails.map((email) => ({ email })) } : {}),
                ...(c.org ? { org: { company: c.org } } : {}),
            }));
            break;
        case "link_preview":
            // A link preview is a text message with an unfurled card. Meta models
            // it as plain text, so the body is what a client actually gets.
            message.type = "text";
            message.text = { body: cls.preview?.title || "" };
            break;
    }
    return message;
}

/**
 * The most one history delivery carries. Many consumers run Express with its
 * default 100 KB body limit, and a refused delivery is lost after four tries.
 */
export const HISTORY_CHUNK_BYTES = 60_000;

/**
 * Past messages someone shared with this number when it joined a group.
 *
 * Meta's `history` webhook (the one it sends when a business onboards an
 * existing WhatsApp number): `history[].threads[]`, each with an `id` and its
 * `messages[]`, and `metadata.chunk_order` / `metadata.progress` across the
 * deliveries. Here a thread is a group. Its own field on purpose: these must
 * never look like live `messages`, or a bot answers last week's questions.
 *
 * Media carries its caption and no link or id, because nothing was downloaded.
 * `shared_by` (who sent the history) and `contacts` are ours beside Meta's.
 */
export function buildCloudHistoryEvents(
    groupJid: string,
    sharedBy: string,
    messages: Array<{ message: Record<string, any>; name?: string }>,
    meta: CloudMetadata,
    maxBytes = HISTORY_CHUNK_BYTES
): Record<string, any>[] {
    const chunks: Array<typeof messages> = [];
    let size = Infinity;
    for (const m of messages) {
        const bytes = Buffer.byteLength(JSON.stringify(m)) + 100;   // its line in `contacts`
        if (size + bytes > maxBytes) { chunks.push([]); size = 0; }
        chunks[chunks.length - 1].push(m);
        size += bytes;
    }
    return chunks.map((chunk, i) => {
        const names = new Map(chunk.filter((m) => m.name).map((m) => [m.message.from as string, m.name!]));
        return envelope(meta, "history", {
            ...(names.size ? { contacts: [...names].map(([wa_id, name]) => ({ profile: { name }, wa_id })) } : {}),
            history: [
                {
                    metadata: { phase: 0, chunk_order: i + 1, progress: Math.floor(((i + 1) / chunks.length) * 100) },
                    shared_by: sharedBy,
                    threads: [{ id: toChatId(groupJid), messages: chunk.map((m) => m.message) }],
                },
            ],
        });
    });
}

/**
 * Group membership changes, in the shape Meta's Groups API webhooks use.
 *
 * Meta splits these across `group_participants_update` and
 * `group_lifecycle_update`; a roster snapshot maps onto the former.
 */
export function buildCloudGroupEvent(
    groupJid: string,
    subject: string,
    participants: Array<{ id: string; lid?: string | null; name?: string }>,
    meta: CloudMetadata,
    change?: GroupChange
): Record<string, any> {
    return envelope(meta, "group_participants_update", {
        groups: [
            {
                group_id: toChatId(groupJid),
                subject,
                participants: participants.map((p) => ({
                    wa_id: toUserId(p.id),
                    // Kept beside the number for the same reason mentions carry it.
                    lid: p.lid ?? null,
                    name: p.name,
                })),
                // What actually happened, beside the resulting roster. Without
                // it a consumer cannot tell "I was just added" from "someone
                // else joined" or "the subject changed" — and greets on all three.
                ...(change
                    ? {
                          change: {
                              action: change.action,
                              participants: change.participants.map((id) => ({ wa_id: toUserId(id) })),
                          },
                      }
                    : {}),
            },
        ],
    });
}

/**
 * Why a group event is being sent. `action` is Baileys' own for a membership
 * change (`add`, `remove`, `promote`, `demote`, with the affected members), or
 * `upsert` (a group newly visible to this account — usually the account being
 * added) or `update` (subject, description or settings) with no members.
 *
 * `remove_self` is ours, not Baileys': a `remove` where the linked number is
 * among those removed. It's split out because a plain `remove` means someone
 * else left the group — this means the gateway itself just lost access to
 * it, which a consumer needs to react to differently (stop expecting replies
 * there, rather than just updating a roster).
 */
export type GroupChange = { action: string; participants: string[] };

/**
 * A call to the number, in the shape of Meta's Calling API webhook (`calls`
 * change, `event: "connect"`). The gateway has already rejected it — a bot can't
 * talk — so this only tells the consumer someone tried, to answer them in text.
 * `type` ("audio" | "video") and `status: "rejected"` are ours beside Meta's.
 */
export function buildCloudCallEvent(
    call: { id: string; from: string; timestamp: number; video: boolean; groupJid?: string },
    meta: CloudMetadata
): Record<string, any> {
    return envelope(meta, "calls", {
        calls: [
            {
                id: call.id,
                from: call.from,
                to: meta.displayPhoneNumber,
                event: "connect",
                direction: "USER_INITIATED",
                timestamp: String(call.timestamp),
                type: call.video ? "video" : "audio",
                status: "rejected",
                ...(call.groupJid ? { group_id: toChatId(call.groupJid) } : {}),
            },
        ],
    });
}

/**
 * Someone typing to the number in a 1:1 chat — ours, Meta has no such webhook.
 * A `presence` change with `state` "typing", "recording" (a voice note) or
 * "paused" (stopped without sending); and "online" / "offline" (with
 * `last_seen` when WhatsApp gives it) for people who wrote in the last week.
 * Sent only on a number set to
 * `typingEvents`, so a consumer that never asked never sees one.
 */
export function buildCloudPresenceEvent(
    p: { from: string; state: "typing" | "recording" | "paused" | "online" | "offline"; timestamp: number; lastSeen?: number },
    meta: CloudMetadata
): Record<string, any> {
    return envelope(meta, "presence", {
        presences: [{ from: p.from, state: p.state, timestamp: String(p.timestamp), ...(p.lastSeen ? { last_seen: String(p.lastSeen) } : {}) }],
    });
}

/** Contact profile names, as Meta delivers them on a `contacts` change. */
export function buildCloudContactsEvent(
    contacts: Array<{ id: string; name: string }>,
    meta: CloudMetadata
): Record<string, any> {
    return envelope(meta, "contacts", {
        contacts: contacts.map((c) => ({ profile: { name: c.name }, wa_id: c.id })),
    });
}

/**
 * A poll vote, as an inbound message.
 *
 * Meta's Cloud API cannot do polls in either direction, so there is no official
 * shape to copy. This follows how Meta models `button_reply` and `list_reply`:
 * the response is an ordinary inbound message of type `interactive`, whose
 * `context` points at the message being responded to. That context is the join
 * key a tally needs, and it is the same `context` object a reply carries.
 *
 * Three deliberate choices:
 *
 *   - `selected_options` is this voter's COMPLETE current selection, not a
 *     delta. WhatsApp polls are revisable, so a change or a clear is just
 *     another delivery and no consumer has to reconstruct state. Clearing a
 *     vote sends an empty array.
 *   - `results` and `total` carry the full tally every time. A vote-only
 *     payload would force every consumer to accumulate counts itself and get it
 *     subtly wrong; sending the whole picture makes a missed or out-of-order
 *     delivery self-correcting.
 *   - option `id` is the option's index as a string, stable for the life of the
 *     poll, so a consumer can key on it rather than on the title text.
 */
export function buildCloudPollVoteEvent(
    vote: {
        /** Id of this vote event — not the poll's. */
        id: string;
        /** Voter, bare digits. */
        from: string;
        voterName?: string;
        timestamp: number;
        /** The poll message being voted on. */
        pollMessageId: string;
        /** Who sent the poll — this gateway's own number. */
        pollFrom: string;
        groupJid?: string;
        selected: Array<{ id: string; title: string }>;
        results: Array<{ id: string; title: string; count: number; voters: string[] }>;
    },
    meta: CloudMetadata
): Record<string, any> {
    const message: Record<string, any> = {
        from: vote.from,
        id: vote.id,
        timestamp: String(vote.timestamp),
        type: "interactive",
        // The critical field: without it a vote cannot be matched to its poll
        // and the whole delivery is useless.
        context: { from: vote.pollFrom, id: vote.pollMessageId },
        interactive: {
            type: "poll_response",
            poll_response: {
                selected_options: vote.selected,
                results: vote.results,
                total: vote.results.reduce((sum, r) => sum + r.count, 0),
            },
        },
    };
    if (vote.groupJid) message.group_id = toChatId(vote.groupJid);

    const value: Record<string, any> = { messages: [message] };
    if (vote.voterName) {
        value.contacts = [{ profile: { name: vote.voterName }, wa_id: vote.from }];
    }
    return envelope(meta, "messages", value);
}
