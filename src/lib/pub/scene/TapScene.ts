import * as T from "three";
import { makeFlow, spray } from "./TapFlow";
import { createFoam } from "./TapFoam";
import { contactShadowTexture } from "./TextureComposer";

function glassMaterial() {
    return new T.ShaderMaterial({
        uniforms: { hoverLight: { value: 0 } },
        transparent: true,
        depthWrite: false,
        side: T.FrontSide,
        vertexShader: `varying vec3 p; varying float f;
 void main(){p=position;vec4 v=modelViewMatrix*vec4(position,1.);f=abs(dot(normalMatrix*normal,normalize(-v.xyz)));gl_Position=projectionMatrix*v;}`,
        fragmentShader: `uniform float hoverLight;varying vec3 p; varying float f;
 void main(){
 float a=atan(p.x,-p.z);
 float glint=0.59*exp(-pow(abs(a+.67)*38.,2.))+.29*exp(-pow(abs(a+.79)*13.,2.))+.25*exp(-pow(abs(a-.84)*19.,2.));
 float band=.43+.57*smoothstep(.006,.15,p.y);
 float rim=pow(1.-clamp(f,0.,1.),2.);
 float light=glint*band+.6*rim+.25*smoothstep(.155,.16,p.y);
 vec3 col=mix(vec3(.21,.18,.14),vec3(1.,.95,.83),smoothstep(.0,.18,light));
 float sheen=hoverLight*(.055+.52*rim+.20*smoothstep(.147,.16,p.y)+.44*glint);
 col=mix(col,vec3(1.,.98,.9),hoverLight*.54);
 gl_FragColor=vec4(col,.065+light+sheen);
 #include <colorspace_fragment>
 }`,
    });
}

function liquidMaterial() {
    return new T.ShaderMaterial({
        uniforms: { tone: { value: new T.Color() }, top: { value: 0.15 }, clock: { value: 0 }, fizz: { value: 0 } },
        vertexShader: `varying vec3 pt;varying float edge;
 void main(){pt=position; vec4 eye=modelViewMatrix*vec4(position,1.);
 edge=abs(dot(normalMatrix*normal,normalize(-eye.xyz)));
 gl_Position=projectionMatrix*eye;}`,
        fragmentShader: `varying vec3 pt;varying float edge;uniform vec3 tone;uniform float top;uniform float clock;uniform float fizz;
 void main(){
 float light=smoothstep(.2,.95,edge);
 float fresnel=pow(1.-clamp(edge,0.,1.),2.);
 vec3 amber=tone*vec3(1.05,.72,.2);
 vec3 result=mix(amber*.13,amber*1.05,light);
 float glint=smoothstep(.92,1.,cos(atan(pt.x,pt.z)*6.5+.3));
 result+=vec3(.05,.035,.014)*glint*light;
 float column=floor(atan(pt.x,pt.z)*35.);
 vec2 uv=vec2(column,(pt.y-clock*(.028+.041*fract(column*.381)))*530.);
 float speck=fract(sin(dot(floor(uv),vec2(12.9898,78.233)))*43758.5453);
 result+=smoothstep(.953,1.,speck)*(.1+amber*.38)*(.3+fizz)*smoothstep(.0,.3,fract(uv.y));
 result+=vec3(.22,.12,.048)*fizz*exp(-max(0.,top-pt.y)*40.);
 result*=.65+.5*smoothstep(.0,.11,pt.y);
 result+=amber*.35*exp(-abs(pt.y-.02)*150.);
 result+=vec3(.44,.19,.035)*fresnel*max(tone.r,.02);
 result+=vec3(.095,.053,.022)*exp(-max(0.,top-pt.y)*410.);
 gl_FragColor=vec4(result,1.);

 #include <colorspace_fragment>
 }`,
    });
}

type ScreenPoint = [number, number];
type GlassBounds = [ScreenPoint, ScreenPoint];
export type TapNotify = (xy: ScreenPoint[], outlet: ScreenPoint, glass: GlassBounds, pair: GlassBounds[], mode: string) => void;
export type TapScene = ReturnType<typeof createTapScene>;

type Stage = "choose" | "size" | "ready";
type Mode = Stage | "placing" | "served";
type PourQuality = "empty" | "short" | "foam" | "plain" | "perfect";
type Complete = (quality?: PourQuality, volume?: number) => void;
type Timing = { elapsed: number; previous: number; duration: number };
type Action = Timing &
    (
        | { kind: "glasses"; fromPour: boolean }
        | { kind: "place" }
        | { kind: "hold"; done: Complete; limit: () => void }
        | { kind: "settle"; final: number | null; done: () => void }
        | { kind: "drink"; done: Complete }
    );
type CameraPose = { x: number; y: number; z: number; distance: number; width: number; centerY: number; yaw: number };
type ProfilePoint = [radius: number, height: number];

const outside: ProfilePoint[] = [
    [0.031, 0.001],
    [0.033, 0.003],
    [0.034, 0.012],
    [0.04, 0.104],
    [0.041, 0.111],
    [0.043, 0.116],
    [0.043, 0.12],
    [0.041, 0.126],
    [0.041, 0.151],
    [0.0415, 0.159],
];
// The shell, beer and foam use the same interior profile.
const inside: ProfilePoint[] = [
    [0.031, 0.009],
    [0.037, 0.105],
    [0.038, 0.125],
    [0.039, 0.158],
];
const liquidProfile: ProfilePoint[] = [[0, 0.009], ...inside, [0, 0.158]];
const palette = [0xbf620d, 0x210b05, 0x89330c, 0xd88106, 0xce590a, 0xed8a0c];
const sizes = [0.5, 1];
const glassBase = 1.0575;
const coasterY = 1.0614;
const counterZ = -0.637;
const lerp = T.MathUtils.lerp;
const clamp = (value: number) => T.MathUtils.clamp(value, 0, 1);
const ease = (value: number) => value * value * (3 - 2 * value);
const timing = (duration: number): Timing => ({ elapsed: 0, previous: performance.now(), duration });

function wallRadius(height: number) {
    for (let i = 1; i < inside.length; i++) {
        const [radius, top] = inside[i];
        const [previous, bottom] = inside[i - 1];
        if (height <= top) return lerp(previous, radius, Math.max(0, (height - bottom) / (top - bottom)));
    }
    return inside[inside.length - 1][0];
}

function addMesh<G extends T.BufferGeometry, M extends T.Material>(parent: T.Group, geometry: G, material: M) {
    const mesh = new T.Mesh(geometry, material);
    parent.add(mesh);
    return mesh;
}

function lathe<M extends T.Material>(parent: T.Group, profile: ProfilePoint[], material: M) {
    return addMesh(
        parent,
        new T.LatheGeometry(
            profile.map(([x, y]) => new T.Vector2(x, y)),
            80,
        ),
        material,
    );
}

// The saved mesh is a clone of the live mesh, so their vertex layouts match.
function copyVertices(destination: T.BufferAttribute | T.InterleavedBufferAttribute, source: T.BufferAttribute | T.InterleavedBufferAttribute) {
    destination.array.set(source.array);
    destination.needsUpdate = true;
}

function blend(a: CameraPose, b: CameraPose, t: number): CameraPose {
    return {
        x: lerp(a.x, b.x, t),
        y: lerp(a.y, b.y, t),
        z: lerp(a.z, b.z, t),
        distance: lerp(a.distance, b.distance, t),
        width: lerp(a.width, b.width, t),
        centerY: lerp(a.centerY, b.centerY, t),
        yaw: lerp(a.yaw, b.yaw, t),
    };
}

export function createTapScene(scene: T.Scene, camera: T.PerspectiveCamera, lenses: T.Vector3[], notify: TapNotify, invalidate: () => void) {
    const group = new T.Group();
    group.name = "Tap Line";
    scene.add(group);
    const center = new T.Vector3();
    if (lenses.length) center.copy(lenses[0]).lerp(lenses[lenses.length - 1], 0.5);
    const pint = new T.Group();
    group.add(pint);
    const glass = glassMaterial();
    const shell = lathe(pint, [[0, 0.001], ...outside, [0.04, 0.16], ...inside.slice().reverse(), [0, 0.009]], glass);
    shell.renderOrder = 3;
    const rims = [
        [0.0408, 0.159, 0.00095],
        [0.032, 0.003, 0.002],
        [0.032, 0.008, 0.0012],
    ].map(([radius, y, tube]) => {
        const material = new T.MeshPhysicalMaterial({
            transparent: true,
            opacity: 0.65,
            emissive: 0xfff3d9,
            emissiveIntensity: 0.36,
            color: 0xfff7e8,
            roughness: 0.045,
            metalness: 0.3,
            envMapIntensity: 1.3,
            depthWrite: false,
        });
        const rim = addMesh(pint, new T.TorusGeometry(radius, tube, 12, 80), material);
        rim.rotation.x = Math.PI / 2;
        rim.position.y = y;
        rim.renderOrder = 4;
        return rim;
    });
    const liquid = liquidMaterial();
    const juice = lathe(pint, liquidProfile, liquid);
    const liquidPosition = (juice.geometry.attributes.position as T.BufferAttribute).setUsage(T.DynamicDrawUsage);
    const liquidBase = liquidPosition.clone();
    const foam = createFoam(pint, wallRadius);
    const splash = spray(pint);
    const physics = makeFlow();
    let flow = physics.step(0, 1, 0.36, false);

    const beer = new T.MeshStandardMaterial({ roughness: 0.26, metalness: 0.04, emissiveIntensity: 0.46 });
    const line = addMesh(group, new T.CylinderGeometry(0.0055, 0.004, 1, 16, 28), beer);
    line.frustumCulled = false;
    const stream = (line.geometry.attributes.position as T.BufferAttribute).setUsage(T.DynamicDrawUsage);
    const jet = stream.clone();
    const coaster = new T.Group();
    group.add(coaster);
    addMesh(
        coaster,
        new T.CylinderGeometry(0.058, 0.058, 0.0028, 80),
        new T.MeshStandardMaterial({
            color: 0xdcc59a,
            roughness: 0.94,
            emissive: 0x5a3713,
            emissiveIntensity: 0.29,
        }),
    );
    for (const [radius, thickness] of [
        [0.049, 0.0014],
        [0.052, 0.0007],
    ]) {
        const ring = addMesh(
            coaster,
            new T.RingGeometry(radius, radius + thickness, 80),
            new T.MeshStandardMaterial({ color: 0x6c2730, roughness: 0.94 }),
        );
        ring.position.y = 0.00147;
        ring.rotation.x = -Math.PI / 2;
    }
    const shadowTexture = contactShadowTexture();
    const shadow = addMesh(
        group,
        new T.PlaneGeometry(0.17, 0.125),
        new T.MeshBasicMaterial({
            transparent: true,
            map: shadowTexture,
            depthWrite: false,
            opacity: 0.83,
        }),
    );
    shadow.rotation.x = -Math.PI / 2;

    const cups = sizes.map((size) => {
        const glassGroup = new T.Group();
        const cupShell = shell.clone();
        cupShell.material = glass.clone();
        glassGroup.add(cupShell);
        const cupRims = rims.map((rim) => rim.clone());
        cupRims[0].material = rims[0].material.clone();
        glassGroup.add(...cupRims);
        glassGroup.scale.setScalar(Math.cbrt(size));
        glassGroup.position.set(center.x, 1.063, counterZ);
        const mat = coaster.clone();
        mat.position.set(center.x, coasterY, counterZ);
        const shade = shadow.clone();
        shade.material = shadow.material.clone();
        shade.position.set(center.x, 1.0631, counterZ);
        group.add(glassGroup, mat, shade);
        return { glassGroup, mat, shade, shellMaterial: cupShell.material, rimMaterial: cupRims[0].material };
    });

    const spare = new T.Group();
    const aside = new T.Group();
    aside.add(shell.clone(), ...rims.map((rim) => rim.clone()));
    aside.position.y = 1.0629;
    const savedJuice = new T.Mesh(juice.geometry.clone(), liquid.clone());
    aside.add(savedJuice);
    const savedHead = new T.Mesh(foam.head.geometry.clone(), foam.head.material.clone());
    savedHead.frustumCulled = false;
    aside.add(savedHead);
    const savedCoaster = coaster.clone();
    savedCoaster.position.y = coasterY;
    spare.add(aside, savedCoaster);
    group.add(spare);

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const projection = new T.Vector3();
    const target = new T.Vector3();
    const outlet = new T.Vector3();
    let width = 1;
    let height = 1;
    let stationCamera: CameraPose;
    let barCamera: CameraPose;
    let pourCamera: CameraPose;
    let index = -1;
    let mode: Mode = "choose";
    let size = 1;
    let level = 0;
    let foamLevel = 0;
    let action: Action | null = null;
    let motion = true;
    let previousFrame = 0;
    let frameTime = 0;
    let stash: { level: number; foamLevel: number; size: number } | null = null;
    let disposed = false;

    function project(point: T.Vector3): ScreenPoint {
        projection.copy(point).project(camera);
        return [((projection.x + 1) * width) / 2, ((1 - projection.y) * height) / 2];
    }

    function bounds(glassGroup: T.Group): GlassBounds {
        const { x, y, z } = glassGroup.position;
        return [project(target.set(x, y + 0.16 * glassGroup.scale.y, z)), project(target.set(x, y, z))];
    }

    function resetFill() {
        physics.reset();
        flow = physics.step(0, 1, 0.36, false);
        foam.reset();
        splash(0, 0, 0, false);
        level = foamLevel = 0;
    }

    function resize() {
        if (disposed || index < 0) return;
        width = Math.max(1, window.innerWidth);
        height = Math.max(1, window.innerHeight);
        const ratio = width / height;
        const portrait = ratio < 1;
        const low = height < 480 && !portrait;
        const narrow = ratio < 0.94;
        spare.position.set(center.x + (height < 510 && !portrait ? 0.316 : -0.316), 0, counterZ);
        stationCamera = {
            x: center.x,
            y: 1.35,
            z: center.z,
            distance: 1.79,
            yaw: 0.055,
            width: Math.max(low ? 0.995 : 0.91, 1.13 / ratio),
            centerY: height * (portrait ? 0.361 : low ? 0.382 : 0.431),
        };
        const offset = narrow ? 0.181 : 0.175;
        for (const [i, { glassGroup, mat, shade }] of cups.entries()) {
            glassGroup.position.x = mat.position.x = shade.position.x = center.x + (i ? -offset : offset);
        }
        barCamera = {
            ...stationCamera,
            width: Math.max(low ? 0.9 : 0.84, (narrow ? 1.028 : 1.1) / ratio),
            centerY: height * (portrait ? 0.356 : low ? 0.317 : 0.374),
        };
        pourCamera = {
            ...barCamera,
            x: lerp(center.x, lenses[index].x, narrow ? 0.9 : 0.52),
            width: Math.max(narrow ? 0.89 : 0.763, (narrow ? 0.568 : 0.99) / ratio),
            centerY: height * (narrow ? 0.406 : 0.391),
        };
        motion = true;
        invalidate();
    }

    function move(next: number) {
        if (disposed || !lenses[next]) return;
        if (next !== index) {
            index = next;
            action = null;
            mode = "choose";
            resetFill();
        }
        outlet.copy(lenses[index]);
        outlet.y -= 0.1434;
        outlet.z -= 0.0837;
        beer.color.setHex(palette[index % palette.length]);
        liquid.uniforms.tone.value.copy(beer.color);
        beer.emissive.copy(beer.color);
        resize();
    }

    function setCamera(pose: CameraPose) {
        camera.position.set(pose.x + pose.distance * pose.yaw, pose.y + 0.208, pose.z - pose.distance);
        camera.up.set(0, 1, 0);
        camera.lookAt(pose.x, pose.y, pose.z);
        camera.fov = T.MathUtils.radToDeg(2 * Math.atan(pose.width / (2 * pose.distance)));
        camera.setViewOffset(width, height, 0, height * 0.5 - pose.centerY, width, height);
        camera.updateMatrixWorld();
    }

    function drawGlass(fill: number, visibility: number, rise: number, delivery: number) {
        pint.visible = shadow.visible = visibility > 0.002;
        pint.scale.setScalar(Math.cbrt(size));
        const coasterX = center.x + 0.012;
        coaster.position.set(coasterX, coasterY, counterZ);
        coaster.visible = delivery > 0;
        coaster.scale.setScalar(Math.min(1, delivery * 5));
        const arc = Math.sin(delivery * Math.PI);
        pint.position.set(
            lerp(outlet.x, coasterX, delivery),
            glassBase + 0.0054 * delivery + 0.026 * arc + 0.011 * (1 - visibility),
            lerp(outlet.z, counterZ, delivery) - 0.19 * (1 - visibility),
        );

        if (action?.kind === "drink") {
            const progress = reduced.matches ? 1 : ease(clamp((action.elapsed / action.duration - 0.48) / 0.52));
            setCamera(blend(barCamera, stationCamera, progress));
        } else if (action?.kind === "place") {
            const progress = reduced.matches ? 1 : ease(clamp(action.elapsed / action.duration));
            pint.position.lerp(cups[size === 1 ? 1 : 0].glassGroup.position, 1 - progress);
            pint.position.y += Math.sin(progress * Math.PI) * 0.027;
            setCamera(blend(barCamera, pourCamera, progress));
        } else {
            setCamera(blend(pourCamera, barCamera, delivery));
        }
        shadow.position.set(pint.position.x, delivery > 0.01 ? 1.0631 : glassBase + 0.00035, pint.position.z);
        shadow.material.opacity = 0.87 * (1 - rise) * (1 - 0.7 * arc);
        pint.rotation.set(0, 0, 0);
        if (rise > 0) {
            pint.position.lerp(target.set(0, -0.124, -0.425).applyMatrix4(camera.matrixWorld), rise);
            pint.rotation.set(-0.82 * rise, 0, 0.05 * rise);
        }
        const pouring = action?.kind === "hold" || action?.kind === "settle";
        const agitation = pouring && !reduced.matches ? flow.impact : 0;
        const y = 0.009 + fill * 0.133;
        liquid.uniforms.clock.value = flow.time;
        liquid.uniforms.fizz.value = agitation;
        liquid.uniforms.top.value = y;
        juice.visible = fill > 0;
        if (juice.visible) {
            for (let i = 0; i < liquidPosition.count; i++) {
                const h = Math.min(liquidBase.getY(i), y);
                const [radius] = liquidProfile[i % liquidProfile.length];
                const scale = radius ? wallRadius(h) / radius : 0;
                liquidPosition.setXYZ(i, liquidBase.getX(i) * scale, h, liquidBase.getZ(i) * scale);
            }
            liquidPosition.needsUpdate = true;
        }
        const depth = Math.min(0.159 - y, foamLevel * Math.min(1, fill * 8));
        foam.update(frameTime, agitation, y, depth, index === 1);
        splash(frameTime, y + depth, agitation, pouring && fill > 0 && !reduced.matches);

        const { jetStart, jetEnd } = flow;
        line.visible = pouring && jetEnd > jetStart;
        if (!line.visible) return;
        const length = Math.max(0.001, outlet.y - (pint.position.y + (y + depth * 0.67) * pint.scale.y));
        line.position.copy(outlet);
        line.position.y -= (length * (jetStart + jetEnd)) / 2;
        const strength = 0.53 + 0.47 * Math.sqrt(Math.max(0.04, flow.speed));
        line.scale.set(strength, length * (jetEnd - jetStart), strength);
        const time = flow.time * 22;
        for (let i = 0; i < stream.count; i++) {
            const h = 0.5 - jet.getY(i);
            const d = lerp(jetStart, jetEnd, h);
            const ripple = (1 + 0.075 * Math.sin(d * 21 - time) + 0.045 * Math.sin(d * 48 - 1.3 * time)) * (1 - 0.35 * Math.exp(-h * 16) * jetStart);
            stream.setX(i, jet.getX(i) * ripple + 0.0012 * d * Math.sin(time * 0.61 + d * 9));
            stream.setZ(i, jet.getZ(i) * ripple + 0.0008 * d * Math.sin(time * 0.43 + d * 6));
        }
        stream.needsUpdate = true;
    }

    function closeValve(interrupted = false) {
        if (action?.kind !== "hold") return;
        const { done } = action;
        // A release can arrive between frames, even before the first visible jet.
        const tail = clamp((performance.now() - action.previous) / 1000);
        if (tail > 0 && flow.amount < 1) flow = physics.step(tail, size, outlet.y - glassBase, true);
        const { amount } = flow;
        if (amount < 0.001) {
            action = null;
            resetFill();
            motion = true;
            invalidate();
            done("empty", 0);
            return;
        }
        const quality = amount < 0.84 ? "short" : amount > 0.962 ? "foam" : interrupted ? "plain" : "perfect";
        const excess = clamp((amount - 0.962) / 0.038);
        const final = quality === "foam" ? 0.866 - 0.051 * excess : quality === "short" ? null : 0.961 + 0.035 * ((amount - 0.84) / 0.122);
        const volume = size * Math.min(1, amount / 0.9);
        action = { kind: "settle", ...timing(1330), final, done: () => done(quality, volume) };
        invalidate();
    }

    function saveGlass() {
        stash = { level, foamLevel, size };
        aside.scale.copy(pint.scale);
        savedJuice.visible = juice.visible;
        copyVertices(savedJuice.geometry.attributes.position, liquidPosition);
        savedJuice.material.uniforms.tone.value.copy(liquid.uniforms.tone.value);
        savedJuice.material.uniforms.top.value = liquid.uniforms.top.value;
        savedHead.visible = foam.head.visible;
        savedHead.position.copy(foam.head.position);
        copyVertices(savedHead.geometry.attributes.position, foam.head.geometry.attributes.position);
        copyVertices(savedHead.geometry.attributes.normal, foam.head.geometry.attributes.normal);
        savedHead.material.uniforms.stout.value = foam.head.material.uniforms.stout.value;
    }

    function clearSaved() {
        stash = null;
        spare.visible = false;
        invalidate();
    }

    function restoreGlass() {
        if (!stash) return;
        ({ level, foamLevel, size } = stash);
        mode = "served";
        motion = true;
        clearSaved();
    }

    function draw(now: number) {
        if (disposed || index < 0 || !group.visible) return;
        frameTime = previousFrame ? Math.max(0, Math.min(0.08, (now - previousFrame) / 1000)) : 0;
        previousFrame = now;
        if (motion) {
            motion = false;
            spare.visible = stash !== null && mode === "choose";
            for (const { glassGroup, mat, shade } of cups) glassGroup.visible = mat.visible = shade.visible = mode === "size";
            if (mode === "choose" || mode === "size") {
                setCamera(mode === "choose" ? stationCamera : barCamera);
                pint.visible = coaster.visible = shadow.visible = line.visible = false;
            } else if (!action) {
                drawGlass(level, 1, 0, mode === "served" ? 1 : 0);
            }
        }

        let done: (() => void) | undefined;
        if (action) {
            const current = action;
            const dt = Math.max(0, Math.min(now - current.previous, current.kind === "hold" ? 1000 : 160));
            current.previous = now;
            current.elapsed += dt;
            const progress = reduced.matches && current.kind !== "hold" ? 1 : Math.min(1, current.elapsed / current.duration);
            const cut = (start: number, end: number) => ease(clamp((progress - start) / (end - start)));
            switch (current.kind) {
                case "glasses":
                    setCamera(blend(current.fromPour ? pourCamera : stationCamera, barCamera, ease(progress)));
                    if (progress === 1) action = null;
                    break;
                case "place":
                    drawGlass(0, 1, 0, 0);
                    if (progress === 1) {
                        mode = "ready";
                        action = null;
                    }
                    break;
                case "hold":
                    flow = physics.step(dt / 1000, size, outlet.y - glassBase, true);
                    level = flow.height;
                    foamLevel = flow.foam;
                    drawGlass(level, 1, 0, 0);
                    if (flow.amount >= 1) {
                        current.limit();
                        closeValve();
                    }
                    break;
                case "settle": {
                    flow = physics.step(reduced.matches ? 0.6 : dt / 1000, size, outlet.y - glassBase, false);
                    const blendRate = cut(0.1, 0.49);
                    level = lerp(flow.height, current.final ?? flow.height, blendRate);
                    const cap = current.final === null ? Math.min(0.015, 0.002 + 0.014 * level) : 0.149 - 0.133 * level;
                    foamLevel = lerp(flow.foam, cap, blendRate) + 0.0025 * Math.sin(Math.PI * blendRate);
                    drawGlass(level, 1, 0, cut(0.54, 1));
                    if (progress === 1) {
                        mode = "served";
                        action = null;
                        done = current.done;
                    }
                    break;
                }
                case "drink":
                    drawGlass(level * (1 - cut(0.32, 0.72)), 1 - cut(0.85, 1), cut(0, 0.4) * (1 - cut(0.62, 0.95)), 1 - cut(0.64, 1));
                    if (progress === 1) {
                        mode = "choose";
                        action = null;
                        done = current.done;
                        resetFill();
                        setCamera(stationCamera);
                    }
                    break;
            }
        }
        notify(
            lenses.map(project),
            project(outlet),
            bounds(pint),
            cups.map(({ glassGroup }) => bounds(glassGroup)),
            mode,
        );
        done?.();
        if (action || motion) invalidate();
    }

    function highlight(value: number | null) {
        for (const [i, { shellMaterial, rimMaterial }] of cups.entries()) {
            const active = sizes[i] === value;
            shellMaterial.uniforms.hoverLight.value = active ? 1 : 0;
            rimMaterial.opacity = active ? 1 : 0.65;
            rimMaterial.emissiveIntensity = active ? 1.4 : 0.36;
        }
        invalidate();
    }

    function stage(next: Stage, volume: number) {
        const place = next === "ready" && mode !== "served";
        if (place) action = { kind: "place", ...timing(360) };
        else if (next === "size") action = { kind: "glasses", ...timing(285), fromPour: mode === "ready" || mode === "placing" };
        else action = null;
        mode = place ? "placing" : next;
        size = volume;
        resetFill();
        motion = true;
        invalidate();
    }

    function start(kind: "hold" | "drink", done: Complete, limit: () => void) {
        if (kind === "hold") {
            mode = "ready";
            action = { kind, ...timing(3200), done, limit };
        } else {
            action = { kind, ...timing(1360), done };
        }
        invalidate();
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        action = null;
        group.removeFromParent();
        const geometries = new Set<T.BufferGeometry>();
        const materials = new Set<T.Material>();
        group.traverse((object) => {
            if (!(object instanceof T.Mesh)) return;
            geometries.add(object.geometry);
            if (Array.isArray(object.material)) {
                for (const material of object.material) materials.add(material);
            } else {
                materials.add(object.material);
            }
            if (object instanceof T.InstancedMesh) object.dispose();
        });
        for (const geometry of geometries) geometry.dispose();
        for (const material of materials) material.dispose();
        shadowTexture.dispose();
        group.clear();
    }

    pint.visible = coaster.visible = shadow.visible = line.visible = spare.visible = false;
    for (const { glassGroup, mat, shade } of cups) glassGroup.visible = mat.visible = shade.visible = false;
    move(0);

    return {
        move,
        stage,
        start,
        closeValve,
        highlight,
        saveGlass,
        restoreGlass,
        clearSaved,
        savedPosition: () => project(target.set(spare.position.x, 1.145, spare.position.z)),
        resize,
        draw,
        dispose,
    };
}
