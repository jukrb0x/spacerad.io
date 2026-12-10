import { CanvasTexture, SRGBColorSpace } from "three";
import type { UILanguage } from "../../../i18n/language";
import type { PubDrink } from "../types";

function canvasTexture(width: number, height: number) {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas textures are unavailable");
    context.scale(canvas.width / width, canvas.height / height);
    context.imageSmoothingQuality = "high";
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    return { context, texture };
}

export function loadArtwork(src: string, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise<HTMLImageElement | undefined>((resolve) => {
        const image = new Image();
        const finish = (result?: HTMLImageElement) => {
            signal.removeEventListener("abort", abort);
            image.onload = image.onerror = null;
            resolve(result);
        };
        const abort = () => {
            finish();
            image.removeAttribute("src");
        };
        signal.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image);
        image.onerror = () => finish();
        image.src = src;
    });
}

export function artworkTexture(drink: PubDrink, surface: "lens" | { aspect: number }, image?: HTMLImageElement) {
    const lens = surface === "lens";
    const height = 384;
    const width = lens ? height : Math.round(height * surface.aspect);
    const { context, texture } = canvasTexture(width, height);
    const crop = drink.artwork?.crop;
    context.fillStyle = lens ? "#e5d6ba" : "#eee0bc";
    context.fillRect(0, 0, width, height);
    if (lens && crop?.round) {
        context.beginPath();
        context.arc(width / 2, height / 2, width / 2, 0, Math.PI * 2);
        context.clip();
    }
    if (image && lens && crop) {
        context.drawImage(image, (crop.left * width) / 100, (crop.top * height) / 100, crop.scale * width, (crop.height ?? crop.scale) * height);
    } else if (image) {
        const margin = lens ? 0.91 : 0.88;
        const scale = Math.min((width * margin) / image.naturalWidth, (height * margin) / image.naturalHeight);
        const w = image.naturalWidth * scale;
        const h = image.naturalHeight * scale;
        context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    } else {
        context.fillStyle = "#392d21";
        context.font = "600 42px Georgia, serif";
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(drink.title, width / 2, height / 2, width * 0.84);
    }
    texture.flipY = !lens;
    return texture;
}

export function contactShadowTexture() {
    const { context, texture } = canvasTexture(64, 64);
    const fade = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    fade.addColorStop(0, "black");
    fade.addColorStop(0.4, "rgb(0 0 0 / 0.65)");
    fade.addColorStop(1, "transparent");
    context.fillStyle = fade;
    context.fillRect(0, 0, 64, 64);
    return texture;
}

const BOARD_WIDTH = 640;
const BOARD_HEIGHT = 1020;
const ROW_START = 0.3;
const ROW_HEIGHT = 0.135;
export const boardRowAt = (v: number) => Math.floor((v - ROW_START) / ROW_HEIGHT);
export const boardRowCenter = (index: number) => ROW_START + (index + 0.5) * ROW_HEIGHT;

export function chalkboardTexture() {
    const { context, texture } = canvasTexture(BOARD_WIDTH, BOARD_HEIGHT);
    texture.flipY = false;
    const slate = context.createLinearGradient(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
    slate.addColorStop(0, "#333935");
    slate.addColorStop(0.54, "#252e2a");
    slate.addColorStop(1, "#1c2420");

    const draw = (drinks: PubDrink[], language: UILanguage) => {
        context.fillStyle = slate;
        context.fillRect(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
        let seed = 193;
        const random = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        for (let i = 0; i < 230; i++) {
            context.fillStyle = i % 3 ? "rgb(218 221 198 / 0.019)" : "rgb(0 0 0 / 0.035)";
            context.beginPath();
            context.ellipse(random() * BOARD_WIDTH, random() * BOARD_HEIGHT, 15 + random() * 92, 0.4 + random() * 4, -0.075, 0, Math.PI * 2);
            context.fill();
        }
        context.fillStyle = "#e7dac1";
        context.textAlign = "center";
        context.font = language === "zh" ? "600 57px sans-serif" : "italic 62px Georgia, serif";
        context.fillText(language === "zh" ? "本店酒单" : "House Pours", BOARD_WIDTH / 2, 198, 510);
        context.strokeStyle = "rgb(219 204 162 / 0.54)";
        context.lineWidth = 2;
        context.beginPath();
        context.moveTo(59, 226);
        context.quadraticCurveTo(326, 236, 578, 228);
        context.stroke();
        context.textAlign = "left";
        for (const [index, drink] of drinks.entries()) {
            const y = boardRowCenter(index) * BOARD_HEIGHT;
            context.font = "39px Georgia, serif";
            context.fillStyle = "#e2d8c0";
            context.fillText(drink.title, 62, y - 4, 514);
            const fact = drink.facts[0];
            if (fact) {
                context.font = "26px sans-serif";
                context.fillStyle = "#b9ab88";
                context.fillText(fact.value[language], 63, y + 39, 514);
            }
        }
        for (let i = 0; i < 10000; i++) {
            context.fillStyle = i % 4 ? "rgb(21 28 24 / 0.2)" : "rgb(235 219 188 / 0.17)";
            context.fillRect(random() * BOARD_WIDTH, random() * BOARD_HEIGHT, 0.5 + random() * 2, 0.5 + random());
        }
        texture.needsUpdate = true;
    };
    return { texture, draw };
}
