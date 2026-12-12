import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { Box3, FloatType, Raycaster, SRGBColorSpace, Vector3 } from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { unpackPubHDR } from "../../src/lib/pub/scene/PubHDR.ts";
import { rasterizeAtlas } from "./pub_atlas.mjs";

const directory = resolve(process.argv[2] ?? "public/pub");
const manifest = JSON.parse(await readFile(resolve(directory, "pub_manifest.json"), "utf8"));
const model = process.argv[3] ?? manifest.model;
const payload = await readFile(resolve(directory, model));
const buffer = model.endsWith(".gz") ? gunzipSync(payload) : payload;
const bytes = Uint8Array.from(buffer);
assert.equal(buffer.toString("ascii", 0, 4), "glTF");
assert.equal(buffer.readUInt32LE(4), 2);
assert.equal(buffer.readUInt32LE(8), buffer.length);
const jsonLength = buffer.readUInt32LE(12);
assert.equal(buffer.toString("ascii", 16, 20), "JSON");
const document = JSON.parse(buffer.toString("utf8", 20, 20 + jsonLength));
const binStart = 28 + jsonLength;
assert.equal(buffer.toString("ascii", binStart - 4, binStart), "BIN\0");
for (const image of document.images) {
    assert(Number.isInteger(image.bufferView), "All textures must be embedded.");
}
for (const view of document.bufferViews) {
    for (const range of [view, view.extensions?.EXT_meshopt_compression, view.extensions?.KHR_meshopt_compression].filter(Boolean)) {
        assert((range.byteOffset ?? 0) + range.byteLength <= document.buffers[range.buffer].byteLength);
    }
}

// Three.js requests only local Blob URLs. Sharp supplies Node's missing image decoder.
globalThis.self = globalThis;
const loadBlob = globalThis.fetch;
globalThis.fetch = (url, options) => {
    const address = typeof url === "string" ? url : url.url;
    assert(address.startsWith("blob:"), `Unexpected external asset ${address}`);
    return loadBlob(url, options);
};
globalThis.createImageBitmap = async (blob) => {
    const { data, info } = await sharp(Buffer.from(await blob.arrayBuffer()))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
};

const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(bytes.buffer, "");
gltf.scene.updateMatrixWorld(true);
const nodes = new Map();
gltf.scene.traverse((obj) => {
    const index = gltf.parser.associations.get(obj)?.nodes;
    if (index !== undefined) nodes.set(document.nodes[index].name, obj);
});
const node = (name) => {
    assert(nodes.has(name), `Missing glTF node ${name}`);
    return nodes.get(name);
};
const meshChildren = (obj) => {
    const meshes = [];
    obj.traverse((child) => {
        if (child.isMesh) meshes.push(child);
    });
    return meshes;
};

function close(actual, expected, tolerance = 0.0002) {
    assert(new Vector3().fromArray(actual).distanceTo(new Vector3().fromArray(expected)) < tolerance, `Expected ${expected}, received ${actual}`);
}

for (const [key, pose] of Object.entries(manifest.cameras)) {
    const camera = node(pose.node);
    assert(camera.isPerspectiveCamera, key);
    close(camera.getWorldPosition(new Vector3()).toArray(), pose.position);
    const direction = new Vector3().fromArray(pose.target).sub(new Vector3().fromArray(pose.position)).normalize();
    close(camera.getWorldDirection(new Vector3()).toArray(), direction.toArray());
    assert(Math.abs(camera.fov - pose.verticalFovDegrees) < 0.001, `${key} FOV ${camera.fov} vs manifest ${pose.verticalFovDegrees}`);
}
assert.equal(manifest.coolerSlots.length, 12);
for (const name of manifest.coolerSlots) {
    assert.equal(node(name).children.length, 0);
}
assert.equal(manifest.tapLenses.length, 6);
for (const name of manifest.tapLenses) {
    const lens = node(name);
    assert(lens.isMesh && lens.geometry.hasAttribute("uv"));
    assert.equal(lens.geometry.hasAttribute("uv1"), false);
}
for (const { node: name, position, axis, openRadians } of manifest.doors) {
    const pivot = node(name);
    close(pivot.getWorldPosition(new Vector3()).toArray(), position);
    close(axis, [0, 1, 0]);
    assert(Math.abs(Math.abs(openRadians) - (105 * Math.PI) / 180) < 0.0001);
    const leaf = node(name.replace("_Pivot", ""));
    assert.equal(leaf.parent, pivot);
    const glass = meshChildren(leaf).find((mesh) => mesh.material.transmission === 1);
    assert(glass && glass.material.roughness === 0, `${name} needs clear zero-roughness glass`);
    for (const mesh of meshChildren(pivot)) assert.equal(mesh.geometry.hasAttribute("uv1"), false);
}
assert(meshChildren(node(manifest.coolerBackgroundStock)).length > 0);
assert(node(manifest.chalkboardFace).geometry.hasAttribute("uv"));
const inlay = node("JABRIEL_S_gold_leaf_crown_inlay");
const signHeight = new Box3().setFromObject(inlay, true).getSize(new Vector3()).y;
assert(signHeight >= 0.08 && signHeight <= 0.09, `Unexpected crown letter height ${signHeight} m`);
assert(!document.nodes.some(({ name }) => /pendant|Edison|ceiling_rose|Braided_fabric_flex/i.test(name)));
assert(node("Recessed_downlights_and_lighting_Dark_patinated_brass").isMesh);

const street = node("Soho_street_backdrop");
const glazing = node("Soho_window_glass");
for (const mesh of [street, glazing]) {
    assert(mesh.isMesh && !mesh.geometry.hasAttribute("uv1"));
    assert(!manifest.lightmap.meshes.includes(mesh.name));
}
assert(glazing.material.transparent && glazing.material.opacity > 0 && glazing.material.opacity <= 0.15);
assert.equal(glazing.material.transmission ?? 0, 0);
const streetMap = street.material.emissiveMap;
assert.equal(streetMap?.colorSpace, SRGBColorSpace);
assert(street.material.emissive.r >= 0.7 && street.material.emissive.r <= 0.85);
assert.equal(street.material.color.getHex(), 0);
const { mesh: streetMesh } = document.nodes.find(({ name }) => name === street.name);
const streetMaterial = document.materials[document.meshes[streetMesh].primitives[0].material];
const streetTexture = document.textures[streetMaterial.emissiveTexture.index];
const streetImage = document.images[streetTexture.extensions.EXT_texture_webp.source];
assert.equal(streetImage.mimeType, "image/webp");
const streetSize = new Box3().setFromObject(street, true).getSize(new Vector3());
assert(Math.abs(streetSize.z / streetSize.y - streetMap.image.width / streetMap.image.height) < 0.001);

const overview = node(manifest.cameras.overview.node);
const cameraPosition = overview.getWorldPosition(new Vector3());
const windowBounds = new Box3().setFromObject(glazing, true);
const windowRay = new Raycaster();
const windowSize = windowBounds.getSize(new Vector3());
const windowFrame = node("Room_shell_and_chalkboard_Ebonised_turned_oak");
const plaster = node("Room_shell_and_chalkboard_Weathered_painted_lime_plaster");
for (const row of [0.25, 0.75]) {
    for (const column of [0.125, 0.375, 0.625, 0.875]) {
        const pane = windowBounds.min.clone().add(new Vector3(0, row * windowSize.y, column * windowSize.z));
        windowRay.set(cameraPosition, pane.sub(cameraPosition).normalize());
        const [hit] = windowRay.intersectObjects([windowFrame, plaster, street]);
        assert(hit?.object === street, "A pane has no clear sightline out to the street");
    }
}
// The street must cover the whole opening from every corner of the overview drift envelope.
for (const y of [windowBounds.min.y, windowBounds.max.y]) {
    for (const z of [windowBounds.min.z, windowBounds.max.z]) {
        const corner = new Vector3(windowBounds.min.x, y, z);
        const frame = corner.clone().project(overview);
        assert(Math.abs(frame.x) < 1 && Math.abs(frame.y) < 1, "Window corner is outside the overview frame");
        for (const xOffset of [-0.04, 0.04]) {
            for (const yOffset of [-0.04, 0.04]) {
                for (const zOffset of [-0.04, 0.04]) {
                    const origin = cameraPosition.clone().add(new Vector3(xOffset, yOffset, zOffset));
                    windowRay.set(origin, corner.clone().sub(origin).normalize());
                    assert(windowRay.intersectObject(street).length, "Overview drift exposes a street backdrop edge");
                }
            }
        }
    }
}

const uvMeshes = new Set();
const expected = new Set(manifest.lightmap.meshes);
for (const [name, candidate] of nodes) {
    if (!candidate.userData.lightmap) continue;
    assert(expected.delete(name), `Unexpected lightmapped node ${name}`);
    assert.equal(candidate.userData.lightmapTexCoord, 1);
    for (const mesh of meshChildren(candidate)) {
        const uv = mesh.geometry.getAttribute("uv1");
        assert(uv && uv.count === mesh.geometry.getAttribute("position").count, `Missing UV2 on ${name}`);
        for (let i = 0; i < uv.count; i++) {
            for (const coordinate of [uv.getX(i), uv.getY(i)]) {
                assert(coordinate >= -0.00001 && coordinate <= 1.00001, `Out-of-range UV2 on ${name}`);
            }
        }
        uvMeshes.add(mesh);
    }
}
assert.equal(expected.size, 0, `Missing lightmapped nodes ${[...expected].join(", ")}`);

function atlasCoverage(meshes, size) {
    const mask = new Uint8Array(size * size);
    for (const mesh of meshes) {
        const uv = mesh.geometry.getAttribute("uv1");
        const indices = mesh.geometry.index;
        rasterizeAtlas(
            (i, channel) => (channel === 0 ? uv.getX(i) : uv.getY(i)),
            (i) => indices.getX(i),
            indices.count,
            size,
            (pixel) => {
                mask[pixel]++;
            },
        );
    }
    let covered = 0,
        overlap = 0;
    for (const sample of mask) {
        if (sample) covered++;
        if (sample > 1) overlap++;
    }
    return { covered, overlap };
}
const atlas = atlasCoverage(uvMeshes, manifest.lightmap.size[0]);
assert(atlas.covered > 2_000_000, "The static atlas leaves most of the lightmap empty.");
assert.equal(atlas.overlap, 0, "Overlapping lightmap texels");

const materials = new Set();
gltf.scene.traverse((obj) => {
    if (obj.isMesh) materials.add(obj.material);
});
const coat = [...materials].filter((material) => material.clearcoat > 0);
assert.equal(coat.length, 1);
assert(coat[0].clearcoatRoughnessMap);
assert.notEqual(coat[0].clearcoatRoughnessMap.source, coat[0].roughnessMap.source);
const finishes = [...materials].filter((material) => material.aoMap && material.roughnessMap && material.normalMap);
assert(finishes.length >= 10, `Only ${finishes.length} baked PBR finishes`);
const roughness = {};
for (const material of finishes) {
    assert.equal(material.aoMap.source, material.roughnessMap.source, material.name);
    assert.equal(material.metalnessMap.source, material.roughnessMap.source, material.name);
    const { data } = material.roughnessMap.image;
    let sum = 0;
    let sumSquared = 0;
    for (let i = 1; i < data.length; i += 4) {
        const sample = data[i] / 255;
        sum += sample;
        sumSquared += sample * sample;
    }
    const count = data.length / 4;
    const std = Math.sqrt(sumSquared / count - (sum / count) ** 2);
    assert(std > 0.006, `Flat roughness for ${material.name} (std ${std})`);
    roughness[material.name] = Number(std.toFixed(3));
}
const brass = [...materials].find((material) => material.name.includes("crevice oxide"));
assert(brass?.anisotropy > 0, "Brass anisotropy was not exported.");
gltf.scene.traverse((obj) => {
    if (obj.isMesh && obj.material.normalMap) assert(obj.geometry.hasAttribute("tangent"), obj.name);
});

const sizes = { [model]: payload.length };
for (const spec of [manifest.lightmap, manifest.environment]) {
    const file = await readFile(resolve(directory, spec.uri));
    sizes[spec.uri] = file.length;
    let input;
    if (spec.uri.endsWith(".webp")) {
        const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        assert.deepEqual([info.width, info.height], [spec.size[0], spec.size[1] * 2]);
        const stride = info.width * 4;
        input = unpackPubHDR(info.width, info.height / 2, (y, count) => data.subarray(y * stride, (y + count) * stride));
    } else {
        input = Uint8Array.from(file).buffer;
    }
    const hdr = new HDRLoader().setDataType(FloatType).parse(input);
    assert.deepEqual([hdr.width, hdr.height], spec.size, spec.uri);
    let peak = 0;
    let total = 0;
    for (let i = 0; i < hdr.data.length; i += 4) {
        peak = Math.max(peak, hdr.data[i], hdr.data[i + 1], hdr.data[i + 2]);
        total += hdr.data[i] + hdr.data[i + 1] + hdr.data[i + 2];
    }
    assert(Number.isFinite(total) && total > 100 && peak > 1, `Invalid HDR range for ${spec.uri}`);
    if (spec === manifest.lightmap) {
        const ray = new Raycaster();
        // Probe the same surfaces in world space if the overview lens changes.
        for (const [name, point] of [
            ["Room_shell_and_chalkboard_Weathered_painted_lime_plaster", [2.587, 1.524, 1.162]],
            ["Room_shell_and_chalkboard_Weathered_painted_lime_plaster", [1.52, 1.345, 1.162]],
            ["Bar_counter_Worn_oak_cabinet_panels", [1.782, 0.647, -0.52]],
            ["Bar_counter_Worn_oak_cabinet_panels", [0.74, 0.497, -0.519]],
            ["Bullnose_oak_plank_slab_with_drip_tray_recess", [-1.507, 1.06, -0.432]],
        ]) {
            ray.set(cameraPosition, new Vector3().fromArray(point).sub(cameraPosition).normalize());
            const [hit] = ray.intersectObject(node(name), true);
            assert(hit?.uv1, `Missing overview lightmap sample on ${name} at ${point}`);
            const v = spec.flipY ? 1 - hit.uv1.y : hit.uv1.y;
            const i = 4 * (Math.floor(v * hdr.height) * hdr.width + Math.floor(hit.uv1.x * hdr.width));
            const luma = 0.2126 * hdr.data[i] + 0.7152 * hdr.data[i + 1] + 0.0722 * hdr.data[i + 2];
            assert(luma > 0.025, `Black diffuse bake on ${name} at ${point} (${luma.toFixed(4)})`);
        }
    }
    console.log(spec.uri, `${hdr.width}×${hdr.height}`, `max ${peak.toFixed(2)}`);
}

const geometry = new Map();
gltf.scene.traverse((obj) => {
    if (obj.isMesh) geometry.set(obj.geometry, obj.geometry.index?.count ?? obj.geometry.attributes.position.count);
});
console.log(
    JSON.stringify(
        {
            sizes,
            extensions: document.extensionsUsed,
            triangles: [...geometry.values()].reduce((a, b) => a + b, 0) / 3,
            lightmappedMeshes: uvMeshes.size,
            atlas,
            roughness,
            brassDirectionMap: Boolean(brass.anisotropyMap),
        },
        null,
        2,
    ),
);
assert(buffer.length < 10_000_000, `GLB over 10 MB (${buffer.length} bytes)`);
