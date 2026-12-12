import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { platform, release } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { launchOptions } from "../tests/helpers/browser.mjs";

const markPrefix = "pub-profile:";
const tapButton = '[data-pub-station="tap"]';
const drinkButton = "[data-pub-drink]";
const viewport = { width: 1280, height: 720 };
const headerNames = ["cache-control", "age", "etag", "last-modified", "vary", "cf-cache-status", "content-length", "content-encoding"];

function resourceKind(url, type) {
    const { pathname } = new URL(url);
    if (type === "Document") return "document";
    if (pathname === "/pub/pub_manifest.json") return "manifest";
    if (pathname.startsWith("/pub/") && /\.glb(?:\.gz)?$/i.test(pathname)) return "model";
    if (pathname.startsWith("/pub/") && /\.hdr(?:\.webp)?$/i.test(pathname)) return "HDR";
    if (type === "Image") return "image";
    return type?.toLowerCase() ?? "other";
}

export function recordNetwork(session) {
    const entries = [];
    const current = new Map();
    const extras = new Map();
    let origin;
    function respond(entry, response, timestamp, hasExtraInfo) {
        Object.assign(entry, { response, headersAt: timestamp, hasExtraInfo });
    }
    session.on("Network.requestWillBeSent", (event) => {
        origin ??= event.timestamp;
        const previous = current.get(event.requestId);
        if (previous && event.redirectResponse) {
            respond(previous, event.redirectResponse, event.timestamp, event.redirectHasExtraInfo);
            previous.end = event.timestamp;
            previous.transferred = event.redirectResponse.encodedDataLength;
        }
        if (!/^https?:/.test(event.request.url)) return;
        const entry = { id: event.requestId, url: event.request.url, type: event.type, start: event.timestamp };
        entries.push(entry);
        current.set(event.requestId, entry);
    });
    session.on("Network.responseReceived", (event) => {
        const entry = current.get(event.requestId);
        if (entry) respond(entry, event.response, event.timestamp, event.hasExtraInfo);
    });
    session.on("Network.responseReceivedExtraInfo", (event) => {
        if (!extras.has(event.requestId)) extras.set(event.requestId, []);
        extras.get(event.requestId).push(event);
    });
    session.on("Network.requestServedFromCache", ({ requestId }) => {
        const entry = current.get(requestId);
        if (entry) entry.cached = true;
    });
    session.on("Network.loadingFinished", ({ requestId, timestamp, encodedDataLength }) => {
        const entry = current.get(requestId);
        if (entry) Object.assign(entry, { end: timestamp, transferred: encodedDataLength });
    });
    session.on("Network.loadingFailed", ({ requestId, timestamp, errorText, canceled }) => {
        const entry = current.get(requestId);
        if (entry) Object.assign(entry, { end: timestamp, error: errorText, canceled: Boolean(canceled) });
    });

    return {
        count: () => entries.length,
        snapshot(from = 0, to = entries.length) {
            const extraIndex = new Map();
            const zero = entries[from]?.start ?? origin;
            return entries.slice(0, to).flatMap((entry, index) => {
                const { response, hasExtraInfo, id, start } = entry;
                const extra = hasExtraInfo ? extras.get(id)?.[extraIndex.get(id) ?? 0] : undefined;
                if (hasExtraInfo) extraIndex.set(id, (extraIndex.get(id) ?? 0) + 1);
                if (index < from) return [];
                const headers = {};
                for (const [name, value] of Object.entries({ ...response?.headers, ...extra?.headers })) {
                    if (headerNames.includes(name.toLowerCase())) headers[name.toLowerCase()] = value;
                }
                const timing = response?.timing;
                const sentAt = timing?.sendStart >= 0 ? timing.requestTime + timing.sendStart / 1000 : null;
                const firstByteAt = timing?.receiveHeadersStart >= 0 ? timing.requestTime + timing.receiveHeadersStart / 1000 : null;
                return [
                    {
                        url: entry.url,
                        kind: resourceKind(entry.url, entry.type),
                        startMs: (start - zero) * 1000,
                        endMs: entry.end == null ? null : (entry.end - zero) * 1000,
                        queueAndConnectMs: sentAt == null ? null : Math.max(0, (sentAt - start) * 1000),
                        firstByteMs: firstByteAt == null ? null : Math.max(0, (firstByteAt - start) * 1000),
                        headersEndMs: entry.headersAt == null ? null : Math.max(0, (entry.headersAt - start) * 1000),
                        bodyMs: entry.end == null || entry.headersAt == null ? null : Math.max(0, (entry.end - entry.headersAt) * 1000),
                        status: extra?.statusCode ?? response?.status ?? null,
                        browserStatus: response?.status ?? null,
                        headers,
                        transferredBytes: entry.transferred ?? null,
                        cache: response?.fromDiskCache ? "disk" : entry.cached ? "memory" : response?.fromServiceWorker ? "service-worker" : null,
                        error: entry.error ?? null,
                        canceled: entry.canceled ?? false,
                    },
                ];
            });
        },
    };
}

export function failurePhase({ routeLeft, unavailable, frame, click, station, marks, requests }) {
    if (routeLeft != null) return "route-cancelled";
    if (station != null) return null;
    if (click != null) return "station-confirmation";
    if (frame != null) return "Tap Line input";
    const operations = ["manifest", "assets", "artwork", "GLB", "lightmap HDR", "environment HDR", "PMREM", "room", "first draw"];
    const names = new Set(marks.map(({ name }) => name));
    const active = operations.filter((name) => names.has(`${name}:start`) && !names.has(`${name}:end`));
    if (active.length) return active.join(" / ");
    if (names.has("first draw:end")) return names.has("input:bound") ? "scene presentation" : "input binding";
    const blockers = requests.filter(({ kind, status, endMs, error }) => {
        return ["document", "manifest", "model", "HDR", "image", "script"].includes(kind) && (endMs == null || error || status >= 400);
    });
    if (blockers.length) return blockers.map(({ url }) => new URL(url).pathname).join(", ");
    return unavailable != null ? "scene unavailable" : "scene initialization";
}

// This function is serialized by Playwright before any site script executes.
function observePub({ markPrefix, tapButton, drinkButton }) {
    const isPub = (path) => /^\/pub\/?$/.test(path);
    const state = {};
    let generation = 0;
    let queuedFrame = false;
    let frameTimes = [];
    function begin(startAt) {
        generation++;
        queuedFrame = false;
        frameTimes = [];
        Object.assign(state, {
            startAt,
            frame: null,
            click: null,
            station: null,
            unavailable: null,
            routeLeft: null,
        });
    }
    if (isPub(location.pathname)) begin(0);
    window.__pubProfile = {
        state,
        read() {
            const marks = performance
                .getEntriesByType("mark")
                .filter(({ name, startTime }) => name.startsWith(markPrefix) && startTime >= state.startAt)
                .map(({ name, startTime, detail }) => ({ name: name.slice(markPrefix.length), atMs: startTime - state.startAt, detail }));
            return { ...state, marks, frameTimes };
        },
    };
    document.addEventListener("astro:before-preparation", (event) => {
        if (isPub(event.to.pathname) && !isPub(event.from.pathname)) begin(performance.now());
    });
    document.addEventListener("astro:before-swap", (event) => {
        if (isPub(event.from.pathname) && !isPub(event.to.pathname)) state.routeLeft = performance.now() - state.startAt;
    });

    new MutationObserver(() => {
        if (state.startAt == null || !isPub(location.pathname) || state.routeLeft != null) return;
        if (document.querySelector("output.beer-pub__status")) state.unavailable ??= performance.now() - state.startAt;
        if (state.click != null && document.querySelector("#pub-station-heading") && document.querySelector(drinkButton)) {
            state.station ??= performance.now() - state.startAt;
        }
        if (queuedFrame || !document.querySelector('.beer-pub__stage[data-ready="true"] canvas')) return;
        queuedFrame = true;
        const visit = generation;
        // Ready follows the first renderer draw. Wait through a paint opportunity for the visible scene.
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                if (visit === generation && state.routeLeft == null && document.querySelector('.beer-pub__stage[data-ready="true"] canvas')) {
                    state.frame = performance.now() - state.startAt;
                }
            }),
        );
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-ready"] });

    document.addEventListener(
        "click",
        (event) => {
            if (!event.isTrusted || !(event.target instanceof Element) || !event.target.closest(tapButton)) return;
            if (state.click != null) return;
            state.click = performance.now() - state.startAt;
            const visit = generation;
            const deadline = performance.now() + 750;
            const sample = (timestamp) => {
                if (visit !== generation || state.routeLeft != null) return;
                frameTimes.push(timestamp);
                if (timestamp < deadline) requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
        },
        true,
    );
}

function frameIntervalP95(times) {
    const intervals = times
        .slice(1)
        .map((time, index) => time - times[index])
        .sort((a, b) => a - b);
    return intervals[Math.ceil(intervals.length * 0.95) - 1] ?? null;
}

async function profileVisit(page, network, name, navigate, timeout) {
    const from = network.count();
    const expires = performance.now() + timeout;
    const remaining = () => Math.max(1, expires - performance.now());
    let error = null;
    let lastRequest;
    try {
        await navigate(remaining());
        await page.waitForFunction(
            () => {
                const state = window.__pubProfile?.state;
                return state && (state.frame != null || state.unavailable != null || state.routeLeft != null);
            },
            null,
            { timeout: remaining() },
        );
        const beforeClick = await page.evaluate(() => window.__pubProfile.state);
        if (beforeClick.frame == null) throw new Error("Pub did not present a scene");
        await page.locator(tapButton).click({ timeout: remaining() });
        await page
            .locator("#pub-station-heading")
            .filter({ hasText: /Tap Line|生啤酒头/ })
            .waitFor({ timeout: remaining() });
        await page.locator(drinkButton).first().waitFor({ timeout: remaining() });
        lastRequest = network.count();
        await page.waitForFunction(
            () => {
                const state = window.__pubProfile.state;
                return performance.now() - state.startAt - state.click >= 800;
            },
            null,
            { timeout: remaining() },
        );
    } catch (cause) {
        error = `${cause.name}: ${cause.message}`;
    }
    const recorded = await page.evaluate(() => window.__pubProfile?.read()).catch(() => null);
    const { frameTimes = [], ...measurements } = recorded ?? { marks: [] };
    const requests = network.snapshot(from, lastRequest);
    const phase = failurePhase({ ...measurements, requests });
    return {
        name,
        ...measurements,
        timeout: error?.startsWith("TimeoutError:") ?? false,
        error,
        failurePhase: phase,
        actionFrameSamples: Math.max(0, frameTimes.length - 1),
        actionFrameIntervalP95Ms: frameIntervalP95(frameTimes),
        transferredBytes: requests.reduce((total, { transferredBytes }) => total + (transferredBytes ?? 0), 0),
        requestsWithoutTransferCount: requests.filter(({ transferredBytes }) => transferredBytes == null).length,
        requests,
    };
}

function waterfall({ name, requests }) {
    const escapeHtml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const ms = (n) => (n == null ? "—" : n.toFixed(1));
    const total = Math.max(1, ...requests.map(({ startMs, endMs }) => endMs ?? startMs));
    const rows = requests.map(({ url, kind, startMs, endMs, status, headersEndMs, firstByteMs, transferredBytes, error }) => {
        const start = (startMs / total) * 100;
        const headers = ((headersEndMs ?? 0) / total) * 100;
        const body = endMs == null ? 0 : ((endMs - startMs) / total) * 100 - headers;
        const { pathname } = new URL(url);
        return `<tr><td title="${escapeHtml(url).replaceAll('"', "&quot;")}">${escapeHtml(pathname)}</td><td>${escapeHtml(kind)}</td>
<td>${status ?? "—"}${error ? ` ${escapeHtml(error)}` : ""}</td><td>${ms(firstByteMs)}</td><td>${transferredBytes ?? "—"}</td>
<td class="timeline"><span style="left:${start}%;width:${Math.max(0, headers)}%"></span><span class="body" style="left:${start + headers}%;width:${Math.max(0, body)}%"></span></td></tr>`;
    });
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Pub ${name} waterfall</title>
<style>body{font:14px system-ui;margin:2rem}table{border-collapse:collapse;width:100%}td,th{padding:.35rem;text-align:left;border-bottom:1px solid #ddd}
.timeline{position:relative;width:45%;min-width:250px}.timeline span{position:absolute;background:#6377b5;height:.8rem;top:.55rem;min-width:1px}.timeline .body{background:#278063}</style>
<h1>Pub ${name} waterfall</h1><p>Blue shows time through response headers. Green shows remaining body time. The timeline spans ${ms(total)} ms.</p>
<table><thead><tr><th>Request</th><th>Type</th><th>Status</th><th>TTFB (ms)</th><th>Transferred (B)</th><th>Timeline</th></tr></thead>
<tbody>${rows.join("\n")}</tbody></table></html>`;
}

async function saveTrace(session, path) {
    const complete = new Promise((done) => session.once("Tracing.tracingComplete", done));
    await session.send("Tracing.end");
    const { stream } = await complete;
    const chunks = [];
    let eof = false;
    while (!eof) {
        const part = await session.send("IO.read", { handle: stream });
        chunks.push(Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8"));
        eof = part.eof;
    }
    await session.send("IO.close", { handle: stream });
    await writeFile(path, Buffer.concat(chunks));
}

function readOptions() {
    const { values } = parseArgs({
        options: {
            url: { type: "string", default: "http://127.0.0.1:4322/pub" },
            out: { type: "string", default: "/tmp/pub-profile" },
            "timeout-ms": { type: "string", default: "180000" },
            "down-mbps": { type: "string" },
            "latency-ms": { type: "string" },
            trace: { type: "boolean" },
            "cold-only": { type: "boolean" },
            revisits: { type: "string", default: "0" },
        },
    });
    const url = new URL(values.url);
    if (!/^https?:$/.test(url.protocol) || !/^\/pub\/?$/.test(url.pathname) || url.username || url.password) {
        throw new Error("--url must be an HTTP(S) /pub URL without credentials");
    }
    const timeout = Number(values["timeout-ms"]);
    const revisits = Number(values.revisits);
    if (!Number.isInteger(timeout) || timeout < 1) throw new Error("--timeout-ms must be a positive integer");
    if (!Number.isInteger(revisits) || revisits < 0) throw new Error("--revisits must be a nonnegative integer");
    const bandwidth = Number(values["down-mbps"]);
    const latency = Number(values["latency-ms"]);
    const throttle = values["down-mbps"] != null || values["latency-ms"] != null;
    if (throttle && (!(bandwidth > 0) || !Number.isFinite(bandwidth) || !(latency >= 0) || !Number.isFinite(latency))) {
        throw new Error("Set both --down-mbps (> 0) and --latency-ms (>= 0)");
    }
    return {
        url: url.href,
        out: resolve(values.out),
        timeout,
        revisits,
        trace: Boolean(values.trace),
        coldOnly: Boolean(values["cold-only"]),
        network: throttle ? { bandwidth, latency } : null,
    };
}

async function run() {
    const options = readOptions();
    const { url, out, timeout } = options;
    await mkdir(out, { recursive: true });
    const browser = await chromium.launch(launchOptions);
    try {
        const context = await browser.newContext({ viewport, deviceScaleFactor: 1, serviceWorkers: "block" });
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        const network = recordNetwork(session);
        await session.send("Network.enable");
        if (options.network) {
            const { bandwidth, latency } = options.network;
            await session.send("Network.emulateNetworkConditions", {
                offline: false,
                latency,
                downloadThroughput: (bandwidth * 1e6) / 8,
                uploadThroughput: -1,
            });
        }
        if (options.trace)
            await session.send("Tracing.start", {
                transferMode: "ReturnAsStream",
                categories: "devtools.timeline,blink.user_timing,loading,v8.execute",
            });
        await page.addInitScript(observePub, { markPrefix, tapButton, drinkButton });
        const report = {
            at: new Date().toISOString(),
            checkout: execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("..", import.meta.url), encoding: "utf8" }).trim(),
            browser: browser.version(),
            channel: launchOptions.channel ?? null,
            executablePath: launchOptions.executablePath ?? null,
            os: `${platform()} ${release()} ${process.arch}`,
            node: process.version,
            viewport,
            ...options,
            visits: [],
            lifecycle: [],
        };

        async function visit(name, navigate) {
            const result = await profileVisit(page, network, name, navigate, timeout);
            report.visits.push(result);
            await writeFile(resolve(out, `${name}-waterfall.html`), waterfall(result));
            try {
                await page.screenshot({ path: resolve(out, `${name}.png`), timeout: 10_000 });
            } catch (cause) {
                result.screenshotError = cause.message;
            }
            process.stdout.write(`${name}: ${result.failurePhase ?? "Tap Line opened"}\n`);
            return result;
        }
        await visit("cold", (limit) => page.goto(url, { waitUntil: "commit", timeout: limit }));
        if (!options.coldOnly) await visit("warm", (limit) => page.reload({ waitUntil: "commit", timeout: limit }));

        for (let index = 0; index < options.revisits; index++) {
            const timeOrigin = await page.evaluate(() => performance.timeOrigin);
            const requestIndex = network.count();
            const visitName = `return-${index + 1}`;
            try {
                const posts = page.locator('header a[href="/posts/"], header a[href="/posts"]').first();
                await posts.evaluate(
                    (link) => {
                        if (link instanceof HTMLAnchorElement) link.click();
                    },
                    null,
                    { timeout },
                );
                await page.waitForURL((target) => /^\/posts\/?$/.test(target.pathname), { timeout });
                await page.locator(".beer-pub").waitFor({ state: "detached", timeout });
                const left = await page.evaluate(
                    (expected) => ({
                        sameDocument: performance.timeOrigin === expected,
                        remainingCanvases: document.querySelectorAll(".beer-pub canvas").length,
                    }),
                    timeOrigin,
                );
                const isSceneRequest = ({ kind }) => ["manifest", "HDR", "model"].includes(kind);
                const pubRequestsWhileLeaving = network.snapshot(requestIndex).filter(isSceneRequest);
                const pendingSceneRequests = network.snapshot().filter((request) => isSceneRequest(request) && request.endMs == null);
                const result = await visit(visitName, async () => {
                    await page.goBack({ waitUntil: "commit", timeout });
                    await page.waitForURL((target) => /^\/pub\/?$/.test(target.pathname), { timeout });
                });
                const returnState = await page.evaluate(
                    (expected) => ({
                        sameDocument: performance.timeOrigin === expected,
                        canvases: document.querySelectorAll(".beer-pub canvas").length,
                    }),
                    timeOrigin,
                );
                const passed =
                    left.sameDocument &&
                    !left.remainingCanvases &&
                    !pubRequestsWhileLeaving.length &&
                    !pendingSceneRequests.length &&
                    returnState.sameDocument &&
                    returnState.canvases === 1 &&
                    !result.error &&
                    !result.failurePhase;
                report.lifecycle.push({ visit: visitName, passed, left, pubRequestsWhileLeaving, pendingSceneRequests, returnState });
            } catch (cause) {
                report.lifecycle.push({ visit: visitName, passed: false, error: cause.message });
                break;
            }
        }
        report.instrumented = report.visits.some(({ marks }) => marks.length > 0);
        await writeFile(resolve(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
        if (options.trace) await saveTrace(session, resolve(out, "trace.json"));
        if (
            report.visits.some(({ error, failurePhase, screenshotError }) => error || failurePhase || screenshotError) ||
            report.lifecycle.some(({ passed }) => !passed)
        ) {
            process.exitCode = 1;
        }
    } finally {
        await browser.close();
    }
}

// Import this plugin only from a temporary Astro config used for a diagnostic build.
export function pubProfilePlugin() {
    const mark = (name, detail) => `performance.mark(${JSON.stringify(markPrefix + name)}${detail ? `, { detail: ${detail} }` : ""});`;
    const around = (name, line) => `${mark(`${name}:start`)} ${line} ${mark(`${name}:end`)}`;
    const manifestRequest = `const response = await fetch(\`\${assetBase}pub_manifest.json\`, { signal });`;
    const transforms = {
        "PubAssets.ts": [
            [manifestRequest, `${mark("manifest:start")} ${manifestRequest}`],
            [
                'if (manifest.version !== 1) throw new Error("Unsupported pub manifest version");',
                `if (manifest.version !== 1) throw new Error("Unsupported pub manifest version"); ${mark("manifest:end")}`,
            ],
        ],
        "PubEngine.ts": [
            [
                "const [assets, artwork] = await Promise.all([",
                `${mark("assets:start")} ${mark("artwork:start")} const [assets, artwork] = await Promise.all([`,
            ],
            [
                "loadPubAssets(signal, this.callbacks.onProgress),",
                `loadPubAssets(signal, this.callbacks.onProgress).then((result) => { ${mark("assets:end")} return result; }),`,
            ],
            [
                `artwork.src, signal))] as const),
            ),`,
                `artwork.src, signal))] as const),
            ).then((result) => { ${mark("artwork:end")} return result; }),`,
            ],
            ["const gltf = await parsePubModel(model);", around("GLB", "const gltf = await parsePubModel(model);")],
            [
                "const lightmap = pubLightmap(light, manifest.lightmap, anisotropy);",
                around("lightmap HDR", "const lightmap = pubLightmap(light, manifest.lightmap, anisotropy);"),
            ],
            [
                "const hdr = pubReflection(reflection, manifest.environment);",
                around("environment HDR", "const hdr = pubReflection(reflection, manifest.environment);"),
            ],
            ["const generator = new PMREMGenerator(this.renderer);", `${mark("PMREM:start")} const generator = new PMREMGenerator(this.renderer);`],
            ["this.scene.environment = this.environment.texture;", `this.scene.environment = this.environment.texture; ${mark("PMREM:end")}`],
            ["this.room = new PubRoom(", `${mark("room:start")} this.room = new PubRoom(`],
            [
                "this.resources.textures.delete(this.environment.texture);",
                `this.resources.textures.delete(this.environment.texture); ${mark("room:end")}`,
            ],
            ["this.draw(0, true);", around("first draw", "this.draw(0, true);")],
            ["this.bindInput();", `this.bindInput(); ${mark("input:bound")}`],
            [
                "this.renderer.render(this.scene, camera);",
                `this.renderer.render(this.scene, camera);
                if (initial) {
                    const { render, memory } = this.renderer.info;
                    ${mark("renderer", "{ calls: render.calls, triangles: render.triangles, textures: memory.textures }")}
                }`,
            ],
        ],
        "TextureComposer.ts": [
            ["const image = new Image();", `${mark("label:start", "{ src }")} const image = new Image();`],
            [
                "resolve(result);",
                `${mark("label:end", '{ src, outcome: result ? "loaded" : signal.aborted ? "cancelled" : "error" }')} resolve(result);`,
            ],
        ],
    };
    return {
        name: "pub-profile-stages",
        enforce: "pre",
        transform(source, id) {
            const file = id.match(/\/src\/lib\/pub\/scene\/([^/?]+)$/)?.[1];
            const replacements = transforms[file];
            if (!replacements) return null;
            for (const [before, after] of replacements) {
                if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) {
                    throw new Error(`Cannot instrument ${file}; expected one match for ${before}`);
                }
                source = source.replace(before, () => after);
            }
            return { code: source, map: null };
        },
    };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    await run();
}
