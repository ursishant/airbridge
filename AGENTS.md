# AGENTS.md

Instructions for coding agents working in the AirBridge repository.

## Local CI Checks

Before opening or updating a pull request, run the exact checks executed by `.github/workflows/ci.yml` from the repository root to preserve parity with CI:

### Server
```bash
npm --prefix server test
npm --prefix server audit --audit-level=high
```

### Frontend
```bash
npx --prefix frontend tsc --noEmit
npm --prefix frontend run lint
npm --prefix frontend run build
```

If dependencies are not yet installed, install them cleanly first (matching CI):
```bash
npm --prefix server ci --ignore-scripts
npm --prefix frontend ci --ignore-scripts
```
