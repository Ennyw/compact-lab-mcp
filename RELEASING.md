# Releasing Compact Lab MCP

The release workflow (`.github/workflows/release.yml`) publishes to npm with
provenance when a `v*` tag is pushed. The MCP Registry listing is published
separately from `server.json`.

## Current status (January 2027)

- [x] `compact-lab-mcp@1.0.0` published to npm (local publish, step 4 below).
- [x] npm Trusted Publisher configured (GitHub Actions: `Ennyw/compact-lab-mcp`,
      `release.yml`, environment `npm`).
- [x] `compact-lab-mcp@1.1.0` published to npm from GitHub Actions with
      provenance (`release.yml`, run `53129353371`, 2027-01-01).
- [x] `v1.0.0` and `v1.1.0` git tags and GitHub releases (CHANGELOG links to
      them).
- [x] MCP Registry listings published: `io.github.Ennyw/compact-lab-mcp` 1.0.0
      (workflow run `50269461952`, 2026-12-18) and 1.1.0 (workflow run
      `53133350630`, 2027-01-01).

For reference, the first release was cut from a local checkout with:

```bash
git tag -a v1.0.0 -m "Release v1.0.0" 730468dc710f684e8d3b90ee0d07167a1dc57cdc
git push origin v1.0.0
gh release create v1.0.0 --repo Ennyw/compact-lab-mcp --title "v1.0.0" --generate-notes --latest
```

Pushing the tag runs `release.yml`. It checks the registry first and skips the
publish step when that version is already on npm, so the run for `v1.0.0`
passes without republishing. If the `npm` environment does not exist yet,
GitHub creates it on that first run.

There is also a leftover `0.0.0-stage` version from npm staged publishing. It is
not tagged `latest`. Deprecate it if you want it hidden from installs:
`npm deprecate compact-lab-mcp@0.0.0-stage "staging placeholder; use 1.0.0 or later"`.

## First publish (done for 1.0.0)

1. Create or sign in to the npm account that owns the `compact-lab-mcp` package
   name (it was unclaimed as of December 2026):

   ```bash
   npm login
   npm whoami
   ```

2. Make sure the repository is public (GitHub OIDC provenance and the MCP
   Registry namespace both depend on it) and CI is green on `main`:

   ```bash
   gh repo edit Ennyw/compact-lab-mcp --visibility public --accept-visibility-change-consequences
   gh run list --limit 3
   ```

3. Run the pre-release checks locally:

   ```bash
   npm ci
   npm test
   npm pack --dry-run
   ```

4. First publish (from a clean checkout of the tagged commit; local publish is
   used once because a trusted publisher can only be configured after the package
   exists):

   ```bash
   npm publish --access public
   ```

5. On npmjs.com → package `compact-lab-mcp` → Settings → Trusted Publisher, add a
   GitHub Actions publisher with:
   - Organization or user: `Ennyw`
   - Repository: `compact-lab-mcp`
   - Workflow filename: `release.yml`
   - Environment: `npm` (create the same environment in the GitHub repo settings)

   Also enable "Require two-factor authentication or an automation token" as
   appropriate for the account.

6. Publish the MCP Registry listing (requires the repo to be public and the npm
   package to exist):

   ```bash
   # install mcp-publisher from https://github.com/modelcontextprotocol/registry/releases
   mcp-publisher login github
   mcp-publisher validate   # validated locally with v1.8.34 before first publish
   mcp-publisher publish
   ```

   The registry name is `io.github.Ennyw/compact-lab-mcp`.

   Or run the **Publish to MCP Registry** workflow from the Actions tab
   (`.github/workflows/publish-mcp-registry.yml`). It signs in with GitHub OIDC,
   so it needs no secret.

## Subsequent releases

1. Update the version in `package.json`, `src/version.ts` and `server.json`
   (including `packages[0].version`), and add a `CHANGELOG.md` entry.
2. Run `npm test` (the packaging test checks versions agree and the registry
   description stays ≤100 characters).
3. Commit, tag and push:

   ```bash
   git commit -am "Release v1.0.1"
   git tag v1.0.1
   git push && git push --tags
   ```

4. The `release.yml` workflow checks that the tag matches `package.json`, runs
   tests and `npm publish --provenance --access public`. If the version is
   already on npm, it skips the publish step instead of failing.
5. Re-run `mcp-publisher publish` so the registry picks up the new `server.json`
   version.

## Checklist

- [ ] All CI jobs green (tests on Linux/Windows/macOS, real toolchain on
      Linux/macOS, live proof server + Preview probe).
- [ ] `README.md`, `SUPPORT.md`, `CHANGELOG.md` reflect what was verified.
- [ ] `server.json` description ≤100 characters and versions match.
- [ ] No local absolute paths or secrets in tracked files.
