import assert from "node:assert/strict";
import test from "node:test";
import { makeFlow } from "../src/lib/pub/scene/TapFlow.ts";

test("beer arrives after the jet reaches the glass and settles after release", () => {
    const flow = makeFlow();
    const first = flow.step(0.12, 1, 0.35, true);
    assert.ok(first.amount > 0);
    assert.equal(first.height, 0);
    const open = flow.step(1, 1, 0.35, true);
    const closed = flow.step(0.7, 1, 0.35, false);
    assert.equal(open.amount, closed.amount);
    assert.ok(closed.height > open.height);
    assert.ok(closed.foam > 0);
    assert.equal(closed.jetStart, closed.jetEnd);
    flow.reset();
    assert.deepEqual(flow.step(0.12, 1, 0.35, true), first);
});

test("the same pour fills a half pint faster and stays consistent across frame rates", () => {
    const pour = (size, fps) => {
        const flow = makeFlow();
        let frame;
        for (let i = 0; i < fps; i++) frame = flow.step(1 / fps, size, 0.35, true);
        return frame;
    };
    const half = pour(0.5, 30);
    assert.ok(half.amount > pour(1, 30).amount);
    const fast = pour(0.5, 120);
    for (const key of ["height", "amount", "foam"]) assert.ok(Math.abs(half[key] - fast[key]) < 0.001);
});
