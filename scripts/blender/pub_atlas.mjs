export function rasterizeAtlas(uvAt, indexAt, count, size, visit) {
    for (let i = 0; i < count; i += 3) {
        const a = indexAt(i),
            b = indexAt(i + 1),
            c = indexAt(i + 2);
        const ax = uvAt(a, 0) * size,
            ay = uvAt(a, 1) * size;
        const bx = uvAt(b, 0) * size,
            by = uvAt(b, 1) * size;
        const cx = uvAt(c, 0) * size,
            cy = uvAt(c, 1) * size;
        const abx = bx - ax,
            aby = by - ay,
            acx = cx - ax,
            acy = cy - ay;
        const area = abx * acy - aby * acx;
        if (!area) continue;
        const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5));
        const x1 = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
        const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5));
        const y1 = Math.min(size - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const dx = x + 0.5 - ax,
                    dy = y + 0.5 - ay;
                const u = (dx * acy - dy * acx) / area;
                const v = (dy * abx - dx * aby) / area;
                if (u > 0.00002 && v > 0.00002 && u + v < 0.99998) {
                    visit(y * size + x);
                }
            }
        }
    }
}
