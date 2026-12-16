# AirBridge Agent & Contributor Guide

## Local Verification

Run these checks locally before pushing changes. They match `.github/workflows/ci.yml`.

### Frontend (`frontend/`)

```bash
cd frontend
npm run typecheck
npm run lint
npm run build
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json` and `tsconfig.node.json`).
- `npm run lint`: Runs `oxlint --deny-warnings`. Any lint warning or error exits with a non-zero status code and blocks CI in the `Frontend Lint, Typecheck & Build` job. Do not disable or weaken rules in `frontend/.oxlintrc.json`.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.

### Server (`server/`)

```bash
cd server
node -c index.js
npm test
```
