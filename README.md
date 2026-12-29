# SplatStage – Hybride 2D-Video- & 3D-Gaussian-Splatting-Plattform

Vollständige Implementierung einer browser-basierten Plattform für interaktive 2D-Video- und 3D-Gaussian-Splatting-Touren.

## Monorepo-Struktur

- `packages/core` (`@splatstage/core`) – Integer-Mikrosekunden-Timeline (`timeUs`), SQUAD/Catmull-Rom/Bogenlänge, 2.5D Walkable Polygon + `holesXZ` + 2D-A*-Rückflug, Store-ZIP (`.spv`) Writer/Reader mit Front-Index & SHA-256, `AssetProvider` (Single-File, Web-Paket, Modular), COLMAP-Parser, 4–6-Punkt-PnP-Solver und Preflight.
- `packages/renderer` (`@splatstage/renderer`) – `SplatRendererAdapter` mit `SparkSplatAdapter` (Three.js + Spark 2.0 WebGL2, Echtzeit-Height-Slice, Color-Match-Shader, Splat-Dichte-Heatmap, Active+Prefetch-1) und `PlayCanvasSplatAdapter` (WebGPU + WebGL2-Fallback für PoC-Benchmarks), `SingleCanvasCompositor` (`k1`-Entzerrung, Smoothstep, 9:16-Frame-Öffnung, Alpha/Differenz/Split-Wipe), `AdaptiveQualityController` und `AudioMixerEngine`.
- `packages/player` (`@splatstage/player`) – Web Component `<splat-stage>` (Shadow DOM, DSGVO-by-Default ohne Cookies/externe Fonts, Zero-Friction-Takeover, Dual-Audio, Minimap, Hotspots, WebVTT-Untertitel, Ca.-Maßband, Deep-Links, 720p-Fallback-Logik).
- `apps/server` (`@splatstage/server`) – Lokaler HTTP-Range- (`206 Partial Content`) & FFmpeg-Companion-Server (`H.264 1-s-GOP`, `k1 lenscorrection`, `AAC-LC -16 LUFS`).
- `apps/studio` (`@splatstage/studio`) – Authoring-Studio (3 Arbeitsmodi, Canvas-2D-Timeline, Top-Down + Live-3D + Inspector, 3-stufiges Match-Cut-Werkzeug, Preflight & `.spv`/Web-Paket-Export) inkl. `src-tauri/` Scaffold für spätere native macOS-App.
- `apps/player-demo` (`@splatstage/player-demo`) – Eigenständige Web-Player-Embed- & `.spv`-Drag-and-Drop-Testseite.

## Schnellstart (Lokal im Browser testen)

```bash
cd SplatStageStudio # bzw. in deinen Projektordner wechseln
npm install

# 1. Studio + lokalen FFmpeg/HTTP-Range-Server starten:
npm run dev
# -> Studio: http://localhost:5173
# -> Companion-Server: http://localhost:4179

# 2. Optional: Standalone Web-Player Testseite + Server starten:
npm run dev:player
# -> Web-Player Demo: http://localhost:5174
```

### Sofort ausprobieren (ohne eigene Aufnahmen)
1. Studio öffnen (`http://localhost:5173`).
2. Oben rechts auf **`✦ Demo-Projekt laden`** klicken (erzeugt ein synthetisches 2D-Interview-Testvideo + Dual-Audio; ein optionaler Beispiel-Scan unter `samples/demo/scene.spz` oder via `SPLATSTAGE_SAMPLE_SPLAT` wird automatisch geladen).
3. Im Tab **`2. Schnitt, Kamera & Match-Cut`** den **Match-Cut-Modus** testen, im Tab **`1. Szene & Ausrichtung`** Boden/Polygon prüfen und im Tab **`3. Vorschau & Export`** eine `.spv`-Datei erzeugen oder direkt auf den lokalen Range-Server publizieren.

### Eigene Aufnahmen importieren
- Im Tab **2 (Medien-Pool → `+ Import`)**: eigene `.ply`, `.spz`, `.splat`, `.sog`, `.rad` Scans, `.mp4`/`.mov`/`.webm` Videos, Bilder (`.jpg`/`.png`/`.webp`), `.m4a`/`.wav`/`.mp3` Audio, `.vtt` Untertitel sowie COLMAP `cameras.txt` & `images.txt` (im Match-Cut-Modus) laden.

### Konfigurierbare Umgebungsvariablen (`apps/server`)
- `SPLATSTAGE_SERVER_PORT` – Server-Port (Standard: `4179`)
- `SPLATSTAGE_PUBLIC_ORIGIN` – Basis-URL für Export-Links (Standard: `http://localhost:<PORT>`)
- `SPLATSTAGE_PLAYER_URL` – Basis-URL für den Player-Testlink (Standard: `http://localhost:5174`)
- `SPLATSTAGE_EXPORTS_DIR` – Export-Ordner (Standard: `./exports`)
- `SPLATSTAGE_PROJECTS_DIR` – Projekt-/Medien-Ordner (Standard: `./projects`)
- `SPLATSTAGE_SAMPLE_SPLAT` – Optionaler Pfad zu einer Demo-`.spz`-Datei (Standard: `./samples/demo/scene.spz`)

## Tests & Build

```bash
npm test      # Vitest Unit-Tests in packages/core
npm run build # TypeScript & Vite Produktionsbuilds aller 6 Workspaces
```

## Hinweis zum nativen Tauri-Build (optional)
Das Tauri-v2-Gerüst liegt unter `apps/studio/src-tauri/`. Sobald Rust (`rustup`) installiert ist, kann dort direkt der native macOS-Build gebaut werden. Bis dahin läuft das gesamte System ohne Einschränkungen im Browser über `apps/server` + `apps/studio`.
