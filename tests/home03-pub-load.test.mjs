import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { baseURL } from "./helpers/browser.mjs";
import { launchNavigationBrowser } from "./helpers/navigation-browser.mjs";

test("the published pub payloads open all six Tap Line slots without a second scene download", async () => {
    const manifest = JSON.parse(await readFile(new URL("../public/pub/pub_manifest.json", import.meta.url), "utf8"));
    const browser = await launchNavigationBrowser();
    try {
        const page = await browser.newPage({ reducedMotion: "reduce" });
        const requests = [];
        page.on("request", (request) => {
            const { pathname } = new URL(request.url());
            if (pathname.startsWith("/pub/") && pathname !== "/pub/") requests.push(pathname.slice(5));
        });
        await page.goto(new URL("/pub", baseURL).href);
        await page.locator('.beer-pub__stage[data-ready="true"] canvas').waitFor();
        await page.locator('[data-pub-station="tap"]').click();
        await page
            .locator("#pub-station-heading")
            .filter({ hasText: /Tap Line|生啤酒头/ })
            .waitFor();
        const drinks = page.locator('[data-pub-drink][data-mounted="true"]');
        await drinks.first().waitFor();
        assert.equal(await drinks.count(), 6);
        assert.deepEqual(requests.sort(), ["pub_manifest.json", manifest.model, manifest.lightmap.uri, manifest.environment.uri].sort());
    } finally {
        await browser.close();
    }
});
