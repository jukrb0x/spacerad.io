import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { baseURL, launchOptions } from "./helpers/browser.mjs";

const pubURL = new URL("/pub", baseURL).href;
const postsURL = new URL("/posts", baseURL).href;
const fontAsset = /barlow-condensed-.*\.woff2(?:\?|$)/;
const latinWeights = /barlow-condensed-latin-(600|700|800)-normal/;
const stage = '.beer-pub__stage[data-ready="true"]';
const stageTimeout = 50_000;
const prompt = ".beer-pub__prompt strong";
const title = '[data-pub-drink][aria-current="true"] > b';
const tapStation = '[data-pub-station="tap"]';

async function renderedFonts(page) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    return async (selector) => {
        await page.locator(selector).waitFor({ state: "visible" });
        const { root } = await cdp.send("DOM.getDocument");
        const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
        const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
        assert.ok(
            fonts.some(({ glyphCount }) => glyphCount > 0),
            `No rendered glyphs for ${selector}`,
        );
        return fonts.map(({ postScriptName }) => postScriptName);
    };
}

async function nextFrame(page) {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function checkFirstLayout(page, selector, show) {
    const sample = await page.evaluateHandle((selector) => {
        // Measure the text itself before the first paint, even inside a fixed-width card.
        const range = document.createRange();
        let first;
        const observer = new MutationObserver(() => {
            const element = document.querySelector(selector);
            if (!element) return;
            observer.disconnect();
            range.selectNodeContents(element);
            first = range.getBoundingClientRect().width;
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return () => [first, range.getBoundingClientRect().width];
    }, selector);
    await show();
    await page.locator(selector).waitFor();
    await nextFrame(page);
    const [first, current] = await sample.evaluate((read) => read());
    await sample.dispose();
    assert.ok(first > 0);
    assert.equal(first, current, `Text changed width on first display of ${selector}`);
}

async function enterTapLine(page) {
    await checkFirstLayout(page, title, () => page.keyboard.press("1"));
    await page.getByRole("list", { name: "Drinks in this station" }).waitFor();
    assert.equal(await page.locator(title).textContent(), "Pale Ale");
}

async function navigate(page, url) {
    await page.evaluate((href) => {
        const link = document.createElement("a");
        link.href = href;
        document.body.append(link);
        link.click();
    }, url);
    await page.waitForURL(url);
    assert.equal(await page.evaluate(() => window.pubFontTestDocument === document), true, "Expected Astro ClientRouter navigation");
}

async function waitForBold(page) {
    const response = await page.waitForResponse(
        (response) => response.frame() === page.mainFrame() && response.url().match(latinWeights)?.[1] === "800",
    );
    assert.ok(response.ok() || response.status() === 304, `Unexpected font response ${response.status()}`);
    await response.finished();
}

test("Pub preloads the HUD face before the first hover and keyboard entry", async () => {
    const browser = await chromium.launch(launchOptions);
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: "en-GB", reducedMotion: "reduce" });
        const fonts = await renderedFonts(page);
        const requests = [];
        await page.route(fontAsset, async (route) => {
            if (route.request().frame() !== page.mainFrame()) return route.continue();
            requests.push(route.request().url().match(latinWeights)?.[1]);
            await delay(500);
            await route.continue();
        });
        await page.goto(pubURL, { waitUntil: "domcontentloaded" });
        await page.locator(stage).waitFor({ timeout: stageTimeout });
        assert.deepEqual(requests.sort(), ["800"]);
        assert.deepEqual(await fonts(`${tapStation} b`), ["BarlowCondensed-ExtraBold"]);

        await checkFirstLayout(page, prompt, () => page.mouse.move(590, 340));
        assert.equal(await page.locator(prompt).textContent(), "Tap Line");
        assert.deepEqual(await fonts(prompt), ["BarlowCondensed-ExtraBold"]);
        await page.mouse.move(5, 100);
        await enterTapLine(page);
        assert.deepEqual(await fonts(title), ["BarlowCondensed-ExtraBold"]);
        await page.keyboard.press("s");
        await page.keyboard.press("s");
        assert.equal(await page.locator(title).textContent(), "Spitfire Amber Ale");
        assert.deepEqual(await fonts(title), ["BarlowCondensed-ExtraBold"]);

        await page.keyboard.press("Escape");
        await page.locator("[data-header] [data-language-toggle]").click();
        await page.mouse.move(590, 340);
        assert.equal(await page.locator(prompt).textContent(), "生啤酒头");
        assert.ok((await fonts(prompt)).every((name) => !name.startsWith("BarlowCondensed")));
        assert.deepEqual(requests.sort(), ["800"], "Each Latin face should be requested once");
    } finally {
        await browser.close();
    }
});

test("Cold SPA entry shows the first keyboard selection and glass size with the right glyphs", async () => {
    const browser = await chromium.launch(launchOptions);
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: "en-GB", reducedMotion: "reduce" });
        const fonts = await renderedFonts(page);
        // The main document's timeline excludes Astro's development iframe.
        const resources = async () =>
            (await page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.toJSON()))).filter((entry) =>
                fontAsset.test(entry.name),
            );
        await page.goto(postsURL);
        await page.evaluate(() => {
            window.pubFontTestDocument = document;
        });
        assert.deepEqual(await resources(), []);
        await navigate(page, pubURL);
        await page.locator(stage).waitFor({ timeout: stageTimeout });
        const preloads = (await resources()).filter((entry) => entry.initiatorType === "link").map((entry) => entry.name.match(latinWeights)?.[1]);
        assert.deepEqual([...new Set(preloads)].sort(), ["800"]);
        await enterTapLine(page);
        assert.deepEqual(await fonts(title), ["BarlowCondensed-ExtraBold"]);
        const size = '.tap-line .cup[data-size="1"] span';
        await checkFirstLayout(page, size, () => page.keyboard.press("e"));
        assert.deepEqual(await fonts(size), ["BarlowCondensed-ExtraBold"]);
        const downloads = (await resources()).filter((entry) => entry.transferSize && entry.encodedBodySize).map((entry) => entry.name);
        assert.equal(downloads.length, new Set(downloads).size, "Revalidation must not download a second copy");
    } finally {
        await browser.close();
    }
});

test("Pub stays usable with a slow face and keeps the fallback after a late response", async () => {
    const browser = await chromium.launch(launchOptions);
    const slowFont = Promise.withResolvers();
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: "en-GB", reducedMotion: "reduce" });
        const fonts = await renderedFonts(page);
        await page.route(fontAsset, async (route) => {
            if (route.request().frame() !== page.mainFrame()) return route.continue();
            await slowFont.promise;
            await route.continue();
        });
        await page.goto(pubURL, { waitUntil: "domcontentloaded" });
        await page.locator(stage).waitFor({ timeout: stageTimeout });
        await page.mouse.move(590, 340);
        assert.equal(await page.locator(prompt).textContent(), "Tap Line");
        await nextFrame(page);
        const fallback = await fonts(prompt);
        assert.ok(fallback.every((name) => !name.startsWith("BarlowCondensed")));
        const lateBold = waitForBold(page);
        slowFont.resolve();
        await lateBold;
        await page.evaluate(() => document.fonts.ready);
        await nextFrame(page);
        assert.deepEqual(await fonts(prompt), fallback);
        await page.mouse.move(5, 100);
        await enterTapLine(page);
        assert.ok((await fonts(title)).every((name) => !name.startsWith("BarlowCondensed")));
    } finally {
        slowFont.resolve();
        await browser.close();
    }
});

test("Late Pub fonts leave the next page alone and work on SPA re-entry", async () => {
    const browser = await chromium.launch(launchOptions);
    const held = Promise.withResolvers();
    try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-GB", reducedMotion: "reduce" });
        const fonts = await renderedFonts(page);
        const requests = [];
        const mainFrame = page.mainFrame();
        await page.route(fontAsset, async (route) => {
            if (route.request().frame() !== mainFrame) return route.continue();
            requests.push(route.request().url().match(latinWeights)?.[1]);
            await held.promise;
            await route.continue();
        });
        await page.goto(postsURL);
        await page.evaluate(() => {
            window.pubFontTestDocument = document;
        });
        assert.deepEqual(requests, []);
        const preloads = ["800"].map((weight) =>
            page.waitForRequest((request) => request.frame() === mainFrame && request.url().match(latinWeights)?.[1] === weight),
        );
        await navigate(page, pubURL);
        await Promise.all(preloads);
        assert.deepEqual(requests.sort(), ["800"]);
        const outgoingCanvas = await page.locator(".beer-pub canvas").elementHandle();
        await navigate(page, postsURL);
        assert.equal(await outgoingCanvas.evaluate((canvas) => canvas.isConnected), false);
        const lateBold = waitForBold(page);
        held.resolve();
        await lateBold;
        assert.equal(await page.locator(".beer-pub").count(), 0);
        assert.deepEqual(requests.sort(), ["800"], "Posts should not initiate font requests");

        await navigate(page, pubURL);
        await page.locator(stage).waitFor({ timeout: stageTimeout });
        await enterTapLine(page);
        assert.deepEqual(await fonts(title), ["BarlowCondensed-ExtraBold"]);
    } finally {
        held.resolve();
        await browser.close();
    }
});
