import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { baseURL, launchOptions } from "./helpers/browser.mjs";

test("Jabriel's Pub uses the whole viewport beneath the floating header", async () => {
    const browser = await chromium.launch(launchOptions);
    try {
        const page = await browser.newPage({ viewport: { width: 1164, height: 900 }, locale: "en-GB", reducedMotion: "reduce" });
        await page.goto(new URL("/beer-collection", baseURL).href);
        const stage = page.locator('html[data-pub-immersive="true"] .beer-pub__stage[data-ready="true"]');
        await stage.waitFor();
        assert.equal(await page.locator("main h1").textContent(), "Jabriel's Pub");
        assert.equal(await page.locator(".collection-grid, .beer-pub__modes, .site-footer").count(), 0);

        for (const { width, height } of [
            { width: 1920, height: 810 },
            { width: 1280, height: 720 },
            { width: 320, height: 844 },
        ]) {
            await page.setViewportSize({ width, height });
            assert.deepEqual(await stage.locator("canvas").boundingBox(), { x: 0, y: 0, width, height });
            assert.equal(await page.locator(".beer-pub__station:visible").count(), 3);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
            assert.equal(await page.locator("[data-header]").evaluate((header) => getComputedStyle(header).position), "fixed");
        }
        await page.setViewportSize({ width: 1164, height: 900 });
        await page.locator("[data-header] [data-language-toggle]").click();
        assert.match(await page.locator('[data-pub-station="fridge"]').textContent(), /啤酒冰柜/);
        await page.locator("[data-header] [data-theme-toggle]").click();
        assert.equal(await stage.count(), 1);
    } finally {
        await browser.close();
    }
});

test("WebGL context failure leaves the Jabriel's Pub title and static status", async () => {
    const browser = await chromium.launch(launchOptions);
    try {
        const page = await browser.newPage();
        await page.addInitScript(() => {
            const getContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (type, ...args) {
                return type === "webgl2" ? null : getContext.call(this, type, ...args);
            };
        });
        await page.goto(new URL("/beer-collection", baseURL).href);
        await page.getByText("The 3D pub couldn’t open. Reload to try again.").waitFor();
        assert.equal(await page.locator("html").getAttribute("data-pub-immersive"), null);
        assert.equal(await page.locator("main h1").textContent(), "Jabriel's Pub");
        assert.equal(await page.locator(".collection-grid, .beer-pub__modes").count(), 0);
    } finally {
        await browser.close();
    }
});
