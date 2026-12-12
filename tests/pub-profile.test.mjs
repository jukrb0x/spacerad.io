import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { failurePhase, pubProfilePlugin, recordNetwork } from "../scripts/pub-profile.mjs";

function fixture() {
    const session = new EventEmitter();
    const network = recordNetwork(session);
    const id = "asset";
    const request = (url, type = "Fetch") =>
        session.emit("Network.requestWillBeSent", {
            requestId: id,
            timestamp: 1,
            type,
            request: { url },
        });
    const response = (headers, hasExtraInfo = false) =>
        session.emit("Network.responseReceived", {
            requestId: id,
            timestamp: 1.1,
            hasExtraInfo,
            response: {
                status: 200,
                headers,
                timing: { requestTime: 1.01, sendStart: 20, receiveHeadersStart: 80 },
            },
        });
    const finish = (bytes) =>
        session.emit("Network.loadingFinished", {
            requestId: id,
            timestamp: 1.3,
            encodedDataLength: bytes,
        });
    return { session, network, id, request, response, finish };
}

test("records the network phases and actual transfer for a 200", () => {
    const f = fixture();
    f.request("https://example.test/pub/scene.glb");
    f.response({ "Content-Length": "1000", "Cache-Control": "public", "Set-Cookie": "secret" });
    f.finish(1112);
    const [asset] = f.network.snapshot();
    assert.equal(asset.kind, "model");
    assert.equal(asset.status, 200);
    assert.deepEqual(asset.headers, { "content-length": "1000", "cache-control": "public" });
    assert.equal(asset.transferredBytes, 1112);
    assert.equal(Math.round(asset.queueAndConnectMs), 30);
    assert.equal(Math.round(asset.firstByteMs), 90);
    assert.equal(Math.round(asset.bodyMs), 200);
});

test("keeps the real status when Chromium exposes a revalidated 304 as a 200", () => {
    const f = fixture();
    f.request("https://example.test/pub/lighting.hdr");
    f.session.emit("Network.responseReceivedExtraInfo", {
        requestId: f.id,
        statusCode: 304,
        headers: { "CF-Cache-Status": "REVALIDATED" },
    });
    f.response({ ETag: '"v1"', "Content-Length": "10000000" }, true);
    f.finish(186);
    const [asset] = f.network.snapshot();
    assert.equal(asset.status, 304);
    assert.equal(asset.browserStatus, 200);
    assert.equal(asset.transferredBytes, 186);
    assert.equal(asset.headers["cf-cache-status"], "REVALIDATED");
});

test("gets transferred bytes from Chromium when Content-Length is absent", () => {
    const f = fixture();
    f.request("https://example.test/pub/pub_manifest.json");
    f.response({ "Content-Encoding": "gzip" });
    f.finish(871);
    const [asset] = f.network.snapshot();
    assert.equal(asset.kind, "manifest");
    assert.equal(asset.transferredBytes, 871);
    assert.equal(asset.headers["content-length"], undefined);
});

test("distinguishes a zero-byte cache hit from an unfinished request", () => {
    const f = fixture();
    f.request("https://example.test/pub/scene.glb");
    assert.equal(f.network.snapshot()[0].transferredBytes, null);
    f.session.emit("Network.requestServedFromCache", { requestId: f.id });
    f.finish(0);
    const [asset] = f.network.snapshot();
    assert.equal(asset.cache, "memory");
    assert.equal(asset.transferredBytes, 0);
    assert.equal(asset.firstByteMs, null);
});

test("reports a slow label while the renderer is still waiting for artwork", () => {
    const f = fixture();
    f.request("https://example.test/_astro/pale.png", "Image");
    const requests = f.network.snapshot();
    const marks = ["assets:start", "artwork:start", "label:start", "assets:end"].map((name) => ({ name }));
    assert.equal(failurePhase({ marks, requests }), "artwork");
    assert.equal(failurePhase({ marks: [], requests }), "/_astro/pale.png");
    assert.equal(failurePhase({ marks, requests, frame: 1000, click: 1010, station: 1030 }), null);
});

test("locates a timeout waiting for Tap Line to open after the click", () => {
    assert.equal(failurePhase({ frame: 150, click: 180, marks: [], requests: [] }), "station-confirmation");
    assert.equal(failurePhase({ frame: 150, marks: [], requests: [] }), "Tap Line input");
    assert.equal(failurePhase({ marks: [{ name: "GLB:start" }], requests: [] }), "GLB");
});

test("classifies a route swap with aborted scene transfers as cancellation", () => {
    const f = fixture();
    f.request("https://example.test/pub/scene.glb");
    f.session.emit("Network.loadingFailed", {
        requestId: f.id,
        timestamp: 1.5,
        errorText: "net::ERR_ABORTED",
        canceled: true,
    });
    const requests = f.network.snapshot();
    assert.equal(requests[0].canceled, true);
    assert.equal(requests[0].transferredBytes, null);
    assert.equal(failurePhase({ routeLeft: 500, marks: [], requests }), "route-cancelled");
});

test("instruments the actual Pub scene source and fails on missing anchors", async () => {
    const plugin = pubProfilePlugin();
    const files = [
        ["PubAssets.ts", ["manifest:start", "manifest:end"]],
        [
            "PubEngine.ts",
            [
                "assets:end",
                "artwork:end",
                "GLB:end",
                "lightmap HDR:end",
                "environment HDR:end",
                "PMREM:end",
                "first draw:end",
                "input:bound",
                "renderer",
            ],
        ],
        ["TextureComposer.ts", ["label:start", "label:end"]],
    ];
    for (const [file, marks] of files) {
        const url = new URL(`../src/lib/pub/scene/${file}`, import.meta.url);
        const source = await readFile(url, "utf8");
        const { code } = plugin.transform(source, url.pathname);
        for (const mark of marks) assert.ok(code.includes(`pub-profile:${mark}`), mark);
        assert.throws(() => plugin.transform("", url.pathname), /expected one match/);
    }
    assert.equal(plugin.transform("export {}", "/app/src/lib/pub/types.ts"), null);
});

test("includes compressed scene payloads in the same network and lifecycle checks", () => {
    for (const [file, kind] of [
        ["scene.glb.gz", "model"],
        ["lighting.hdr.webp", "HDR"],
    ]) {
        const f = fixture();
        f.request(`https://example.test/pub/${file}`);
        assert.equal(f.network.snapshot()[0].kind, kind);
    }
});
