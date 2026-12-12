import * as T from "three";

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const smooth = (value: number) => {
    const t = clamp(value);
    return t * t * (3 - 2 * t);
};
const gravity = 9.81;
const jetSpeed = 1.4;
const drop = (time: number) => jetSpeed * time + 0.5 * gravity * time * time;
const liquidHeight = (volume: number) => (Math.cbrt(0.031 ** 3 + (0.039 ** 3 - 0.031 ** 3) * volume) - 0.031) / 0.008;

export function makeFlow() {
    let time = 0;
    let amount = 0;
    let delivered = 0;
    let impact = 0;
    let foam = 0;
    let jetStart = 0;
    let jetEnd = 0;
    let speed = 0;
    let closedTime = 0;
    const inFlight: [time: number, amount: number][] = [[0, 0]];

    function reset() {
        inFlight.length = 0;
        inFlight.push([0, 0]);
        time = amount = delivered = impact = foam = jetStart = jetEnd = speed = closedTime = 0;
    }

    function step(seconds: number, size: number, gap: number, open: boolean) {
        const samples = Math.ceil(seconds * 120);
        const dt = samples ? seconds / samples : 0;
        const scale = Math.cbrt(size);
        for (let i = 0; i < samples; i++) {
            time += dt;
            if (!open) closedTime += dt;
            const ramp = smooth((time - 0.045) / 0.185);
            const rate = (0.368 - 0.152 * smooth((amount - 0.52) / 0.38)) * (1 + 0.038 * Math.sin(13 * time) + 0.023 * Math.sin(7 * time + 0.12));
            if (open) amount = clamp(amount + (dt * ramp * rate) / size);
            const distance = gap - (0.009 + liquidHeight(delivered) * 0.133 + foam) * scale;
            const impactSpeedSquared = jetSpeed ** 2 + 2 * gravity * distance;
            const travel = (Math.sqrt(impactSpeedSquared) - jetSpeed) / gravity;
            jetEnd = clamp(drop(Math.max(0, time - 0.045)) / distance);
            jetStart = clamp(drop(closedTime) / distance);
            speed = open ? ramp : 1 - smooth(closedTime / travel);
            inFlight.push([time, amount]);

            // Beer already in the jet keeps arriving after the valve closes.
            const departure = time - travel;
            while (inFlight.length > 2 && inFlight[1][0] <= departure) inFlight.shift();
            const [[t0, v0], [t1, v1]] = inFlight;
            const arrival = v0 + (v1 - v0) * clamp((departure - t0) / (t1 - t0));
            const delta = Math.max(0, arrival - delivered);
            delivered += delta;
            const energy = ((delta * size) / dt) * impactSpeedSquared * 0.49;
            impact += (energy - impact) * (1 - Math.exp(-17 * dt));
            const churn = 0.023 * impact * (1 + 1.95 * smooth((delivered - 0.72) / 0.28));
            foam = Math.min(foam + dt * (churn - 0.92 * foam), 0.15 - 0.133 * liquidHeight(delivered));
        }
        return { amount, height: liquidHeight(delivered), foam, impact, jetStart, jetEnd, speed, time };
    }

    return { reset, step };
}

export function spray(pint: T.Group) {
    const geometry = new T.SphereGeometry(1, 7, 5);
    const material = new T.MeshBasicMaterial({ color: 0xffe5ae, transparent: true, opacity: 0.86, depthWrite: false });
    const flecks = Array.from({ length: 26 }, () => ({
        verticalSpeed: 0,
        y: 0,
        radialSpeed: 0,
        angle: 0,
        age: 5,
        radius: 0,
    }));
    const spheres = new T.InstancedMesh(geometry, material, flecks.length);
    spheres.frustumCulled = false;
    spheres.renderOrder = 2;
    spheres.visible = false;
    pint.add(spheres);

    const drop = new T.Object3D();
    let seed = 108;
    const random = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
    };

    return function draw(dt: number, y: number, force: number, show: boolean) {
        spheres.visible = show;
        if (!show) {
            for (const fleck of flecks) fleck.age = 5;
            return;
        }
        let visible = 0;
        for (const fleck of flecks) {
            if (fleck.age > 1 && force > 0.09 && random() < 1 - Math.exp(-dt * force * 6)) {
                fleck.y = y;
                fleck.verticalSpeed = Math.min(Math.sqrt(Math.max(0, 2 * gravity * (0.163 - y))), (0.36 + random() * 0.48) * Math.sqrt(force));
                fleck.radialSpeed = 0.09 + random() * 0.13;
                fleck.age = 0;
                fleck.angle = random() * Math.PI * 2;
                fleck.radius = 0.00085 + random() * 0.00145;
            }
            if (fleck.age > 1) continue;
            fleck.age += dt;
            const height = fleck.y + fleck.verticalSpeed * fleck.age - 0.5 * gravity * fleck.age ** 2;
            const radius = 0.006 + fleck.radialSpeed * fleck.age;
            if (height < y - 0.001 || radius > 0.034 || height > 0.165) {
                fleck.age = 5;
                continue;
            }
            drop.position.set(Math.cos(fleck.angle) * radius, height, Math.sin(fleck.angle) * radius);
            const stretch = 1 + Math.abs(fleck.verticalSpeed - gravity * fleck.age);
            drop.scale.set(fleck.radius, fleck.radius * stretch, fleck.radius);
            drop.updateMatrix();
            spheres.setMatrixAt(visible++, drop.matrix);
        }
        spheres.count = visible;
        spheres.instanceMatrix.needsUpdate = true;
    };
}
