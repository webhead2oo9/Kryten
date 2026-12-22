/**
 * The one step we delegate to a library: decode compressed image bytes into raw
 * RGBA pixels. Everything downstream (normalize/luma/resize/DCT) is our own
 * PIL-exact code in `phash.ts`.
 *
 * `sharp` (libvips) is used only as a decoder. We force `failOn: "none"` so
 * truncated/partial images still decode (PIL's `ImageFile.LOAD_TRUNCATED`
 * behaviour) and guard the decompression-bomb / size limits. Animated GIF/WebP
 * hash the frame people see, not page 0: see `selectAnimationPages`.
 */
import sharp, { type Metadata } from "sharp";
import { phashHexFromRgba } from "./phash";

export const MAX_FINGERPRINT_IMAGE_PIXELS = 50_000_000;

// Formats we accept, keyed off what libvips ACTUALLY decoded (meta.format), not
// the caller-supplied content-type/filename. These are also the only formats
// Hamming-comparable with the shared corpus.
const RASTER_FORMATS = new Set(["png", "jpeg", "gif", "webp", "tiff", "bmp"]);

/**
 * Leading-byte allowlist for the raster containers above, checked BEFORE handing
 * the buffer to libvips. The imageSources allowlist screens declared types, but
 * libvips picks its loader by sniffing bytes — and it invokes librsvg even during
 * `metadata()` to read an SVG's dimensions. Gating on magic bytes here means a
 * non-raster payload (SVG/XML/PDF/…) named `x.png` is rejected before libvips
 * ever parses it, so librsvg's XML surface is never reached. All of PNG/JPEG/GIF/
 * WebP/BMP/TIFF have fixed signatures, so there are no false negatives on real
 * raster images.
 */
function looksLikeRasterContainer(b: Buffer): boolean {
    if (b.length < 12) return false;
    // PNG: 89 50 4E 47
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
    // JPEG: FF D8 FF
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
    // GIF: "GIF8"
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true;
    // BMP: "BM"
    if (b[0] === 0x42 && b[1] === 0x4d) return true;
    // TIFF: "II*\0" (LE) or "MM\0*" (BE)
    if (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) return true;
    if (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a) return true;
    // WebP: "RIFF"????"WEBP"
    if (
        b[0] === 0x52 &&
        b[1] === 0x49 &&
        b[2] === 0x46 &&
        b[3] === 0x46 &&
        b[8] === 0x57 &&
        b[9] === 0x45 &&
        b[10] === 0x42 &&
        b[11] === 0x50
    ) {
        return true;
    }
    return false;
}

export interface DecodedImage {
    pixels: Uint8Array; // tightly packed RGBA
    width: number;
    height: number;
    hasAlpha: boolean;
}

// A fingerprint materializes the full RGBA plane (width*height*4 ≈ 200 MB at
// the 50 MP ceiling), then hashing retains it while creating a luma plane. A tiny
// highly-compressible upload can therefore amplify to a huge transient allocation
// that the byte/pixel guards can't see. Bound the whole decode-and-hash lifetime
// so a burst of images can't stack these allocations and OOM the process.
// Direct-handoff semaphore: a released slot is passed straight to the next waiter
// (count unchanged) rather than decremented, so the ceiling is never exceeded.
const MAX_CONCURRENT_DECODES = 2;
let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];

function acquireDecodeSlot(): Promise<void> {
    if (activeDecodes < MAX_CONCURRENT_DECODES) {
        activeDecodes++;
        return Promise.resolve();
    }
    // Slot is inherited on wake — activeDecodes already accounts for this decode.
    return new Promise<void>(resolve => decodeWaiters.push(resolve));
}

function releaseDecodeSlot(): void {
    const next = decodeWaiters.shift();
    if (next) next();
    else activeDecodes--;
}

function checkedRasterBuffer(bytes: Buffer | Uint8Array): Buffer {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    // Reject non-raster containers on magic bytes before libvips sees them (and
    // before taking a decode slot), so an SVG/PDF/XML payload can't reach librsvg
    // even via metadata()'s dimension read.
    if (!looksLikeRasterContainer(buf)) {
        throw new Error("unsupported image format: not a recognized raster container");
    }
    return buf;
}

// Reaching page N decodes every earlier page, so reach is bounded. A page that
// declares a long hold earns a deeper search, so padding cannot hide it cheaply.
const MAX_PAGES = 120;
const MAX_PIXELS = 100_000_000;
const MAX_HELD_PAGES = 1_000;
const MAX_HELD_PIXELS = 400_000_000;
const LONG_HOLD_MS = 5_000;
// A blank page can outlast the picture, so match every long hold up to this many.
const MAX_HELD_CHOICES = 4;
// A finite animation rests on its last page, whatever delay the file declares.
const FINAL_PAGE_HOLD_MS = 10_000;

/** Pages of an animation worth hashing; page 0 alone for a still. */
export interface AnimationPages {
    /** Longest-shown page: the picture people see. */
    visible: number;
    /** First, last reachable, and other long-held pages, in file order. */
    others: number[];
    /** Long-held pages from longest to shortest, as fallbacks for `visible`. */
    held: number[];
    /** A long-held page was out of reach, so `visible` may only be padding. */
    incomplete: boolean;
}

/**
 * Pick the pages worth hashing. Scam uploads can open on a dark decoy shown for
 * a few milliseconds and then hold the real picture. Ties for longest resolve to
 * the earliest page, and the limits match the shared recipe's frame rule.
 */
export function selectAnimationPages(
    meta: Pick<Metadata, "format" | "width" | "height" | "pages" | "delay" | "loop">,
): AnimationPages {
    const pages = meta.pages ?? 1;
    // Multi-page TIFFs are documents, not animations.
    if ((meta.format !== "gif" && meta.format !== "webp") || pages <= 1)
        return { visible: 0, others: [], held: [], incomplete: false };
    const framePixels = Math.max(1, (meta.width ?? 1) * (meta.height ?? 1));
    const reach = Math.min(pages, MAX_PAGES, Math.max(2, Math.floor(MAX_PIXELS / framePixels)));
    const heldReach = Math.max(reach, Math.min(pages, MAX_HELD_PAGES, Math.floor(MAX_HELD_PIXELS / framePixels)));
    const declared = (page: number): number => Math.max(0, meta.delay?.[page] ?? 0);
    // loop 0 means forever; anything else stops on the final page.
    const shown = (page: number): number =>
        page === pages - 1 && meta.loop !== 0 ? Math.max(declared(page), FINAL_PAGE_HOLD_MS) : declared(page);

    const byTimeShown = (a: number, b: number): number => shown(b) - shown(a) || a - b;
    const all = Array.from({ length: pages }, (_, page) => page);
    const reachable = all.filter(page => page < reach || (page < heldReach && declared(page) >= LONG_HOLD_MS));
    const visible = reachable.reduce((best, page) => (shown(page) > shown(best) ? page : best), 0);
    const held = reachable
        .filter(page => declared(page) >= LONG_HOLD_MS)
        .sort(byTimeShown)
        .slice(0, MAX_HELD_CHOICES);
    const others = [...new Set([0, reach - 1, ...held])].filter(page => page !== visible).sort((a, b) => a - b);
    const incomplete = all
        .slice(heldReach)
        .some(page => declared(page) >= LONG_HOLD_MS && declared(page) > shown(visible));
    return { visible, others, held, incomplete };
}

/**
 * Each page is decoded separately and walks every earlier page, so several deep
 * pages would multiply the cost. The visible and first pages always run; the
 * rest, longest-held first, share what is left of one deep search.
 */
export function affordablePages(
    meta: Pick<Metadata, "width" | "height">,
    visible: number,
    others: number[],
    held: number[],
): { targets: number[]; skippedHeld: boolean } {
    const framePixels = Math.max(1, (meta.width ?? 1) * (meta.height ?? 1));
    const targets = new Set([visible, 0]);
    let spent = (visible + 1) * framePixels;
    for (const page of [...held, ...others]) {
        const cost = (page + 1) * framePixels;
        if (targets.has(page) || spent + cost > MAX_HELD_PIXELS) continue;
        targets.add(page);
        spent += cost;
    }
    return { targets: [...targets], skippedHeld: held.some(page => !targets.has(page)) };
}

async function readRasterMetadata(buf: Buffer): Promise<Metadata> {
    const base = sharp(buf, { failOn: "none", limitInputPixels: MAX_FINGERPRINT_IMAGE_PIXELS });
    const meta = await base.metadata();
    // Defense in depth: also reject on what libvips actually decoded.
    if (!meta.format || !RASTER_FORMATS.has(meta.format)) {
        throw new Error(`unsupported image format: ${meta.format ?? "unknown"}`);
    }
    return meta;
}

async function decodePage(buf: Buffer, meta: Metadata, page: number): Promise<DecodedImage> {
    const { data, info } = await sharp(buf, {
        page,
        failOn: "none",
        limitInputPixels: MAX_FINGERPRINT_IMAGE_PIXELS,
    })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    return {
        pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        width: info.width,
        height: info.height,
        hasAlpha: Boolean(meta.hasAlpha),
    };
}

export async function decodeImage(bytes: Buffer | Uint8Array): Promise<DecodedImage> {
    const buf = checkedRasterBuffer(bytes);
    await acquireDecodeSlot();
    try {
        const meta = await readRasterMetadata(buf);
        return await decodePage(buf, meta, selectAnimationPages(meta).visible);
    } finally {
        releaseDecodeSlot();
    }
}

export interface ImageFingerprint {
    /** Hash of the picture people see: the only one to store, review, or correlate. */
    phashHex: string;
    /**
     * First, last, and other long-held frames, for known-bad matching only. Decoy
     * frames are often near blank, so storing one would flag unrelated dark images.
     */
    alternatePhashHexes: string[];
    /** The hash may describe animation padding: match it, but never store it. */
    incomplete: boolean;
}

/** Decode + hash: compressed image bytes → 16-char pHash hex per relevant frame. */
export async function computeImageFingerprint(bytes: Buffer | Uint8Array): Promise<ImageFingerprint> {
    const buf = checkedRasterBuffer(bytes);
    await acquireDecodeSlot();
    try {
        const meta = await readRasterMetadata(buf);
        const hashPage = async (page: number): Promise<string> => {
            const { pixels, width, height, hasAlpha } = await decodePage(buf, meta, page);
            return phashHexFromRgba(pixels, width, height, hasAlpha);
        };
        const { visible, others, held, incomplete } = selectAnimationPages(meta);
        const { targets, skippedHeld } = affordablePages(meta, visible, others, held);
        const hashes = new Map<number, string>();
        let failure: unknown;
        for (const page of targets) {
            try {
                hashes.set(page, await hashPage(page));
            } catch (error) {
                // A damaged page must not hide the ones that did decode.
                failure ??= error;
            }
        }
        const chosen = [visible, ...held, 0].find(page => hashes.has(page));
        if (chosen === undefined) throw failure;
        const phashHex = hashes.get(chosen)!;
        const alternates = new Set(others.filter(page => hashes.has(page)).map(page => hashes.get(page)!));
        alternates.delete(phashHex);
        return {
            phashHex,
            alternatePhashHexes: [...alternates],
            // A held page skipped for cost may be the real picture.
            incomplete: incomplete || skippedHeld || chosen !== visible,
        };
    } finally {
        releaseDecodeSlot();
    }
}

/** The single hash to store for an image: its visible frame. */
export async function computePhashHex(bytes: Buffer | Uint8Array): Promise<string> {
    const { phashHex, incomplete } = await computeImageFingerprint(bytes);
    if (incomplete) throw new Error("animation has a long-held frame that cannot be read");
    return phashHex;
}
