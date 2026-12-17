import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import QRCode from "qrcode";
import { API_PREFIX, config } from "./config.js";
import { logger } from "./log.js";
import type { Session } from "./session.js";
import type { SessionManager } from "./sessions.js";
import type { MediaStore } from "./media.js";
import type { OAuthService } from "./oauth.js";
import { NotFoundError, ValidationError, normaliseId } from "./sessionStore.js";
import {
    CloudRequestError,
    buildCloudError,
    buildCloudSendResponse,
    parseCloudSendRequest,
} from "./cloud.js";
import { toChatId, toWaJid, toUserId } from "./jid.js";
import { NOT_MEMBER_MESSAGE, isLeavableGroupJid, isNotMember, leaveFailure } from "./groupLeave.js";
import { inviteCodeOf, joinErrorCode, joinFailure } from "./groupJoin.js";
import { sniffMime } from "./sniff.js";

const SAFE_MEDIA_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "video/mp4",
    "audio/ogg",
    "audio/mpeg",
    "audio/mp4",
    "audio/wav",
]);

/**
 * The REST surface: WhatsApp Cloud API shaped, and only that.
 *
 * `POST /<PHONE_NUMBER_ID>/messages` covers every kind of send, so a client
 * written against Meta's API works after a base-URL change and nothing else. An
 * older set of per-verb routes (`/messages/text`, `/messages/image`, …) used to
 * sit alongside it and is gone: every one was a second way to say something the
 * Cloud shape already says, which is two surfaces to keep honest for no gain.
 *
 * `GET /groups/:id` is the exception, and stays. Meta has no equivalent — its
 * Groups API only addresses groups the business itself created — so removing it
 * would drop a capability rather than a duplicate.
 *
 * Everything is relative to the base URL a client is configured with. That base
 * carries an `/api` prefix, because the platform proxies only `/api/*` to the
 * container and answers everything else from the static bundle serving the
 * console. The paths *below* the base are what clients hardcode, so those are
 * the contract.
 *
 * Multi-number routing is by bearer token: a bot sends its own token and reaches
 * its own number, so adding a second bot on a second number needs no code change
 * on either side.
 */

/** The session resolved from the bearer token, attached by the auth middleware. */
type ApiRequest = Request & { session?: Session };

const bearerOf = (req: Request): string => {
    const hdr = req.get("authorization") || "";
    return hdr.startsWith("Bearer ") ? hdr.slice(7) : "";
};

/**
 * A request this gateway refused, logged.
 *
 * Rejections used to be silent: the explicit 400s returned without a word, so a
 * client sending a shape we don't accept produced no trace anywhere. A bot that
 * quietly falls back — a poll degrading to a numbered list, say — then looks
 * like a bot bug, and the gateway looks fine. It cost a debugging session.
 *
 * `warn`, not `error`: it is the caller's mistake, not a fault here. The body is
 * deliberately not logged — it carries message content.
 */
const refused = (req: Request, reason: string) => {
    logger.warn({ method: req.method, path: req.path, reason }, "request refused");
};

const fail = (res: Response, e: unknown, code = 500) => {
    const message = e instanceof Error ? e.message : String(e);
    // Rejected input is the caller's problem and shouldn't read as a gateway
    // fault in the logs — or return a 5xx that makes a bot retry a bad request.
    if (e instanceof ValidationError) {
        res.status(400).json({ error: { message } });
        return;
    }
    if (e instanceof NotFoundError) {
        res.status(404).json({ error: { message } });
        return;
    }
    logger.error({ e }, "api error");
    res.status(code).json({ error: { message } });
};

export function makeApiRouter(manager: SessionManager): Router {
    const router = Router();

    // Scoped to the real API prefixes rather than mounted at the root: a typo'd
    // path should 404, not 401. A 401 on an unknown route sends you hunting for a
    // credentials problem that isn't there.
    router.use(
        ["/groups", "/documents", "/:phoneNumberId/messages"],
        (req: ApiRequest, res: Response, next) => {
            const token = bearerOf(req);
            const session = token ? manager.byTokenOrNull(token) : null;
            if (!session) {
                // A rotated token presents as a bot that has simply gone quiet,
                // with nothing anywhere to say why. The token itself is never
                // logged — only whether one was sent at all.
                refused(req, token ? "the bearer token matches no number" : "no bearer token");
                res.status(401).json({ error: { message: "unauthorized" } });
                return;
            }
            req.session = session;
            next();
        }
    );

    // Every handler below runs after the middleware, so the session is present.
    const sessionOf = (req: ApiRequest): Session => req.session!;

    // --- groups -------------------------------------------------------------

    router.get("/groups/:groupId", async (req: ApiRequest, res) => {
        try {
            const jid = toWaJid(req.params.groupId);
            const { meta, participants } = await sessionOf(req).groupInfo(jid);
            res.json({
                id: req.params.groupId,
                // Both spellings are emitted: clients differ on which they read.
                name: meta.subject || "",
                subject: meta.subject || "",
                participants: participants.map((p) => ({
                    id: toUserId(p.id),
                    // Null when the LID has not been seen on the wire. Present
                    // so a consumer can key on it as phone numbers go away.
                    lid: p.lid ?? null,
                    name: p.name,
                })),
                participants_count: participants.length,
            });
        } catch (e) {
            // WhatsApp says we are not in it: the probe of a group we left gets
            // this every time, so it is an answer at `info`, not an `error`
            // (GEP-216). The message lets a client tell it from a failed fetch.
            if (isNotMember(e)) {
                logger.info({ session: sessionOf(req).id, jid: toWaJid(req.params.groupId) }, "group lookup: not a member");
                res.status(404).json({ error: { message: NOT_MEMBER_MESSAGE } });
                return;
            }
            // A 404 reads as "couldn't fetch it", which a client can fall back from
            // using the roster it already received in the group event.
            fail(res, e, 404);
        }
    });

    /**
     * Leave a group. No body; the token picks the number, as for every route
     * here, so a bot can only ever take its own number out of a group.
     *
     * 404 means WhatsApp says we are not in it (already left, removed, or no
     * such group) — the outcome the caller wanted, so it can treat it as done.
     * 503 is "not connected right now", worth retrying; 502 is anything else.
     */
    router.post("/groups/:groupId/leave", async (req: ApiRequest, res) => {
        const jid = toWaJid(req.params.groupId);
        if (!isLeavableGroupJid(jid)) {
            refused(req, "not a group id");
            res.status(400).json({ error: { message: "groupId is not a group id (…@g.us)" } });
            return;
        }
        try {
            await sessionOf(req).leaveGroup(jid);
            res.json({ id: req.params.groupId, left: true });
        } catch (e) {
            const { status, message } = leaveFailure(e);
            res.status(status).json({ error: { message } });
        }
    });

    /**
     * Join a group from its invite link. Like the leave, it has no Meta
     * equivalent and exists because a bot that is handed a link needs it.
     *
     * Body: `{ "invite": "<chat.whatsapp.com link, the message it came in, or the bare code>" }`.
     *
     * 200 `joined: true` is in the group — `already_member: true` beside it when
     * the number was in it before the call, in which case no group event is
     * sent. 202 `pending: true` is a request filed with the group's admins: not
     * in, and a group event follows only if one of them approves. Every refusal
     * carries `error.reason`, one stable word (see `JoinRefusal`).
     */
    router.post("/groups/join", async (req: ApiRequest, res) => {
        const code = inviteCodeOf(req.body?.invite);
        if (!code) {
            refused(req, "no invite link");
            res.status(400).json({ error: { message: "invite is not a chat.whatsapp.com link or an invite code", reason: "invalid_link" } });
            return;
        }
        try {
            const r = await sessionOf(req).joinGroup(code);
            const pending = r.outcome === "pending";
            res.status(pending ? 202 : 200).json({
                id: toChatId(r.jid),
                // Both spellings, as GET /groups/:id.
                name: r.subject,
                subject: r.subject,
                participants_count: r.size,
                joined: !pending,
                ...(pending ? { pending: true } : {}),
                ...(r.outcome === "already" ? { already_member: true } : {}),
            });
        } catch (e) {
            const { status, reason, message } = joinFailure(e);
            res.status(status).json({ error: { message, reason } });
        }
    });

    /**
     * What an invite link points at, without joining. A POST with the link in
     * the body, like the join: a code in a path ends up in every access log
     * between here and the caller, and the code is the way into the group.
     */
    router.post("/groups/invite-info", async (req: ApiRequest, res) => {
        const code = inviteCodeOf(req.body?.invite);
        if (!code) {
            refused(req, "no invite link");
            res.status(400).json({ error: { message: "invite is not a chat.whatsapp.com link or an invite code", reason: "invalid_link" } });
            return;
        }
        try {
            const r = await sessionOf(req).inviteInfo(code);
            res.json({
                id: toChatId(r.jid),
                name: r.subject,
                subject: r.subject,
                participants_count: r.size,
                approval_required: r.approval,
                already_member: r.member,
            });
        } catch (e) {
            logger.warn({ session: sessionOf(req).id, status: joinErrorCode(e), err: (e as Error)?.message }, "invite lookup failed");
            const { status, reason, message } = joinFailure(e);
            res.status(status).json({ error: { message, reason } });
        }
    });

    // --- media --------------------------------------------------------------
    //
    // Documents are never downloaded on receipt. The webhook carries an `id`,
    // and the bytes stay on WhatsApp until a client asks for them — which is
    // exactly Meta's model, and the reason this gateway isn't warehousing every
    // file anybody posts in a group.
    //
    // Unlike `/media/:id` (images, voice notes), these two need the bearer
    // token: a document is fetched by the bot itself, not handed to a model that
    // would drop our headers, and message ids are far more guessable than the 24
    // random bytes an unguessable-path scheme relies on.

    /**
     * The bytes, streamed straight through — nothing is written to disk.
     *
     * This is the url the metadata lookup below points at. Meta's equivalent url
     * is an opaque CDN link that also requires the token, so a client that
     * follows `url` rather than constructing it works unchanged.
     */
    router.get("/documents/:mediaId", async (req: ApiRequest, res) => {
        try {
            const found = await sessionOf(req).documentStream(req.params.mediaId);
            if (!found) {
                res.status(404).json(
                    buildCloudError(new CloudRequestError("(#100) Unsupported get request.", 100))
                );
                return;
            }
            res.setHeader("content-type", found.mimetype);
            if (found.filename) {
                // `attachment` and a quoted name: filenames carry spaces and
                // commas, both of which break the header unquoted.
                res.setHeader(
                    "content-disposition",
                    `attachment; filename="${found.filename.replace(/["\\]/g, "")}"`
                );
            }
            found.stream.on("error", (e) => {
                logger.error({ e, id: req.params.mediaId }, "document stream failed");
                // Headers are already out by the time a CDN read fails, so the
                // only honest signal left is an aborted body.
                res.destroy();
            });
            found.stream.pipe(res);
        } catch (e) {
            logger.error({ e, id: req.params.mediaId }, "document fetch failed");
            res.status(503).json(
                buildCloudError(e instanceof Error ? e : new Error(String(e)))
            );
        }
    });

    // --- WhatsApp Cloud API compatible ---------------------------------------
    //
    // `POST /<PHONE_NUMBER_ID>/messages`, Meta's shape. The path segment is
    // accepted but not used for routing: the bearer token already identifies
    // exactly one number, which is what makes migrating a base-URL change and
    // nothing else — an existing client's URL keeps working verbatim.
    //
    // It is still *validated*, because a segment naming a DIFFERENT configured
    // number is a real misconfiguration worth catching rather than silently
    // sending from the wrong account.
    router.post("/:phoneNumberId/messages", async (req: ApiRequest, res) => {
        const session = sessionOf(req);
        try {
            const addressed = String(req.params.phoneNumberId || "");
            const other = manager.all().find(
                (s) => s.id !== session.id && s.matchesAddress(addressed)
            );
            if (other) {
                throw new CloudRequestError(
                    "(#100) Parameter phone_number_id does not match the access token",
                    100,
                    `The token authenticates "${session.id}", but the path addresses "${other.id}".`
                );
            }

            const request = parseCloudSendRequest(req.body);
            const { messageId, waId } = await session.sendCloud(request);
            res.json(buildCloudSendResponse(request.to || waId, waId, messageId));
        } catch (e) {
            if (e instanceof CloudRequestError) {
                refused(req, `${e.message}${e.details ? ` — ${e.details}` : ""}`);
                res.status(400).json(buildCloudError(e));
                return;
            }
            logger.error({ e }, "cloud send failed");
            res.status(502).json(buildCloudError(e instanceof Error ? e : new Error(String(e))));
        }
    });

    /**
     * `GET /<MEDIA_ID>` — Meta's media metadata lookup, verbatim.
     *
     * Registered last on purpose: it claims the whole single-segment GET space
     * below the base url, which is where Meta puts it. Everything real above it
     * has already matched, so what reaches here is either a media id or a typo.
     *
     * The auth check is inline rather than in the middleware above because this
     * path is also every mistyped one-segment path in the gateway, and a 401
     * there sends people hunting for a credentials problem that isn't there. So
     * a request with no credentials at all is treated as the typo it almost
     * always is and answered 404, exactly as an unknown media id would be; only
     * a bearer token that is actually present and wrong gets a 401, because that
     * one *is* a credentials problem and saying so saves the guessing.
     */
    router.get("/:mediaId", async (req: ApiRequest, res) => {
        const token = bearerOf(req);
        if (!token) {
            res.status(404).json(
                buildCloudError(new CloudRequestError("(#100) Unsupported get request.", 100))
            );
            return;
        }
        const session = manager.byTokenOrNull(token);
        if (!session) {
            refused(req, "the bearer token matches no number");
            res.status(401).json({ error: { message: "unauthorized" } });
            return;
        }
        try {
            const meta = await session.documentMetadata(req.params.mediaId);
            if (!meta) {
                // Unknown id, another session's id, and one that has aged out of
                // the week the pointer lives are all the same answer — they are
                // indistinguishable to a client and should be.
                res.status(404).json(
                    buildCloudError(new CloudRequestError("(#100) Unsupported get request.", 100))
                );
                return;
            }
            res.json({
                messaging_product: "whatsapp",
                url: `${config.publicUrl}${API_PREFIX}/documents/${req.params.mediaId}`,
                mime_type: meta.mimetype,
                sha256: meta.sha256,
                file_size: meta.size,
                id: req.params.mediaId,
                // Not in Meta's answer, which has no idea what the file was
                // called. Additive, and the one thing a client would otherwise
                // have to keep from the webhook just to name a download.
                filename: meta.filename,
            });
        } catch (e) {
            fail(res, e);
        }
    });

    return router;
}

/** Health and media: the two things that must work without any credential. */
export function makeGatewayRouter(manager: SessionManager, media: MediaStore): Router {
    const router = Router();

    /**
     * Liveness. Unauthenticated because Pironman's healthcheck and its deploy
     * gate request it that way, which is also why it must be 200 with zero
     * numbers configured — otherwise a fresh deployment could never go healthy
     * long enough for anyone to open the console and add the first one.
     *
     * Counts only. This endpoint used to return every session's full state,
     * pairing code included, to anyone on the internet.
     */
    router.get("/health", (_req, res) => {
        res.json(manager.health());
    });

    /** Readiness: 503 until every configured number can actually send. */
    router.get("/ready", (_req, res) => {
        const r = manager.ready();
        res.status(r.ok ? 200 : 503).json(r);
    });

    // Media is served on an unguessable path rather than behind a bearer token:
    // the bots hand these URLs to OpenAI, which fetches them without our headers.
    // Ids are 24 random bytes, so they're unambiguous across sessions.
    router.get("/media/:id", async (req, res) => {
        try {
            const doc = await media.get(req.params.id);
            if (!doc) {
                res.status(404).end();
                return;
            }
            const head = Buffer.alloc(64);
            let bytesRead = 0;
            const fh = await open(doc.path, "r");
            try {
                const r = await fh.read(head, 0, head.length, 0);
                bytesRead = r.bytesRead;
            } finally {
                await fh.close();
            }
            const sniffed = sniffMime(head.subarray(0, bytesRead));
            const safeMime = sniffed && SAFE_MEDIA_MIMES.has(sniffed) ? sniffed : "application/octet-stream";

            res.setHeader("content-type", safeMime);
            res.setHeader("x-content-type-options", "nosniff");
            res.setHeader("content-security-policy", "default-src 'none'; sandbox");
            if (safeMime === "application/octet-stream") {
                res.setHeader("content-disposition", "attachment");
            }
            res.setHeader("cache-control", "private, max-age=3600");
            createReadStream(doc.path)
                .on("error", () => res.status(404).end())
                .pipe(res);
        } catch {
            res.status(404).end();
        }
    });

    return router;
}

/**
 * The management API behind the console.
 *
 * This is the most dangerous surface in the gateway: it adds WhatsApp numbers,
 * reads every bot's token and can unlink an account. It is also, unavoidably, on
 * the public internet — so the key is compared in constant time, repeated
 * failures from one address are throttled, and nothing here is reachable with a
 * session token (a compromised bot must not be able to enumerate the others).
 */
export function makeManagementRouter(manager: SessionManager, oauth: OAuthService): Router {
    const router = Router();

    // Fail closed when unconfigured. A gateway with no key must not be
    // administrable by anyone — including by an empty bearer token, which is
    // what a naive constant-time compare against "" would happily accept.
    if (!config.managementKey) {
        router.use((_req, res) => {
            res.status(503).json({
                error: {
                    message:
                        "the management API is not configured — set WA_MANAGEMENT_KEY and redeploy",
                },
            });
        });
        return router;
    }

    const expected = Buffer.from(config.managementKey);

    const keyMatches = (given: string): boolean => {
        const buf = Buffer.from(given);
        // timingSafeEqual throws on a length mismatch, and the lengths differing
        // is itself the common case, so compare lengths first and accept that
        // key *length* is observable. The bytes are not.
        if (buf.length !== expected.length) return false;
        return timingSafeEqual(buf, expected);
    };

    /**
     * Failed-attempt throttle, per source address. Not a substitute for a strong
     * key — it's what turns an online brute force from "slow" into "pointless"
     * while the operator still notices the log lines.
     */
    const failures = new Map<string, { count: number; lastFailAt: number; until: number }>();
    const LOCKOUT_AFTER = 10;
    const LOCKOUT_MS = 15 * 60_000;
    const MAX_TRACKED = 10_000;

    router.use((req, res, next) => {
        const who = req.ip || "unknown";
        const now = Date.now();
        const record = failures.get(who);

        if (record && record.until > now) {
            res.status(429).json({
                error: { message: "too many failed attempts, try again later" },
            });
            return;
        }

        // A lockout that has expired, or a quiet 15 minutes, wipes the slate —
        // otherwise one mistyped key would hold an operator out permanently.
        if (record && now - record.lastFailAt > LOCKOUT_MS) failures.delete(who);

        if (!keyMatches(bearerOf(req))) {
            // Bound the map: an attacker rotating source addresses would
            // otherwise turn this defence into a memory leak.
            if (failures.size >= MAX_TRACKED) {
                for (const [k, v] of failures) if (v.until <= now) failures.delete(k);
            }
            const count = (failures.get(who)?.count ?? 0) + 1;
            failures.set(who, {
                count,
                lastFailAt: now,
                until: count >= LOCKOUT_AFTER ? now + LOCKOUT_MS : 0,
            });
            logger.warn({ ip: who, count }, "management auth failed");
            res.status(401).json({ error: { message: "unauthorized" } });
            return;
        }

        failures.delete(who);
        next();
    });

    /**
     * One number, as the console renders it. The QR is turned into a data URL
     * here rather than in the browser so the console needs no bundled library —
     * it is a plain static page with no build step.
     */
    async function present(session: Session) {
        const s = session.describeForManagement();
        const { qr, ...rest } = s;
        return {
            ...rest,
            qrDataUrl: qr ? await QRCode.toDataURL(qr, { margin: 2, width: 320 }) : undefined,
            mcpClients: session.mcpEnabled ? await oauth.connectedClients(session.id) : [],
        };
    }

    router.get("/numbers", async (_req, res) => {
        try {
            res.json({
                numbers: await Promise.all(manager.all().map(present)),
                // The base URL to give a bot, shown in the console so
                // nobody has to reconstruct the /api prefix from memory.
                apiBaseUrl: `${config.publicUrl}${API_PREFIX}`,
                mcpUrl: `${config.publicUrl}${API_PREFIX}/mcp`,
            });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/numbers", async (req, res) => {
        try {
            const doc = await manager.create(req.body || {});
            const session = manager.byIdOrNull(doc._id);
            res.status(201).json({ number: session ? await present(session) : doc });
        } catch (e) {
            fail(res, e);
        }
    });

    router.patch("/numbers/:id", async (req, res) => {
        try {
            await manager.update(normaliseId(req.params.id), req.body || {});
            const session = manager.byIdOrNull(normaliseId(req.params.id));
            res.json({ number: session ? await present(session) : null });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/numbers/:id/rotate-token", async (req, res) => {
        try {
            const doc = await manager.rotateToken(normaliseId(req.params.id));
            res.json({ token: doc.token });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/numbers/:id/disconnect-mcp", async (req, res) => {
        try {
            const id = normaliseId(req.params.id);
            if (!manager.byIdOrNull(id)) throw new NotFoundError(`no number with id "${id}"`);
            res.json({ disconnected: await oauth.disconnectAll(id) });
        } catch (e) {
            fail(res, e);
        }
    });

    // --- OAuth approval -----------------------------------------------------
    //
    // The sign-in page (`/authorize.html`) is static; these are what it calls.
    // They sit behind the management key on purpose: approving an assistant
    // hands it a number, which is exactly the power that key represents.

    router.get("/oauth/requests/:id", async (req, res) => {
        try {
            res.json(await oauth.describeRequest(req.params.id));
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/oauth/requests/:id/approve", async (req, res) => {
        try {
            res.json({ redirect: await oauth.approve(req.params.id, String(req.body?.number || ""), req, req.body?.chats) });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/oauth/requests/:id/deny", async (req, res) => {
        try {
            res.json({ redirect: await oauth.deny(req.params.id, req) });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/numbers/:id/relink", async (req, res) => {
        try {
            await manager.relink(normaliseId(req.params.id));
            res.json({ ok: true });
        } catch (e) {
            fail(res, e);
        }
    });

    router.post("/numbers/:id/restart", async (req, res) => {
        try {
            await manager.restart(normaliseId(req.params.id));
            res.json({ ok: true });
        } catch (e) {
            fail(res, e);
        }
    });

    router.delete("/numbers/:id", async (req, res) => {
        try {
            await manager.remove(normaliseId(req.params.id));
            res.json({ ok: true });
        } catch (e) {
            fail(res, e);
        }
    });

    return router;
}
