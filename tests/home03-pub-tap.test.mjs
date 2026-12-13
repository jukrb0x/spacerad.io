import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { baseURL } from "./helpers/browser.mjs";
import { launchNavigationBrowser } from "./helpers/navigation-browser.mjs";

test("Tap Line pours, retries and serves a drink in the original pub", async () => {
    const browser = await launchNavigationBrowser();
    try {
        const page = await browser.newPage({ reducedMotion: "reduce", locale: "en-GB" });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const press = (key) => page.keyboard.press(key);
        const stage = (name) => page.locator(`.tap-line[data-stage="${name}"]`).waitFor();
        await page.goto(new URL("/pub", baseURL).href);
        const canvas = await page.locator('.beer-pub__stage[data-ready="true"] canvas').elementHandle();
        await press("1");
        await stage("choose");
        const selected = page.locator('.choices [aria-current="true"]');
        await selected.hover();
        await page.locator(".scroll-hint").waitFor();
        await press("s");
        assert.equal(await selected.locator("b").textContent(), "Draught");
        await press("i");
        await page.locator(".tap-line dialog[open]").waitFor();
        await press("Escape");
        await page.locator(".tap-line dialog").waitFor({ state: "hidden" });
        await press("Enter");
        await stage("size");
        const half = page.getByRole("button", { name: /Half pint/i });
        const pint = page.getByRole("button", { name: /^Pint/i });
        await half.hover();
        await press("d");
        await page.mouse.move(0, 0);
        assert.equal(await pint.getAttribute("aria-pressed"), "true");
        await press("a");
        await pint.hover();
        await press("e");
        await stage("ready");
        await press("Escape");
        await stage("size");
        assert.equal(await half.getAttribute("aria-pressed"), "true", "E should confirm the keyboard choice during mouse preview");
        await pint.click();
        await stage("ready");
        await press("Escape");
        await stage("size");
        assert.equal(await pint.getAttribute("aria-pressed"), "true", "clicking should confirm the pointed glass");
        await press("e");
        await page.locator(".cue").waitFor();
        await page.keyboard.press("e", { delay: 550 });
        await page.locator('[data-quality="short"]').waitFor();
        await press("x");
        await stage("ready");
        assert.equal(await page.locator(".gain-hud").count(), 0);
        await page.keyboard.down("e");
        await stage("pouring");
        await page.locator('[data-quality="foam"]').waitFor();
        await page.keyboard.up("e");
        await press("Escape");
        await page.locator(".pickup").waitFor();
        await press("r");
        await stage("served");
        await press("e");
        await page.locator(".gain-hud").waitFor();
        assert.equal(await page.locator(".gain-hud > div").count(), 2);
        await press("Escape");
        await page.locator('[data-pub-station="tap"]').waitFor();
        for (const id of ["fridge", "board"]) {
            await page.locator(`[data-pub-station="${id}"]`).click();
            await page.locator(".beer-pub__objects [aria-current=true]").waitFor();
            assert.equal(await page.locator(".use,.cup,.hot,.choices,.label").count(), 0);
            await press("Escape");
        }
        assert.equal(await canvas.evaluate((node) => node === document.querySelector(".beer-pub canvas")), true);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});

test("pour audio stays quiet on cancellation and fades out on release", async () => {
    const browser = await launchNavigationBrowser();
    try {
        const page = await browser.newPage();
        const source = await readFile(new URL("../src/lib/pub/TapAudio.ts", import.meta.url), "utf8");
        const levels = await page.evaluate(
            async (url) => {
                const { createTapAudio } = await import(url);
                const rate = 48000;
                const context = new OfflineAudioContext(1, rate, rate);
                window.AudioContext = new Proxy(AudioContext, { construct: () => context });
                const audio = createTapAudio({ sound: true });
                audio.unlock();
                audio.pour(1);
                audio.stop();
                const retry = context.suspend(0.25);
                const release = context.suspend(0.75);
                const rendering = context.startRendering();
                await retry;
                audio.pour(1);
                await context.resume();
                await release;
                audio.stop();
                await context.resume();
                const samples = (await rendering).getChannelData(0);
                const peak = (from, to) => samples.subarray(from * rate, to * rate).reduce((max, x) => Math.max(max, Math.abs(x)), 0);
                return { cancelled: peak(0, 0.24), onset: peak(0.25, 0.45), pour: peak(0.5, 0.74), fading: peak(0.78, 0.8), stopped: peak(0.9, 1) };
            },
            `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`,
        );
        assert.equal(levels.cancelled, 0);
        assert.ok(levels.pour > 0 && levels.onset < levels.pour * 2, "the opening transient must not overpower the pour");
        assert.ok(levels.fading > 0 && levels.fading < levels.pour, "release should leave a soft tail");
        assert.equal(levels.stopped, 0);
    } finally {
        await browser.close();
    }
});

test("touching a bottle, chalk line or tap works without the options list", async () => {
    const browser = await launchNavigationBrowser();
    try {
        const page = await browser.newPage({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
            locale: "en-GB",
            reducedMotion: "reduce",
        });
        await page.goto(new URL("/pub", baseURL).href);
        await page.locator('.beer-pub__stage[data-ready="true"]').waitFor();
        const enter = async (station) => {
            await page.locator(`[data-pub-station="${station}"]`).tap();
            await page.locator(station === "tap" ? ".tap-line .choices" : ".beer-pub__objects [aria-current=true]").waitFor();
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        };
        // Coordinates are in the rendered room, deliberately outside the HUD list.
        for (const [station, x, y, title] of [
            ["fridge", 171, 493, "Rosé"],
            ["board", 160, 453, "Sangria de cava"],
        ]) {
            await enter(station);
            await page.touchscreen.tap(x, y);
            assert.equal(await page.locator("#pub-drink-title").textContent(), title);
            await page.locator(".beer-pub__close").tap();
            await page.locator(".beer-pub__station-head button").first().tap();
        }
        await enter("tap");
        await page.touchscreen.tap(283, 223);
        assert.equal(await page.locator(".tap-line .label h3").textContent(), "Electric Eye");
        await page.touchscreen.tap(283, 255);
        await page.locator('.tap-line[data-stage="size"]').waitFor();
        assert.equal(await page.locator(".cup").count(), 2);
    } finally {
        await browser.close();
    }
});
