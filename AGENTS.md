# AGENTS.md

Instructions and verification commands for contributors and coding agents working in the AirBridge repository.

## Repository Layout

- `server/`: Node.js CommonJS backend (Express + WebSocket) and `node --test` suite (`server/test/`).
- `frontend/`: React + TypeScript + Vite web dashboard and extension dashboard bundle.
- `extension/`: Browser WebExtension scripts (`extension/background.js`, `extension/popup.js`, `extension/manifest.json`). Generated bundles in `extension/assets/` are excluded from lint and format checks.
- `native-host/`: CommonJS native messaging host scripts (`native-host/host.cjs`, `native-host/install.cjs`).

## Setup & Pre-commit Hooks

Because root setup and CI installs pass `--ignore-scripts`, install dependencies and enable git hooks explicitly:

```bash
# Install root lint, format, and git hook tooling
npm ci --ignore-scripts

# Install server and frontend dependencies
npm --prefix server ci --ignore-scripts
npm --prefix frontend ci --ignore-scripts

# Enable local Husky pre-commit hooks (runs oxlint + prettier --check on staged files)
npm run prepare
```

For fresh local development without lockfile strictness, you can use `npm install --ignore-scripts` in place of `npm ci --ignore-scripts`, followed by `npm run prepare`.

## Local Verification Commands (CI Parity)

Every check below mirrors `.github/workflows/ci.yml`. Run all of them before opening or updating a pull request.

### Repository Lint & Format

```bash
# Lint all packages (server, extension, native-host, and frontend)
npm run lint

# Individual lint targets matching CI
npm run lint:server
npm run lint:extension
npm run lint:native-host
npm run lint:frontend

# Check formatting across all authored source files (fails non-zero on drift)
npm run format:check

# Auto-format authored source files with Prettier
npm run format
```

### Server Checks

```bash
cd server
npm run lint
npm test
```

### Frontend Checks

```bash
cd frontend
npm run typecheck
npm run lint
npm run build
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json` and `tsconfig.node.json`).
- `npm run lint`: Runs `oxlint` to check for lint issues.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.

## Guardrails

- Do not disable lint rules or weaken checks to silence failures.
- Keep `extension/assets/`, `frontend/dist/`, `server/public/`, and `node_modules/` excluded from lint and format checks.
- Do not bypass pre-commit hooks (`--no-verify`). Fix reported lint or formatting issues before committing.
- Commit messages must be clear, conventional, and free of emojis.
