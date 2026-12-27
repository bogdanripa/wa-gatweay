import { createDecipheriv, createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { inflateSync } from "node:zlib";
import { proto } from "baileys";
import { isGroupJid } from "./jid.js";

/**
 * Group history shared with a number that has just been added.
 *
 * When someone adds a member and leaves "send recent messages" on (or sends
 * them afterwards from the group's info), their phone packs the last messages
 * into a file, uploads it encrypted, and sends the new member a
 * `messageHistoryBundle` pointing at it. Baileys has the protobuf for that
 * pointer and nothing that reads it, so it used to fall through `classify` as
 * an unsupported type and vanish at debug level.
 *
 * The file is WhatsApp's ordinary media encryption with its own key label
 * ("Group History", without the usual "WhatsApp … Keys" around it), then zlib,
 * then a `GroupHistory` protobuf whose field 1 is `repeated WebMessageInfo`.
 * WAProto has no `GroupHistory`, so its one interesting field is read off the
 * wire here. Same format as whatsmeow's download.go / waGroupHistory.proto.
 *
 * Pure, like `map.ts`: `session.ts` does the download and the id resolution.
 */

export const GROUP_HISTORY_KEY_INFO = "Group History";
/** The encrypted file. A hundred text messages are a few KB; this is a bound, not an expectation. */
export const MAX_BUNDLE_BYTES = 10_000_000;
/** What it may inflate to: zlib turns a small file into gigabytes if asked. */
export const MAX_INFLATED_BYTES = 30_000_000;
/** Newest messages passed on. WhatsApp's own app shares up to a hundred. */
export const MAX_HISTORY_MESSAGES = 1000;

type Bytes = Uint8Array | null | undefined;
export interface BundleKeys {
    mediaKey?: Bytes;
    fileSha256?: Bytes;
    fileEncSha256?: Bytes;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && timingSafeEqual(a, b);

/** Verify and decrypt the file, then inflate it. Throws on anything that doesn't add up. */
export function openBundle(file: Buffer, b: BundleKeys): Buffer {
    if (b.mediaKey?.length !== 32) throw new Error("the bundle has no media key");
    if (b.fileEncSha256?.length && !same(sha256(file), b.fileEncSha256)) throw new Error("the encrypted file's hash does not match");
    if (file.length < 26) throw new Error("the file is too short");
    const keys = Buffer.from(hkdfSync("sha256", b.mediaKey, Buffer.alloc(0), GROUP_HISTORY_KEY_INFO, 112));
    const iv = keys.subarray(0, 16), cipherKey = keys.subarray(16, 48), macKey = keys.subarray(48, 80);
    const body = file.subarray(0, -10), mac = file.subarray(-10);
    const expected = createHmac("sha256", macKey).update(iv).update(body).digest().subarray(0, 10);
    if (!same(expected, mac)) throw new Error("the file's MAC does not match");
    const d = createDecipheriv("aes-256-cbc", cipherKey, iv);
    const plain = Buffer.concat([d.update(body), d.final()]);
    if (b.fileSha256?.length && !same(sha256(plain), b.fileSha256)) throw new Error("the decrypted file's hash does not match");
    return inflateSync(plain, { maxOutputLength: MAX_INFLATED_BYTES });
}

/** The raw bytes of every length-delimited field `wanted` at the top level of a protobuf message. */
function fieldsOf(buf: Uint8Array, wanted: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    let at = 0;
    const varint = (): number => {
        let value = 0;
        for (let i = 0; i < 10; i++) {
            if (at >= buf.length) throw new Error("truncated protobuf");
            const byte = buf[at++];
            value += (byte & 0x7f) * 2 ** (7 * i);
            if (byte < 0x80) return value;
        }
        throw new Error("bad varint");
    };
    while (at < buf.length) {
        const tag = varint();
        const wire = tag % 8;
        if (wire === 0) varint();
        else if (wire === 1) at += 8;
        else if (wire === 5) at += 4;
        else if (wire === 2) {
            const len = varint();
            if (at + len > buf.length) throw new Error("truncated protobuf");
            if (Math.floor(tag / 8) === wanted) out.push(buf.subarray(at, at + len));
            at += len;
        } else throw new Error(`unexpected wire type ${wire}`);
    }
    return out;
}

/**
 * The messages in an opened bundle, oldest first, newest `max` kept. An entry
 * that cannot be read is skipped: one odd message must not cost the rest.
 * Comments, pins and the theme (fields 2 to 5) are left out.
 */
export function readHistory(data: Uint8Array, max = MAX_HISTORY_MESSAGES): proto.IWebMessageInfo[] {
    const out: proto.IWebMessageInfo[] = [];
    for (const raw of fieldsOf(data, 1)) {
        try {
            const m = proto.WebMessageInfo.decode(raw);
            if (m.key?.id && m.message) out.push(m);
        } catch {
            // skipped, see above
        }
    }
    const at = (m: proto.IWebMessageInfo) => Number(m.messageTimestamp) || 0;
    return out.sort((a, b) => at(a) - at(b)).slice(-max);
}

/**
 * Which group a bundle is about. In a group chat it is that chat, whatever the
 * file claims. A bundle that came in a private chat has only the messages' own
 * keys to say, and they have to agree; the caller must then check that the
 * sender is in that group, or a stranger could write any group's past.
 */
export function historyGroup(chatJid: string | null | undefined, messages: proto.IWebMessageInfo[]): string | undefined {
    if (isGroupJid(chatJid)) return chatJid!;
    const named = new Set(messages.map((m) => m.key?.remoteJid || ""));
    const [only] = named;
    return named.size === 1 && isGroupJid(only) ? only : undefined;
}

/**
 * Who wrote a shared message. The file is written from the sharer's side, so
 * `fromMe` there means the sharer, never this number.
 */
export function historySender(m: proto.IWebMessageInfo, sharer: string): string | undefined {
    return m.key?.participant || m.participant || (m.key?.fromMe ? sharer : undefined) || undefined;
}
