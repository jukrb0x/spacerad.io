import assert from "node:assert/strict";
import test from "node:test";
import { FloatType } from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { unpackPubHDR } from "../src/lib/pub/scene/PubHDR.ts";

test("pub HDR preserves linear RGB and exponent across strip boundaries and the final partial strip", () => {
    const width = 8;
    const height = 259;
    const stride = width * 4;
    const pixels = new Uint8ClampedArray(2 * height * stride);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            pixels.set([255, y % 256, x, 255], y * stride + x * 4);
            const e = 126 + (y % 6);
            pixels.set([e, e, e, 255], (y + height) * stride + x * 4);
        }
    }
    const buffer = unpackPubHDR(width, height, (y, count) => pixels.subarray(y * stride, (y + count) * stride));
    const hdr = new HDRLoader().setDataType(FloatType).parse(buffer);
    assert.deepEqual([hdr.width, hdr.height], [width, height]);
    for (let y = 0; y < height; y++) {
        const value = 2 ** ((y % 6) - 2);
        const i = y * stride + 7 * 4;
        assert.deepEqual([...hdr.data.slice(i, i + 4)], [value, Math.fround(((y % 256) * value) / 255), Math.fround((7 * value) / 255), 1]);
    }
});
