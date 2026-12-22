import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    affordablePages,
    computeImageFingerprint,
    computePhashHex,
    selectAnimationPages,
} from "../src/features/imageFingerprint/decode";

const FIXTURES = join(__dirname, "fixtures", "fingerprint");
const ANIMATED = join(FIXTURES, "animated");

interface AnimatedVector {
    name: string;
    phash_hex: string;
    alternate_phash_hexes: string[];
}

const vectors: AnimatedVector[] = JSON.parse(readFileSync(join(ANIMATED, "manifest.json"), "utf8"));

describe("computeImageFingerprint — animated parity with Pillow", () => {
    for (const vector of vectors) {
        it(vector.name, async () => {
            const bytes = readFileSync(join(ANIMATED, vector.name));
            expect(await computeImageFingerprint(bytes)).toEqual({
                phashHex: vector.phash_hex,
                alternatePhashHexes: vector.alternate_phash_hexes,
                incomplete: false,
            });
            expect(await computePhashHex(bytes)).toBe(vector.phash_hex);
        });
    }

    it("gives a still image no alternates", async () => {
        const result = await computeImageFingerprint(readFileSync(join(FIXTURES, "circles.png")));
        expect(result.alternatePhashHexes).toEqual([]);
    });
});

describe("selectAnimationPages", () => {
    const base = { format: "webp", width: 100, height: 100, loop: 0 } as const;

    it("skips a brief decoy in favour of the held page", () => {
        expect(selectAnimationPages({ ...base, pages: 3, delay: [20, 60_000, 20] })).toEqual({
            visible: 1,
            others: [0, 2],
            held: [1],
            incomplete: false,
        });
    });

    it("still matches a picture outlasted by a longer blank page", () => {
        const delay = [20, 60_000, 120_000, 20];
        expect(selectAnimationPages({ ...base, pages: 4, delay })).toMatchObject({ visible: 2, others: [0, 1, 3] });
    });

    it("caps how many long-held pages are matched", () => {
        const delay = [20, 5_000, 6_000, 7_000, 8_000, 9_000, 20];
        expect(selectAnimationPages({ ...base, pages: 7, delay }).held).toEqual([5, 4, 3, 2]);
    });

    it("treats the last page of a finite animation as held", () => {
        const pages = { ...base, pages: 2, delay: [20, 20] };
        expect(selectAnimationPages({ ...pages, loop: 1 }).visible).toBe(1);
        expect(selectAnimationPages(pages).visible).toBe(0);
    });

    it("ignores multi-page TIFFs", () => {
        const pages = { ...base, format: "tiff", pages: 2, delay: [20, 60_000] } as const;
        expect(selectAnimationPages(pages)).toEqual({ visible: 0, others: [], held: [], incomplete: false });
    });

    it("searches deeper for a page that declares a long hold", () => {
        const padded = (count: number) => [...Array<number>(count).fill(20), 60_000];
        const near = { ...base, pages: 301, delay: padded(300) };
        expect(selectAnimationPages(near)).toMatchObject({ visible: 300, others: [0, 119], incomplete: false });
        const far = { ...base, pages: 1201, delay: padded(1200) };
        expect(selectAnimationPages(far)).toMatchObject({ visible: 0, incomplete: true });
    });

    it("bounds both page count and total pixels", () => {
        const delay = Array<number>(500).fill(50);
        expect(selectAnimationPages({ ...base, pages: 500, delay }).others).toEqual([119]);
        expect(selectAnimationPages({ ...base, width: 5000, height: 5000, pages: 500, delay }).others).toEqual([3]);
        expect(selectAnimationPages({ ...base, width: 10_000, height: 5000, pages: 500, delay }).others).toEqual([1]);
    });
});

describe("affordablePages", () => {
    it("keeps every page of a small animation", () => {
        const pages = affordablePages({ width: 960, height: 1280 }, 1, [0, 2, 3], [1, 2]);
        expect(pages).toEqual({ targets: [1, 0, 2, 3], skippedHeld: false });
    });

    it("never spends more than one deep search on extra pages", () => {
        const size = { width: 640, height: 640 };
        const deep = [975, 974, 973, 972];
        expect(affordablePages(size, 975, [0, 119, 972, 973, 974], deep)).toEqual({
            targets: [975, 0],
            skippedHeld: true,
        });
        expect(affordablePages(size, 500, [0, 119, 450], [500, 450])).toEqual({
            targets: [500, 0, 450],
            skippedHeld: false,
        });
    });
});
