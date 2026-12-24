---
name: release-check
description: Pre-release gate for a GitHub Release — full security and code review, all checks, live evals, perf on the packaged build, packaged-build and installer check, release checklist.
disable-model-invocation: true
argument-hint: "<version, e.g. 0.3.0>"
---
# Release check: $ARGUMENTS

1. Confirm the version in `package.json` matches `$ARGUMENTS` and that `CHANGELOG.md` (or the release notes draft) covers the changes since the last tag.
2. Run `pnpm check`, `pnpm test:coverage`, `pnpm security`, `pnpm eval -- --provider=mock`.
3. **Ask the user** before live evals (owner approval each time): `pnpm eval -- --provider=ollama --live` (local model, free) and optionally `pnpm eval -- --provider=haiku --live` (costs money; key in `$PIXMATES_EVAL_ANTHROPIC_KEY`, set by the user; spend cap `--max-cost`). Compare the scores with the last release's reports in `reports/evals/`.
4. Run `pnpm dist` once (it runs `pnpm build` itself; `--publish never`). Then the packaged check `powershell -File .github/scripts/check-packaged.ps1` (sizes, layout, fuses, smoke, silent install / uninstall; it refuses if Pixmates is installed for the user) and `/perf` (`pnpm perf`, plus `--ai-load` / `--dev` when those areas changed since the last tag). `/e2e` smoke only once `pnpm e2e` exists (M6).
5. Launch in parallel, each with the full diff since the last tag:
   - `electron-security-reviewer` (also check fuses, asar, devtools off, updater config once it exists);
   - `ai-reviewer`;
   - `code-reviewer`.
6. Manual checklist (ask the user to confirm the items you cannot check):
   - The installer runs on a clean Windows 11 user; the SmartScreen note is in the README.
   - Uninstall removes the app cleanly; `userData` is kept or removed as documented. Autostart if enabled — not built until M6, n.a. before.
   - Auto-update from the previous version works (test feed or pre-release) — not built until M6, n.a. before.
   - Characters hide in fullscreen (from M3; before it, a known limitation in the release notes); there is no click blocking outside character bodies; compat mode works.
   - The first-run privacy disclosure appears before the first AI request.
   - The README GIFs show only original characters; licenses for any third-party assets are listed.
7. Output: checks table, reviewer verdicts, perf numbers, eval scores, open items, verdict **READY** / **NOT READY**. Pushing the `v$ARGUMENTS` tag (`.github/workflows/release.yml` builds, checks and makes a **draft** GitHub Release) and publishing that draft happen only after explicit user approval; never `electron-builder --publish`.
