# Project rules

- **Always increase the version number and push to GitHub.** After every
  completed change:
  1. Bump the patch version in the root `package.json` (`version` field) —
     this is the single unified app version used by the web UI
     (`artifacts/kitabsawt/src/app-version.ts`) and the `ttscf` CLI.
  2. Include the new version in the commit message, e.g.
     `Fix thing (1.0.5)`.
  3. Commit all changes and push to `origin/main`.
