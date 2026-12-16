# Duck Software House — Interactive Voxel Studio UI

Interactive isometric stacked-pixel-art web UI for `agentic-software-house`, where the colleagues from `config/agents.json` live in a spacious `16 × 12` studio loft as animated voxel ducks working at chunky 90s CRT desks, chatting by the Kanban board, brewing espresso, and wading down a cedar dock to swim or nap beside an indoor courtyard pond.

The UI supports both standalone **Sandbox** mode (autonomous office simulation with scenarios and procedural audio) and connected **Runs** mode backed by `python3 -m house.web`.

Open **Experiments** in the top bar or visit `/experiments` to compare worker limits, throughput and delivery. The built-in warehouse data comes from [a single pilot](public/experiments.json) with the original five held-out checks. To load your own matched block, [export a comparison](../README.md#try-it-locally) and choose **Load JSON export**. The browser reads the selected file locally.

## Offline warehouse replay

Open `/demo` from the web app, or run `npm run build:demo --prefix web` after installing the frontend dependencies. Open the generated `web/dist-demo/index.html` directly or serve it from any static directory. The standard build keeps `/demo` available alongside the full studio.

The [recording](public/demo.json) contains selected events from the four-worker warehouse run, including the original review discussion and final Python files. Tool times are interpolated within each attempt. The office animation illustrates the event stream. Output token and elapsed time totals cover the whole run. The reviewer's decision and the independent post-run grade are separate. The [exporter](../eval/export_demo.py) requires the original local archive only when regenerating the recording. It omits prompts, reasoning, raw tool output, host paths and hidden checks.

### Publish the replay to GitHub Pages

1. Once the workflow is on the default branch, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. [GitHub Pages publishing settings](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site#publishing-with-a-custom-github-actions-workflow)
2. Open **Actions → Deploy Duck Studio to GitHub Pages → Run workflow** and select the default branch. Run the workflow again whenever you want to publish changes.
3. Open the site URL from the successful `github-pages` deployment. The replay is served at the project site root and the preview video is available at `duck-studio.mp4` under that URL.

## Quick Start (Connected Backend + UI)

```sh
# Install frontend dev tooling (first time only; 0 runtime dependencies)
npm install --prefix web

# Build production bundle into web/dist/ and start Python HTTP + SSE server
npm run build --prefix web
python3 -m house.web --host 127.0.0.1 --port 8765
```

Open `http://127.0.0.1:8765` and switch to **Runs** in the top bar (or open `?mode=runs`).

For hot-reloading UI development against a running backend, start `python3 -m house.web` and then run:

```sh
# Launches Vite dev server at http://127.0.0.1:5173 with /api proxied to :8765
npm run dev --prefix web

# Typecheck & build production bundle into web/dist/
npm run build --prefix web

# Preview the production bundle at http://127.0.0.1:4173
npm run preview --prefix web
```

### Connected Runs Features

- **Live SSE & Replay Playback:** Streams active runs via `/api/runs/<id>/stream` (`EventSource` with `Last-Event-ID` resume) or replays historical runs (including nested compare arms) with play/pause, speed controls (`1×`–`16×`), timeline scrubber, and event stepping.
- **Run Inspector Drawer:** Inspect **Feed** (events + highlighted `Console` logs & crash callouts), **Board** (task graph, acceptance criteria, per-phase/agent token usage breakdowns, and raw `report.json`), **Brains** (unified thinking, tool calls/results, assistant outputs, and lazy-loaded LLM prompts), **Files** (candidate repository browser), and **Memory** (team journal overview & replay).
- **Colleague Inspector:** Switch any duck's card between **Bio** (actions, status, persona), **Brain** (interleaved timeline of that colleague's thinking, tool executions, LLM reasoning, and office messages), and **Memory** (persistent relationships, scores, recollections, and patterns from memory journals).
- **Run Launcher & Team Editor:** Start or stop backend runs (`+ Run`) from project briefs or custom prompts, and add/edit/remove colleagues in `config/agents.json` (`Team` modal) with live roster synchronization.

### Controls & Shortcuts
- **Zoom & Pan:** Scroll wheel / trackpad pinch zooms smoothly toward your cursor (up to `450%` at full native `1.0×` voxel resolution); click-and-drag pans freely across the full-bleed studio (`+` / `-` to zoom, `0` or `Fit` to reset view, 1-finger drag & 2-finger pinch on touch devices).
- **Click any duck** (on the full-bleed canvas or bottom colleague dock) to open their **Colleague Card** with a live `1.0×` drag-to-spin portrait, **Follow** camera pin (`F` or double-click a duck), persona card, studio notes, and **Send To** quick commands (`Auto`, `Code`, `Swim`, `Coffee`, `Kanban`, `Nap`, `Chat`, `Wave`).
- **Scenario presets:** `Sandbox` (autonomous routines), `Sprint`, `Rework!`, `Ship!` (celebration + pixel confetti), and `Pond`.
- **Camera presets:** `SE` (default), `SW`, `NW`, `NE` (or keys `1`–`4`) with automatic cutaway walls and **no continuous 360° auto-orbit**.
- **Playback & Sound:** `Pause / Play` (or `Space`), speed toggle (`1× → 2× → 0.5×`), procedural SFX `On / Mute` toggle (pixel speaker icon or `M`, persisted in `localStorage`), and `Esc` to close the colleague card.

## Art Style & Technical Spec

Follows the pixel-stacking workflow from [fofr.ai/monstera-pixel-to-3d](https://www.fofr.ai/monstera-pixel-to-3d) (pixel-art stage only — pure HTML5 Canvas 2D, no Three.js / PBR):

- **Direct 3D indexed voxel synthesis:** `Uint8Array` (`Z × Y × X`), `0` = transparent, `1..N` = palette index.
- **Canonical character scale:** `96 × 96 × 120` voxel volume, standing height ~`98` voxels, body width ~`40` voxels. All 14 furniture and architecture packs share the exact same voxel density (`48 × 48` floor tiles, `z = 12` walking deck, `z = 8` pond waterline).
- **Bridged hue-shifted palette:** Every asset shares the deep indigo-plum outline ink (`#151220`), sunlit key light `(-0.26, 0.56, 0.787)`, and outline-free FX palette ranges (`>= fxStart`).
- **Mixel-free `1.0×` inverse-mapping projection:** Raw voxel slices have no baked outlines. Outlines (`1px` exterior silhouette) and internal depth creases (`> 8.5`) are applied in a `2D` post-pass on a native `1080 × 660` transparent buffer, composited full-bleed onto a sunlit architectural drafting mat with `image-rendering: pixelated`.
- **2-tier baked composition:** Static room geometry and 8 ambient water/foliage phases bake once per camera angle; dynamic CRTs, GPU rack, Kanban board, coffee bar, and animated ducks stamp from an LRU depth-sprite cache with visible-rect post-pass culling so zooming in stays locked at 60 FPS.

## Directory Layout

```text
web/
├── index.html                  # App shell entry
├── package.json                # Vite + TypeScript scripts (0 runtime deps)
├── tsconfig.json               # Strict TypeScript config
├── vite.config.ts              # Serves assets in dev/build & proxies /api to :8765
├── src/
│   ├── main.ts                 # Bootstrap, asset loading, pointer hit-testing, 60fps loop
│   ├── api/
│   │   └── studioClient.ts     # REST API client + RunEventStream (SSE) wrapper
│   ├── audio/
│   │   ├── duckVoices.ts       # Per-colleague stylized duck voice formant/pitch profiles
│   │   ├── sfxSynth.ts         # Zero-dep Web Audio API procedural SFX synthesizer
│   │   └── studioAudio.ts      # Mute persistence, spatial mix & snapshot diff audio director
│   ├── types/
│   │   ├── studio.ts           # Core UI/sim interfaces (DuckEntity, SceneSnapshot, props, HUD)
│   │   └── backend.ts          # Backend REST, SSE, BrainEntry, Memory & Launch interfaces
│   ├── data/
│   │   ├── roster.ts           # Colleague profiles & mergeRosterFromBackend helper
│   │   └── floorplan.ts        # Declarative 16×12 room layout, slots, spots & nav grid
│   ├── engine/
│   │   ├── cameraViewport.ts   # Smooth cursor-zoom, drag/pinch pan, bounds & duck-follow
│   │   ├── voxelLoader.ts      # Parallel fetch + native DecompressionStream('deflate-raw')
│   │   ├── voxelProjector.ts   # LRU DepthSpriteCache + 1.0× portrait projector
│   │   ├── pixelFx.ts          # Crisp pixel bubbles, 3×5 bitmap pills, pixel confetti
│   │   └── sceneCompositor.ts  # Native 1.0× 2-tier baker, cutaway walls, full-bleed blit
│   ├── sim/
│   │   ├── pathfinder.ts       # Corner-safe 8-way A* with strict Cedar Duck Dock bridge
│   │   ├── sandboxSim.ts       # Sandbox simulation + backend snapshot/roster sync hooks
│   │   └── runDirector.ts      # Event folding, replay scrubber, SSE & BrainEntry builder
│   ├── ui/
│   │   ├── hud.ts              # Floating plaques, colleague dock & inspector card (Bio/Brain/Memory)
│   │   ├── brainRenderer.ts    # Expandable cards for thinking, tools, outputs & LLM prompts
│   │   ├── runPanel.ts         # Run Inspector drawer (Feed/Board/Usage/Brains/Files/Report)
│   │   ├── timelineBar.ts      # Bottom replay & live SSE playback scrubber
│   │   ├── modals.ts           # Run Launcher & config/agents.json Team Roster editor modals
│   │   └── inspectorCanvas.ts  # Live 1.0× drag-to-spin duck portrait canvas
│   └── styles/
│       ├── studio.css          # Cozy parchment & #151220 ink theme, responsive mobile sheet
│       └── backend-ui.css      # Connected Runs mode panels, Brain cards, modals & timeline bar
├── assets/                     # Runtime-only compiled *_voxels.json payloads served at /assets/...
│   ├── ducks/                  # Base duck + 6 colleague variants (duck_voxels.json)
│   ├── furniture/              # CRT workstation, desk & chair, Kanban, GPU rack, coffee, Monstera
│   └── environment/            # Pond kit (dock, foliage, bench) + oak/rug/water/curb/wall tiles
└── tools/
    └── voxels/                 # Offline voxel authoring scripts, shared rig & CDP verifier
        ├── shared/             # Shared voxel engine, palette, base duck rig & viewer template
        ├── ducks/              # Per-colleague build.mjs + accessory scripts & lineup sheet renderer
        ├── furniture/          # Furniture & prop build.mjs generators
        └── environment/        # Floor/wall/pond kit build.mjs generators
```

## Rebuilding Voxels & Generating Previews

Regenerate any duck or prop payload (`web/assets/.../*_voxels.json`) and its gitignored preview HTML/PNG sheets (`web/.asset-previews/...`) from the repository root:

```sh
node web/tools/voxels/ducks/base/build.mjs
node web/tools/voxels/ducks/red-cap/build.mjs
node web/tools/voxels/shared/verify_viewer.mjs web/assets/ducks/base
```
