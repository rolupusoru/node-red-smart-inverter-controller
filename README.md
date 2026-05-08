# Node-RED Smart Inverter Controller

Git-ready export of the Home Assistant + Node-RED smart inverter control flow.

The repository keeps the original Node-RED importable flow in `flows/flows.json`, while also extracting every Function node into `src/node-red/functions/` so Codex can review and modify logic as normal source code.

## Current control stack

- **Solar Export Controller** Node-RED tab.
- Home Assistant polling every 5 seconds for Solcast, Deye inverter, battery, grid, load, sun, and inverter readback entities.
- Collector functions normalize Home Assistant entity messages into grouped payloads: `solcast`, `pv`, `battery`, `grid`, `load`, `sun`, and `inverter`.
- `Agregated Sensor Inputs` joins those groups into the merged site payload.
- Main downstream logic includes:
  - `Grid Voltage Monitor`
  - `Forecast Analysis`
  - `Battery Scheduling`
  - `Solar Power Governor`
  - `System Workmode Controller`
  - `Telemetry Data Storage`
  - legacy/monolithic `Smart Export Control`

## Source of truth

For Node-RED deployment, `flows/flows.json` is still the importable source.
For code review and Codex edits, use `src/node-red/functions/*.js` plus `src/node-red/functions.json`.

After changing extracted function files, re-sync them into `flows/flows.json` with:

```bash
npm run sync:functions
```

Validate the flow JSON with:

```bash
npm test
```

## First GitHub import

```bash
git init
git add .
git commit -m "Initial Node-RED smart inverter controller import"
git branch -M main
git remote add origin <your-github-repo-url>
git push -u origin main
```

## Codex starting prompt

Use this after opening the repo in Codex:

```text
Read AGENTS.md first. Then inspect docs/project-context.md, docs/architecture.md, and src/node-red/functions.json. This is a Node-RED + Home Assistant smart inverter controller. Preserve Node-RED runtime semantics. Make small, reviewable changes. When changing function logic, edit src/node-red/functions/*.js, run npm run sync:functions, then npm test.
```
