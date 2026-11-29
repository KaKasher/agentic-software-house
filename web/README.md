# Duck Software House — Interactive Voxel Studio UI

Interactive isometric stacked-pixel-art web UI for `agentic-software-house`, where the 6 colleagues from `config/agents.json` live in a spacious `16 × 12` studio loft as animated voxel ducks working at chunky 90s CRT desks, chatting by the Kanban board, brewing espresso, and wading down a cedar dock to swim or nap beside an indoor courtyard pond.

## Quick Start (Sandbox)

Requires Node.js 20+ (`npm install` only installs Vite + TypeScript; zero runtime dependencies).

```sh
# Install dev tooling (first time only)
npm install --prefix web

# Launch live dev server at http://127.0.0.1:5173
npm run dev --prefix web

# Typecheck & build production bundle into web/dist/
npm run build --prefix web

# Preview the production bundle at http://127.0.0.1:4173
npm run preview --prefix web
```

### Controls & Shortcuts
- **Click any duck** (on the isometric canvas or bottom roster strip) to open the **Duck Inspector Drawer** with a live `1.0×` interactive close-up (drag to turn, double-click to reset), persona card, live activity feed, and **Quick Commands** (`Auto`, `Code`, `Swim`, `Coffee`, `Kanban`, `Nap`, `Chat`, `Wave`).
- **Scenario presets:** `Sandbox` (autonomous routines), `Sprint`, `Rework!`, `Ship!` (celebration + pixel confetti), and `Pond Break`.
- **Camera presets:** `Iso SE` (default), `Iso SW`, `Iso NW`, `Iso NE` (or keys `1`–`4`) with automatic cutaway walls and **no continuous 360° auto-orbit**.
- **Playback:** `Pause / Play` (or `Space`), speed toggle (`1× → 2× → 0.5×`), and `Esc` to close the inspector.

## Art Style & Technical Spec

Follows the pixel-stacking workflow from [fofr.ai/monstera-pixel-to-3d](https://www.fofr.ai/monstera-pixel-to-3d) (pixel-art stage only — pure HTML5 Canvas 2D, no Three.js / PBR):

- **Direct 3D indexed voxel synthesis:** `Uint8Array` (`Z × Y × X`), `0` = transparent, `1..N` = palette index.
- **Canonical character scale:** `96 × 96 × 120` voxel volume, standing height ~`98` voxels, body width ~`40` voxels. All 14 furniture and architecture packs share the exact same voxel density (`48 × 48` floor tiles, `z = 12` walking deck, `z = 8` pond waterline).
- **Bridged hue-shifted palette:** Every asset shares the deep indigo-plum outline ink (`#151220`), sunlit key light `(-0.26, 0.56, 0.787)`, and outline-free FX palette ranges (`>= fxStart`).
- **Mixel-free `1x` inverse-mapping projection:** Raw voxel slices have no baked outlines. Outlines (`1px` exterior silhouette) and internal depth creases are applied in a `2D` post-pass on a `600 × 360` `1x` integer buffer, scaled via `image-rendering: pixelated`.
- **2-tier baked composition:** Static room geometry and 8 ambient water/foliage phases bake once per camera angle (`~30–50 ms`); dynamic CRTs, GPU rack, Kanban board, coffee bar, and animated ducks stamp from an LRU depth-sprite cache at `~2.7 ms/frame`.

## Directory Layout

```text
web/
├── index.html                  # App shell entry
├── package.json                # Vite + TypeScript scripts (0 runtime deps)
├── tsconfig.json               # Strict TypeScript config
├── vite.config.ts              # Serves /assets/*_voxels.json in dev & copies into dist/
├── src/
│   ├── main.ts                 # Bootstrap, asset loading, pointer hit-testing, 60fps loop
│   ├── types/
│   │   └── studio.ts           # Shared interfaces (DuckEntity, SceneSnapshot, props, HUD)
│   ├── data/
│   │   ├── roster.ts           # 6 colleagues synced with config/agents.json (extensible)
│   │   └── floorplan.ts        # Declarative 16×12 room layout, slots, spots & nav grid
│   ├── engine/
│   │   ├── voxelLoader.ts      # Parallel fetch + native DecompressionStream('deflate-raw')
│   │   ├── voxelProjector.ts   # LRU DepthSpriteCache + 1.0× inspector projector
│   │   ├── pixelFx.ts          # Crisp 1x bubbles, 3×5 bitmap pills, pixel confetti
│   │   └── sceneCompositor.ts  # 2-tier room baker, cutaway walls, post-pass, hitTest
│   ├── sim/
│   │   ├── pathfinder.ts       # Corner-safe 8-way A* with strict Cedar Duck Dock bridge
│   │   └── sandboxSim.ts       # Autonomous personality behaviors, commands & 5 scenarios
│   ├── ui/
│   │   ├── hud.ts              # Top studio bar, aspect-locked stage, roster, inspector drawer
│   │   └── inspectorCanvas.ts  # Live 1.0× drag-to-turn duck preview canvas
│   └── styles/
│       └── studio.css          # Dark studio theme, responsive desktop & mobile bottom sheet
└── assets/
    ├── gallery.html            # Single-page preview switcher for all 21 standalone viewers
    ├── shared/                 # Shared voxel engine, palette, base duck rig & CDP verifier
    ├── ducks/                  # Bare base duck + 6 bespoke colleague duck variants
    ├── furniture/              # CRT workstation, desk & chair, Kanban, GPU rack, coffee, Monstera
    └── environment/            # Pond kit (dock, foliage, bench) + oak/rug/water/curb/wall tiles
```

## Standalone Asset Gallery & Rebuilding Voxels

Open `web/assets/gallery.html` in a browser to cycle through all 21 standalone voxel asset viewers, or rebuild an individual duck from the repository root:

```sh
node web/assets/ducks/base/scripts/build.mjs
node web/assets/ducks/red-cap/scripts/build_duck.mjs
node web/assets/shared/verify_viewer.mjs web/assets/ducks/base
```
