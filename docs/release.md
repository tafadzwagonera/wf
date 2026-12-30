# Release

This section explains the kinds of release `wf` supports, how the tests are organised, how the release is configured today, how to install and test a release binary, and how to publish each kind of release. The binary is one file. It does not need Node.js, Yarn or `node_modules`.

## Release Types

| Type | Example version | Where it lives | Who gets it |
|------|-----------------|----------------|-------------|
| Local | The version in `package.json` | `~/.local/bin/wf` on your machine | Only you. Nothing is tagged or pushed. |
| Release candidate (`rc`) | `0.1.0-rc.1`, `0.1.0-rc.2` | A GitHub pre-release with tag `v0.1.0-rc.1` | People who name the tag when installing. The plain install command skips it. |
| General availability (`ga`) | `0.1.0` | A GitHub release with tag `v0.1.0` | Everyone. The plain install command picks it up. |

A tag with `-rc` in it is published as a pre-release. Any other tag is published as a normal release.

## Tests

```bash
yarn test          # unit tests, including the SEA-specific specs
yarn typecheck
yarn lint
```

The unit tests for the binary are:

| Spec | What it covers |
|------|----------------|
| `src/common/utils/runtime-assets.spec.ts`, `runtime-assets.extract.spec.ts` | Reading embedded files, and extracting them with the right permissions |
| `src/common/utils/git-shim-path.spec.ts` | Extracting the git shim, and carrying on without it if that fails |
| `src/integrations/ai/adapters/anthropic-agent.adapter.spec.ts` | The `claude` lookup and its error messages |
| `src/integrations/ai/adapters/locate-claude-executable.spec.ts` | Finding `claude` and `node` on `PATH` |
| `src/integrations/ai/adapters/claude-cli-runner.sea.spec.ts` | The extracted `no-mcp.json` path passed to `claude` |
| `src/config/wf-config-loader.sea.spec.ts`, `wf-config-loader.sea-missing-jiti.spec.ts` | Loading `wf.config.ts` with the built-in `jiti` |
| `src/skills/sea-config.spec.ts` | Every skill is listed in `scripts/sea/sea-config.json` |

The binary itself is tested with manual smoke tests. Build it first with `yarn build:sea`, then run one test at a time:

```bash
yarn test:manual sea-binary-runs-without-repo-or-node.smoke
yarn test:manual sea-binary-ts-config-bundled-jiti.smoke
yarn test:manual sea-binary-cli-backend-extracts-shim-and-mcp-config.smoke
yarn test:manual sea-binary-agent-sdk-requires-claude-on-path.smoke
```

## Current Configuration

- Version tool: `yarn release` runs `commit-and-tag-version`. It bumps `package.json`, commits, and tags in one step. The commit message is `chore(release): Set version to <tag>`, and no changelog file is written (`.versionrc`).
- Workflow: `.github/workflows/release.yml`. It runs on a pushed tag matching `v*`, or by hand with Run workflow. It has three jobs:
  1. `build` runs once for each of `darwin-x64`, `linux-x64` and `linux-arm64`. It runs the tests, builds the binary, runs `yarn smoke:binary`, packs the tarball and uploads it. `darwin-arm64` is disabled in CI, so you build it by hand (see "Manual darwin-arm64 Release").
  2. `verify-install` downloads each tarball on a clean machine and runs `install.sh` against it. It also runs the bad-checksum and unsupported-chip checks, and installs in a bare `ubuntu:22.04` container on Linux.
  3. `publish` runs only for a tag. It writes `SHA256SUMS` and creates the GitHub release. It is the only job allowed to write.

  If `build` or `verify-install` fails, nothing is published. A tag build also stops if the tag does not match the `package.json` version.
- Scripts: `yarn build:sea`, `yarn smoke:binary`, `yarn release:local` and `yarn release:dry-run` live in `scripts/sea/`.
- Checked so far: a manual dry run of the workflow passed on all four targets, so the `macos-15-intel` and `ubuntu-22.04-arm` runners are available to this repository. GitHub retired the `macos-14` label, so `darwin-arm64` builds on `macos-15` when it is enabled.
- `darwin-arm64` in CI: disabled since 2026-12-29 because hosted Mac arm64 runners were short on capacity, and jobs were cancelled after a 15-minute queue. Both matrices in `release.yml` list three targets. See "Re-enabling darwin-arm64 in CI" to turn it back on.
- Not yet checked: a real Agent SDK stage run through the binary, and the Gatekeeper behaviour on a downloaded binary.

Version bump rules before `1.0.0`:
- A `feat:` commit gives a patch bump, and a `BREAKING CHANGE:` footer gives a minor bump. `1.0.0` only comes from `yarn release --release-as 1.0.0`.
- `feat!:` is rejected by the lefthook commit-msg regex, so mark breaking changes with a `BREAKING CHANGE:` footer.
- Run `yarn release` from a clean working tree.
- The pre-push hook reruns `yarn test:ci` when you push.

## Binary Installation

### Binary Anatomy

`dist-bundle/wf` is a Node.js single executable application (SEA). `yarn build:sea` makes it in three steps:

1. `yarn build` compiles the TypeScript project.
2. `scripts/sea/build-bundle.ts` uses esbuild to bundle the app and its dependencies into `dist-bundle/wf.cjs`. It fails if a dependency cannot be bundled, such as a native addon, or if the Agent SDK is missing.
3. `scripts/sea/build-binary.sh` copies the `node` program, embeds the bundle and the files listed in `scripts/sea/sea-config.json` (skills, `no-mcp.json`, the git shim, `package.json`, the command help catalogue) with `postject`, and signs the result on macOS.

What this means when you run it:
- The file carries its own Node.js, so the user needs no Node.js, Yarn or `node_modules`.
- The binary writes a few small helper files to `~/.wf/bin/` (the git shim and `no-mcp.json`) the first time it needs them.
- A `wf.config.ts` file loads without installing anything in your project. The binary includes its own copy of `jiti`.
- Agent SDK stages run through your installed Claude Code CLI. A real `claude` command must be on `PATH`. If it is missing, or it is a script and `node` is not on `PATH`, the stage stops with a message that says so.

A release publishes one tarball per target, named `wf-<version>-<os>-<arch>.tar.gz`, plus `SHA256SUMS` and `install.sh`. While `darwin-arm64` is disabled in CI, CI publishes three tarballs and you attach the `darwin-arm64` one by hand.

### Installing a Release Binary

1. Open a terminal on macOS or Ubuntu.
2. Run the install command:

   ```bash
   curl -fsSL https://github.com/tafadzwagonera/wf/releases/latest/download/install.sh | sh
   ```

3. The installer does these things, in order:
   - It detects your system (macOS or Linux) and chip (arm64 or x64).
   - It downloads the matching `wf-<version>-<os>-<arch>.tar.gz` and the `SHA256SUMS` file.
   - It checks the file against `SHA256SUMS`. If the check fails, it stops and installs nothing.
   - It copies `wf` to `~/.local/bin/wf` and makes it executable.
4. If the installer prints "add ... to PATH", add the folder to your shell profile and open a new terminal:

   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   ```

5. Check that it works:

   ```bash
   wf --help
   wf issue:cowsay
   ```

   `wf issue:cowsay` should print `wf v<version> is installed and working!`.

Examples:

```bash
# Install a specific version
curl -fsSL https://github.com/tafadzwagonera/wf/releases/download/v0.1.0/install.sh | WF_VERSION=v0.1.0 sh

# Install into a different folder
curl -fsSL https://github.com/tafadzwagonera/wf/releases/latest/download/install.sh | WF_INSTALL_DIR=/usr/local/bin sh

# Try a pre-release (the "latest" link skips pre-releases, so name the tag)
curl -fsSL https://github.com/tafadzwagonera/wf/releases/download/v0.1.0-rc.1/install.sh | WF_VERSION=v0.1.0-rc.1 sh
```

To update, run the install command again. It replaces the old file. To remove `wf`, delete `~/.local/bin/wf`. You can also delete `~/.wf/bin/`.

Things to know:

- The release must be public for the `curl` command to work without a token.
- If macOS blocks a downloaded binary, run `xattr -d com.apple.quarantine ~/.local/bin/wf`. Files fetched with `curl` are normally not blocked.
- If `which wf` still shows an older `wf` (for example a development copy linked into the nvm folder), that one comes first on your `PATH`. Run `npm unlink -g wf` and then `hash -r`, or put `~/.local/bin` earlier in `PATH`.

### Testing a Release Binary

Do these steps before you publish. They run the same checks as the release workflow, on your machine. You need Node.js and Yarn for this part.

Quick check: use your local binary as your `wf` command:

```bash
yarn release:local
npm unlink -g wf
which wf
```

What each line does:
- `yarn release:local` builds the binary, copies it to `~/.local/bin/wf` (or `$WF_INSTALL_DIR/wf` if set), and runs `wf issue:cowsay`. It then prints a `hash -r` reminder to run in your shell.
- You only need to run `hash -r` once per open terminal, the first time `wf` appears at that install path. After that, `yarn release:local` keeps overwriting the same file, so later rebuilds show up automatically in a terminal that already found `wf` there. Run `hash -r` again only if you change `PATH` or install to a different directory.
- `npm unlink -g wf` removes a global development copy of `wf` that would otherwise come first on your `PATH`. Skip this line if you want to keep that copy.
- `which wf` should print `$HOME/.local/bin/wf`. If it prints another path, that folder comes earlier in `PATH`.

This only tests the binary. The full steps below also test the installer and the checksum check.

Wrapped: `yarn release:dry-run` runs the tests, typecheck, lint, binary build and smoke test, then packs and installs a tarball for your machine's own OS/arch and runs the installer checks (steps 1 through 4 below). Use it as the normal pre-publish check. Run the steps by hand only when you need to repeat one in isolation, or to cover the optional Docker step.

1. Build the binary:

   ```bash
   yarn build:sea
   ```

   This compiles the project, bundles it into one file, and writes `dist-bundle/wf`. It takes about a minute.

2. Run the binary check:

   ```bash
   yarn smoke:binary
   ```

   It runs `dist-bundle/wf` from an empty folder with a nearly empty environment, then checks that:
   - `--help` matches `scripts/sea/golden/help.txt` exactly;
   - `issue:cowsay` prints the version from `package.json`;
   - the file type is correct and, on macOS, `codesign -v` passes.

   If you change a command description, the help text changes, and this check fails. A failing diff does not mean the binary is broken. It means the reference copy is out of date. Fix it by rebuilding (`yarn build:sea`), writing the new output over the reference file with `env -i PATH=/usr/bin:/bin HOME="$(mktemp -d)" dist-bundle/wf --help > scripts/sea/golden/help.txt`, reviewing the diff to confirm only the expected wording changed, then committing `scripts/sea/golden/help.txt` by itself before re-running `yarn smoke:binary`.

3. Pack the binary the same way the workflow does, and test the installer against it:

   ```bash
   VERSION=v0.0.0-dispatch
   TARGET=darwin-arm64        # or darwin-x64, linux-x64, linux-arm64
   WORK=$(mktemp -d)
   mkdir -p "$WORK/artifact"
   tar -czf "$WORK/artifact/wf-$VERSION-$TARGET.tar.gz" -C dist-bundle wf
   cp install.sh "$WORK/artifact/install.sh"
   (cd "$WORK/artifact" && shasum -a 256 "wf-$VERSION-$TARGET.tar.gz" > SHA256SUMS)

   export WF_VERSION=$VERSION WF_LOCAL_ARTIFACT_DIR="$WORK/artifact" WF_INSTALL_DIR="$WORK/wf-bin"
   sh "$WORK/artifact/install.sh"
   "$WORK/wf-bin/wf" --help
   "$WORK/wf-bin/wf" issue:cowsay
   ```

   `WF_LOCAL_ARTIFACT_DIR` makes the installer read files from a folder instead of downloading them. It needs `WF_VERSION` to be set.

4. Check the installer's safety behaviour:
   - Run the installer a second time. It should succeed and leave one `wf` file in the folder.
   - Replace the contents of `SHA256SUMS` with `0000  wf-$VERSION-$TARGET.tar.gz` and run it again. It should print "checksum mismatch" and install nothing.
   - Make `uname -m` report an unknown chip. It should print "unsupported architecture".

5. Optional, on Linux or with Docker: test the install in a bare Ubuntu container with no Node.js. Build the Linux binary inside a `node:22.17.1` container first, then:

   ```bash
   docker run --rm -v "$PWD/out:/artifact:ro" -e WF_VERSION=v0.0.0-dispatch \
     -e WF_LOCAL_ARTIFACT_DIR=/artifact -e WF_INSTALL_DIR=/tmp/wf-bin ubuntu:22.04 \
     sh -c 'sh /artifact/install.sh && /tmp/wf-bin/wf issue:cowsay'
   ```

   Build and test with the same chip type as your Docker host (arm64 on Apple Silicon).

6. Clean up the temporary folder: `rm -rf "$WORK"`.

## Publishing a Release

Checklist for every published release (`rc` or `ga`):

- Working tree is clean (`git status`).
- `yarn test`, `yarn typecheck`, and `yarn lint` all pass.
- `yarn smoke:binary` passes on a fresh `yarn build:sea`.
- `yarn release:dry-run` passes locally. It covers the same checks as CI's `build` and `verify-install` jobs, minus the other three OS/arch targets and the bare `ubuntu:22.04` container check.
- A dry run of the Release workflow is green on all of its `build` and `verify-install` jobs (three while `darwin-arm64` is disabled). In GitHub, open Actions, choose Release, and click Run workflow. This builds and checks everything and publishes nothing. `publish` shows as skipped, which is correct for a manual run.
- The `dist-bundle/` line is in `.gitignore`.
- While `darwin-arm64` is disabled in CI, follow "Manual darwin-arm64 Release" for every `rc` and `ga`.

### Manual darwin-arm64 Release

CI does not build `darwin-arm64` while it is disabled. Build it on an Apple Silicon Mac for every `rc` and `ga`, and attach it to the release CI publishes. Until you do, `install.sh` fails for Apple Silicon users on that tag.

You need an Apple Silicon Mac and `gh` signed in as the repository owner. Check with `gh repo view tafadzwagonera/wf --json viewerPermission`, which must print `ADMIN`.

Build first, push the tag second, attach right after. The gap between CI publishing and your attach is the only time `darwin-arm64` installs fail.

1. Cut the version and do not push yet. Use `yarn release --prerelease rc` for a candidate or `yarn release` for GA. `HEAD` is now the release commit, and the tag exists locally.
2. Use the same Node.js as CI. `.nvmrc` says `22`, so CI takes the newest 22.x. The `node:` line in the `build` job summary of the last tag run shows the exact version. Download that build from nodejs.org into a new folder, check its checksum, and put it first on `PATH` for this shell only:

   ```bash
   NODE_VERSION=v22.24.0
   NODE_DIR=$(mktemp -d /tmp/node.XXXXXX)
   curl -fsSL -o "$NODE_DIR/node-$NODE_VERSION-darwin-arm64.tar.gz" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-arm64.tar.gz"
   curl -fsSL -o "$NODE_DIR/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
   (cd "$NODE_DIR" && grep " node-$NODE_VERSION-darwin-arm64.tar.gz\$" SHASUMS256.txt | shasum -a 256 -c -)
   mkdir "$NODE_DIR/x" && tar -xzf "$NODE_DIR/node-$NODE_VERSION-darwin-arm64.tar.gz" -C "$NODE_DIR/x" --strip-components=1
   export PATH="$NODE_DIR/x/bin:$PATH"
   node -v
   ```

   `node -v` must print `NODE_VERSION`. The checksum line must print `OK`.
3. Run the same steps as CI's `build` job, from a clean tree at the release commit:

   ```bash
   yarn install --frozen-lockfile
   yarn test:ci
   yarn build:sea
   yarn smoke:binary
   ```

4. Pack the tarball the way CI does, and test the installer against it. Set `VERSION` to the tag, for example `v0.1.0`:

   ```bash
   VERSION=v0.1.0
   WORK=$(mktemp -d /tmp/wf-arm64.XXXXXX)
   mkdir "$WORK/artifact"
   tar -czf "$WORK/artifact/wf-$VERSION-darwin-arm64.tar.gz" -C dist-bundle wf
   cp install.sh "$WORK/artifact/install.sh"
   (cd "$WORK/artifact" && shasum -a 256 "wf-$VERSION-darwin-arm64.tar.gz" > SHA256SUMS)
   ```

   `mktemp -d` swaps each trailing `X` in the template for a random character, so each run gets its own empty folder under `/tmp` (for example `/tmp/wf-arm64.k3Fj9a`), which is why step 8 needs the printed path before it runs `rm -rf`.

   Then run the install and safety checks from steps 3 and 4 of "Testing a Release Binary", but skip its pack commands. Use `$WORK/artifact` as `WF_LOCAL_ARTIFACT_DIR`, the tag as `WF_VERSION`, and `darwin-arm64` as the target. Install, run and re-install. Then check that a bad checksum installs nothing, and that an unknown chip prints "unsupported architecture".
5. Push the commit and the tag, and wait for the run. All its jobs must be green, and `publish` creates the release with three tarballs:

   ```bash
   git push --follow-tags origin master
   ```

6. Attach the tarball and add its line to `SHA256SUMS`. `publish` writes that file in alphabetical order, so sort it again:

   ```bash
   mkdir "$WORK/release"
   gh release download "$VERSION" -R tafadzwagonera/wf -p SHA256SUMS -D "$WORK/release"
   cat "$WORK/artifact/SHA256SUMS" >> "$WORK/release/SHA256SUMS"
   sort -k 2 -o "$WORK/release/SHA256SUMS" "$WORK/release/SHA256SUMS"
   gh release upload "$VERSION" "$WORK/artifact/wf-$VERSION-darwin-arm64.tar.gz" "$WORK/release/SHA256SUMS" -R tafadzwagonera/wf --clobber
   ```

7. Check the release. `SHA256SUMS` must list four tarballs. Install from a clean place and check the version. For GA use the plain command. For a candidate, name the tag as in "Release Candidate":

   ```bash
   curl -fsSL https://github.com/tafadzwagonera/wf/releases/latest/download/install.sh | WF_INSTALL_DIR="$WORK/bin" sh
   "$WORK/bin/wf" issue:cowsay
   ```

8. Remove the temporary folders. Print each path with `echo "$NODE_DIR" "$WORK"`, then run `rm -rf` on those literal paths.

This was used for `0.1.0`. That tarball was built on a Mac, not by CI, and the `darwin-arm64` install checks ran on that Mac.

### Re-enabling darwin-arm64 in CI

Do this when hosted Mac arm64 runners have capacity again.

1. Add `- { target: darwin-arm64, runner: macos-15 }` as the first entry under `include` in both the `build` and `verify-install` matrices in `.github/workflows/release.yml`. `macos-14` is retired, so do not use it.
2. In GitHub, open Actions, choose Release, and click Run workflow. Confirm that both `darwin-arm64` jobs get a runner and pass. A job that waits 15 minutes and is cancelled with "not acquired by Runner of type hosted" means the capacity problem is still there.
3. Undo the edits made for the disabled state in this file: the `build` item and the `darwin-arm64 in CI` bullet under "Current Configuration", the sentence about attaching the tarball by hand under "Binary Anatomy", the last checklist bullet and the "lists four tarballs" note under "Release Candidate". Then delete "Manual darwin-arm64 Release" and this section.

### Local

No tag, no push, no GitHub release. Follow "Testing a Release Binary" above, starting with `yarn release:local`.

### Release Candidate

1. Commit and push your work to `master`.
2. Bump the version, commit and tag in one step:

   ```bash
   yarn release --prerelease rc
   ```

   This gives `0.1.0-rc.1` for the first candidate, then `rc.2`, and so on. The workflow stops a tag build if the tag does not match the `package.json` version, and this command keeps them in step.
3. Push the commit and the tag. Pushing the tag starts the real release workflow, so only do it when you mean it:

   ```bash
   git push --follow-tags origin master
   ```

4. Watch the run until it finishes. It takes about 5 minutes. Use the Actions tab, or:

   ```bash
   gh run list --workflow=release.yml --limit 3
   gh run watch <run-id>
   ```

   All `build` and `verify-install` jobs must be green, and then `publish` runs. If any job fails, nothing is published.
5. Open the release page, `https://github.com/tafadzwagonera/wf/releases/tag/v0.1.0-rc.1`. Check that:
   - it is marked as a pre-release;
   - it lists four tarballs (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), `SHA256SUMS` and `install.sh`. While `darwin-arm64` is disabled in CI, CI publishes only the other three, and the fourth appears after "Manual darwin-arm64 Release".
6. Install it from a clean place. Use a second machine if you can, or a fresh shell. The short install link skips pre-releases, so name the tag:

   ```bash
   curl -fsSL https://github.com/tafadzwagonera/wf/releases/download/v0.1.0-rc.1/install.sh | WF_VERSION=v0.1.0-rc.1 sh
   wf --help
   wf issue:cowsay
   ```

   `wf issue:cowsay` should print `wf v0.1.0-rc.1 is installed and working!`. This also proves the repository is public, because `curl` sends no token.
7. On macOS, check that the binary opens without a Gatekeeper warning. If it is blocked, run `xattr -d com.apple.quarantine ~/.local/bin/wf`, or look into Apple notarization.
8. Run one real Agent SDK stage with the installed binary. Use a stage with `backend: 'agent'` and a real `claude` on your `PATH`. No automated test covers this.

### General Availability

1. Make sure a release candidate has been installed and checked as above. See "Hold a Release Candidate Before Promoting" if commits landed after it.
2. Run `yarn release`. It turns the latest candidate, for example `0.1.0-rc.2`, into `0.1.0`. Use `yarn release --release-as X.Y.Z` to force a specific version.
3. Push the commit and the tag:

   ```bash
   git push --follow-tags origin master
   ```

4. Watch the run and check the release page as for a release candidate. This time the release must not be marked as a pre-release.
5. Install with the plain command and check the version:

   ```bash
   curl -fsSL https://github.com/tafadzwagonera/wf/releases/latest/download/install.sh | sh
   wf issue:cowsay
   ```

After this, the plain install command in the Installation section works for everyone.

### Hold a Release Candidate Before Promoting

Use this when a release candidate such as `0.1.0-rc.2` should run for a while before you release `0.1.0`. The plain install command skips pre-releases, so only people who name the tag get the candidate. Check `git tag` first to see which candidates already exist.

Pick one option:

1. Wait on the current candidate. Leave `package.json` at `0.1.0-rc.2` and keep working on `master`. When you are ready, run `yarn release`. It turns `0.1.0-rc.2` into `0.1.0`. Then run `git push --follow-tags origin master`.
2. Ship more candidates while you wait. After fixes, run `yarn release --prerelease rc`. This gives `0.1.0-rc.3`, then `rc.4`, and so on. Push each one with `git push --follow-tags origin master`. The workflow publishes each as a pre-release because the tag contains `-rc`.
3. Choose the version yourself. `yarn release --release-as 0.1.0` forces `0.1.0`, the same result as option 1. Use `--release-as 0.2.0` if the next release should skip `0.1.0`.

Things to know:
- `HEAD` is the latest commit on your current branch. `yarn release` puts the new version tag on that commit.
- Example: you cut `0.1.0-rc.2`, test it for a week, and merge three more commits to `master` in that time. If you then run `yarn release`, `0.1.0` includes those three commits. The candidate testing did not cover them.
- To avoid this, pick one:
  - Release from the candidate commit. Check out the commit tagged `v0.1.0-rc.2` and run `yarn release` there. The release commit and tag then sit off `master`, so sort out the branch before you push. This flow is untested.
  - Ship another candidate first. Run `yarn release --prerelease rc` to cut `0.1.0-rc.3` with the new commits in it. Test it, then promote it.
- If you merge nothing after the candidate, none of this applies. `HEAD` is the candidate commit.
- Run `yarn release` from a clean working tree in every case.

### Recovering From a Failed Tag Build

If a tag build fails, fix the problem and push the fix. If a half-created release exists on GitHub, delete it first. Then pick one path:
- Preferred: run `yarn release` on the fixed commit to cut a new, higher version. No tag is deleted.
- Reuse the number: delete the tag locally and on GitHub (`git tag -d vX.Y.Z` and `git push origin :refs/tags/vX.Y.Z`). Keep the same `package.json` version on the fix commit, then re-tag by hand with `git tag vX.Y.Z && git push origin vX.Y.Z`. Do not rerun `yarn release` here, because it would bump the version again instead of recreating the tag.
- Re-point an existing tag: `git tag -f vX.Y.Z HEAD`, then `git push origin vX.Y.Z --force`. Do not use `--follow-tags`, which only pushes new tags and silently skips one that already exists on origin.
