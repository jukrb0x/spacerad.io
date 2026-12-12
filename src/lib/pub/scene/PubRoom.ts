import {
    Box3,
    BoxGeometry,
    Group,
    LatheGeometry,
    MathUtils,
    Mesh,
    MeshBasicMaterial,
    MeshPhysicalMaterial,
    MeshStandardMaterial,
    type Object3D,
    PlaneGeometry,
    type Raycaster,
    ShaderChunk,
    type Texture,
    Vector2,
    Vector3,
} from "three";
import type { UILanguage } from "../../../i18n/language";
import { PUB_PAGE_SIZE, type PubEngineState, type PubItems, type PubStationId, type PubTarget } from "../types";
import type { PubManifest, PubResources } from "./PubAssets";
import { Spring } from "./PubMotion";
import { artworkTexture, boardRowAt, boardRowCenter, chalkboardTexture, contactShadowTexture } from "./TextureComposer";
import { createCoolerVessel } from "./VesselFactory";

const legacyChalk = "Room_shell_and_chalkboard_Broken_off_white_chalk_strokes";
const bakedLight = ShaderChunk.lights_fragment_maps.replace(/iblIrradiance\s*\+=\s*getIBLIrradiance\(\s*geometryNormal\s*\);/, "");

function installBakedGI(model: Object3D, manifest: PubManifest, lightmap: Texture, environment: Texture) {
    const materials = new Map<MeshStandardMaterial, MeshStandardMaterial>();
    for (const name of manifest.lightmap.meshes) {
        const node = getNode(model, name);
        if (name === manifest.chalkboardFace) continue;
        node.traverse((object) => {
            if (!(object instanceof Mesh)) return;
            if (!object.geometry.hasAttribute("uv1")) throw new Error(`Missing lightmap UVs on ${name}`);
            const bake = (material: MeshStandardMaterial) => {
                let baked = materials.get(material);
                if (!baked) {
                    // The lower and upper cooler doors share exported materials.
                    baked = material.clone();
                    baked.lightMap = lightmap;
                    if (baked instanceof MeshPhysicalMaterial && baked.name === "Worn lacquered oak plank bar top") {
                        // Give the slab its own intensity using the scene's existing PMREM.
                        baked.envMap = environment;
                        baked.envMapIntensity = 0.35;
                        baked.clearcoat *= 0.85;
                    }
                    baked.onBeforeCompile = (shader) => {
                        // The fixed hemisphere fill belongs only to the unbaked pieces.
                        shader.fragmentShader = shader.fragmentShader.replace(
                            "#include <lights_fragment_maps>",
                            `#if defined( RE_IndirectDiffuse )
irradiance = vec3(0.0);
#endif
${bakedLight}`,
                        );
                    };
                    materials.set(material, baked);
                }
                return baked;
            };
            object.material = Array.isArray(object.material) ? object.material.map(bake) : bake(object.material);
        });
    }
}

function getNode(model: Object3D, name: string) {
    const node = model.getObjectByName(name);
    if (!node) throw new Error(`Missing pub node ${name}`);
    return node;
}

function surface(model: Object3D, name: string) {
    const mesh = getNode(model, name);
    if (!(mesh instanceof Mesh) || !(mesh.material instanceof MeshStandardMaterial)) throw new Error(`Invalid pub surface ${name}`);
    return mesh;
}

function fitTapBezels(lenses: Mesh[]) {
    // The old bezels are batched into the bridge. This sleeve sits outside their
    // entire rim and leaves the original glass and gasket visible at the center.
    const geometry = new LatheGeometry(
        [
            new Vector2(0.0481, 0),
            new Vector2(0.0489, 0.002),
            new Vector2(0.049, 0.0258),
            new Vector2(0.0488, 0.0285),
            new Vector2(0.048, 0.0304),
            new Vector2(0.0466, 0.0314),
            new Vector2(0.0443, 0.0314),
            new Vector2(0.0441, 0.0303),
            new Vector2(0.0441, 0.028),
        ],
        64,
    );
    const brass = new MeshPhysicalMaterial({ color: "#b39163", metalness: 0.93, roughness: 0.36, anisotropy: 0.25 });
    for (const lens of lenses) {
        const bezel = new Mesh(geometry, brass);
        bezel.name = `${lens.name}_Bezel`;
        bezel.position.z = 0.0314;
        bezel.rotation.x = -Math.PI / 2;
        lens.add(bezel);
    }
}

function region(parent: Object3D, bounds: Box3) {
    const hit = new Mesh(new BoxGeometry(...bounds.getSize(new Vector3()).toArray()), new MeshBasicMaterial());
    bounds.getCenter(hit.position);
    hit.visible = false;
    parent.add(hit);
    return hit;
}

type CoolerVessel = ReturnType<typeof placeVessel>;

function placeVessel(slot: Object3D, drinkId: string, vessel: Group, shadowMap: Texture) {
    const root = new Group();
    const spin = new Group();
    const middle = new Box3().setFromObject(vessel, true).getCenter(new Vector3()).y;
    vessel.position.y = -middle;
    spin.rotation.order = "YXZ";
    spin.rotation.y = Math.PI;
    spin.add(vessel);
    root.add(spin);
    const shadow = new Mesh(
        new PlaneGeometry(0.108, 0.108),
        new MeshBasicMaterial({
            map: shadowMap,
            transparent: true,
            opacity: 0.64,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1,
        }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.0014;
    slot.add(root, shadow);
    return { drinkId, slot, root, spin, shadow, middle, travel: new Spring(), yaw: new Spring(Math.PI), pitch: new Spring() };
}

export class PubRoom {
    private readonly lenses;
    private readonly badgeMaps;
    private readonly board;
    private readonly slate = chalkboardTexture();
    private readonly boardBounds: Box3;
    private readonly doors;
    private readonly coolerPages: CoolerVessel[][] = [];
    private readonly overviewHits: Record<PubStationId, Object3D>;
    private readonly stationAnchors: Record<PubStationId, Vector3>;
    private readonly hits = new Map<Object3D, PubTarget>();
    private readonly movingPoint = new Vector3();
    private readonly stopover = new Vector3();
    private readonly anchor = new Vector3();
    private state: PubEngineState = { level: "overview" };
    private page = { tap: -1, fridge: -1, board: -1 };
    private language: UILanguage = "en";
    private activeVessel?: CoolerVessel;
    private doorClear = false;

    constructor(
        model: Object3D,
        manifest: PubManifest,
        private readonly items: PubItems,
        artwork: Map<string, HTMLImageElement | undefined>,
        lightmap: Texture,
        environment: Texture,
        resources: PubResources,
    ) {
        resources.textures.add(this.slate.texture);
        model.updateMatrixWorld(true);
        const bridge = surface(model, "Single_seamless_curved_brass_bridge");
        const satin = (bridge.material as MeshStandardMaterial).clone();
        satin.normalScale.set(0.14, 0.14);
        satin.roughness *= 0.9;
        bridge.material = satin;
        installBakedGI(model, manifest, lightmap, environment);
        const printedChalk = model.getObjectByName(legacyChalk);
        if (printedChalk) printedChalk.visible = false;
        this.lenses = manifest.tapLenses.map((name) => surface(model, name));
        if (this.lenses.length !== PUB_PAGE_SIZE.tap) throw new Error("The tap lens count does not match the pub bank size");
        fitTapBezels(this.lenses);
        this.badgeMaps = items.tap.map((drink) => {
            const map = artworkTexture(drink, "lens", artwork.get(drink.id));
            resources.textures.add(map);
            return map;
        });

        this.board = surface(model, manifest.chalkboardFace);
        this.boardBounds = new Box3().setFromObject(this.board, true);
        const slateMaterial = this.board.material as MeshStandardMaterial;
        slateMaterial.color.set("#ffffff");
        slateMaterial.map = this.slate.texture;
        slateMaterial.emissive.set("#f1e5cf");
        slateMaterial.emissiveMap = this.slate.texture;
        slateMaterial.emissiveIntensity = 0.22;

        const bay = new Box3();
        this.doors = manifest.doors.map((door) => {
            const pivot = getNode(model, door.node);
            bay.union(new Box3().setFromObject(pivot, true));
            if (pivot.getWorldPosition(this.anchor).distanceTo(this.movingPoint.fromArray(door.position)) > 0.001) {
                throw new Error(`Cooler hinge does not match the manifest: ${door.node}`);
            }
            const axis = new Vector3().fromArray(door.axis);
            const closed = pivot.quaternion.clone();
            return { ...door, pivot, axis, closed, angle: new Spring(door.closedRadians) };
        });

        getNode(model, manifest.coolerBackgroundStock).visible = false;
        // Use the interior anchors for clear spacing away from the hinges.
        const slots = manifest.coolerSlots;
        const heroSlots = [...slots.slice(7, 11), ...slots.slice(1, 5)].map((name) => getNode(model, name));
        if (heroSlots.length !== PUB_PAGE_SIZE.fridge) throw new Error("Missing cooler hero slots");
        const shade = contactShadowTexture();
        resources.textures.add(shade);
        for (const [index, drink] of items.fridge.entries()) {
            const page = Math.floor(index / PUB_PAGE_SIZE.fridge);
            this.coolerPages[page] ??= [];
            const vessel = createCoolerVessel(drink, artwork.get(drink.id));
            this.coolerPages[page].push(placeVessel(heroSlots[index % heroSlots.length], drink.id, vessel, shade));
        }

        const tapBounds = new Box3();
        for (const lens of this.lenses) tapBounds.union(new Box3().setFromObject(lens, true));
        this.stationAnchors = {
            tap: tapBounds.getCenter(new Vector3()),
            fridge: bay.getCenter(new Vector3()),
            board: this.boardBounds.getCenter(new Vector3()),
        };
        this.overviewHits = {
            tap: region(model, tapBounds.expandByVector(new Vector3(0.045, 0.085, 0.07))),
            fridge: region(model, bay),
            board: this.board,
        };
        this.setState({ level: "overview" });
    }

    setLanguage(language: UILanguage) {
        if (language === this.language) return;
        this.language = language;
        this.drawBoard();
    }

    private drawBoard() {
        const start = this.page.board * PUB_PAGE_SIZE.board;
        this.slate.draw(this.items.board.slice(start, start + PUB_PAGE_SIZE.board), this.language);
    }

    tapPositions() {
        return this.lenses.map((lens) => lens.getWorldPosition(new Vector3()));
    }

    setState(state: PubEngineState) {
        this.state = state;
        const pages = { tap: 0, fridge: 0, board: 0 };
        if (state.level !== "overview") pages[state.station] = state.page;
        if (pages.tap !== this.page.tap) {
            for (const [index, lens] of this.lenses.entries()) {
                const map = this.badgeMaps[pages.tap * PUB_PAGE_SIZE.tap + index];
                const material = lens.material as MeshStandardMaterial;
                material.map = material.emissiveMap = map ?? null;
                material.emissive.set(map ? "#fff0d6" : "#000000");
                material.emissiveIntensity = 0.32;
                material.color.set(map ? "#ffffff" : "#28241e");
                material.needsUpdate = true;
            }
        }
        if (pages.fridge !== this.page.fridge) {
            for (const [index, vessels] of this.coolerPages.entries()) {
                for (const vessel of vessels) vessel.root.visible = vessel.shadow.visible = index === pages.fridge;
            }
        }
        const previousBoard = this.page.board;
        this.page = pages;
        if (previousBoard !== pages.board) this.drawBoard();

        this.activeVessel = undefined;
        this.hits.clear();
        if (state.level === "overview") {
            for (const station of ["tap", "fridge", "board"] as const) {
                if (this.items[station].length > 0) this.hits.set(this.overviewHits[station], { station });
            }
        } else if (state.station === "tap") {
            for (const [index, lens] of this.lenses.entries()) {
                const drink = this.items.tap[pages.tap * PUB_PAGE_SIZE.tap + index];
                if (drink) this.hits.set(lens, { station: "tap", drinkId: drink.id });
            }
        } else if (state.station === "fridge") {
            for (const vessel of this.coolerPages[pages.fridge] ?? []) {
                this.hits.set(vessel.root, { station: "fridge", drinkId: vessel.drinkId });
                if (state.level === "inspect" && state.drinkId === vessel.drinkId) this.activeVessel = vessel;
            }
        } else {
            this.hits.set(this.board, { station: "board" });
        }
    }

    nearestBottle(distance: (point: Vector3) => number) {
        if (!this.doorClear) return null;
        let best = 22;
        let target: PubTarget | null = null;
        for (const vessel of this.coolerPages[this.page.fridge] ?? []) {
            const pixels = distance(vessel.root.getWorldPosition(this.movingPoint));
            if (pixels < best) {
                best = pixels;
                target = { station: "fridge", drinkId: vessel.drinkId };
            }
        }
        return target;
    }

    hit(raycaster: Raycaster) {
        const state = this.state;
        if (state.level !== "overview" && state.station === "fridge" && !this.doorClear) return null;
        const [hit] = raycaster.intersectObjects([...this.hits.keys()], state.level !== "overview" && state.station === "fridge");
        if (!hit) return null;
        if (state.level !== "overview" && state.station === "board" && hit.uv) {
            const row = boardRowAt(hit.uv.y);
            const drink = row >= 0 && row < PUB_PAGE_SIZE.board ? this.items.board[state.page * PUB_PAGE_SIZE.board + row] : undefined;
            return drink ? { station: "board" as const, drinkId: drink.id } : null;
        }
        for (let node: Object3D | null = hit.object; node; node = node.parent) {
            const target = this.hits.get(node);
            if (target) return target;
        }
        return null;
    }

    targetPosition({ station, drinkId }: PubTarget, output: Vector3) {
        output.copy(this.stationAnchors[station]);
        if (!drinkId) return output;
        if (station === "fridge") {
            const vessel = this.coolerPages[this.page.fridge]?.find((item) => item.drinkId === drinkId);
            return vessel ? vessel.root.getWorldPosition(output) : output;
        }
        const index = this.items[station].findIndex((drink) => drink.id === drinkId) % PUB_PAGE_SIZE[station];
        if (station === "tap") return this.lenses[index]?.getWorldPosition(output) ?? output;
        output.y = MathUtils.lerp(this.boardBounds.max.y, this.boardBounds.min.y, boardRowCenter(index));
        return output;
    }

    setFrame(focus: Vector3, yaw: number, pitch: number, dt: number, immediate: boolean) {
        let moving = false;
        const open = this.state.level !== "overview" && this.state.station === "fridge";
        const returning = this.coolerPages.some((page) => page.some(({ travel }) => travel.value > 0.32));
        this.doorClear = true;
        for (const door of this.doors) {
            const target = open || (returning && !immediate) ? door.openRadians : door.closedRadians;
            const angle = door.angle.approach(target, 8, dt, immediate);
            door.pivot.quaternion.copy(door.closed);
            door.pivot.rotateOnWorldAxis(door.axis, angle);
            moving ||= angle !== target;
            this.doorClear &&= Math.abs(angle - door.closedRadians) > MathUtils.degToRad(80);
        }
        for (const page of this.coolerPages) {
            for (const vessel of page) {
                const selected = vessel === this.activeVessel;
                const target = selected && this.doorClear ? 1 : 0;
                const progress = MathUtils.clamp(vessel.travel.approach(target, 8.4, dt, immediate), 0, 1);
                moving ||= progress !== target;
                if (!vessel.root.visible) continue;

                // Retract straight through the door opening before crossing in front of the cooler.
                this.anchor.set(0, vessel.middle, 0);
                this.stopover.set(0, vessel.middle + 0.025, -0.38);
                if (progress <= 0.32) {
                    vessel.root.position.copy(this.anchor).lerp(this.stopover, MathUtils.smoothstep(progress, 0, 0.32));
                } else {
                    vessel.root.position
                        .copy(this.stopover)
                        .lerp(vessel.slot.worldToLocal(this.movingPoint.copy(focus)), MathUtils.smoothstep(progress, 0.32, 1));
                }

                const targetYaw = Math.PI + (selected ? yaw : 0);
                const targetPitch = selected ? pitch : 0;
                if (!selected) vessel.yaw.value = Math.PI + MathUtils.euclideanModulo(vessel.yaw.value, Math.PI * 2) - Math.PI;
                const y = vessel.yaw.approach(targetYaw, 16, dt, immediate);
                const x = vessel.pitch.approach(targetPitch, 16, dt, immediate);
                vessel.spin.rotation.set(x, y, 0);
                vessel.shadow.position.z = -0.045 * MathUtils.smoothstep(progress, 0, 0.16);
                vessel.shadow.material.opacity = 0.64 * (1 - MathUtils.smoothstep(progress, 0, 0.17));
                moving ||= y !== targetYaw || x !== targetPitch;
            }
        }
        return moving;
    }
}
