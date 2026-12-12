import * as T from "three";

function foamMaterial() {
    return new T.ShaderMaterial({
        uniforms: { stout: { value: 0 } },
        vertexShader: `varying vec3 vP;varying vec3 n;varying float layer;
 void main(){vP=position;n=normalMatrix*normal;layer=uv.y;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `varying vec3 vP;varying vec3 n;varying float layer;uniform float stout;
 float hash(vec3 q){q=fract(q*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
 void main(){
 vec3 normal=normalize(n);
 vec3 p=vP*700.;
 float micro=hash(floor(p));
 float grain=hash(floor(p*.49));
 float pore=length(fract(p*.49)-.5);
 float holes=(1.-smoothstep(.08,.31,pore))*smoothstep(.41,.85,grain);
 float l=.62+.28*dot(normal,normalize(vec3(-.41,.68,.59)))+.14*normal.y;
 l+=.14*(micro-.5)+.065*(grain-.5)-.22*holes;
 l*=.75+.25*smoothstep(.0,.13,layer);
 vec3 ivory=mix(vec3(1.,.894,.69),vec3(.90,.70,.48),stout);
 gl_FragColor=vec4(ivory*max(.15,l),1.);
 #include <colorspace_fragment>
 }`,
    });
}

export function createFoam(group: T.Group, wallRadius: (height: number) => number) {
    const gridSize = 23;
    const center = (gridSize - 1) / 2;
    const cell = 0.08 / (gridSize - 1);
    const stiffness = (0.17 / cell) ** 2;
    const heights = new Float32Array(gridSize * gridSize);
    const velocities = heights.slice();
    const nodes = Array.from(heights, (_, index) => index).flatMap((index) => {
        const x = (index % gridSize) - center;
        const z = Math.floor(index / gridSize) - center;
        const radius = Math.hypot(x, z);
        if (radius > center) return [];
        const edges = [index - 1, index + 1, index - gridSize, index + gridSize].filter(
            (neighbor) =>
                neighbor >= 0 &&
                neighbor < heights.length &&
                Math.abs((neighbor % gridSize) - (index % gridSize)) <= 1 &&
                Math.hypot((neighbor % gridSize) - center, Math.floor(neighbor / gridSize) - center) <= center,
        );
        return [{ index, x, z, edges, jet: 1.25 * Math.exp(-(radius ** 2) / 6) - 0.145 * Math.exp(-(radius ** 2) / 58) }];
    });

    let time = 0;
    let rest = 0;
    function step(dt: number, flow: number) {
        rest += Math.min(0.1, dt);
        const stepTime = 1 / 120;
        while (rest >= stepTime) {
            rest -= stepTime;
            time += stepTime;
            const force = flow * (1 + 0.19 * Math.sin(time * 31) + 0.15 * Math.cos(time * 53));
            for (const { index, x, z, edges, jet } of nodes) {
                let laplacian = 0;
                for (const neighbor of edges) laplacian += heights[neighbor] - heights[index];
                const acceleration =
                    stiffness * laplacian -
                    115 * heights[index] -
                    10 * velocities[index] -
                    force * jet +
                    flow * 0.084 * Math.cos(x * 0.43 + z * 0.21 + time * 18);
                velocities[index] += acceleration * stepTime;
            }
            for (const { index } of nodes) heights[index] += velocities[index] * stepTime;
        }
    }

    const points = [
        [0, 0],
        [1, 0],
        [1, 0.1],
        [1, 0.3],
        [1, 0.8],
        [0.998, 0.94],
        [0.99, 0.975],
    ];
    for (let j = 18; j >= 0; j--) points.push([j / 19, 1]);
    const geometry = new T.LatheGeometry(
        points.map(([radius, height]) => new T.Vector2(radius, height)),
        80,
    );
    const positions = (geometry.attributes.position as T.BufferAttribute).setUsage(T.DynamicDrawUsage);
    const bindings = Array.from({ length: positions.count }, (_, i) => {
        const x = positions.getX(i);
        const z = positions.getZ(i);
        return {
            x,
            z,
            radius: Math.hypot(x, z),
            layer: positions.getY(i),
            index: Math.round(center + x * center) + Math.round(center + z * center) * gridSize,
        };
    });
    const material = foamMaterial();
    const head = new T.Mesh(geometry, material);
    head.visible = false;
    head.frustumCulled = false;
    group.add(head);

    function reset() {
        heights.fill(0);
        velocities.fill(0);
        rest = time = 0;
        head.visible = false;
    }

    function update(dt: number, flow: number, y: number, depth: number, stout: boolean) {
        step(dt, flow);
        head.visible = depth > 0.0001;
        if (!head.visible) return;
        material.uniforms.stout.value = stout ? 1 : 0;
        head.position.y = y;
        for (const [i, { x, z, radius, layer, index }] of bindings.entries()) {
            const wave = heights[index] * layer;
            const cap = (1 - radius ** 2) * 0.0012 + 0.0006 * Math.exp(-(((1 - radius) * 20) ** 2));
            const edge = 0.00045 * Math.sin(x * 9 + z * 6) * Math.cos(z * 12 - x * 5);
            const height = T.MathUtils.clamp(layer * (depth + cap + edge) + wave, 0, 0.159 - y);
            const radiusAtHeight = wallRadius(y + height);
            positions.setXYZ(i, x * radiusAtHeight, height, z * radiusAtHeight);
        }
        positions.needsUpdate = true;
        geometry.computeVertexNormals();
    }

    return { head, reset, update };
}
