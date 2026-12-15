---
paths:
  - "electron-builder.yml"
  - ".github/workflows/release*.yml"
  - "src/main/services/updater.ts"
  - "src/main/services/autolaunch.ts"
  - "build/**"
---
# Release rules — SPEC §2, §12 (M-DIST, M6), §14; ADR 001, 020

- Target: Windows NSIS (x64; arm64 when tested). `appId` is `io.github.oleg-baltarovych.pixmates`, fixed after the first public release. Electron fuses are on from M0 (see `security.md`).
- Versioning: SemVer, tag `vX.Y.Z` on `main` (`vX.Y.Z-rc.N` = rehearsal → pre-release; checked against `package.json` without `-rc.N`, file names carry X.Y.Z only); `CHANGELOG.md` `## [X.Y.Z] - YYYY-MM-DD` section in the release PR.
- Auto-update (M6, not built yet):
  - `electron-updater` with the GitHub provider;
  - checks on start and every 6 h, can be disabled in settings;
  - download in the background, install on quit;
  - never forced mid-session.
  Pre-releases only on an opt-in channel.
- Unsigned (ADR 020; signing only if free or funded, M6): the README explains SmartScreen / Smart App Control. A signing certificate, if added, is used only in CI via secrets and never committed (`guard-paths` blocks `*.pfx`/`*.p12`).
- Release workflow `.github/workflows/release.yml` (ADR 020 §3–5):
  - runs only on the owner's `v*` tag (tag ruleset); the tagged commit must be on `main` and the tag must still name the built commit;
  - `permissions: {}` at the top; `build` `contents: read`; `attest` `id-token` / `attestations` / `artifact-metadata: write` only; `release` `contents: write` only; jobs holding a write or OIDC token never check out or run repo code;
  - until M6 a release is exactly `Pixmates-Setup-X.Y.Z.exe` + `Pixmates-X.Y.Z-win-x64.zip` + `SHA256SUMS.txt`, unsigned, with build provenance; no `latest.yml` / blockmap until auto-update (M6);
  - checksums in `SHA256SUMS.txt` and as a table in the release notes.
- `release.yml` creates a **draft** automatically; nothing is ever auto-published. Publishing the draft is the approval step: only after `/release-check` is READY and the owner explicitly approves. Never run `electron-builder --publish` or `gh release create` by hand.
- Autolaunch: off by default, toggle in settings; uses the login-item API; removed on uninstall.
