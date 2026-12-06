import { MongoClient, type Collection, type Db } from "mongodb";
import { config } from "./config.js";
import { logger } from "./log.js";

/**
 * Every collection below is namespaced by `sessionId`, so numbers sharing this
 * instance never see each other's state. Auth documents encode the session in
 * their `_id` (they're looked up by exact key); the rest carry an indexed field.
 */

/**
 * A configured WhatsApp number. This is the record the management console
 * creates, and it is the reason the gateway no longer needs a redeploy to host
 * another number.
 *
 * `_id` is the session id, which namespaces every other collection's documents —
 * so a session's config and its state are keyed the same way, and deleting one
 * tells you exactly what to purge.
 */
export interface SessionDoc {
    _id: string;
    /** Bearer token the owning bot sends. Unique across sessions. */
    token: string;
    /** Absent until configured; inbound events are discarded until then. */
    webhookUrl?: string;
    pairPhone?: string;
    sendRatePerMinute?: number;
    /** Reject audio/video calls and tell the bot. Absent means calls ring as usual. */
    rejectCalls?: boolean;
    /** Send `presence` events (typing / recording / paused) for 1:1 chats. Absent means none. */
    typingEvents?: boolean;
    /**
     * MCP access on. It is a permission, not a credential: assistants get their
     * access through OAuth (`oauth.ts`), and only numbers with this on can be
     * picked when approving one. Turning it off revokes every grant for the
     * number and forgets its chat index.
     */
    mcp?: boolean;
    /** @deprecated The pre-OAuth static MCP token. Migrated to `mcp: true` and removed on load. */
    mcpToken?: string;
    /**
     * The analogue of Meta's `phone_number_id`: a stable, numeric, per-number
     * id. Minted at creation rather than derived from the linked phone, because
     * clients need it before the number is paired — and because Meta's is
     * likewise unrelated to the display number.
     */
    phoneNumberId: string;
    /**
     * Last inbound message seen, persisted so a redeploy doesn't reset the
     * console's "is this working?" line to "never". Written at most once a
     * minute — it is a display marker, not an audit log.
     */
    lastMessage?: {
        at: Date;
        from: string;
        fromName?: string;
        chatName?: string;
        isGroup: boolean;
    };
    createdAt: Date;
    updatedAt: Date;
}

/** id -> the full WAMessageKey, so "act on this message id" calls work. */
export interface MessageKeyDoc {
    /** `${sessionId}:${messageId}` — message ids are only unique within a session. */
    _id: string;
    sessionId: string;
    messageId: string;
    remoteJid: string;
    fromMe: boolean;
    participant?: string;
    /**
     * base64 of the encoded proto.Message. Kept for two different reasons.
     *
     * For messages this gateway *sent*: to answer a retry receipt. When a
     * recipient cannot decrypt, it asks the sender to send again, and Baileys
     * calls `getMessage` for the original content to re-encrypt. Without it the
     * recipient sits on "Waiting for this message" forever. Baileys' own retry
     * cache is in memory, so it is empty after any redeploy — which is exactly
     * when this matters.
     *
     * For inbound *documents*: this is the only thing kept about the file, and
     * it is a pointer, not the bytes — WhatsApp's CDN url, the media key and the
     * enc-sha needed to fetch and decrypt it later. The gateway deliberately
     * does not download documents on receipt (see `map.ts`), so without this
     * there is no way to honour a client's later "give me that file". The
     * file itself never touches this box unless someone asks for it, and even
     * then it is streamed straight through.
     *
     * The TTL on this collection is therefore also the window in which a
     * document stays fetchable — a week.
     */
    message?: string;
    createdAt: Date;
}

/** Poll creation messages, kept so vote updates can be decrypted and aggregated. */
export interface PollDoc {
    _id: string;
    sessionId: string;
    messageId: string;
    remoteJid: string;
    /** base64 of the encoded proto.Message for the poll creation message */
    message: string;
    name: string;
    options: string[];
    /**
     * Current selection per voter, replaced on every change.
     *
     * A tally has to be accumulated somewhere: WhatsApp sends one encrypted
     * vote at a time, never a total. Keyed by voter so a changed vote overwrites
     * rather than double-counts, and a cleared vote drops the entry — which is
     * how the counts go back down.
     *
     * Option hashes rather than names: a vote names its choices as SHA-256 of
     * the option text, and storing the hash keeps the comparison exact.
     */
    votes?: Array<{
        /** Voter JID as WhatsApp addressed them — possibly a LID. */
        voter: string;
        /** hex SHA-256 of each chosen option's text. */
        options: string[];
        at: number;
    }>;
    createdAt: Date;
}

/**
 * One chat this number has seen activity in — metadata only, for MCP numbers.
 *
 * No message text, ever. WhatsApp's servers hold no history and offer no
 * search, so a linked device has two options: keep its own copy of every
 * conversation, or ask the phone for history when it is needed. This gateway
 * does the second (see `Session.fetchHistory`), and what it keeps is only what
 * that needs: which chats exist, how recently they moved, and one message key
 * per chat to anchor the phone's history request on.
 */
export interface ChatDoc {
    /** `${sessionId}:${jid}` with the jid as resolved (phone form when known). */
    _id: string;
    sessionId: string;
    /** Resolved jid: `…@s.whatsapp.net` when the LID mapped, `…@g.us` for groups. */
    jid: string;
    /**
     * The jid WhatsApp addressed the chat by — possibly a LID. History requests
     * name the chat this way, since that is how the phone's own database keys it.
     */
    rawJid: string;
    isGroup: boolean;
    /** Group subject, or the contact's name as last seen. */
    name?: string;
    lastMessageAt: Date;
    /** Inbound messages since the chat was last read, from this gateway's view or the phone's. */
    unreadCount: number;
    /** Newest message's key and time: the anchor `fetchMessageHistory` pages back from. */
    anchor?: { id: string; fromMe: boolean; participant?: string; remoteJid: string; at: number };
    updatedAt: Date;
}

/** Names for a person, for MCP numbers: what the address book and the person themselves call them. */
export interface ContactDoc {
    /** `${sessionId}:${digits}` — phone digits when known, else LID digits. */
    _id: string;
    sessionId: string;
    /** Phone-number jid when resolved, else the LID jid. */
    jid: string;
    /** LID digits, beside the phone — carried for the same reason as everywhere else. */
    lid?: string;
    /** Saved in this account's address book. */
    name?: string;
    /** The push name they set themselves. */
    notify?: string;
    verifiedName?: string;
    updatedAt: Date;
}

/** An OAuth client an assistant registered for itself (RFC 7591). Public: no secret, PKCE instead. */
export interface OAuthClientDoc {
    /** The client_id: random, unguessable, issued here. */
    _id: string;
    clientName?: string;
    redirectUris: string[];
    createdAt: Date;
    /** Registration is open, so unused clients age out (TTL); every grant refreshes this. */
    lastUsedAt: Date;
}

/**
 * Every short-lived OAuth artefact in one collection, told apart by `kind`:
 * a pending authorization `request`, an authorization `code`, an `access`
 * token, a `refresh` token. Keyed by the SHA-256 of the secret, so a leaked
 * database is not a set of working credentials; `expiresAt` carries a TTL index.
 */
export interface OAuthGrantDoc {
    /** hex SHA-256 of the secret itself (request id, code or token). */
    _id: string;
    kind: "request" | "code" | "access" | "refresh";
    clientId: string;
    /** The number this grant acts as. Absent on a request that has not been approved yet. */
    sessionId?: string;
    redirectUri: string;
    /** request/code only: PKCE S256 challenge and the client's state. */
    codeChallenge?: string;
    state?: string;
    scope?: string;
    /** access/refresh: one per approval, kept across refresh rotation — what "connected assistant" means. */
    familyId?: string;
    /** Denormalised for the console's list of connected assistants. */
    clientName?: string;
    /** When the family was approved. */
    approvedAt?: Date;
    /**
     * code/access/refresh: the only chats this grant may touch, as jids (see
     * `chatScope.ts`). Absent means the whole account — the default, and what
     * every grant approved before this field existed has.
     */
    chats?: string[];
    expiresAt: Date;
    createdAt: Date;
}

/** Downloaded media, served back over HTTP so the bots can fetch it. */
export interface MediaDoc {
    _id: string;
    sessionId: string;
    path: string;
    mimetype: string;
    createdAt: Date;
}

export interface Stores {
    db: Db;
    sessions: Collection<SessionDoc>;
    authCreds: Collection<{ _id: string; value: string }>;
    authKeys: Collection<{ _id: string; value: string }>;
    messageKeys: Collection<MessageKeyDoc>;
    polls: Collection<PollDoc>;
    media: Collection<MediaDoc>;
    chats: Collection<ChatDoc>;
    contacts: Collection<ContactDoc>;
    oauthClients: Collection<OAuthClientDoc>;
    oauthGrants: Collection<OAuthGrantDoc>;
    close: () => Promise<void>;
}

export async function connectStores(): Promise<Stores> {
    const client = new MongoClient(config.mongoUrl);
    await client.connect();
    // No argument means "the database named in the connection string", which is
    // the one a managed provider's credentials are actually scoped to.
    const db = client.db(config.mongoDb || undefined);

    const sessions = db.collection<SessionDoc>("sessions");
    const authCreds = db.collection<{ _id: string; value: string }>("auth_creds");
    const authKeys = db.collection<{ _id: string; value: string }>("auth_keys");
    const messageKeys = db.collection<MessageKeyDoc>("message_keys");
    const polls = db.collection<PollDoc>("polls");
    const media = db.collection<MediaDoc>("media");
    const chats = db.collection<ChatDoc>("chats");
    const contacts = db.collection<ContactDoc>("contacts");
    const oauthClients = db.collection<OAuthClientDoc>("oauth_clients");
    const oauthGrants = db.collection<OAuthGrantDoc>("oauth_grants");

    const index = (p: Promise<unknown>, what: string) =>
        p.catch((e) => logger.warn({ e }, `index: ${what}`));

    // Not tolerant like the others: two sessions sharing a token makes routing
    // ambiguous, so one bot would silently drive the wrong WhatsApp number. The
    // API checks for it too, but only the index makes it impossible, so failing
    // to build it is a refusal to start rather than a warning.
    try {
        await sessions.createIndex({ token: 1 }, { unique: true });
    } catch (e) {
        throw new Error(
            `could not create the unique index on sessions.token in database "${db.databaseName}" — ` +
                `the gateway will not run without it. A managed database's user is usually authorised ` +
                `for only the database named in its connection string, so check WA_MONGO_DB. Cause: ${
                    e instanceof Error ? e.message : String(e)
                }`
        );
    }

    // Message keys only need to outlive the window in which a bot might react to
    // or mark-as-read a message. A week is generous.
    await index(
        messageKeys.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 }),
        "message_keys TTL"
    );
    await index(messageKeys.createIndex({ sessionId: 1 }), "message_keys sessionId");
    // Polls live longer — tallies accrue over days.
    await index(polls.createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 }), "polls TTL");
    await index(polls.createIndex({ sessionId: 1 }), "polls sessionId");
    await index(
        media.createIndex({ createdAt: 1 }, { expireAfterSeconds: config.mediaTtlHours * 3600 }),
        "media TTL"
    );
    await index(media.createIndex({ sessionId: 1 }), "media sessionId");
    // The chat list is read newest-first, per number.
    await index(chats.createIndex({ sessionId: 1, lastMessageAt: -1 }), "chats recency");
    await index(contacts.createIndex({ sessionId: 1 }), "contacts sessionId");
    // Each grant carries its own expiry; Mongo sweeps about once a minute, so
    // reads check `expiresAt` too.
    await index(oauthGrants.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }), "oauth_grants TTL");
    await index(oauthGrants.createIndex({ sessionId: 1, kind: 1 }), "oauth_grants session");
    await index(oauthGrants.createIndex({ familyId: 1 }), "oauth_grants family");
    await index(
        oauthClients.createIndex({ lastUsedAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 }),
        "oauth_clients TTL"
    );

    logger.info({ db: db.databaseName }, "mongo connected");

    return {
        db,
        sessions,
        authCreds,
        authKeys,
        messageKeys,
        polls,
        media,
        chats,
        contacts,
        oauthClients,
        oauthGrants,
        close: () => client.close(),
    };
}

/** Namespaced document key. Session ids are validated to exclude ":" at config time. */
export const scopedId = (sessionId: string, key: string) => `${sessionId}:${key}`;
