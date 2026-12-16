# Repository Instructions (AGENTS.md)

This repository contains four main areas:
- `server/`: Node.js Express/WebSocket backend (`server/package.json`).
- `frontend/`: Vite + React + TypeScript UI (`frontend/package.json`).
- `extension/`: Chrome Manifest V3 extension with pre-compiled dashboard assets in `extension/assets/`.
- `native-host/`: Native messaging host scripts (`native-host/host.cjs`, `native-host/install.cjs`).

## Guardrails

- Keep `extension/assets/` committed and synchronized with `frontend/`. Whenever `frontend/` source code or dependencies change, run `npm run build:extension` and commit the updated files in `extension/assets/`.
- Always install dependencies with `--ignore-scripts` (`npm ci --ignore-scripts`) to match CI supply-chain guardrails.
- Keep commit messages clear, conventional, and free of emojis.

## Local CI Parity Commands

Run these commands from the repository root to match every check executed by `.github/workflows/ci.yml`.

### 1. Server Tests & Audit (`server/`)

Before opening a pull request or after making changes to `server/`, run:

```bash
cd server && npm ci --ignore-scripts && node -c index.js && npm test
```

### 2. Frontend Lint, Typecheck & Build (`frontend/`)

Before opening a pull request or after making changes to `frontend/`, run:

```bash
cd frontend && npm ci --ignore-scripts && npm run typecheck && npm run lint && npm run build
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json` and `tsconfig.node.json`).
- `npm run lint`: Runs `oxlint` to check for lint issues.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.

### 3. Extension & Native Host Checks

Install frontend dependencies (if not already installed) and build the extension bundle:

```bash
cd frontend && npm ci --ignore-scripts && npm run build:extension
```

Verify committed extension assets have no drift or untracked build outputs (run from repository root):

```bash
git diff --exit-code extension/assets/
test -z "$(git ls-files --others --exclude-standard extension/assets/)"
```

Validate `extension/manifest.json` as strict JSON:

```bash
node -e "JSON.parse(require('fs').readFileSync('extension/manifest.json', 'utf8'))"
```

Syntax-check extension and native host scripts:

```bash
node -c extension/background.js
node -c extension/popup.js
node -c native-host/host.cjs
node -c native-host/install.cjs
```
