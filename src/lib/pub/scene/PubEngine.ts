import {
    AgXToneMapping,
    Color,
    FrontSide,
    HemisphereLight,
    MathUtils,
    Mesh,
    MeshPhysicalMaterial,
    type Object3D,
    type PerspectiveCamera,
    PMREMGenerator,
    Raycaster,
    Scene,
    SRGBColorSpace,
    type Texture,
    Timer,
    Vector2,
    Vector3,
    WebGLRenderer,
    type WebGLRenderTarget,
} from "three";
import type { UILanguage } from "../../../i18n/language";
import type { PubCallbacks, PubEngineState, PubItems, PubTarget } from "../types";
import { loadPubAssets, type PubManifest, PubResources, parsePubModel, pubLightmap, pubReflection } from "./PubAssets";
import { overviewPanAspect, PubCamera } from "./PubMotion";
import { PubRoom } from "./PubRoom";
import { createTapScene, type TapNotify, type TapScene } from "./TapScene";
import { loadArtwork } from "./TextureComposer";

const mobileHUD = "(max-width: 740px)";
const dragThreshold = { pan: 8, rotate: 4 };
const backBarGlass = ["Oak_gantry_and_display_bays_Polished_drinking_glass", "Gantry_return_Polished_drinking_glass"];

function upgradeBackBarGlass(model: Object3D, environment: Texture) {
    const glassware = backBarGlass.map((name) => model.getObjectByName(name)).filter((node): node is Mesh => node instanceof Mesh);
    if (!glassware.length) return;
    const glass = new MeshPhysicalMaterial({
        color: "#eef4ef",
        roughness: 0.03,
        metalness: 0,
        transparent: true,
        opacity: 0.11,
        clearcoat: 1,
        clearcoatRoughness: 0.03,
        ior: 1.52,
        specularIntensity: 1,
        envMap: environment,
        envMapIntensity: 2.4,
        depthWrite: false,
        side: FrontSide,
    });
    for (const mesh of glassware) mesh.material = glass;
}

type Drag = { kind: keyof typeof dragThreshold; id: number; x: number; y: number; time: number; distance: number };

export class PubEngine {
    private tap?: TapScene;
    private transition?: { from: PerspectiveCamera; frame: PerspectiveCamera; start: number };
    private readonly controller = new AbortController();
    private readonly scene = new Scene();
    private readonly resources = new PubResources();
    private readonly timer = new Timer();
    private readonly raycaster = new Raycaster();
    private readonly pointer = new Vector2();
    private readonly parallax = new Vector2();
    private readonly anchor = new Vector3();
    private readonly projection = new Vector3();
    private readonly focus = new Vector3();
    private readonly spin = new Vector2();
    private readonly angularVelocity = new Vector2();
    private readonly renderer: WebGLRenderer;
    private manifest?: PubManifest;
    private room?: PubRoom;
    private rig?: PubCamera;
    private environment?: WebGLRenderTarget;
    private observer?: ResizeObserver;
    private drag?: Drag;
    private state: PubEngineState = { level: "overview" };
    private language: UILanguage = "en";
    private hovered: PubTarget | null = null;
    private ignoreClick = false;
    private dirty = true;
    private moving = false;
    private width = 1;
    private height = 1;
    private mobile = false;
    private pannable = false;

    constructor(
        private readonly canvas: HTMLCanvasElement,
        private readonly callbacks: PubCallbacks,
        private reducedMotion: boolean,
    ) {
        this.renderer = new WebGLRenderer({ canvas, antialias: true });
        this.renderer.toneMapping = AgXToneMapping;
        this.renderer.outputColorSpace = SRGBColorSpace;
        this.renderer.transmissionResolutionScale = 1;
        this.scene.background = new Color("#171713");
        this.scene.add(new HemisphereLight("#eeecdf", "#827261", 0.54));
        canvas.addEventListener("webglcontextlost", this.callbacks.onUnavailable, { signal: this.controller.signal });
    }

    async open(items: PubItems) {
        const { signal } = this.controller;
        const [assets, artwork] = await Promise.all([
            loadPubAssets(signal, this.callbacks.onProgress),
            Promise.all(
                Object.values(items)
                    .flat()
                    .map(async ({ id, artwork }) => [id, artwork && (await loadArtwork(artwork.src, signal))] as const),
            ),
        ]);
        const { manifest, model, reflection, light } = assets;
        signal.throwIfAborted();
        const gltf = await parsePubModel(model);
        for (const scene of gltf.scenes) this.resources.track(scene);
        // Embedded image decoding can finish after a route swap.
        if (signal.aborted) {
            this.resources.dispose();
            signal.throwIfAborted();
        }

        this.manifest = manifest;
        this.scene.add(gltf.scene);
        this.renderer.toneMappingExposure = 2 ** manifest.lookDevelopment.exposureEV;
        const anisotropy = this.renderer.capabilities.getMaxAnisotropy();
        const lightmap = pubLightmap(light, manifest.lightmap, anisotropy);
        this.resources.textures.add(lightmap);
        const hdr = pubReflection(reflection, manifest.environment);
        try {
            const generator = new PMREMGenerator(this.renderer);
            try {
                this.environment = generator.fromEquirectangular(hdr);
                this.scene.environment = this.environment.texture;
            } finally {
                generator.dispose();
            }
        } finally {
            hdr.dispose();
        }
        try {
            this.room = new PubRoom(gltf.scene, manifest, items, new Map(artwork), lightmap, this.environment.texture, this.resources);
            upgradeBackBarGlass(gltf.scene, this.environment.texture);
            this.room.setLanguage(this.language);
        } finally {
            this.resources.track(gltf.scene);
            this.resources.textures.delete(this.environment.texture);
        }
        for (const texture of this.resources.textures) texture.anisotropy = anisotropy;
        this.callbacks.onProgress(0.95);

        this.rig = new PubCamera(manifest);
        this.resize();
        this.draw(0, true);
        this.timer.connect(document);
        this.observer = new ResizeObserver(this.resize);
        this.observer.observe(this.canvas);
        window.addEventListener("resize", this.resize, { signal });
        this.bindInput();
        this.renderer.setAnimationLoop(this.tick);
    }

    enterTapLine(notify: TapNotify) {
        if (!this.room || !this.rig) throw new Error("The pub is not ready");
        this.beginCameraMove();
        const camera = this.rig.camera;
        const game = createTapScene(this.scene, camera, this.room.tapPositions(), notify, () => {
            this.dirty = true;
        });
        this.tap = game;
        this.dirty = true;
        return game;
    }

    exitTapLine() {
        if (!this.tap) return;
        this.beginCameraMove();
        this.rig?.camera.clearViewOffset();
        this.tap.dispose();
        this.tap = undefined;
        this.dirty = true;
    }

    private beginCameraMove() {
        const from = this.transition?.frame ?? this.rig?.camera;
        this.transition =
            from && !this.reducedMotion && !this.controller.signal.aborted
                ? { from: from.clone(), frame: from.clone(), start: performance.now() }
                : undefined;
    }

    private render(camera: PerspectiveCamera) {
        const move = this.transition;
        if (move && !this.reducedMotion) {
            const t = MathUtils.smoothstep(performance.now() - move.start, 0, 490);
            if (t < 1) {
                const { from, frame } = move;
                frame.position.lerpVectors(from.position, camera.position, t);
                frame.quaternion.slerpQuaternions(from.quaternion, camera.quaternion, t);
                // Blend the lens shift too, so the bar stays in frame on portrait displays.
                const elements = frame.projectionMatrix.elements;
                for (let i = 0; i < elements.length; i++)
                    elements[i] = MathUtils.lerp(from.projectionMatrix.elements[i], camera.projectionMatrix.elements[i], t);
                frame.projectionMatrixInverse.copy(frame.projectionMatrix).invert();
                this.moving = true;
                this.renderer.render(this.scene, frame);
                return;
            }
        }
        this.transition = undefined;
        this.renderer.render(this.scene, camera);
    }

    setState(next: PubEngineState) {
        if (this.drag) this.ignoreClick = true;
        this.cancelDrag();
        this.spin.set(0, 0);
        this.angularVelocity.set(0, 0);
        this.state = next;
        this.syncPannable();
        this.room?.setState(next);
        this.highlight(null);
        this.dirty = true;
    }

    setReducedMotion(reduced: boolean) {
        this.reducedMotion = reduced;
        if (reduced) this.angularVelocity.set(0, 0);
        this.dirty = true;
    }

    drinkPosition(target: PubTarget) {
        if (!this.room || !this.rig) return;
        const point = this.room.targetPosition(target, this.projection);
        const camera = this.rig.camera;
        const scale = this.height / (2 * Math.tan(MathUtils.degToRad(camera.fov) / 2) * camera.position.distanceTo(point));
        point.project(camera);
        return { x: ((1 + point.x) * this.width) / 2, y: ((1 - point.y) * this.height) / 2, scale };
    }

    setLanguage(language: UILanguage) {
        this.language = language;
        this.room?.setLanguage(language);
        this.dirty = true;
    }

    highlight(target: PubTarget | null) {
        const cursor = this.drag ? "grabbing" : target ? "pointer" : this.pannable || this.canRotate() ? "grab" : "";
        if (this.canvas.style.cursor !== cursor) this.canvas.style.cursor = cursor;
        if (this.hovered?.station === target?.station && this.hovered?.drinkId === target?.drinkId) return;
        this.hovered = target;
        this.positionHint();
        this.callbacks.onHover(target);
    }

    dispose() {
        if (this.controller.signal.aborted) return;
        this.controller.abort();
        this.cancelDrag();
        this.renderer.setAnimationLoop(null);
        this.observer?.disconnect();
        this.exitTapLine();
        this.timer.dispose();
        this.resources.dispose();
        this.scene.environment = null;
        this.environment?.dispose();
        this.scene.clear();
        this.renderer.dispose();
        this.renderer.forceContextLoss();
        this.canvas.style.removeProperty("cursor");
    }

    private readonly resize = () => {
        this.width = Math.max(1, this.canvas.clientWidth);
        this.height = Math.max(1, this.canvas.clientHeight);
        this.mobile = matchMedia(mobileHUD).matches;
        this.syncPannable();
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        if (this.renderer.getPixelRatio() !== pixelRatio) this.renderer.setPixelRatio(pixelRatio);
        this.renderer.setSize(this.width, this.height, false);
        this.tap?.resize();
        this.dirty = true;
    };

    private canRotate() {
        return this.state.level === "inspect" && this.state.station === "fridge";
    }

    private syncPannable() {
        const pannable = this.state.level === "overview" && (this.mobile || this.width / this.height < overviewPanAspect);
        if (this.pannable === pannable) return;
        this.pannable = pannable;
        if (!pannable) {
            if (this.drag?.kind === "pan") {
                this.ignoreClick = true;
                this.cancelDrag();
            }
            this.angularVelocity.set(0, 0);
            this.rig?.resetPan();
        }
        this.highlight(null);
        this.callbacks.onPannableChange(pannable);
    }

    private cancelDrag() {
        if (!this.drag) return;
        const { id } = this.drag;
        this.drag = undefined;
        if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    }

    private bindInput() {
        const { signal } = this.controller;
        this.canvas.addEventListener(
            "pointerdown",
            (event) => {
                if (this.drag || !event.isPrimary || event.button !== 0) return;
                this.ignoreClick = false;
                if (!this.pannable) {
                    if (!this.canRotate()) return;
                    if (this.mobile && event.clientY - this.canvas.getBoundingClientRect().top >= this.height * 0.45) return;
                }
                this.drag = {
                    kind: this.pannable ? "pan" : "rotate",
                    id: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    time: event.timeStamp,
                    distance: 0,
                };
                this.angularVelocity.set(0, 0);
                this.canvas.setPointerCapture(event.pointerId);
                this.highlight(null);
            },
            { signal },
        );

        this.canvas.addEventListener(
            "pointermove",
            (event) => {
                const drag = this.drag;
                if (drag?.id === event.pointerId) this.moveDrag(event, drag);
            },
            { signal },
        );

        window.addEventListener(
            "pointermove",
            (event) => {
                if (!event.isPrimary || event.pointerType === "touch" || this.drag) return;
                if (event.target !== this.canvas) {
                    this.highlight(null);
                    return;
                }
                this.updatePointer(event);
                this.parallax.copy(this.pointer).clampScalar(-1, 1);
                this.highlight(this.canRotate() ? null : this.pick());
            },
            { signal, passive: true },
        );

        const endDrag = (event: PointerEvent) => {
            const drag = this.drag;
            if (drag?.id !== event.pointerId) return;
            const released = event.type === "pointerup";
            if (released && drag.kind === "pan") this.moveDrag(event, drag);
            this.ignoreClick = !released || drag.distance > dragThreshold[drag.kind];
            if (!this.ignoreClick || this.reducedMotion || event.timeStamp - drag.time > 80 || !released) {
                this.angularVelocity.set(0, 0);
            }
            this.cancelDrag();
            this.highlight(null);
        };
        for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) this.canvas.addEventListener(event, endDrag, { signal });
        this.canvas.addEventListener("pointerleave", () => this.highlight(null), { signal });
        this.canvas.addEventListener(
            "click",
            (event) => {
                if (this.ignoreClick) {
                    this.ignoreClick = false;
                    return;
                }
                this.updatePointer(event);
                this.callbacks.onPick(this.pick(event.pointerType === "touch" || this.mobile));
            },
            { signal },
        );
    }

    private moveDrag(event: PointerEvent, drag: Drag) {
        const x = event.clientX - drag.x;
        const y = event.clientY - drag.y;
        if (!x && !y) return;
        const dt = Math.max(8, event.timeStamp - drag.time) / 1000;
        const threshold = dragThreshold[drag.kind];
        const wasDragging = drag.distance > threshold;
        drag.distance += Math.hypot(x, y);
        drag.x = event.clientX;
        drag.y = event.clientY;
        drag.time = event.timeStamp;
        if (drag.distance <= threshold) return;

        if (drag.kind === "pan") {
            const yaw = (1.1 * x) / this.width;
            const pitch = (0.3 * y) / this.height;
            this.rig?.panBy(yaw, pitch);
            this.angularVelocity.set(MathUtils.clamp(yaw / dt, -1.4, 1.4), MathUtils.clamp(pitch / dt, -0.35, 0.35));
            this.ignoreClick = true;
            if (!wasDragging) this.callbacks.onPan();
        } else {
            const sensitivity = 4 / Math.min(this.width, this.height);
            this.spin.x += x * sensitivity;
            this.spin.y = MathUtils.clamp(this.spin.y + y * sensitivity, -1.36, 1.36);
            this.angularVelocity.set(MathUtils.clamp((x * sensitivity) / dt, -9, 9), MathUtils.clamp((y * sensitivity) / dt, -6, 6));
            if (!wasDragging) this.callbacks.onRotate();
        }
        this.dirty = true;
    }

    private updatePointer(event: MouseEvent) {
        const rect = this.canvas.getBoundingClientRect();
        this.pointer.set((2 * (event.clientX - rect.left)) / rect.width - 1, 1 - (2 * (event.clientY - rect.top)) / rect.height);
    }

    private pick(touch = false) {
        if (this.tap || this.transition || !this.rig || !this.room) return null;
        this.raycaster.setFromCamera(this.pointer, this.rig.camera);
        const hit = this.room.hit(this.raycaster);
        if (hit || !touch || this.state.level !== "station" || this.state.station !== "fridge") return hit;
        const camera = this.rig.camera;
        return this.room.nearestBottle((point) => {
            const { x, y } = point.project(camera);
            return Math.hypot((x - this.pointer.x) * this.width, (y - this.pointer.y) * this.height) / 2;
        });
    }

    private positionHint() {
        if (!this.rig || !this.room || !this.hovered) return;
        this.room.targetPosition(this.hovered, this.projection).project(this.rig.camera);
        this.callbacks.onHintPosition(50 + this.projection.x * 50, 50 - this.projection.y * 50);
    }

    private draw(dt: number, initial = false) {
        if (!this.rig || !this.room || !this.manifest) return;
        if (this.tap) {
            this.dirty = false;
            this.moving = false;
            this.room.setFrame(this.focus, 0, 0, dt, true);
            this.tap.draw(performance.now());
            this.render(this.rig.camera);
            return;
        }
        const state = this.state;
        const id = state.level === "overview" ? "overview" : state.station;
        const inspectAnchor =
            state.level === "inspect" && state.station !== "fridge"
                ? this.room.targetPosition({ station: state.station, drinkId: state.drinkId }, this.anchor)
                : undefined;
        const immediate = initial || this.reducedMotion;
        if (!this.drag && this.angularVelocity.lengthSq() > 0.0001) {
            const decay = Math.exp(-6 * dt);
            const step = (1 - decay) / 6;
            if (this.pannable) {
                this.rig.panBy(this.angularVelocity.x * step, this.angularVelocity.y * step);
            } else {
                this.spin.addScaledVector(this.angularVelocity, step);
                this.spin.y = MathUtils.clamp(this.spin.y, -1.36, 1.36);
            }
            this.angularVelocity.multiplyScalar(decay);
        }
        const cameraMoving = this.rig.update(
            id,
            inspectAnchor,
            this.width / this.height,
            this.height,
            this.mobile,
            this.pannable,
            this.parallax,
            this.timer.getElapsed(),
            dt,
            immediate,
        );

        const camera = this.rig.camera;
        const halfFov = Math.tan(MathUtils.degToRad(camera.fov) / 2);
        const offset = this.manifest.inspectOffsets.fridge;
        // Hold the pack in front of the camera, clear of the editorial panel or bottom sheet.
        const depth = Math.max(Math.abs(offset.position[2] - offset.target[2]), 0.29 / (2 * halfFov * 0.42));
        this.focus
            .set(this.mobile ? 0 : -0.36 * depth * halfFov * camera.aspect, this.mobile ? 0.4 * depth * halfFov : 0, -depth)
            .applyMatrix4(camera.matrixWorld);
        const roomMoving = this.room.setFrame(this.focus, this.spin.x, this.spin.y, dt, immediate);
        this.moving = cameraMoving || roomMoving || this.angularVelocity.lengthSq() > 0.0001;
        this.render(camera);
        if (state.level === "station") this.callbacks.onStationFrame();
        this.positionHint();
        this.dirty = false;
    }

    private readonly tick = (timestamp: number) => {
        this.timer.update(timestamp);
        const ambientMotion = !this.reducedMotion && this.state.level === "overview" && !this.pannable;
        if (!this.dirty && !this.moving && !ambientMotion) return;
        try {
            this.draw(Math.min(this.timer.getDelta(), 0.1));
        } catch {
            this.callbacks.onUnavailable();
        }
    };
}
