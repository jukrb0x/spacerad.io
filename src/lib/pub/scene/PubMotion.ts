import { MathUtils, PerspectiveCamera, Vector2, Vector3 } from "three";
import type { PubCameraId, PubManifest, PubPose } from "./PubAssets";

const worldUp = new Vector3(0, 1, 0);
const overviewPitchLimit = MathUtils.degToRad(2);
const maxOverviewHalfFov = Math.tan(MathUtils.degToRad(50));
const maxOverviewFitAspect = 1.65;
const wallClearance = MathUtils.degToRad(1);
const roomHalfWidth = 2.725;
// Inside faces at the front ends of the wall returns, in glTF coordinates.
const leftReturn = { x: roomHalfWidth - 0.053, z: -(0.137 + 2.61 / 2) };
const rightReturn = { x: -roomHalfWidth + 0.055, z: -2.91 };
// Outside edges of the cooler and window span in the exported room.
const windowNearEdge = { x: -2.8164, z: -1.52 };
const coolerFarEdge = { x: -0.9485, z: 1.1004 };
export const overviewPanAspect = 1.25;

export class Spring {
    velocity = 0;

    constructor(public value = 0) {}

    step(target: number, rate: number, dt: number) {
        const offset = this.value - target;
        if (Math.abs(offset) < 0.0001 && Math.abs(this.velocity) < 0.001) return this.snap(target);
        const impulse = this.velocity + rate * offset;
        const decay = Math.exp(-rate * dt);
        this.value = target + (offset + impulse * dt) * decay;
        this.velocity = (this.velocity - impulse * rate * dt) * decay;
        return this.value;
    }

    snap(target: number) {
        this.velocity = 0;
        this.value = target;
        return this.value;
    }

    approach(target: number, rate: number, dt: number, immediate: boolean) {
        return immediate ? this.snap(target) : this.step(target, rate, dt);
    }
}

export class PubCamera {
    readonly camera = new PerspectiveCamera();
    private readonly measures = Array.from({ length: 9 }, () => new Spring());
    private readonly lens = new Spring();
    private readonly panTarget = new Vector2();
    private readonly yaw = new Spring();
    private readonly pitch = new Spring();
    private readonly minWallYaw: number;
    private readonly maxWallYaw: number;
    private readonly coolerWindowYaw: number;
    private readonly overviewPitch: number;
    private panHalfWidth = 0;
    private panHalfHeight = 0;
    private readonly position = new Vector3();
    private readonly target = new Vector3();
    private readonly up = new Vector3();
    private readonly right = new Vector3();
    private readonly offset = new Vector3();
    private readonly aim = new Vector3();
    private readonly forward = new Vector3();

    constructor(private readonly manifest: PubManifest) {
        const { position, target } = manifest.cameras.overview;
        const dx = target[0] - position[0];
        const dz = target[2] - position[2];
        const yaw = Math.atan2(dx, dz);
        this.overviewPitch = Math.atan2(target[1] - position[1], Math.hypot(dx, dz));
        const bearing = ({ x, z }: { x: number; z: number }) => Math.atan2(x - position[0], z - position[2]) - yaw;
        this.minWallYaw = bearing(rightReturn) + wallClearance;
        this.maxWallYaw = bearing(leftReturn) - wallClearance;
        this.coolerWindowYaw = (bearing(windowNearEdge) + bearing(coolerFarEdge)) / 2;
    }

    panBy(yaw: number, pitch: number) {
        const nextPitch = MathUtils.clamp(this.panTarget.y + pitch, -overviewPitchLimit, overviewPitchLimit);
        this.panTarget.set(this.clampPanYaw(this.panTarget.x + yaw, nextPitch), nextPitch);
    }

    resetPan() {
        this.panTarget.set(0, 0);
    }

    private clampPanYaw(yaw: number, pitch: number) {
        // The most oblique corner has less forward depth when the camera tilts.
        const elevation = this.overviewPitch + pitch;
        const cornerDepth = Math.cos(elevation) - this.panHalfHeight * Math.abs(Math.sin(elevation));
        const halfYaw = Math.atan2(this.panHalfWidth, cornerDepth);
        return MathUtils.clamp(yaw, Math.max(this.coolerWindowYaw, this.minWallYaw + halfYaw), this.maxWallYaw - halfYaw);
    }

    update(
        id: PubCameraId,
        inspectAnchor: Vector3 | undefined,
        aspect: number,
        viewportHeight: number,
        stripInset: number,
        mobile: boolean,
        pannable: boolean,
        pointer: Vector2,
        time: number,
        dt: number,
        immediate: boolean,
    ) {
        const pose: PubPose = this.manifest.cameras[id];
        this.position.fromArray(pose.position);
        this.target.fromArray(pose.target);
        this.up.fromArray(pose.up);
        this.forward.subVectors(this.target, this.position).normalize();
        this.right.crossVectors(this.forward, this.up).normalize();

        let tanHalfFov = Math.tan(MathUtils.degToRad(pose.verticalFovDegrees) / 2);
        if (id === "board") {
            this.position.addScaledVector(this.forward, -0.48);
            this.target.y -= 0.025;
            const depth = this.position.distanceTo(this.target);
            // Keep the wood frame between the site header and the active overlay.
            const top = Math.min(0.39, Math.max(0.16, 112 / viewportHeight));
            const bottom = inspectAnchor ? (mobile ? 0.53 : 0.88) : Math.max(top + 0.14, 1 - stripInset / viewportHeight);
            const width = mobile ? 0.85 : 0.49;
            tanHalfFov = Math.max(tanHalfFov, 0.66 / (2 * depth * aspect * width), 0.98 / (2 * depth * (bottom - top) * 0.88));
            if (!mobile) this.target.addScaledVector(this.right, 0.39 * depth * tanHalfFov * aspect);
            this.target.addScaledVector(this.up, (top + bottom - 1) * depth * tanHalfFov);
        } else if (inspectAnchor && id === "tap") {
            const offsets = this.manifest.inspectOffsets.tap;
            this.position.copy(inspectAnchor).add(this.offset.fromArray(offsets.position));
            this.position.z -= 0.07;
            this.target.copy(inspectAnchor).add(this.offset.fromArray(offsets.target));
            const halfHeight = this.position.distanceTo(this.target) * tanHalfFov;
            if (mobile) this.target.addScaledVector(this.up, -0.35 * halfHeight);
            else this.target.addScaledVector(this.right, 0.36 * halfHeight * aspect);
        } else {
            // Fit the authored horizontal composition on portrait screens without moving the camera.
            const minAspect = { overview: 1.0, tap: 1.09, fridge: 1.08 }[id];
            tanHalfFov *= Math.max(1, minAspect / aspect);
            if (pannable) {
                // Retain horizontal coverage in portrait and cap the vertical view on very tall screens.
                tanHalfFov = Math.min(tanHalfFov * Math.min(1, maxOverviewFitAspect / aspect), maxOverviewHalfFov);
                this.panHalfWidth = aspect * tanHalfFov;
                this.panHalfHeight = tanHalfFov;
                this.panBy(0, 0);
            } else if (id === "overview" && !immediate) {
                this.position
                    .addScaledVector(this.right, pointer.x * 0.028)
                    .addScaledVector(this.up, pointer.y * 0.018 + Math.sin(time * 1.28) * 0.009)
                    .addScaledVector(this.forward, Math.sin(time * 0.64) * 0.005);
                this.target.addScaledVector(this.right, pointer.x * 0.012);
            }
        }

        const fov = MathUtils.radToDeg(2 * Math.atan(tanHalfFov));
        const { x, y, z } = this.position;
        const values = [x, y, z, this.target.x, this.target.y, this.target.z, this.up.x, this.up.y, this.up.z];
        const frame = this.measures.map((measure, index) => measure.approach(values[index], 14.5, dt, immediate));
        const [px, py, pz, ax, ay, az, ux, uy, uz] = frame;
        const camera = this.camera;
        // A stretched portrait lens would expose the wall returns during a rotation into landscape.
        const nextFov = this.lens.approach(fov, 14.5, dt, immediate || (pannable && camera.aspect !== aspect));
        camera.position.set(px, py, pz);
        camera.up.set(ux, uy, uz).normalize();
        camera.lookAt(this.aim.set(ax, ay, az));
        this.yaw.approach(this.panTarget.x, 20, dt, immediate);
        this.pitch.approach(this.panTarget.y, 20, dt, immediate);
        if (pannable) {
            const pitch = MathUtils.clamp(this.pitch.value, -overviewPitchLimit, overviewPitchLimit);
            if (pitch !== this.pitch.value) this.pitch.snap(pitch);
            const yaw = this.clampPanYaw(this.yaw.value, pitch);
            if (yaw !== this.yaw.value) this.yaw.snap(yaw);
        }
        if (this.yaw.value) camera.rotateOnWorldAxis(worldUp, this.yaw.value);
        if (this.pitch.value) camera.rotateX(this.pitch.value);
        camera.near = pose.near;
        camera.far = pose.far;
        if (camera.fov !== nextFov || camera.aspect !== aspect) {
            camera.fov = nextFov;
            camera.aspect = aspect;
            camera.updateProjectionMatrix();
        }
        camera.updateMatrixWorld();
        return (
            this.yaw.value !== this.panTarget.x ||
            this.pitch.value !== this.panTarget.y ||
            nextFov !== fov ||
            this.measures.some((measure, index) => measure.value !== values[index])
        );
    }
}
