# 020. Distribution: unsigned NSIS installer + zip, released from a tag by GitHub Actions as a draft

- Status: Accepted (D-56, owner 2026-12-10; proposed D-55; plan `docs/plans/2026-12-10-m-dist.md`). **Built**
  (M-DIST, PR #14, 3e146e0); rehearsed with `v0.1.0-rc.2` 2026-12-14 (run 49400513925, all jobs green)
- Date: 2026-12-10
- Refines: ADR 001 (Electron, Windows-only); SPEC §2 (electron-builder NSIS), §12 (M-DIST, M6), §13 (SmartScreen)
- SPEC: §12, §13, §14

## Context
Today only a developer can run Pixmates (Node 24, pnpm 12, `pnpm install`, `pnpm sprites`, `pnpm dev`). D-55 moves
the distribution part of M6 forward: someone gets a GitHub link or an archive and runs the app with no setup, at zero
cost — no code-signing certificate, only free GitHub Actions and Releases on the public repo.
Facts (electron-builder 26.18.0, `app-builder-lib` typings and NSIS templates in the installed tree, checked
2026-12-10):
- NSIS `oneClick` defaults to `true` and `perMachine` to `false`. The per-user root is `$LocalAppData\Programs`
  (`templates/nsis/multiUser.nsh`), so no UAC prompt. `deleteAppDataOnUninstall` defaults to `false`.
- The `portable` target is an NSIS self-extractor. On **every launch** it unpacks the whole app into `%TEMP%`
  (`unpackDirName`, default = a per-build uuid). Its options are `requestExecutionLevel` (default `user`) and
  `splashImage`.
- `zip` archives the same `win-unpacked` tree that `--dir` produces, which is the tree `pnpm perf` measures.
- Unsigned downloads carry the Mark of the Web. SmartScreen shows «Windows захистив ваш ПК» → «Докладніше» →
  «Виконати однаково» for the installer and for a `Pixmates.exe` that Explorer extracted from a zip. Explorer passes
  the mark on to extracted files. Files an installer writes carry no mark. Smart App Control in enforcement mode
  blocks unsigned apps with no override.

## Decision
1. **Two artifacts, x64:** `Pixmates-Setup-<version>.exe` (NSIS, one-click, per-user, no admin, desktop + Start menu
   shortcuts, runs after finish, keeps `%APPDATA%\Pixmates` on uninstall) and `Pixmates-<version>-win-x64.zip`
   (archive of `win-unpacked`). **No portable exe.** It would extract the whole app (the `win-unpacked` size, measured at MD-00) to
   `%TEMP%` on every start, which is slow. It drops `koffi.node` and the exe into temp each time, and antivirus heuristics flag exactly that. It
   also gives no SmartScreen advantage over the zip. The installer is the recommended path: one SmartScreen prompt
   and none after. The zip is the "no install" path, with the same start-up as the installed app.
2. **Config:** `electron-builder.yml` keeps `files`, `asar*`, `extraResources`, `electronLanguages` and
   `electronFuses` unchanged. It adds `win.target: [nsis, zip]`, explicit NSIS options (the defaults above, written
   out), `artifactName` without spaces, and an app icon generated from the default character's art (ADR 004/005).
   `publish: null` stays. No `latest.yml` / blockmap is attached until auto-update (M6). Version = `package.json`
   `version`, SemVer, tag `vX.Y.Z` (`-rc.N` for rehearsals → GitHub pre-release). An rc tag is checked against
   `package.json` without its `-rc.N`, and the file names carry `X.Y.Z` only.
3. **Release workflow `.github/workflows/release.yml`,** on `push: tags: ['v*']` only; `permissions: {}` at the top,
   each job widened only as far as it needs:
   - `build` (pinned Windows image, `contents: read`): tag format and tag = `package.json` version (CHANGELOG
     section present); tagged commit is an ancestor of `origin/main`; `pnpm install --frozen-lockfile`; `pnpm
     check`, `pnpm eval`, `pnpm security`; `pnpm dist` (sprites → electron-vite → `check-build` → electron-builder
     nsis + zip); `check-packaged.ps1` (layout, fuses, smoke, silent install / uninstall); `SHA256SUMS.txt`; release
     notes from `CHANGELOG.md`; then upload-artifact.
   - `attest` (ubuntu, `id-token: write`, `attestations: write`, `artifact-metadata: write`; **no `contents`**, no
     checkout): download-artifact, `sha256sum --check`, `actions/attest` with `subject-checksums: SHA256SUMS.txt`.
     A separate job, so the OIDC token never sits next to `contents: write`.
   - `release` (ubuntu, `contents: write` only, needs `build` + `attest`): **no checkout, so no repository code runs
     with the write token**. It runs download-artifact, checks the exact file set and `sha256sum --check`, then
     checks that the tag (annotated tags followed) still points at the built commit, then `gh release create "$TAG"
     --verify-tag --draft` (`--prerelease` for `-rc.N`) with the files. So a draft exists only for a commit on `main`
     (checked in `build`) that the tag still names. The owner reads the draft and publishes it by hand. That click is
     the explicit approval `rules/release.md` asks for.
   - All actions are pinned by full SHA and checkouts use `persist-credentials: false`. No cache. The only secret is
     `GITHUB_TOKEN`. Values such as `github.ref_name` reach `run:` only through `env:`.
4. **A tag from a non-main commit:** the workflow runs from the tagged commit's own copy of `release.yml`, so a check
   inside it (`git merge-base --is-ancestor $GITHUB_SHA origin/main`) only catches mistakes; a hostile edit could
   remove it. The real gates are outside the workflow:
   - (a) a repository **tag ruleset** (free on public repos): only the owner may create, update or delete `v*`;
   - (b) the release is a **draft** until the owner publishes it;
   - (c) the ancestry check, which fails fast on an honest mistake.
5. **Checksums:** SHA-256 for every artifact, in `SHA256SUMS.txt` (`sha256sum` format) and as a table in the notes.
   The README shows `Get-FileHash` and `gh attestation verify --signer-workflow …/release.yml --source-ref
   refs/tags/<tag>`.

## As built (M-DIST, 2026-12-15)
- Sizes (`v0.1.0-rc.2`): installer 119,029,526 B, zip 150,846,676 B; gates 131 / 166 MB in `check-packaged.ps1`.
- The release job runs `pnpm check` on Windows while `ci.yml` runs it on Ubuntu: rc.1 failed on a test that relied
  on fast fsync (PR #16). Tests must not depend on the runner's disk speed.
- The rehearsal confirmed the ruleset bypass for tag create and delete, and the SmartScreen path in the README.

## Consequences
- Positive: no setup for users; one code path measured by `pnpm perf`; no paid service; the release token never
  meets repository code; checksums (and optional provenance) let users verify what they run.
- Negative: SmartScreen prompts, possible antivirus false positives, and Smart App Control blocks with no override
  (only signing fixes it, M6 if ever free or funded). Builds are not bit-reproducible: NSIS and zip timestamps
  differ. Provenance + the pinned lockfile / toolchain + the sprite lock show what went in. No auto-update yet: users
  re-download.
- Follow-ups (M6): electron-updater + `latest.yml` / blockmap, autolaunch, signing, e2e smoke on the packaged app.
