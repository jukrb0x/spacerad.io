# Beer Log pub architecture

`/beer-collection` prerenders the Beer Log title, description, and any published
tasting notes. Its React island loads Three.js when the pub opens. The room
fills the viewport below the floating site header.

## Scene assets

| Asset | Runtime use |
| --- | --- |
| `public/pub/jabriels-pub.glb` | Blender room, PBR finish maps, cooler hinges, shelf anchors, tap lenses, and slate |
| `public/pub/pub_manifest.json` | Y-up camera poses, inspection offsets, and named mesh bindings |
| `public/pub/pub_lightmap.hdr` | Cycles diffuse direct and indirect illumination on glTF `TEXCOORD_1` |
| `public/pub/pub_env.hdr` | Pub reflections filtered by `PMREMGenerator` |

The engine uses AgX, sRGB output, WebGL2 antialiasing, and device pixel ratio
up to two. Lightmapped materials keep their exported normal, roughness,
metalness, and ambient occlusion maps. They use the panorama for specular
reflections and the lightmap for diffuse illumination. Moving doors, drink
meshes, tap lenses, and the live slate use the same environment with a fixed
hemisphere fill. The cooler glass uses the export's zero roughness and
full-resolution transmission.

The Cycles bake offsets the white receiver by 1 mm to prevent it from
self-shadowing against the original surfaces. The exporter converts its
diffuse radiance to irradiance for Three.js. The oak slab uses the shared
reflection map at a lower intensity.

## Content and controls

`resolvePubItems.ts` groups public collection records. Badge artwork defaults
to the tap line. Other artwork defaults to the cooler. Drinks without artwork
default to the house board. An item's strict `pub` block can specify a station,
vessel, label texture, body, accent and liquid colors, or can size.

- The tap line uses six exported lenses per bank. Canvas textures apply each
  item's crop metadata. A machined brass sleeve surrounds each lens.
- The cooler uses four center anchors on the upper shelf. The lower shelf holds
  unlabeled bottle silhouettes. Inspection pulls the selected package forward
  and supports pointer and touch rotation.
- The house board displays four rows per page. The canvas redraws the heading
  and drink details when the UI language changes. Both board views frame the
  complete wood surround and leave room for the tasting dossier.

The station rail takes visitors from the overview to a station. Station
controls and raycast targets open individual drinks. Arrow keys browse and
Escape steps back. The tasting dossier opens on the right on desktop and at
the bottom on mobile. Reduced motion uses immediate camera and door changes
and removes sway and inertial spin.

## Runtime and teardown

`PubAssets.ts` loads and tracks the Blender assets. `PubRoom.ts` binds the scene
to the collection data and drives both cooler hinges at their exported
pivots. `PubMotion.ts` applies critically damped transitions to the manifest
camera poses. `PubEngine.ts` owns rendering, input, and GPU disposal.

The React island clears `data-pub-immersive` and disposes the engine during both
`astro:before-swap` and component unmount. Teardown aborts downloads, stops the
animation loop, closes decoded GLB image bitmaps, frees textures, geometries,
materials, and PMREM targets, and releases the WebGL context.

## Local checks

Run `node scripts/blender/inspect_pub.mjs public/pub` to inspect the GLB and verify the
camera coordinates, hinge anchors, baked texture maps, and atlas coverage.
Run `pnpm format`, `pnpm lint`, `pnpm check`,
`node --test tests/collection-content.test.mjs tests/pub-items.test.mjs`, and
`pnpm build`. The built Beer Log island should be the sole client entry point
to the lazy `PubEngine` chunk.
