export const HDR_STRIP_ROWS = 128;

// The exporter stores RGB above a grayscale exponent. Reassemble flat Radiance
// pixels for HDRLoader without letting image decoders treat E as transparency.
export function unpackPubHDR(width: number, height: number, readRows: (y: number, count: number) => Uint8Array | Uint8ClampedArray) {
    const header = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`);
    const bytes = new Uint8Array(header.length + width * height * 4);
    bytes.set(header);
    // Limit temporary canvas and readback buffers on phones.
    for (let y = 0; y < height; y += HDR_STRIP_ROWS) {
        const count = Math.min(HDR_STRIP_ROWS, height - y);
        const offset = header.length + y * width * 4;
        bytes.set(readRows(y, count), offset);
        const exponent = readRows(height + y, count);
        for (let i = 0; i < exponent.length; i += 4) bytes[offset + i + 3] = exponent[i];
    }
    return bytes.buffer;
}
