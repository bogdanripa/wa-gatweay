import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from "baileys";
import { logger } from "./log.js";

/**
 * Which WhatsApp Web build this gateway says it is.
 *
 * Baileys ships with one baked in, and WhatsApp stops accepting old builds
 * without notice. When it does, the handshake is refused with a 405 — for
 * every number at once, forever, because the baked-in build never changes
 * until someone bumps the library. That took all three numbers on this box
 * offline for 17 hours on 2026-12-01: 2,000 reconnects, each one refused,
 * each one looking from the outside like an ordinary dropped socket.
 *
 * So the build is asked for, not assumed:
 *
 *   1. what WhatsApp's own web client is serving right now
 *   2. failing that, what Baileys' main branch currently bakes in
 *   3. failing that, the build that last connected from this process
 *   4. failing that, nothing — Baileys uses its own, which is where we started
 *
 * It is cached, because every reconnect of every number would otherwise fetch
 * a page from WhatsApp; and the cache is dropped the moment a build is
 * refused, so a rotation inside the cache window costs one failed attempt,
 * not six hours of them.
 */

export type WaVersion = [number, number, number];
type Answer = { version?: unknown; isLatest?: boolean } | null | undefined;
export type VersionSource = { name: string; fetch: () => Promise<Answer> };

export const VERSION_TTL_MS = 6 * 3600_000;
export const VERSION_TIMEOUT_MS = 8_000;

/** The handshake status WhatsApp answers an outdated build with. */
export const CLIENT_VERSION_REFUSED = 405;

export function isWaVersion(v: unknown): v is WaVersion {
    return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0) && v[0] > 0;
}
export const sameVersion = (a?: WaVersion, b?: WaVersion) => !!a && !!b && a.join(".") === b.join(".");

export class WaVersionProvider {
    private cached?: { version: WaVersion; at: number; from: string };
    private lastGood?: WaVersion;
    private inFlight?: Promise<WaVersion | undefined>;

    constructor(
        private sources: VersionSource[],
        private now: () => number = Date.now,
        private timeoutMs: number = VERSION_TIMEOUT_MS
    ) {}

    /** The build to connect as, or undefined to leave it to Baileys. Never throws. */
    async current(): Promise<WaVersion | undefined> {
        if (this.cached && this.now() - this.cached.at < VERSION_TTL_MS) return this.cached.version;
        // Several numbers reconnect in the same second; they share one lookup.
        if (!this.inFlight) this.inFlight = this.lookUp().finally(() => (this.inFlight = undefined));
        return this.inFlight;
    }

    private async lookUp(): Promise<WaVersion | undefined> {
        for (const source of this.sources) {
            const answer = await this.ask(source);
            // Both Baileys helpers answer a failed fetch with the baked-in build
            // and `isLatest: false` instead of throwing. That is the very build
            // this exists to get away from, so only a real answer counts.
            if (answer?.isLatest && isWaVersion(answer.version)) {
                const changed = !sameVersion(this.cached?.version, answer.version);
                this.cached = { version: answer.version, at: this.now(), from: source.name };
                if (changed) logger.info({ version: answer.version.join("."), from: source.name }, "whatsapp web version");
                return answer.version;
            }
        }
        logger.warn(
            { fallback: this.lastGood ? this.lastGood.join(".") : "the one baked into Baileys" },
            "could not learn the current WhatsApp Web version"
        );
        return this.lastGood;
    }

    private async ask(source: VersionSource): Promise<Answer> {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                source.fetch(),
                new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.timeoutMs); }),
            ]);
        } catch {
            return null;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /** A socket opened with this build: it is known to work. */
    connected(version: WaVersion | undefined) {
        if (version) this.lastGood = version;
    }

    /** WhatsApp refused this build: whatever we believed, ask again next time. */
    refused(version: WaVersion | undefined) {
        if (!version || sameVersion(this.cached?.version, version)) this.cached = undefined;
        if (sameVersion(this.lastGood, version)) this.lastGood = undefined;
    }
}

/** One for the process: every number presents the same build. */
export const waVersions = new WaVersionProvider([
    { name: "whatsapp", fetch: () => fetchLatestWaWebVersion({}) },
    { name: "baileys", fetch: () => fetchLatestBaileysVersion({}) },
]);
