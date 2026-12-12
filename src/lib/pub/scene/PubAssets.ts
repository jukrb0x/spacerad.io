import {
    type BufferGeometry,
    DataTexture,
    EquirectangularReflectionMapping,
    LinearFilter,
    LinearMipmapLinearFilter,
    LinearSRGBColorSpace,
    type Material,
    Mesh,
    type Object3D,
    Texture,
} from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import type { PubStationId } from "../types";
import { HDR_STRIP_ROWS, unpackPubHDR } from "./PubHDR";

type XYZ = [number, number, number];
export type PubCameraId = PubStationId | "overview";
export type PubPose = { position: XYZ; target: XYZ; up: XYZ; verticalFovDegrees: number; near: number; far: number };

export type PubManifest = {
    version: number;
    model: string;
    cameras: Record<PubCameraId, PubPose>;
    inspectOffsets: Record<PubStationId, { position: XYZ; target: XYZ }>;
    doors: { node: string; axis: XYZ; position: XYZ; closedRadians: number; openRadians: number }[];
    coolerSlots: string[];
    coolerBackgroundStock: string;
    tapLenses: string[];
    chalkboardFace: string;
    lightmap: { uri: string; size: [number, number]; texCoord: number; flipY: boolean; meshes: string[] };
    environment: { uri: string; size: [number, number]; flipY: boolean };
    lookDevelopment: { exposureEV: number };
};

const assetBase = "/pub/";

async function download(uri: string, signal: AbortSignal, report: (fraction: number) => void) {
    const response = await fetch(assetBase + uri, { signal });
    if (!response.ok) throw new Error(`Could not open pub asset ${uri} (${response.status})`);
    const total = Number(response.headers.get("Content-Length"));
    if (!response.body || !total) {
        const data = await response.arrayBuffer();
        report(1);
        return data;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            report(Math.min(received / total, 1));
        }
    } finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    report(1);
    return bytes.buffer;
}

async function decodeLighting(buffer: ArrayBuffer, size: [number, number], signal: AbortSignal) {
    const bitmap = await createImageBitmap(new Blob([buffer], { type: "image/webp" }), { colorSpaceConversion: "none" });
    const canvas = document.createElement("canvas");
    try {
        signal.throwIfAborted();
        const [width, height] = size;
        if (bitmap.width !== width || bitmap.height !== height * 2) throw new Error("Invalid pub lighting dimensions");
        canvas.width = width;
        canvas.height = HDR_STRIP_ROWS;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("Could not read pub lighting");
        return unpackPubHDR(width, height, (y, count) => {
            context.drawImage(bitmap, 0, -y);
            return context.getImageData(0, 0, width, count).data;
        });
    } finally {
        bitmap.close();
        canvas.width = 0;
    }
}

export async function loadPubAssets(signal: AbortSignal, report: (fraction: number) => void) {
    const response = await fetch(`${assetBase}pub_manifest.json`, { signal });
    if (!response.ok) throw new Error("Could not open the pub manifest");
    const manifest: PubManifest = await response.json();
    if (manifest.version !== 1) throw new Error("Unsupported pub manifest version");
    const progress = [0, 0, 0];
    report(0.03);
    const get = (uri: string, index: number) =>
        download(uri, signal, (fraction) => {
            progress[index] = fraction;
            report(0.03 + (progress[0] + progress[1] + progress[2]) * 0.27);
        });
    const [model, light, reflection] = await Promise.all([
        get(manifest.model, 0).then((bytes) => {
            // Some hosts already serve the gzip file with Content-Encoding.
            const magic = new Uint8Array(bytes);
            if (magic[0] !== 0x1f || magic[1] !== 0x8b) return bytes;
            const compressed = new Response(bytes).body;
            if (!compressed) throw new Error("Missing pub model");
            return new Response(compressed.pipeThrough(new DecompressionStream("gzip"), { signal })).arrayBuffer();
        }),
        get(manifest.lightmap.uri, 1).then((bytes) => decodeLighting(bytes, manifest.lightmap.size, signal)),
        get(manifest.environment.uri, 2).then((bytes) => decodeLighting(bytes, manifest.environment.size, signal)),
    ]);
    return { manifest, model, light, reflection };
}

export function parsePubModel(buffer: ArrayBuffer) {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    return loader.parseAsync(buffer, assetBase);
}

export function parsePubHDR(buffer: ArrayBuffer, flipY: boolean) {
    const loader = new HDRLoader();
    const { data, width, height, type } = loader.parse(buffer);
    const texture = new DataTexture(data, width, height, undefined, type);
    texture.colorSpace = LinearSRGBColorSpace;
    texture.flipY = flipY;
    texture.minFilter = texture.magFilter = LinearFilter;
    texture.needsUpdate = true;
    return texture;
}

export function pubLightmap(buffer: ArrayBuffer, spec: PubManifest["lightmap"], anisotropy: number) {
    const texture = parsePubHDR(buffer, spec.flipY);
    texture.channel = spec.texCoord;
    texture.generateMipmaps = true;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.anisotropy = anisotropy;
    return texture;
}

export function pubReflection(buffer: ArrayBuffer, spec: PubManifest["environment"]) {
    const texture = parsePubHDR(buffer, spec.flipY);
    texture.mapping = EquirectangularReflectionMapping;
    return texture;
}

export class PubResources {
    readonly textures = new Set<Texture>();
    private readonly geometries = new Set<BufferGeometry>();
    private readonly materials = new Set<Material>();

    track(root: Object3D) {
        root.traverse((mesh) => {
            if (!(mesh instanceof Mesh)) return;
            this.geometries.add(mesh.geometry);
            for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
                this.materials.add(material);
                for (const value of Object.values(material)) {
                    if (value instanceof Texture) this.textures.add(value);
                }
            }
        });
    }

    dispose() {
        const bitmaps = new Set<ImageBitmap>();
        for (const texture of this.textures) {
            if (typeof ImageBitmap !== "undefined" && texture.image instanceof ImageBitmap) bitmaps.add(texture.image);
            texture.dispose();
        }
        for (const bitmap of bitmaps) bitmap.close();
        for (const material of this.materials) material.dispose();
        for (const geometry of this.geometries) geometry.dispose();
        this.textures.clear();
        this.materials.clear();
        this.geometries.clear();
    }
}
