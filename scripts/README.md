# Building, testing and releasing

`npm run build` creates the extension. Its postbuild hook runs prepare-marketplace.mjs, which generates manifest.json and Extension/Build/liquid-lyrics.js from package.json. The build also includes this version's entry from Extension/CHANGELOG.md, which the update notice shows after an update.

## Build paths

Marketplace keeps loading the exact file an install was made from. manifest.json points new installs at Extension/Build/loader.js, and every older published path (Extension/Build/v1.0.0 … v1.4.0) holds the same loader. The loader reads the version in manifest.json and loads that release's tagged Extension/Build/liquid-lyrics.js, falling back to the copy on master until the tag is pushed.

Never move, rename or delete loader.js or the v<version> folders: installs made from them would stop loading. Each release replaces only Extension/Build/liquid-lyrics.js. CI checks that every published path still holds the loader.

## Checks and tests

Pull requests to master must pass the `Checks` and `Renderer (Chrome)` jobs. Run the same checks locally before pushing:

| Command | Checks |
| --- | --- |
| `npx tsc --noEmit` and `npx tsc -p tests/tsconfig.json --noEmit` | Source and test types |
| `npm run check` | Source audit: AST, CSS and script rules (ci-audit.mjs) |
| `npm run pins` | Romanizer pins match npm (a newer romanizer or AMLL Core release only warns) |
| `npm run test:lyrics` | Lyrics provider adapters in headless Chrome |
| `npm run test:renderer` | Lyrics view, full screen and controls in headless Chrome |

The browser suites use an installed Chrome, Chromium or Edge; set `LYRICS_TEST_BROWSER` to its path if none is found. Output and screenshots go to `logs/adapter-tests/` and `logs/renderer-tests/`. On CI, a failing run lists every failed check in the job annotation and uploads these folders as an artifact.

## Pinned downloads

The romanizers and the Japanese dictionary are downloaded at runtime and run only if they match the SHA-256 pinned in `src/lyrics/romanize.ts`, `romanize-jp.ts` and `lindera-store.ts`. CI runs `npm run pins` on every pull request: it fails when a pin no longer matches npm, and only warns when a newer romanizer or AMLL Core release is out, so an upstream release never blocks unrelated changes. The weekly Pinned versions workflow (`pins.yml`) runs `npm run pins -- --require-latest`, which fails on a newer release too, so it gets noticed.

| Command | Does |
| --- | --- |
| `npm run pins -- --update` | Moves every romanizer to its newest version and rewrites its hashes. Add a package name to update just that one. Run the tests before committing. |
| `npm run pins -- --skip pinyin-pro@3.30.0` | Records the skip in `scripts/version-skips.json`. The warning and the weekly failure stop until a release newer than the skipped one comes out. |

AMLL Core is never updated by the script, because its releases change how lyrics render. Update it in package.json by hand and test it, or skip the release.

## Choose a version

Run one of these when preparing a release, not for every commit:

| From 1.0.0 | Command | Result |
| --- | --- | --- |
| Bug fix | `npm version patch --no-git-tag-version` | 1.0.1 |
| New compatible feature | `npm version minor --no-git-tag-version` | 1.1.0 |
| Breaking change | `npm version major --no-git-tag-version` | 2.0.0 |

These commands update package.json and package-lock.json, then invoke the build to regenerate the manifest and the extension. Do not edit generated version strings by hand.

README-only changes need no bump or tag. Commit and merge them normally. Several code changes can also accumulate before one release: a fix merged without a bump reaches users only with the next release, and CI fails a pull request that changes Extension/Build/liquid-lyrics.js without a version bump.

## Example: release 1.1.0

1. Finish and verify the changes on a branch.
2. Add the newest entry to [Extension/CHANGELOG.md](../Extension/CHANGELOG.md), using the actual release date:

   ```md
   ## [1.1.0] - YYYY-MM-DD

   - Describe the feature included in this release.
   ```

   Write it before bumping: the build includes it for the update notice. If you change it afterwards, run `npm run build` again.
3. From 1.0.0, run `npm version minor --no-git-tag-version`.
4. Commit the changes, package metadata, changelog, manifest and generated build. Push and merge after CI passes. Marketplace users get the release at their next Spotify start after the merge.
5. Update master, check that the intended release is merged and the checkout is clean, then tag and push:

   ```sh
   git switch master
   git pull --ff-only
   git tag v1.1.0
   git push origin v1.1.0
   ```

Use the tag for the version you are releasing. The initial 1.0.0 release is already versioned; it needs v1.0.0, not another bump.

## What Actions does

Ordinary pushes run CI without publishing. A stable vX.Y.Z tag push starts the release workflow. It requires the tagged commit on master, matching package/lock/manifest versions, and the newest nonempty changelog entry. It then type-checks, runs the source audit, builds, confirms the committed build matches a fresh build of the tagged source, runs the lyrics and renderer browser tests, and publishes the extension with those notes and liquid-lyrics.js attached, then asks jsDelivr to refresh manifest.json and the release file. No AI writes the notes or chooses the version.

prepare-release.mjs validates this metadata during regular CI too. Tagging v1.1.0 while package.json still says 1.0.0 stops before publication. Changing src/ or the changelog entry after building the release commit also stops it: rebuild and commit the build before tagging. CI cannot infer that you intended a new release; you choose when to bump and tag.

Check the Actions run and release asset after publishing. Do not reuse an existing published tag for new changes.
