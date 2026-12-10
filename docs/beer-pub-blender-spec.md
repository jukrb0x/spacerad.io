# Gate 2 Spec: Blender Photorealistic London Pub & Cycles Look-Dev

## Visual Target
Use the local reference at `scripts/blender/reference/gate1-pub-concept.jpg` for the composition, metric proportions, material contrast, and warm late-night London gastropub lighting. The reference and raw Blender inputs stay local. See the [pub architecture](beer-pub-3d-architecture.md) for the shipped scene.

## Real-World Metric Layout (Right-Handed, 1 unit = 1 meter, Z-up in Blender -> Y-up on glTF export)
Keep the scene grounded in real London pub dimensions (bar counter runs along X, customer sits at +Y looking toward -Y, back-bar sits behind the bartender walkway at -Y):

1. **Continuous Foreground Bar Counter** (`X: -2.6m to +2.6m`, `Y: +0.05m to +0.72m`, `Z: 0 to 1.06m`):
   - Wide enough (~5.2m) so the hero 6-tap brass arch sits naturally with room for future horizontal bar-rail panning/banks when taps exceed 6.
   - Thick oiled dark oak/walnut bullnose beveled countertop (`bevel` modifier on every wood edge so overhead pendants catch crisp specular rims).
   - Paneled dark oak front apron with recessed molding frames, brass coat hooks under the overhang, and an aged brass footrail (`Z: 0.16m`) with floor/apron brackets.
   - Flush-mounted brushed stainless-steel double drip tray (`X: -0.58m to +0.58m`, `Y: +0.26m to +0.52m`) with perforated/slotted grate.
2. **Hero Arched Brushed-Brass 6-Tap T-Bar Bridge** (mounted on bar top behind drip tray, `X: -0.68m to +0.68m`):
   - Authentic curved tubular solid aged-brass arch with bolted flange bases, collars, 6 sculpted stainless spouts, 6 dark turned-wood/matte-black angled tap handles, and 6 clean circular illuminated badge medallions (`TapLens_0` .. `TapLens_5`, named meshes with clean planar front UVs so Three.js maps any 6 beer tap badges dynamically at runtime).
   - Keep badge emission subtle and clean (`strength ~0.85`, warm ivory backlight, zero bloom smear).
3. **Integrated Back-Bar Gantry & Cabinetry** (`Y: -1.15m to -0.62m`):
   - L-shaped or recessed architectural dark oak cabinet framing (`Z: 0 to 2.55m`) with crown molding, vertical pilasters, lower glassware cupboards, and upper display niches.
   - Back wall inside niches: glossy deep bottle-green glazed ceramic subway/metro tiles (`long_white_tiles` tinted to rich bottle green `#0f3a23` with glossy glaze roughness `0.12-0.22` + real normal map grout lines!) topped with subtle smoked antique mirror panels on the top shelf bays.
   - Hidden recessed warm LED strips (`2700K`) tucked strictly under the front lip of each timber shelf so light washes down across the green tiles and real modeled ambient glassware (tulip pint glasses, dimpled mugs, dark amber spirit bottles) — NO exposed glowing white tubes!
4. **Integrated Double-Door Commercial Glass Bottle & Can Cooler** (`X: +0.95m to +2.05m`, `Y: -1.10m to -0.55m`, `Z: 0.90m to 1.92m`, recessed flush into right back-bar oak cabinetry, plus a matching lower under-counter cooler base for authentic pub scale):
   - Matte black powder-coated steel commercial frame with beveled seals, bottom vent grille, realistic vertical black door handles, and **two hinged doors (`CoolerDoor_L`, `CoolerDoor_R`)** with exact pivot empties at their outer hinge axes so Three.js can swing them open smoothly!
   - **Crystal-clear architectural glass panes**: thin clear glossy glass (`IOR 1.5`, crisp specular reflection, zero fog, zero frost, zero low-res transmission blur) so bottles and cans read razor-sharp even through closed glass!
   - Interior: matte dark anodized back panel with subtle evaporator fan grille, two stainless/glass shelves (`Z: 1.05m` and `Z: 1.44m`) capable of holding up to 12–16 bottles/cans comfortably, lit by hidden recessed warm-neutral `3800K` top strip lights (angled inward, never flickering).
   - Named placeholder anchor empties (`CoolerSlot_0` .. `CoolerSlot_11`) + realistic high-segment LatheGeometry hero bottles & 440ml craft cans rendered in Cycles look-dev to verify proportions and reflections.
5. **Left Plaster Wall & Framed House Pours Chalkboard** (`X: -2.25m`, angled/mounted flush on left plaster wall above dark bottle-green timber wainscoting):
   - Dark beveled walnut frame + matte charcoal slate surface (`Chalkboard_Face` mesh with clean planar UV so Three.js dynamically draws bilingual house drinks onto it).
6. **Overhead Lighting & Ceiling Architecture**:
   - Coffered dark plaster/timber ceiling (`Z: 2.65m`) with soffit beam on the left.
   - Two low-hanging fluted amber/smoked glass pendant lamps with aged brass galleries, braided fabric cords, and warm `2700K` Edison filaments casting soft physical area-light pools down onto the bar counter and brass tap arch.

## Materials (Poly Haven CC0 Real PBR Assets in `scripts/blender/assets/`)
- **World IBL**: `scripts/blender/assets/hdri/warm_bar_2k.hdr` (low ambient strength `~0.18` so interior practicals dominate while metallic brass, glass, and oiled oak pick up rich real bar reflections).
- **Bar Counter & Oak Joinery**: `dark_wood` & `american_walnut_veneer` (`Diffuse`, `nor_gl`, `Rough`, `AO`) with subtle clearcoat (`0.15-0.25`) on the bar top for oiled-wood specular breakup.
- **Subway Tiles**: `long_white_tiles` (`Diffuse` multiplied with deep bottle-green `#144028`, `nor_gl`, low glazed `Rough`).
- **Aged Brass & Matte Steel**: `metal_plate` (`Rough` + subtle `nor_gl`) driving metallic patina on the tap arch, footrail, and powder-coated black cooler frame.
- **Left Plaster Wall**: `beige_wall_001` darkened to warm muted pub plaster (`#9c8872`).

## Gate 2 Deliverables (Cycles Look-Dev Stills ONLY — No Three.js Changes Yet)
Create `scripts/blender/build_pub.py` runnable headless via:
```bash
blender --background --python scripts/blender/build_pub.py -- --mode preview
```
Render 3 crisp 16:9 Cycles stills (with OpenImageDenoise, AgX color management, `1280x720`, 96–128 samples, Metal GPU if available or fast CPU) into `scripts/blender/renders/`:
1. `overview.png` — Barstool POV (~12° off-center angle, 35mm lens, eye height ~1.32m) matching `gate1-pub-concept.jpg` framing.
2. `tap_line.png` — Focused hero close-up of the arched brass 6-tap bridge, drip tray, and illuminated lenses.
3. `cooler_open.png` — Both cooler doors swung open (~105°), framing the illuminated bottles & cans cleanly straight-on with zero blur or glare.

Use `scripts/blender/export_pub.py` to bake the Cycles lightmap and export the room. Use `scripts/blender/pack_pub.mjs` to pack the GLB with Meshopt and WebP textures.
