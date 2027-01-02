# CLAUDE.md — wa-gateway

Context for working on this repo. Read `README.md` first for what it is and how to deploy it; this file is about the constraints that aren't obvious from the code.

## What this is

A WhatsApp gateway on Baileys, hosting N numbers in one process, running on a Raspberry Pi 5 under Pironman. It exists so bots can drop a hosted WhatsApp API for self-hosted infrastructure **without changing their WhatsApp code**.

The compatibility contract is the whole point. Every consumer is a separate codebase you cannot see from here, so a changed payload shape or endpoint breaks something you have no way to test.

"Endpoint" means the path *below the base URL*. Everything is served under `/api` because Pironman routes only `/api/*` to a container and answers every other path from the static bundle — which is the management console. A client's base URL carries the prefix; `/<PHONE_NUMBER_ID>/messages` and the rest are untouched below it, and they must stay that way.

## The contract with consumers

Consumers are not in this repo, and there is no way to test against them from here. Two surfaces are load-bearing:

**Outbound (bot → gateway).** `POST /<PHONE_NUMBER_ID>/messages` in WhatsApp Cloud API shape, and nothing else. The older per-verb routes (`/messages/text` and friends) are gone: each was a second way to say what the Cloud shape already says. The path segment is cosmetic — the bearer token identifies the number — which is what makes migrating a base-URL change.

`GET /groups/:id` survives that removal because Meta has no equivalent, so dropping it would lose a capability rather than a duplicate.

**Inbound (gateway → bot).** WhatsApp Cloud API webhooks only: the `entry[].changes[].value` envelope, `metadata`, `contacts[].profile.name`, and `messages[]` with `group_id` set on group messages and the participant in `from`. `cloud.ts` owns every byte of this.

**Id formats.** Consumers reduce ids with `String(x).replace(/\D/g, "")`, guard group ids on something like `/^[\d-]{10,31}@g\.us$/`, and infer a country from the calling-code prefix. That last one is why an unresolved LID is dangerous rather than merely wrong — see below.

`test/gateway.test.mjs` asserts the Cloud shapes against **examples taken from Meta's published documentation**, not against this code. **Keep it that way** — asserting against our own output would prove only that we are self-consistent, which is not the promise being made.

## Things that will bite you

**LIDs.** WhatsApp is migrating identities from phone numbers to `…@lid`. An unresolved LID doesn't throw anywhere — it makes a consumer infer the wrong country for a group. This bit in production: senders arrived as `139556506575001`, which is a LID's digits, not a number.

Resolve in this order, and don't drop a step:

1. **`key.participantAlt` / `key.remoteJidAlt`** — Baileys v7 ships the phone-number form on the message key itself when the chat is LID-addressed. It's WhatsApp's own mapping, needs no lookup, and works on a cold start. `preferPhoneNumber` in `jid.ts` is this rule, and it's unit-tested.
2. `GroupParticipant.phoneNumber` for rosters.
3. `signalRepository.lidMapping.getPNForLID()`, which only works if the mapping store was populated — see the history-sync note below.
4. Failing all that, warn loudly and pass the LID through unchanged. `toChatId` deliberately does not reshape it, so the bug stays visible.

Resolutions from step 1 are written back with `storeLIDPNMappings`, so later events that arrive without an alt (poll votes, rosters) hit the cache.

LIDs leak through the message **body** too, not just id fields: WhatsApp writes only a JID's user part into the text, so a mention in a LID-addressed group reads `@81656102801535`. `resolveMentions` rewrites those, building its mapping from `contextInfo.mentionedJid` — never by pattern-matching the text, which would also rewrite a number somebody typed by hand. An unresolvable mention stays a LID, for the same reason `toChatId` doesn't reshape one.

**Carry both ids; never drop the LID.** Resolution is best-effort by construction — the mapping is learned from traffic, so it will sometimes miss, and WhatsApp only officially supports phone → LID, not the reverse. Treating a resolved phone number as the only identity builds a cliff into every consumer for the day numbers stop being available. So `mentions[]` carries `{lid, phone}` with either side nullable, `from_lid` sits beside `from`, and group participants carry `lid` beside `wa_id`. `phone: null` is a normal answer, not an error.

**History sync is an allow-list, not off.** `shouldSyncHistoryMessage: () => false` looks harmless — the bots never read history — but it disables all seven of Baileys' sync types, and two of them carry the LID↔phone mappings and the contact/chat names. Baileys says so on connect ("DANGER: … PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS"), and the symptom is item 3 above silently returning null forever. Allow `INITIAL_BOOTSTRAP`, `PUSH_NAME` and `NON_BLOCKING_DATA`; keep refusing `FULL`/`RECENT`/`ON_DEMAND`, which are the actual message backfill. Nothing from a sync can reach a bot anyway — `onMessages` only forwards `type === "notify"`.

Turning sync on means a burst of `contacts.update` on every connect, which is why `onContacts` dedupes against what it has already emitted. Without that, a bot gets told the same name dozens of times per reconnect.

**One instance, one session per number.** Two clients on the same credentials get `connectionReplaced` (440) and eventually a logout. The session stops rather than reconnecting; don't "fix" that by adding a retry. Ids are unique because they're the `sessions` primary key, and tokens carry a unique index, for the same reason.

The console can now bounce a socket on demand (`restart`, `relink`, `remove`), which makes it possible to *self-inflict* that conflict: a socket torn down asynchronously still emits its `close`, and that handler would schedule a reconnect on top of its replacement. `Session.generation` is what prevents it — every socket gets a number and its handlers no-op once they aren't current. Anything that creates or discards a socket must bump it.

**Sessions live in Mongo, not the environment.** `WA_SESSION_n_*` is gone. The set of numbers is mutable at runtime because the console edits it, so validation that used to crash the process at boot now has to come back as a 400 — that's what `sessionStore.ts` is for, and its rules are the old ones. Mongo is the source of truth; `SessionManager`'s maps are a cache, so every mutation writes first.

A session id can never change: it namespaces every other document (`"<id>:<key>"`). Reusing a deleted id is safe only because `remove()` purges the credentials — if you make deletion lazier, a recreated id silently adopts a dead account's device slot, which presents as "the QR never appears" with nothing in the logs.

**Auth state must never touch the filesystem.** `useMultiFileAuthState` is a trap here — Pironman replaces the container on redeploy. Everything goes through `src/authState.ts`, namespaced `"<sessionId>:<key>"`. Credential write failures are logged at `error` and must stay that way; a silent failure means the session dies days later with no explanation.

**`/api/health` is liveness, `/api/ready` is readiness — don't merge them back.** Health used to be the strict one, and with sessions in Mongo that deadlocks a deployment: no numbers configured → not ready → Pironman's deploy gate never goes green → nobody can reach the console to add the first number. Health is therefore 200 whenever the process is up.

It is also unauthenticated, because the healthcheck and deploy gate request it that way. It must never carry identifying detail — it previously returned every session's full state, **pairing code included**, to anyone on the internet. A pairing code is the QR in text form: whoever reads one during a pairing window links their own device to the number. That's why `Session.describe()` is deliberately thin and `describeForManagement()` is the one behind the key.

**An unconfigured gateway boots inert — don't "fix" that back into a crash.** Everything else in `config.ts` fails fast, and `WA_MANAGEMENT_KEY` used to as well. It can't: the platform will not accept environment variables for an app that has never produced a running container, so a gateway that refuses to boot without its key can never *be* given one. The first deploy of any fresh install is unconfigured by construction.

It is fail-*closed*, not lax: no key means the management router is replaced wholesale with a 503, so there is no compare to get wrong — in particular no empty-string key matching an empty bearer token. A key that is present but too short still throws.

**`WA_MONGO_DB` empty means "whatever the connection string names."** A managed database's user is authorised for exactly the database in its URL path. A hardcoded name doesn't fail at connect — it connects, then throws `Unauthorized` on the first `createIndex`, which reads like a broken schema. That cost a deploy; the error is now wrapped to say so.

**Connection alerts must stay quiet to stay useful.** `alerts.ts` deliberately does *not* fire on every disconnect: WhatsApp drops sockets constantly and Baileys reconnects within seconds, so a naive alert-on-close trains the operator to ignore it within an hour. The grace period, the immediate path for `logged-out`/`conflict`, and the "never connected is not an incident" rule are the whole point — don't simplify them away. A failed alert must never take down the thing it is watching, which is why every send is caught. Quiet is not *once*, though: a number still down an hour after its alert, and every six hours after that, says so again — a single message at four in the morning was all anyone heard of a 17-hour outage (2026-12-01). And "never connected" is about the number, not the process: `Session.paired` (its stored credentials have an identity) is what makes a linked number count from the first sweep after a restart, so a gateway restarted *into* an outage still alerts.

**The WhatsApp Web build is asked for, never assumed.** Baileys bakes one in, and WhatsApp retires old builds without notice: the handshake is then refused with a **405** for every number at once, on every retry, and from the outside it looks like an ordinary reconnect loop. That is the 2026-12-01 outage — three numbers, 17 hours, 2,000 refused reconnects. `waVersion.ts` asks WhatsApp's own web client what it is serving (then Baileys' main branch, then the build that last connected, then Baileys' own), caches it for six hours, and drops the cache the moment a build is refused. Don't pin a version "to be safe" — a pinned build is exactly what broke — and don't remove the fallbacks: `fetchLatestWaWebVersion` answers a failed fetch with the baked-in build marked `isLatest: false` rather than throwing, which is why only `isLatest` answers count. The smoke test's QR check is the proof this works: it fails on any build WhatsApp refuses.

**Everything is WhatsApp Cloud API shaped, both directions.** `cloud.ts` builds every outbound event and parses every send; the older payload builders, the per-number dialect setting and the per-verb send routes are all gone. One shape, one place to keep honest.

`cloud.ts` is pure for the same reason `map.ts` is, and its tests assert against shapes lifted from Meta's own documentation — not against this code. That is the only thing that can prove the migration promise.

`map.ts` is now just `classify`/`unwrap`: what kind of message is this, and what must be fetched before forwarding. It no longer knows any payload shape.

The Cloud route's path segment (`/<PHONE_NUMBER_ID>/messages`) is deliberately **not** used for routing: the token already identifies one number, which is what makes migrating a base-URL change. It is still checked against *other* numbers' identifiers, because a segment naming a different configured number is a real misconfiguration rather than a harmless one.

Meta's group support is narrower than it looks — its Groups API only addresses groups the business created, with the business as admin. We use its *format* and apply it to any group the linked number is in. Don't "fix" the docs to claim parity.

**The management key is the keys to every number.** It creates sessions, reads every bot's token, and can unlink an account — from the public internet. Compare it in constant time, keep the failed-attempt throttle, and don't let a session token reach `/api/mgmt/*` (a compromised bot must not be able to enumerate the others). `trust proxy` is set for the throttle's benefit: without it every request looks like it came from Pironman's proxy and one attacker locks out the operator.

**Leaving a group is checked, not trusted.** `POST /groups/:id/leave` sends the leave stanza itself instead of calling `sock.groupLeave`, because that helper discards the reply and Baileys' `query` answers a timeout with `undefined` instead of throwing — a leave that never happened would return `200`. A bot told "left" marks itself absent and stops answering a group it is still in. WhatsApp's refusals come back as a Boom with the stanza code in **`data`** (`output.statusCode` stays 500); 403/404/406 there are "not a member" → `404`. Both the leave and a `remove_self` event drop the group's cached roster, because `getGroupMetadata` serves a cached roster with no age limit once a refresh fails, and after leaving it always fails.

**Joining by invite link is checked the same way, and announced once.** `POST /groups/join` (`groupJoin.ts`) sends the invite stanzas itself: `sock.groupAcceptInvite` returns `undefined` both for a timeout and for a group whose admins approve joins (the reply is a `<membership_approval_request>`, not a `<group>`), and a bot has to tell the person who sent the link whether it is in, waiting, or not in. It looks the invite up first (a dead link is its own answer, and the lookup is the only source of the group's name when the join ends as a request), then reads the roster — only a member can, so a number already in the group is answered `already_member` and never announced as newly added. After a join that happened the gateway sends the `add`-self group event itself, because WhatsApp's own notification to the joining device is usual but not promised; `JoinAnnouncements` drops whichever of the two comes second, since consumers greet on "I was just added" and must not hear it twice. The invite code is the credential to the group: it is never logged, and it travels in a POST body (`/groups/invite-info`, the lookup alone, is a POST for that reason) rather than a path. WhatsApp answers a code it cannot read with `400 bad-request`, not 406 — seen live, and mapped to `invalid_link` with the other two. A `502` from here reaches a caller behind the edge as Cloudflare's own error document, not this JSON, so `failed` is also what a consumer must assume when `error.reason` is missing. Like every send path, only a paired number and a live link prove it end to end.

**Shared group history is decrypted by us, and is never a live message.** A member who adds the number (or later, from the group's info) can send it the group's recent messages: a `messageHistoryBundle`, about a second after the join, pointing at an encrypted file. Baileys has the protobuf and no reader, so it was silently skipped until 2026-12-27. `groupHistory.ts` opens it: media encryption with the key label `Group History` (no "WhatsApp … Keys"), zlib, then field 1 of a protobuf WAProto lacks. It goes out as Meta's `history` change, a field of its own, because as `messages` a bot would answer last week's questions. `fromMe` inside the file means the *sharer*. A bundle arriving in a private chat is believed only if its sender is in the group it names. Nothing is stored. Written from whatsmeow's source and tested on synthetic files; the log line `group history read` (or `could not read shared group history`) is what a real one proves.

**`messages.upsert` type.** Only `"notify"` is a live message. `"append"` is history backfill — forwarding it makes bots reply to week-old messages.

**Poll votes are decrypted by us, not by Baileys.** v7 has the poll-update path commented out and marked "TODO: Remove entirely", so `messages.update` never carries `pollUpdates` — a handler listening for it receives nothing, forever, silently. That is exactly what happened: 29 polls, zero votes. `handlePollVote` does the work Baileys used to: `decryptPollVote` with the `messageSecret` off the stored creation message, which is why `polls` persists it as base64 proto.

A tally has to be accumulated here too — WhatsApp sends one vote at a time, never a total. `PollDoc.votes` holds the current selection per voter, replaced on change and removed when cleared, so counts go down as well as up. Option hashes, not names: a vote names its choices as SHA-256 of the option text, compared as hex because `toString()` differs between `Buffer` and `Uint8Array` and would silently never match.

**Every message is traceable end to end at `info`, and must stay that way.** `message received` → `webhook delivered` (or `no webhook configured, event discarded`) is one pair of lines per inbound message, keyed on the same message id; `message sent` / `send failed` is the outbound half. Before these existed a successful message logged *nothing*, so "did the gateway see it?" and "did the bot get it?" could only be answered by reading Mongo. Don't demote them to `debug` to quiet the logs — a WhatsApp number produces these at human speed, and the volume was never the problem.

The same rule is why `poll vote decrypted` is `info`: that path emitted nothing at all for weeks (29 polls, zero votes), and a debug line would not have revealed that either. A 401 is logged for the same reason — a rotated token otherwise presents as a bot that has simply gone quiet.

**Logs carry metadata, never content.** Not the body, not a caption, not the token, not a webhook URL's query string (they routinely carry a shared secret — `redactUrl` drops it). These are read in a terminal by whoever is debugging, and message content is not theirs to read; it is the same rule that keeps the pairing code off `/health`. The single exception is a document's **filename**, because nothing else about the file is stored here and the name is what identifies it later.

**Documents are never downloaded on receipt, and that is load-bearing.** Images, video and audio are fetched, decrypted and served from `mediaDir` behind an unguessable link, because a consumer hands those links to a model that will not send our headers. Documents go the other way — the webhook carries `document.id` and no link, and the bytes are streamed straight from WhatsApp when a client asks. Meta's own flow is the same two steps, so this costs no compatibility.

The reason is proportion: most files posted in a group are never read by any bot, and this runs on a Raspberry Pi. Downloading them all means warehousing everybody's documents for the few that matter. Don't "fix" the asymmetry by making documents behave like images — and don't add a cache on the way through either.

What *is* kept is a pointer: `rememberKey` stores the message proto for an inbound document (url, mediaKey, fileEncSha256 — no bytes), which is the second reason `MessageKeyDoc.message` exists. That collection's week-long TTL is therefore also the window in which a document stays fetchable, and `session.documentOf` returns null for expired, unknown and other-session ids alike so a client can't probe the difference.

`GET /api/<MEDIA_ID>` is registered **last** on the API router because it claims the whole single-segment GET space, which is where Meta puts it; its auth is inline rather than in the router's middleware list so a mistyped path still 404s instead of 401ing. Both it and `/api/documents/<MEDIA_ID>` require the session token — a document is fetched by the bot itself, so unlike a media link it can be protected properly.

**MCP keeps no message history, and that is the design, not a gap.** `/api/mcp` (`mcp.ts`) turns a number into an assistant's tool surface — read and send as that account. It is deliberately *not* part of the consumer contract above: opt-in per number (`mcp: true`), authorised by OAuth, and neither credential opens the other's surface (a bot token on `/api/mcp` is refused by name, an MCP access token on the Cloud API or `/api/mgmt` is a plain 401). Turning it off revokes every grant *and* purges `chats`/`contacts` (`purgeMcpState`).

**MCP auth is OAuth 2.1 and the gateway is its own authorization server** (`oauth.ts`; the security rules — PKCE, redirect URIs — are pure in `oauthRules.ts`). The operator's only credential is the management key, so "signing in" is that key on the static `/authorize.html`, which calls `/api/mgmt/oauth/requests/:id/approve` — the code is issued behind the key, never by the public OAuth routes. Things that will bite:
- **Discovery has to survive the `/api`-only routing.** The 401 carries `WWW-Authenticate: Bearer resource_metadata="…/api/.well-known/oauth-protected-resource"`; drop that header and no client can find the sign-in. The issuer is `https://host/api`, and the one client-tried metadata path under `/api` is OIDC-style `/api/.well-known/openid-configuration` — hence the OIDC-shaped document with inert `jwks_uri`/id_token fields. A client rediscovering *without* a 401 starts at root `/.well-known/…`, which only works because of a **Pironman redirect rule** `/.well-known/*` → `/api/.well-known/:splat`; the router answers at those mirrored paths. That rule lives in the platform, not this repo — losing it presents as "the assistant forgot its registration" (the SDK binds a client to the issuer it discovered and discards it on mismatch).
- Never redirect on an unverified `client_id`/`redirect_uri` — those errors are shown, not sent back (open redirector). Codes, requests and refresh tokens are single-use (`findOneAndDelete` before validating, so a failed PKCE check still burns the code). Everything is stored as SHA-256 of the secret.
- Registration is open (every MCP client self-registers) and throttled per IP; it grants nothing until approved. Unused clients age out after 180 days.
- `authorize.html` frame-busts and never auto-approves, even with the key remembered.
- **A grant can be limited to a few chats**, typed on `authorize.html` at approval and stored as `chats` on the code and every access/refresh token after it (`chatScope.ts` is the pure rule). Every tool that names a chat or a message checks it — including `reply_to`, and before `send_media` reads an upload — lists and searches are filtered, and `check_number` is off. It fails closed: an unknown message id or an unresolved LID is outside the scope, which is why an entry can't be a LID. A grant with no `chats` is the whole account, as before; don't make an empty list mean anything else.

WhatsApp's servers hold no history and offer no search, so there is nothing to "call" for a search. `read_chat`/`search_chat` ask the **phone** for history with `fetchMessageHistory` (an ON_DEMAND peer request: ≤50 messages older than a given key), answer from that, and keep the result only in the bounded in-memory `Session.fetched` map so a model can react to or quote what it just read. Don't add a messages collection to make search faster — "metadata, never content" was chosen over that explicitly. What Mongo holds for MCP is the chat list (`ChatDoc`: name, last activity, unread, and `anchor`, the newest key per chat, which is the only thing a history request can start from) and names (`ContactDoc`).

Things that follow from that:
- ON_DEMAND is let through `shouldSyncHistoryMessage` **only while `pendingHistory` is set**. Requests are serialised (one in flight) so an answer can't be matched to the wrong chat; it arrives on `messaging-history.set`, never `messages.upsert`, and goes straight back to the caller without touching Mongo.
- The phone answers with messages *older than* the anchor, so the newest message comes from `message_keys` instead. A chat with no activity since MCP was turned on has no anchor and cannot be read — say so, don't guess a key.
- `trackMessage` runs **before** the `notify` filter: our own sends and offline arrivals come as `"append"`, and the chat list has to move for them. It never reaches a webhook — only `handleMessage` does, still `notify`-only.
- Positive `unreadCount` on `chats.update` is Baileys' increment for messages `trackMessage` already counted; only 0 (read on the phone) and negative (marked unread) are taken.
- A model sends as a real person. Tool descriptions and server `instructions` say to confirm before sending, editing or deleting; keep that.

**MCP uploads keep files off the model and off the disk.** A tool argument is model *output*, so base64 in `send_media.data` only works for tiny files. `prepare_upload` returns a pre-signed, single-use PUT link (`uploads.ts`, `PUT /api/uploads/<id>`), and `send_media` takes the `upload_id`. Things that will bite:
- Media handed to Baileys is **bytes only** — `resolveMediaInput` in `session.ts`. Baileys reads a non-http(s) `url` as a *local file path* and fetches an http(s) one without checking where it resolves, so a caller's link is downloaded here through `ssrf.ts` (https only, every redirect hop's address checked and pinned against loopback/private/metadata ranges) and never reaches Baileys as a `{ url }`. Link previews are built the same way in `linkPreview.ts` and passed as `linkPreview` (null means none — Baileys only builds its own when the field is undefined).
- `/api/media/<id>` serves a type sniffed from the file's bytes, never the sender's claimed `mimetype`, and only allow-listed types inline (`nosniff` + sandbox CSP) — the console's origin holds the management key in localStorage, so a sender-chosen `text/html` there would be stored XSS.
- The container runs as `node`; port 80 works through a `cap_net_bind_service` file capability on the node binary. The platform must keep Docker's default capabilities (no `--cap-drop ALL`, no `no-new-privileges`) or the container never goes healthy and the deploy rolls back. `container-check.yml` proves it.
- Nothing may accumulate on the Pi. Files are deleted when sent (`done`), or by the 60 s sweep once expired whether used or not. The sweep also deletes anything in the folder older than any upload can live, and boot clears the folder. Caps: 48 MB per file (cut off while streaming; set by a measured edge limit between 52 and 56 MB, not by WhatsApp), 256 MB held in total (counted as it streams), 20 open links per number. A failed send keeps the file for a retry; expiry still collects it.
- The upload route has no bearer token by design: the URL is the credential, and the curl that uses it is the user's shell, not the MCP session. JSON bodies are refused with a 415, because `express.json()` would already have consumed them.
- `get_media` shrinks images with `sharp` (`imageFit.ts`) to Claude's limits (≤3.5 MB, ≤1568 px) before returning them.

Inbound image/GIF/voice downloads now happen only when the number has a webhook URL — without one the event is discarded anyway, and a personal account in many groups would otherwise fill the Pi's disk.

**`getImageDescription` and `transcribeVoice` fetch URLs server-side** (from GCP and from OpenAI). Media links must be absolute, public HTTPS, and live long enough — they can't be `localhost` or bearer-protected.

## Layout

| File | Role |
|---|---|
| `config.ts` | env parsing (fails fast, deliberately) + `API_PREFIX` |
| `store.ts` | Mongo collections, TTL indexes, `scopedId` |
| `sessionStore.ts` | **pure-ish** — session config CRUD + the validation rules |
| `authState.ts` | Mongo-backed Baileys `AuthenticationState`, per session |
| `jid.ts` | **pure** — JID ↔ emitted id conversion |
| `map.ts` | **pure** — Baileys message → classification |
| `session.ts` | one number: socket lifecycle, reconnect, inbound/outbound |
| `sessions.ts` | SessionManager — token→session routing, runtime add/remove |
| `media.ts` | download, decrypt, serve, sweep |
| `webhook.ts` | serialised at-least-once delivery, one queue per session |
| `routes.ts` | Cloud API send, groups, health/media, management API |
| `mcp.ts` | `/api/mcp` — MCP tools over one number, stateless, OAuth-protected |
| `oauth.ts` | OAuth 2.1 server for MCP: discovery, registration, authorize, token, revoke |
| `oauthRules.ts` | **pure** — PKCE, redirect-URI and response-URL rules |
| `chatScope.ts` | **pure** — the chat limit an MCP grant can carry |
| `uploads.ts` | one-time upload links for MCP sends: streaming receive, caps, sweep |
| `sniff.ts` | **pure** — file type from magic bytes, and which WhatsApp kind to send it as |
| `groupLeave.ts` | **pure** — the leave stanza, reading its reply, and the HTTP status for each outcome |
| `groupHistory.ts` | **pure** — opening and reading the recent messages shared with a newly added number |
| `groupJoin.ts` | **pure** — invite codes, the invite stanzas, reading their replies, the HTTP status and reason for each outcome, and announcing a join once |
| `imageFit.ts` | shrink an image to what the model accepts |
| `chatlog.ts` | **pure** — reading a message for a model, search folding, history cursors |
| `alerts.ts` | Telegram connection alerts, deliberately debounced |
| `frontend/` | the console — plain HTML/CSS/JS, no build step |
| `dev/serve.mjs` | local stand-in for Pironman's static + `/api` proxy split |

`.github/workflows/deploy.yml` is generated by `apps_deploy_workflow` and should stay verbatim, with **one** deliberate deviation: its health-wait retries `500` as well. The app runs one container at a time (two would fight over the WhatsApp device slot), so a deploy has a real gap where the edge answers 500 — and without that, every successful deploy reports failure. Regenerating the file silently removes it.

`jid.ts`, `map.ts`, `chatlog.ts`, `oauthRules.ts`, `sniff.ts`, `groupLeave.ts` and `groupJoin.ts` are pure on purpose — all I/O is injected by `session.ts` so both stay unit-testable without a socket. Keep them that way.

## Testing

```bash
npm run build && npm test          # 187 unit tests: mappers, Cloud shapes, chatlog, OAuth, sniffing, upload and media cleanup, WA version, alerts
npm run test:smoke                 # 126 boot checks, real mongod, two numbers, MCP OAuth flow and uploads
                                   # SMOKE_PORT=9791 … if 8791-8793 are taken
                                   # HOST=127.0.0.1 … on a machine with no IPv6 (the server binds :: by default)
                                   # HOST=127.0.0.1 … on a machine with no IPv6 (the server binds :: by default)
npm run dev:console                # the console on http://127.0.0.1:8080
```

`npm test` globs `test/*.test.mjs`, not `test/*.mjs` — the smoke test is a standalone script, and `node --test` would happily run it as a test file, spawning a mongod and a real WhatsApp connection every time anyone ran the unit tests.

It takes ports 8791-8793 and now refuses to start if any is occupied, rather than testing whatever else answers there — an unrelated app on 8791 once replied to `/api/health` with its own JSON and the suite reported the gateway's health as broken. The check probes by *connecting*: binding is the obvious test and it silently passes, because SO_REUSEADDR lets a second socket bind `127.0.0.1` when the squatter holds IPv6 `*`.

The smoke test spawns the real server and needs outbound network to WhatsApp — its QR checks verify a live WebSocket handshake. It starts with **zero** numbers, adds them over the management API, and restarts the process to prove they outlive the container. It also boots several deliberately-broken configs and asserts they exit non-zero.

`dev:console` reproduces Pironman's routing locally (static bundle at `/`, `/api/*` proxied to the container). Test console changes there — the split is the part that bites.

There is no test that sends a real WhatsApp message; that needs a paired account. Anything touching send paths deserves a manual check against a real number before deploying. The same goes for MCP's history reads: the smoke test proves auth and tool wiring, but only a paired phone can prove `fetchMessageHistory` answers.

## Conventions

- TypeScript, ESM, `NodeNext` resolution — **imports need the `.js` extension**.
- Comments explain *why*, especially where a choice looks odd (it usually encodes a consumer constraint or a WhatsApp protocol quirk). Don't strip them.
- Baileys is pinned to a release-candidate. Bump deliberately and re-read `lib/**/*.d.ts` rather than trusting memory — the v7 API moved a lot.
