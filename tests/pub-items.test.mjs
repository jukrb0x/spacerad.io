import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { resolvePubItems } from "../src/lib/pub/resolvePubItems.ts";

const require = createRequire(import.meta.url);
const astroRequire = createRequire(require.resolve("astro/package.json"));
const { z } = astroRequire("zod");
const yaml = astroRequire("js-yaml");
const ts = astroRequire("typescript");
const schemaSource = readFileSync(new URL("../src/utils/collectionSchema.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(schemaSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const schemaExports = {};
new Function("require", "exports", compiled)((id) => {
    assert.equal(id, "astro:content");
    return { z };
}, schemaExports);
const schema = schemaExports.collectionItemSchema(() => z.object({ src: z.string() }).strict());

const text = (label) => ({ en: label, zh: label });
const fixture = (id, fields = {}) => ({
    id,
    data: {
        collection: "beer",
        order: 0,
        title: id,
        maker: "Brewery",
        imageFit: "badge",
        imageLabel: text("Artwork"),
        facts: [{ label: text("Style"), value: text("Lager") }],
        summary: text("Summary"),
        sources: [{ label: text("Reference"), url: "https://example.com/" }],
        ...fields,
    },
});

test("pub groups by verified artwork, preserves public details, and sorts without changing the input", () => {
    const image = { src: "/official.png" };
    const crop = { scale: 3, height: 2, left: -42, top: -67, round: true };
    const badge = fixture("badge", { image, crop });
    const entries = Object.freeze([
        fixture("second-badge", { order: 1, image }),
        fixture("label", { image, imageFit: "wordmark" }),
        fixture("other-badge", { image }),
        badge,
        fixture("house-drink"),
    ]);
    const result = resolvePubItems(entries);

    assert.deepEqual(
        result.tap.map(({ id, vessel }) => [id, vessel]),
        [
            ["badge", "tap"],
            ["other-badge", "tap"],
            ["second-badge", "tap"],
        ],
    );
    assert.deepEqual(
        result.fridge.map(({ id, vessel }) => [id, vessel]),
        [["label", "bottle"]],
    );
    assert.deepEqual(
        result.board.map(({ id, vessel }) => [id, vessel]),
        [["house-drink", "glass"]],
    );
    assert.deepEqual(result.tap[0].artwork, { src: image.src, crop });
    assert.deepEqual(result.tap[0].facts, badge.data.facts);
    assert.deepEqual(result.tap[0].summary, badge.data.summary);
    assert.deepEqual(result.tap[0].sources, badge.data.sources);
    assert.equal(result.board[0].artwork, undefined);
    assert.equal(entries[0].id, "second-badge");
});

test("pub overrides are strict and use a separately authored texture without the list crop", () => {
    const pub = {
        station: "fridge",
        vessel: "can",
        texture: { src: "/verified-can.webp" },
        bodyColor: "#113322",
        accentColor: "#ccaa88",
        liquidColor: "#cca224",
        canSize: "440ml",
    };
    const entry = fixture("override", {
        image: { src: "/badge.webp" },
        crop: { scale: 4, left: -200, top: -130, round: true },
        pub,
    });
    const parsed = schema.parse(entry.data);
    const { fridge } = resolvePubItems([{ ...entry, data: parsed }]);

    assert.deepEqual(fridge[0].artwork, { src: pub.texture.src });
    for (const key of ["station", "vessel", "bodyColor", "accentColor", "liquidColor", "canSize"]) {
        assert.equal(fridge[0][key], pub[key]);
    }
    for (const extra of [{ venue: "private" }, { drinkingDate: "private" }, { station: "cellar" }, { canSize: "900ml" }]) {
        assert.equal(schema.safeParse({ ...entry.data, pub: { ...pub, ...extra } }).success, false);
    }
    assert.equal(resolvePubItems([fixture("plain", { pub: { station: "fridge" } })]).fridge[0].vessel, "bottle");
    assert.deepEqual(resolvePubItems([]), { tap: [], fridge: [], board: [] });
});

test("the authored beer collection resolves to six tap badges, seven fridge labels, and three unbranded board drinks", () => {
    const folder = new URL("../src/content/collections/items/beer/", import.meta.url);
    const entries = readdirSync(folder)
        .filter((file) => file.endsWith(".md"))
        .map((file) => {
            const source = readFileSync(new URL(file, folder), "utf8");
            const data = yaml.load(source.split(/^---\s*$/m)[1]);
            if (data.image) data.image = { src: data.image };
            return { id: file.slice(0, -3), data: schema.parse(data) };
        });
    const stations = resolvePubItems(entries);
    assert.equal(stations.tap.length, 6);
    assert.equal(stations.fridge.length, 7);
    assert.equal(stations.board.length, 3);
    assert.deepEqual(
        stations.fridge.slice(4).map(({ id }) => id),
        ["asahi-super-dry-dry-crystal-35", "1664-rose", "tsingtao-1903-autumn"],
    );
    assert.deepEqual(
        stations.board.map(({ id }) => id),
        ["the-cow-pale-ale", "sangria-de-cava", "carlsberg-football-can"],
    );
    assert(stations.tap.every(({ artwork, vessel }) => artwork && vessel === "tap"));
    assert(stations.fridge.every(({ artwork, vessel }) => artwork && vessel === "bottle"));
    assert(stations.board.every(({ artwork, vessel }) => !artwork && vessel === "glass"));
    assert.equal(stations.tap.find(({ id }) => id === "flight-mode").artwork.crop.round, true);
});
