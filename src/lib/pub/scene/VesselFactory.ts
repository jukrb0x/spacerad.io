import { CylinderGeometry, Group, LatheGeometry, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, TorusGeometry, Vector2 } from "three";
import type { PubDrink } from "../types";
import { artworkTexture } from "./TextureComposer";

const segments = 96;
const frontArc = 0.46 * Math.PI * 2;
const bottleProfile: [number, number][] = [
    [0, 0.004],
    [0.021, 0.002],
    [0.03, 0],
    [0.033, 0.003],
    [0.035, 0.009],
    [0.035, 0.118],
    [0.0347, 0.131],
    [0.031, 0.142],
    [0.024, 0.155],
    [0.017, 0.169],
    [0.0134, 0.184],
    [0.0117, 0.218],
    [0.0138, 0.226],
    [0.0138, 0.233],
    [0, 0.234],
];

function lathe(points: [number, number][], material: MeshStandardMaterial) {
    return new Mesh(
        new LatheGeometry(
            points.map(([r, y]) => new Vector2(r, y)),
            segments,
        ),
        material,
    );
}

function ring(radius: number, thickness: number, y: number, material: MeshStandardMaterial) {
    const mesh = new Mesh(new TorusGeometry(radius, thickness, 12, segments), material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = y;
    return mesh;
}

function label(drink: PubDrink, image: HTMLImageElement | undefined, radius: number, height: number, middle: number, metalness: number) {
    const geometry = new CylinderGeometry(radius, radius, height, segments, 1, true, -frontArc / 2, frontArc);
    const frontWidth = 2 * radius * Math.sin(frontArc / 2);
    const { position, uv } = geometry.attributes;
    // Planar front projection keeps the printed letterforms legible across the arc.
    for (let i = 0; i < uv.count; i++) uv.setX(i, 0.5 + position.getX(i) / frontWidth);
    const map = artworkTexture(drink, { aspect: frontWidth / height }, image);
    const mesh = new Mesh(geometry, new MeshStandardMaterial({ map, roughness: metalness ? 0.43 : 0.72, metalness }));
    mesh.position.y = middle;
    return mesh;
}

function bottle(drink: PubDrink, image?: HTMLImageElement) {
    const glass = new MeshPhysicalMaterial({
        color: drink.bodyColor ?? "#664626",
        transmission: 0.94,
        thickness: 0.0025,
        roughness: 0.075,
        ior: 1.5,
    });
    const crownMetal = new MeshStandardMaterial({ color: drink.accentColor ?? "#b69862", metalness: 0.79, roughness: 0.32 });
    const liquid = new MeshStandardMaterial({ color: drink.liquidColor ?? "#512911", roughness: 0.33 });
    const crownGeometry = new CylinderGeometry(0.0141, 0.0151, 0.008, segments);
    const crownVertices = crownGeometry.attributes.position;
    for (let i = 0; i < crownVertices.count; i++) {
        const x = crownVertices.getX(i);
        const z = crownVertices.getZ(i);
        if (crownVertices.getY(i) >= 0 || Math.hypot(x, z) < 0.013) continue;
        const fluting = 1 + 0.035 * Math.cos(24 * Math.atan2(x, z));
        crownVertices.setXYZ(i, x * fluting, crownVertices.getY(i), z * fluting);
    }
    crownGeometry.computeVertexNormals();
    const crown = new Mesh(crownGeometry, crownMetal);
    crown.position.y = 0.237;
    return new Group().add(
        lathe(bottleProfile, glass),
        lathe(
            [
                [0, 0.006],
                [0.027, 0.006],
                [0.0323, 0.012],
                [0.0323, 0.123],
                [0.0304, 0.136],
                [0.022, 0.152],
                [0.0152, 0.168],
                [0.0115, 0.182],
                [0, 0.182],
            ],
            liquid,
        ),
        label(drink, image, 0.03535, 0.079, 0.073, 0),
        crown,
    );
}

function can(drink: PubDrink, image?: HTMLImageElement) {
    const height = { "330ml": 0.115, "440ml": 0.149, "500ml": 0.168 }[drink.canSize ?? "330ml"];
    const radius = 0.033;
    const aluminum = new MeshStandardMaterial({ color: drink.accentColor ?? "#c5c4bf", metalness: 0.91, roughness: 0.33 });
    const body = new MeshStandardMaterial({ color: drink.bodyColor ?? "#ddd3bd", metalness: 0.52, roughness: 0.38 });
    const tab = ring(0.0055, 0.0014, height - 0.0007, aluminum);
    tab.scale.y = 1.5;
    tab.position.z = 0.005;
    return new Group().add(
        lathe(
            [
                [0, 0.004],
                [0.025, 0.004],
                [0.027, 0.001],
                [0.03, 0.003],
                [radius, 0.009],
                [radius, height - 0.015],
                [0.0319, height - 0.011],
                [0.029, height - 0.006],
                [0.028, height - 0.003],
            ],
            body,
        ),
        lathe(
            [
                [0.028, height - 0.003],
                [0.026, height - 0.005],
                [0, height - 0.005],
            ],
            aluminum,
        ),
        ring(0.028, 0.0015, height - 0.0015, aluminum),
        ring(0.0267, 0.0015, 0.0015, aluminum),
        tab,
        label(drink, image, radius + 0.00035, height - 0.031, height / 2, 0.27),
    );
}

export function createCoolerVessel(drink: PubDrink, image?: HTMLImageElement) {
    return drink.vessel === "can" ? can(drink, image) : bottle(drink, image);
}

export function createCoolerSilhouette() {
    return lathe(bottleProfile, new MeshStandardMaterial({ color: "#252720", roughness: 0.62 }));
}
