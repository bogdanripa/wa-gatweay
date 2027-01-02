import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Mongo's TTL index deletes a picture's record at the same age as the sweep
 * deletes its file, and usually gets there first. The sweep used to find files
 * through their records, so most stayed on disk until the container was
 * replaced.
 */

// media.ts reads config at import; give it the one required variable.
process.env.WA_MONGO_URL ||= "mongodb://unused";
const { MediaStore } = await import("../dist/media.js");

const HOUR = 3600_000;

/** A media folder of `{ name: age in hours }`, and a store whose records are `records`. */
async function setup(files, records = [], deleteMany) {
    const dir = await mkdtemp(join(tmpdir(), "wa-media-"));
    await mkdir(join(dir, "uploads"));
    for (const [name, hours] of Object.entries(files)) {
        const path = join(dir, name);
        await writeFile(path, "x");
        const at = new Date(Date.now() - hours * HOUR);
        await utimes(path, at, at);
    }
    const left = new Set(records);
    const media = {
        deleteMany: deleteMany ?? (async (q) => q._id.$in.forEach((id) => left.delete(id))),
    };
    return { dir, left, store: new MediaStore({ media }) };
}

test("an old file goes with or without a record, a recent one stays", async () => {
    const { dir, left, store } = await setup(
        { "no-record.jpg": 49, "with-record.jpg": 49, "recent.jpg": 47 },
        ["with-record.jpg", "recent.jpg"]
    );
    await store.sweep(dir, 48 * HOUR);
    assert.deepEqual((await readdir(dir)).sort(), ["recent.jpg", "uploads"]);
    assert.deepEqual([...left], ["recent.jpg"]);
});

test("the uploads folder is left alone, however old", async () => {
    const { dir, store } = await setup({ "uploads/old.bin": 100 });
    const old = new Date(Date.now() - 100 * HOUR);
    await utimes(join(dir, "uploads"), old, old);
    await store.sweep(dir, 48 * HOUR);
    assert.deepEqual(await readdir(join(dir, "uploads")), ["old.bin"]);
});

test("files go even when Mongo is unreachable, and the sweep does not throw", async () => {
    const { dir, store } = await setup({ "old.jpg": 49 }, [], async () => {
        throw new Error("no mongo");
    });
    await store.sweep(dir, 48 * HOUR);
    assert.deepEqual(await readdir(dir), ["uploads"]);
});
