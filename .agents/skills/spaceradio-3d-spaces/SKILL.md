---
name: spaceradio-3d-spaces
description: Use when designing, building, or profiling interactive 3D showcases on spacerad.io, including the Pub. Covers camera framing, contextual HUDs, input, gameplay, and Astro navigation. Read alongside the relevant installed threejs-* skills.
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
- **Contextual HUD**. For each state, identify what the player is looking at, what they need to decide, and when each prompt can disappear. Use a full scene reference to judge placement and scale. A crop can guide typography and icon treatment. Share site tokens (`src/styles/_tokens.scss`), type, keycaps, and icons across stations. In the Pub, keep primary actions beside their objects and stack secondary hints at the lower right.

## 2. Design each station around the player's task

Start with a wide overview, spatial labels, and subtle hover highlights. Guide the camera between stations without requiring free roaming. Reuse the room's canvas, renderer, and camera. As the camera moves closer, keep landmarks visible on desktop and mobile. During glass selection and pouring, frame the tap, glass, and counter together.

- **Browse and inspect.** Let players select bottles and chalk entries directly. The board already lists the drinks. Reveal bilingual details on inspection and keep the surrounding items visible.
- **Compare and act.** Keep tap badges clickable alongside the compact comparison list. Preserve tasting notes. Support keyboard and wheel browsing and show the scroll hint over the list. Once the player chooses a beer, let the glasses show the available sizes. Keep the current action discoverable even when the pointer leaves the object.
- **Return.** Give each state a clear next step back via `Esc` and a visible control. Restore the previous selection and camera framing. Reset physical changes such as an open fridge door when leaving the station.

### Input and feedback

Define which input owns the selection before wiring up events. In the glass picker, mouse hover previews a glass. Leaving restores the keyboard marker. Keyboard confirmation uses the stored selection even during a preview. A click or tap confirms the pointed glass directly. Provide a touch path for every action without requiring hover. Define how a held action ends on release, cancellation, or focus loss.

Simulate cues that help players time an action, such as rising foam and the last drops after release. Judge every nonempty pour against the chosen glass size. If a spill looks unconvincing, omit the effect and keep the overfill verdict. Apply capped rewards only on consumption. Let players discard and retry immediately.

## 3. Accessibility, Reduced Motion & Fallback

- **3D-first showcase routes**: A dedicated 3D showcase page (such as `/pub`) can be 100% 3D full-viewport with no 2D mode switcher; keep semantic headings/metadata accessible for Pagefind and screen readers, plus keyboard/button navigation alongside 3D raycasting.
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

## 5. Verify the experience

- **Startup.** Use `scripts/pub-profile.mjs` for the Pub. Measure time to the first successful interaction separately from steady-state frame rate. Before choosing compression, caching, or LOD, isolate request waiting, first byte, body transfer, decoding, GPU preparation, and first visible frame. Report cache state, network conditions, and whether the run used a local build or the deployed site.
- **Visual checks.** Compare the same camera views before and after asset changes. Check the first visible HUD text on direct entry and after Astro navigation. Verify the rendered glyphs, since a declared font can still fall back.
- **Working files.** Keep plans, prototypes, screenshots, and profiling reports in Orca scratch or a temporary directory. For local artifacts inside the repo, verify the path with `git check-ignore` first. Keep process notes out of tracked `docs/`.
