# Collections: templates and authored data

Jabriel's Pub is published at `/beer-collection` through `src/pages/beer-collection.astro`.
Its route loads content and sorts entries. Collections navigation is available in
production on desktop and mobile; the page heading is indexed by Pagefind.

## Files to edit

- `src/content/collections/pages/beer.yaml`: heading, subtitle, section
  labels and source disclosures, in English and Chinese.
- `src/content/collections/items/beer/*.md`: one beer per file. Add/remove a file
  to add/remove an entry. `order` controls display order; filename is stable ID.
- `src/components/collections/CollectionPage.astro`: shared grid, hover, details,
  mobile panel, theme and lifecycle behavior. No beer list is embedded here.
- `src/utils/collectionSchema.ts`: strict public content schemas.
- `src/content.config.ts`: Astro glob loaders for YAML pages and Markdown items.

Each entry has `collection`, `order`, `title`, optional `maker` and local `image`, optional
`imageFit`/`crop`, bilingual `imageLabel`, `facts`, `summary` and `sources`.
Facts are label/value pairs rather than beer-specific component props. Asset paths
resolve relative to the Markdown file. Use the neighbouring entry as an example.
Crop metadata only controls existing artwork framing; it does not generate art.

## Personal notes

The Markdown body after the closing `---` is an optional personal note. Only add
actual user-authored or user-approved notes. Set `noteLanguage: zh` or `en` to
identify the authored language. Notes are not auto-translated and are never
required. An empty body omits the entire notes section. Brewery summaries and
personal notes remain separate; don't present brewery copy as personal critique.

Do not import raw Notion records. Drinking dates, venues, coordinates and travel
history are excluded, including hidden frontend data. The strict schema rejects
unknown frontmatter keys; authors must also keep private information out of prose.

## Jabriel's Pub

Jabriel's Pub is a full-viewport 3D pub with a floating site header. The route
prerenders its title and description for Pagefind and loads the Three.js engine
as the pub opens. The room uses a Cycles diffuse lightmap and a pub-specific
reflection environment. Reduced motion removes camera sway and inertial spin
and makes camera and door changes immediate. WebGL or asset failure shows a
bilingual status message. Leaving the route disposes the scene and clears the
immersive root attribute.

An optional `pub` block on an item can set its `station`, `vessel`, local label
`texture`, `bodyColor`, `accentColor`, `liquidColor`, or `canSize`. Badge art
defaults to the tap line, other art to the fridge, and drinks without artwork to
the house board. Crop metadata frames the verified artwork on its tap lens.
The tap line, cooler, and chalkboard page at six, four, and four drinks
respectively. See [the pub architecture](../docs/beer-pub-3d-architecture.md).

## Other collections

Add a YAML page record, a folder of Markdown entries with a matching `collection`
key, and a small route that loads those records and passes them to CollectionPage.
The template does not require ABV, brewery or beer style: supply appropriate facts
and section labels for coffee, games or photography. Only list usable routes in
`COLLECTION_LINKS`; do not add placeholder links. A future photographic gallery may
need a different image treatment while retaining the same content contract.

## Verification

`node --test tests/collection-content.test.mjs tests/pub-items.test.mjs` validates
the bilingual data, artwork references, public schema, and pub station mapping.
Browser checks cover viewport sizing, reduced motion, WebGL fallback, live
language changes, and station and drink focus on touch and keyboard. Inspect
opens a floating card on desktop and a bottom sheet on phones. Escape moves
back one level and restores focus to the drink or station button.

The current data contains 11 beers and Sangria de cava. Missing verified artwork places the drink on the house board as text. Missing ABV is explicitly unconfirmed. Leave sources empty when no public reference is available. Brand artwork is distinct from a verified product tap badge.

Artwork follow-up: Flight Mode uses a round crop of Big Smoke’s official tap photograph. Optional crop `height` preserves a non-square source aspect ratio; the canvas preserves the supplied crop on the tap badge. Stella, Estrella Galicia and Turia use fuller label artwork with attribution links. The Cow Pale Ale and Sangria remain text-only because no matching product mark is verified. Header tools are search, language, theme, with 44px hit targets and 4px gaps.
