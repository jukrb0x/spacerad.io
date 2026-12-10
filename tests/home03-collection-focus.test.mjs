import assert from "node:assert/strict";
import test from "node:test";
import { webkit } from "playwright";
import { baseURL, launchOptions } from "./helpers/browser.mjs";

test("Jabriel's Pub supports touch and keyboard station navigation with reduced motion", async () => {
    const browser = await webkit.launch(launchOptions);
    try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
        await page.goto(new URL("/beer-collection", baseURL).href);
        await page.locator('html[data-pub-immersive="true"]').waitFor();
        const fridge = page.locator('[data-pub-station="fridge"]');
        await fridge.tap();
        const drink = page.locator("[data-pub-drink]").first();
        await drink.tap();
        const detail = page.locator(".beer-pub__detail");
        const close = page.locator(".beer-pub__close");
        await close.waitFor();
        assert.equal(await close.evaluate((button) => button === document.activeElement), false);
        const sheet = await detail.boundingBox();
        assert.equal(sheet.x, 0);
        assert.equal(sheet.width, 390);
        assert.equal(Math.round(sheet.y + sheet.height), 844);

        await page.keyboard.press("Escape");
        await detail.waitFor({ state: "hidden" });
        assert.equal(await drink.evaluate((button) => button === document.activeElement), true);
        await page.keyboard.press("Escape");
        await fridge.waitFor();
        assert.equal(await fridge.evaluate((button) => button === document.activeElement), true);
        await page.keyboard.press("Enter");
        await drink.waitFor();
        assert.equal(await drink.evaluate((button) => button === document.activeElement), true);
        assert.equal(await drink.evaluate((button) => getComputedStyle(button).outlineStyle), "solid");
        await page.keyboard.press("Enter");
        await close.waitFor();
        assert.equal(await close.evaluate((button) => button === document.activeElement), true);
    } finally {
        await browser.close();
    }
});
