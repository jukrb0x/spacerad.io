---
name: spaceradio-3d-spaces
description: Aesthetic, interaction, and Astro SPA engineering standards for interactive 3D showcases on spacerad.io (such as the Beer Log 3D Pub). Read alongside the project's installed threejs-* skills before designing or building any 3D showcase page.
---

# spacerad.io 3D Spaces Standard

Reading pages (Home, Blog, Channel, About) stay flat, fast, and editorial. Interactive 3D lives strictly inside opt-in showcase/gallery pages where spatial framing adds delight, and each collection picks its own fitting metaphor case by case (e.g., a 3D Pub cabinet for Beer Log, or a card-binder showcase for another collection).

## 1. Visual Taste, Full-Viewport Framing & Modern PBR Craft (Anti-Slop Checklist)

A 3D showcase on `spacerad.io` must feel like an immersive, modern architectural space — never a tiny embedded widget and never flat cartoon boxes in a void.

- **Full-viewport immersive takeover**: When 3D mode is active on a showcase route, the canvas fills `100vw × 100dvh` (`position: fixed; inset: 0`), with the site header floating translucently over the top edge (subtle gradient scrim, no opaque box cutting off the ceiling) and footer hidden until the user switches to 2D List mode. Always remove the immersive state cleanly on `astro:before-swap`.
- **Architectural enclosure & depth**: Build a full-width enclosing room/corner suitable for `16:9` and ultrawide viewports (side walls, recessed window frame with exterior dusk/city bokeh or daylight bounce, wainscoting/brick/tile relief, overhead ceiling beams, subtle non-interactive ambient glassware/shelf props, and gentle `FogExp2` depth).
- **True PBR materials with procedural surface maps**:
  - Pair every major hero surface with procedural **albedo + roughnessMap + bumpMap/normalMap** generated on high-DPI offscreen canvases (oiled walnut/oak wood grain with satin clearcoat reflection, dark brick/plaster relief, brushed brass/stainless steel with `metalness: 0.85-0.95` and anisotropic-style brushed roughness, matte anodized aluminum, slate chalk texture).
  - Use `MeshPhysicalMaterial` for real glass (`transmission`, `ior: 1.5`, `thickness`, `clearcoat: 1`, tinted amber/green beer bottles, reflective fridge glass door).
  - Generate crisp high-DPI (`devicePixelRatio` capped at 2) `CanvasTexture` assets with `texture.colorSpace = THREE.SRGBColorSpace` for color maps (and linear color space for roughness/bump maps).
- **Physically based lighting, Cycles GI baking & AgX alignment**:
  - Use `THREE.AgXToneMapping` (matching Blender Cycles AgX Base Contrast), `THREE.SRGBColorSpace`, and native WebGL2 MSAA (`antialias: true`) with max texture anisotropy (`renderer.capabilities.getMaxAnisotropy()`) so wood grain and metal stay crisp at grazing angles.
  - Prefer offline Cycles Diffuse-only linear HDR GI lightmaps (UV2) + baked per-material ORM/Normal maps + a custom Cycles-rendered equirectangular pub reflection `.hdr` (`PMREMGenerator`), stripping duplicate IBL diffuse (`iblIrradiance`) on lightmapped static meshes so shadows never wash out.
  - **Zero `UnrealBloomPass`**, **zero low-res blurry `transmission` on display cooler doors**, and **zero hover light flashing**. Keep lighting rock-solid and physically grounded.
- **Editorial UI chrome**: Floating controls must use `spacerad.io` CSS tokens (`src/styles/_tokens.scss`), muted glass translucency (`backdrop-filter: blur`), and clean typography. Never add arcade HUD clutter, FPS crosshairs, or bouncy game popups.

## 2. Spatial Interaction Grammar (POI -> Enter -> Expand -> Exit)

Never force WASD or free-roam walking for a web showcase. Use a 3-level camera-guided state machine:

1. **Level 0 — Overview**: Wide framed view of the whole showcase with gentle pointer parallax (subtle, damped, clamped). Distinct clickable Points of Interest (POIs) show calm hover highlights and spatial labels with item counts (e.g., `Tap Line · 6`, `Beer Fridge · 4`, `House Board · 2`).
2. **Level 1 — Enter & Expand POI**: Clicking a POI smoothly interpolates camera position and look-at target (`THREE.Timer` + frame-rate independent exponential damping) into a close-up, front-facing browse view and triggers physical expansion (e.g., swinging the glass fridge door open so the fridge fills the frame as an interactive shelf). Support keyboard/button/wheel browsing when a POI holds many items.
3. **Level 2 — Inspect Item**: Clicking a single object (tap lens, bottle, can, chalkboard item) spotlights or slides it forward slightly and opens the bilingual detail card (desktop side card, mobile bottom sheet).
4. **Clean Exit everywhere**: `Esc`, clicking a clear `← Overview` control, or clicking empty background steps back cleanly (`Inspect` -> `POI` -> `Overview`) and resets physical expansion (e.g., closing the fridge door).

## 3. Accessibility, Reduced Motion & Fallback

- **3D-first showcase routes**: A dedicated 3D showcase page (such as `/beer-collection`) can be 100% 3D full-viewport with no 2D mode switcher; keep semantic headings/metadata accessible for Pagefind and screen readers, plus keyboard/button navigation alongside 3D raycasting.
- **Reduced motion stays in 3D**: Under `prefers-reduced-motion: reduce`, keep the 3D showcase active and disable pointer parallax, ambient particle drift, and long camera easing rather than forcing users out of the scene.
- **Graceful WebGL fallback**: Only show a clean static fallback message when WebGL context creation genuinely fails. Never leave an unexplained blank canvas.
- **Bilingual parity (`en` / `zh`)**: All station labels, exit buttons, and item detail sheets must respond live to the site's language toggle (`data-i18n-*` / `data-ui-language`).

## 4. `spacerad.io` Astro SPA & Data Guardrails

- **Route-isolated lazy loading**: Always dynamically `import("three")` inside the showcase island only when 3D mode activates. Never pull `three` into `/`, `/posts`, or `/channel`.
- **Zero WebGL leaks across `<ClientRouter />`**:
  - Keep the Three.js runtime in `src/lib/<space>/scene/`. Mount the React UI with `client:only="react"`.
  - Dispose the scene from the React effect cleanup and the `astro:before-swap` listener on `document`. Use an `AbortController` to remove listeners when the scene is disposed.
  - Dispose every geometry, material, texture, `PMREMGenerator`, `WebGLRenderTarget`, `ResizeObserver`, and `renderer.dispose()`.
- **Theme subscription cleanup**: Subscribe via `onThemeChange()` from `src/stores/theme.ts` and call its returned disposer on teardown.
- **Strict public-only content schema**: Keep all authored entries inside `src/content/collections/` validated by `.strict()` schemas in `src/utils/collectionSchema.ts`. Never leak private log metadata (dates, venues, coordinates) and never fabricate logos for items that lack verified artwork.
