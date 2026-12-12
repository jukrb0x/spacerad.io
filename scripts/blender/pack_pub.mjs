// Compact the Blender GLB with the locally installed Meshopt encoder and Sharp.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { rasterizeAtlas } from "./pub_atlas.mjs";

const require = createRequire(import.meta.url);
const requireFromThreeTypes = createRequire(require.resolve("@types/three/package.json"));
const { MeshoptEncoder, MeshoptSimplifier } = await import(pathToFileURL(requireFromThreeTypes.resolve("meshoptimizer")).href);
await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);

const [input, output] = process.argv.slice(2);
assert(input && output, "Usage: node scripts/blender/pack_pub.mjs blender.glb production.glb.gz");
const source = await readFile(input);
const jsonLength = source.readUInt32LE(12);
const gltf = JSON.parse(source.toString("utf8", 20, 20 + jsonLength));
assert.equal(source.toString("ascii", 0, 4), "glTF");
const binary = source.subarray(28 + jsonLength);
const sourceAccessors = gltf.accessors;
const sourceViews = gltf.bufferViews;
const extension = "EXT_meshopt_compression";
const parts = [];
let length = 0;
let fallbackLength = 0;
gltf.bufferViews = [];
gltf.accessors = [];

function append(bytes) {
    const offset = length;
    const pad = (4 - (bytes.length % 4)) % 4;
    parts.push(bytes, Buffer.alloc(pad));
    length += bytes.length + pad;
    return offset;
}

function viewBytes(view) {
    assert.equal(view.buffer, 0);
    return binary.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
}

function accessorBytes(index) {
    const info = sourceAccessors[index];
    const view = sourceViews[info.bufferView];
    const packed = view.extensions?.[extension];
    assert.equal(info.byteOffset ?? 0, 0);
    if (!packed) return Uint8Array.from(viewBytes(view));
    const raw = new Uint8Array(view.byteLength);
    MeshoptDecoder.decodeGltfBuffer(raw, packed.count, packed.byteStride, viewBytes(packed), packed.mode, packed.filter ?? "NONE");
    return raw;
}

function meshoptAccessor(data, count, stride, type, componentType, mode, options = {}) {
    const { filter, normalized, min, max } = options;
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const encoded =
        mode === "ATTRIBUTES"
            ? MeshoptEncoder.encodeVertexBufferLevel(bytes, count, stride, 3, 0)
            : MeshoptEncoder.encodeGltfBuffer(bytes, count, stride, mode);
    const byteOffset = append(encoded);
    const index = gltf.bufferViews.length;
    gltf.bufferViews.push({
        buffer: 1,
        byteOffset: fallbackLength,
        byteLength: bytes.length,
        byteStride: mode === "ATTRIBUTES" ? stride : undefined,
        target: mode === "ATTRIBUTES" ? 34962 : 34963,
        extensions: {
            [extension]: {
                buffer: 0,
                byteOffset,
                byteLength: encoded.length,
                count,
                byteStride: stride,
                mode,
                filter,
            },
        },
    });
    fallbackLength += (bytes.length + 3) & ~3;
    gltf.accessors.push({ bufferView: index, count, type, componentType, normalized, min, max });
    return gltf.accessors.length - 1;
}

function floats(index) {
    const source = sourceAccessors[index];
    assert.equal(source.componentType, 5126);
    return new Float32Array(accessorBytes(index).buffer);
}

function compactAttribute(name, data, components, count, exactUv) {
    if (name === "NORMAL" || name === "TANGENT") {
        const vectors = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) {
            for (let j = 0; j < components; j++) vectors[i * 4 + j] = data[i * components + j];
        }
        const packed = MeshoptEncoder.encodeFilterOct(vectors, count, 8, 12);
        return meshoptAccessor(packed, count, 8, `VEC${components}`, 5122, "ATTRIBUTES", { filter: "OCTAHEDRAL", normalized: true });
    }
    if (!exactUv && name.startsWith("TEXCOORD_") && data.every((value) => value >= -0.00001 && value <= 1.00001)) {
        const uv = Uint16Array.from(data, (value) => Math.round(Math.min(1, Math.max(0, value)) * 65535));
        return meshoptAccessor(uv, count, 4, "VEC2", 5123, "ATTRIBUTES", { normalized: true });
    }
    const options = {};
    if (name === "POSITION") {
        options.min = [Infinity, Infinity, Infinity];
        options.max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < data.length; i++) {
            const channel = i % 3;
            options.min[channel] = Math.min(options.min[channel], data[i]);
            options.max[channel] = Math.max(options.max[channel], data[i]);
        }
        options.filter = "EXPONENTIAL";
        data = MeshoptEncoder.encodeFilterExp(data, count, 12, 13, "SharedVector");
    }
    return meshoptAccessor(data, count, components * 4, `VEC${components}`, 5126, "ATTRIBUTES", options);
}

function hasTexture(material) {
    const pbr = material.pbrMetallicRoughness ?? {};
    return (
        Object.keys(pbr).some((key) => key.endsWith("Texture")) ||
        Object.keys(material).some((key) => key.endsWith("Texture")) ||
        Object.values(material.extensions ?? {}).some((entry) => Object.keys(entry).some((key) => key.endsWith("Texture")))
    );
}

const lightmapSize = 2048;
const covered = new Uint8Array(lightmapSize * lightmapSize);
function retainChartCoverage(uv, indices, quantize) {
    const touched = [];
    let valid = true;
    const uvAt = (i, channel) => {
        const value = uv[i * 2 + channel];
        return quantize ? Math.round(Math.min(1, Math.max(0, value)) * 65535) / 65535 : value;
    };
    rasterizeAtlas(
        uvAt,
        (i) => indices[i],
        indices.length,
        lightmapSize,
        (pixel) => {
            if (covered[pixel]) valid = false;
            else {
                covered[pixel] = 1;
                touched.push(pixel);
            }
        },
    );
    if (!valid) for (const pixel of touched) covered[pixel] = 0;
    return valid;
}

let triangles = 0;
for (const mesh of gltf.meshes) {
    for (const primitive of mesh.primitives) {
        assert((primitive.mode ?? 4) === 4 && primitive.indices !== undefined);
        const sourceAttrs = { ...primitive.attributes };
        const material = gltf.materials[primitive.material];
        const tangent = material.normalTexture || material.extensions?.KHR_materials_anisotropy;
        if (!tangent) delete sourceAttrs.TANGENT;
        if (sourceAttrs.TEXCOORD_1 !== undefined && !hasTexture(material) && !mesh.name?.startsWith("Chalkboard_Face")) {
            sourceAttrs.TEXCOORD_0 = sourceAttrs.TEXCOORD_1;
        }

        const indexBytes = accessorBytes(primitive.indices);
        const indexData =
            sourceAccessors[primitive.indices].componentType === 5125
                ? new Uint32Array(indexBytes.buffer)
                : Uint32Array.from(new Uint16Array(indexBytes.buffer));
        const sourcePositions = floats(sourceAttrs.POSITION);
        const sourceNormals = floats(sourceAttrs.NORMAL);
        let indices = indexData;
        const lightIndex = sourceAttrs.TEXCOORD_1;
        const light = lightIndex === undefined ? null : floats(lightIndex);
        let exactLightUv = false;
        let accepted = !light;

        // Keep chart borders and weight both material and lightmap UVs during collapse.
        if (light && indexData.length > 3600 && !mesh.name?.startsWith("Chalkboard")) {
            const finish = sourceAttrs.TEXCOORD_0 !== lightIndex && hasTexture(material) ? floats(sourceAttrs.TEXCOORD_0) : null;
            const stride = finish ? 7 : 5;
            const attributes = new Float32Array((sourcePositions.length / 3) * stride);
            for (let i = 0; i < sourcePositions.length / 3; i++) {
                attributes.set(sourceNormals.subarray(i * 3, i * 3 + 3), i * stride);
                attributes.set(light.subarray(i * 2, i * 2 + 2), i * stride + 3);
                if (finish) attributes.set(finish.subarray(i * 2, i * 2 + 2), i * stride + 5);
            }
            const weights = finish ? [0.2, 0.2, 0.2, 1.2, 1.2, 1.5, 1.5] : [0.15, 0.15, 0.15, 0.7, 0.7];
            for (const scale of [1, 0.7, 0.45, 0.25, 0.125]) {
                const target = Math.round((indexData.length * (finish ? 0.4 : 0.17)) / 3) * 3;
                const [trial] = MeshoptSimplifier.simplifyWithAttributes(
                    indexData,
                    sourcePositions,
                    3,
                    attributes,
                    stride,
                    weights,
                    null,
                    target,
                    scale * (finish ? 0.0017 : 0.004),
                    ["LockBorder"],
                );
                exactLightUv = !retainChartCoverage(light, trial, true);
                if (!exactLightUv || retainChartCoverage(light, trial, false)) {
                    indices = trial;
                    accepted = true;
                    break;
                }
            }
        }
        if (!accepted) {
            exactLightUv = !retainChartCoverage(light, indices, true);
            assert(!exactLightUv || retainChartCoverage(light, indices, false), `Overlapping source UV2 in ${mesh.name}`);
        }

        const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, true);
        const typedIndices = unique <= 65536 ? Uint16Array.from(indices) : indices;
        primitive.indices = meshoptAccessor(
            typedIndices,
            typedIndices.length,
            typedIndices.BYTES_PER_ELEMENT,
            "SCALAR",
            unique <= 65536 ? 5123 : 5125,
            "TRIANGLES",
        );
        triangles += indices.length / 3;
        primitive.attributes = {};
        const written = new Map();
        for (const [name, index] of Object.entries(sourceAttrs)) {
            if (written.has(index)) {
                primitive.attributes[name] = written.get(index);
                continue;
            }
            const values = name === "POSITION" ? sourcePositions : name === "NORMAL" ? sourceNormals : floats(index);
            const components = values.length / sourceAccessors[index].count;
            const arranged = new Float32Array(unique * components);
            for (let i = 0; i < remap.length; i++) {
                if (remap[i] >= unique) continue;
                for (let j = 0; j < components; j++) arranged[remap[i] * components + j] = values[i * components + j];
            }
            const accessor = compactAttribute(name, arranged, components, unique, exactLightUv && index === lightIndex);
            primitive.attributes[name] = accessor;
            written.set(index, accessor);
        }
    }
}

const dataImages = new Set();
function textureImage(index) {
    const texture = gltf.textures[index];
    return texture.extensions?.EXT_texture_webp?.source ?? texture.source;
}
for (const material of gltf.materials) {
    for (const info of [
        material.normalTexture,
        material.occlusionTexture,
        material.pbrMetallicRoughness?.metallicRoughnessTexture,
        material.extensions?.KHR_materials_anisotropy?.anisotropyTexture,
        material.extensions?.KHR_materials_clearcoat?.clearcoatRoughnessTexture,
        material.extensions?.KHR_materials_clearcoat?.clearcoatNormalTexture,
    ]) {
        if (info) dataImages.add(textureImage(info.index));
    }
}
let textureBytes = 0;
for (const [index, image] of gltf.images.entries()) {
    const original = viewBytes(sourceViews[image.bufferView]);
    // Keep normal maps at their original resolution and keep roughness breakup in the ORM G channel.
    let compressed = original;
    if (image.name === "london_street_night" && image.mimeType === "image/webp") {
        const candidate = await sharp(original)
            .resize({ width: 896, withoutEnlargement: true })
            .webp({ quality: 84, effort: 6, smartSubsample: true })
            .toBuffer();
        if (candidate.length < original.length) compressed = candidate;
    } else if (dataImages.has(index) && original.length > 55_000 && image.mimeType === "image/webp") {
        const roughness = image.name?.endsWith("_ORM");
        const normal = image.name?.endsWith("_Normal");
        const sourceImage = sharp(original);
        if (roughness) {
            // Keep the tap bridge's fine highlights at the original brass resolution.
            let width = 384;
            if (image.name.startsWith("Brushed_brass_")) width = 1536;
            else if (image.name.startsWith("Worn_lacquered_oak_plank_bar_top_")) width = 1024;
            else if (/^(Oiled_cabinet_oak|Worn_oak_cabinet_panels|Water-spotted_brushed_stainless_steel)_/.test(image.name)) width = 480;
            sourceImage.resize({ width, withoutEnlargement: true });
        } else if (/^(Oiled_cabinet_oak|Worn_stained_plank_floor|Weathered_painted_lime_plaster|Smoke-aged_ceiling_plaster)_/.test(image.name)) {
            sourceImage.resize({ width: image.name.startsWith("Oiled_cabinet_oak") ? 1024 : 768, withoutEnlargement: true });
        } else if (image.name?.endsWith("_Anisotropy")) {
            sourceImage.resize({ width: 768, withoutEnlargement: true });
        } else if (/^(Matte_charcoal_powder-coated_steel|Uncoated_worn_backbar_worktop)_/.test(image.name)) {
            sourceImage.resize({ width: 640, withoutEnlargement: true });
        }
        let candidate;
        if (roughness) {
            const { data, info } = await sourceImage.removeAlpha().raw().toBuffer({ resolveWithObject: true });
            assert.equal(info.channels, 3);
            for (let i = 0; i < data.length; i += 3) {
                data[i] = Math.min(255, Math.round(data[i] / 16) * 16);
                data[i + 1] = Math.min(255, Math.round(data[i + 1] / 4) * 4);
                data[i + 2] = Math.min(255, Math.round(data[i + 2] / 8) * 8);
            }
            candidate = await sharp(data, { raw: info }).webp({ lossless: true, effort: 6 }).toBuffer();
        } else {
            candidate = await sourceImage.webp({ quality: normal ? 94 : 90, effort: 6, smartSubsample: true }).toBuffer();
        }
        if (candidate.length < original.length) compressed = candidate;
    }
    const offset = append(compressed);
    image.bufferView = gltf.bufferViews.length;
    gltf.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: compressed.length });
    textureBytes += compressed.length;
}
gltf.buffers = [{ byteLength: length }, { byteLength: fallbackLength, extensions: { [extension]: { fallback: true } } }];
for (const key of ["extensionsUsed", "extensionsRequired"]) {
    gltf[key] = [...new Set([...(gltf[key] ?? []), extension, "KHR_mesh_quantization"])];
}

const json = Buffer.from(JSON.stringify(gltf));
const jsonPad = (4 - (json.length % 4)) % 4;
const header = Buffer.alloc(20);
header.write("glTF");
header.writeUInt32LE(2, 4);
header.writeUInt32LE(28 + json.length + jsonPad + length, 8);
header.writeUInt32LE(json.length + jsonPad, 12);
header.write("JSON", 16);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(length);
binHeader.write("BIN\0", 4);
const result = Buffer.concat([header, json, Buffer.alloc(jsonPad, 32), binHeader, ...parts]);
const payload = output.endsWith(".gz") ? gzipSync(result, { level: 9 }) : result;
await writeFile(output, payload);
console.log({ inputBytes: source.length, outputBytes: payload.length, textureBytes, triangles });
