# AirBridge Agent & Contributor Guide

## Verification Commands

Run these checks locally before pushing changes. They match `.github/workflows/ci.yml`.

### Frontend (`frontend/`)

```bash
cd frontend
npm ci --ignore-scripts
npx tsc --noEmit
npm run lint
npm run build
```

- `npm run lint` runs `oxlint --deny-warnings`. Any lint warning or error exits with a non-zero status code and blocks CI in the `Frontend Lint, Typecheck & Build` job.
- Do not disable or weaken rules in `frontend/.oxlintrc.json`.

### Server (`server/`)

```bash
cd server
npm ci --ignore-scripts
npm test
```

- Syntax check: `node -c server/index.js`
