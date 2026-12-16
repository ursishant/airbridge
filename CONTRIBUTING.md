# Contributing to AirBridge

Thank you for your interest in contributing to AirBridge. We welcome bug reports, feature suggestions, and code contributions that improve macOS to Android continuity.

## Development Setup

### Prerequisites

- Node.js 18 or newer
- npm 9 or newer
- macOS for native host testing

### Installation

1. Fork and clone the repository:

   ```bash
   git clone https://github.com/ursishant/airbridge.git
   cd airbridge
   ```

2. Install dependencies for root tooling, server, and frontend, then enable pre-commit hooks:

   ```bash
   npm install --ignore-scripts
   npm run prepare
   npm install --ignore-scripts --prefix server
   npm install --ignore-scripts --prefix frontend
   ```

3. Start the development server and frontend:
   ```bash
   # Terminal 1: Start backend server
   node server/index.js

   # Terminal 2: Start frontend dev server
   npm run dev --prefix frontend
   ```

## Pull Request Guidelines

1. Create a descriptive feature branch from `main`.
2. Follow established project formatting (`.editorconfig` and Prettier) and architecture.
3. Run the automated repository lint and format checks:
   ```bash
   npm run lint
   npm run format:check
   ```
   To auto-format files before committing, run `npm run format`.
4. Run the server lint and test suite:
   ```bash
   npm run lint --prefix server
   npm test --prefix server
   ```
5. Ensure the frontend typechecks, lints, and builds cleanly without errors:
   ```bash
   npm --prefix frontend exec tsc -- --noEmit
   npm run lint --prefix frontend
   npm run build --prefix frontend
   ```
6. Commit messages must be clear, conventional, and free of emojis. Local pre-commit hooks (installed via `npm run prepare`) automatically run `oxlint` and `prettier --check` on staged files.
7. Submit a pull request targeting `main` with a clear explanation of changes.

## Security Disclosures

If you discover a security vulnerability, please do not disclose it in a public issue. Refer to [SECURITY.md](SECURITY.md) to report security concerns privately.
