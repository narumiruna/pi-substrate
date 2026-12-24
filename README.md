# Pi Substrate

Run scripts on a remote worker without replacing a Pi agent's local tools.

- [Tool Worker](packages/tool-worker/README.md) provides the QuickJS runtime and a client for existing streams.
- [Workermode](packages/workermode/README.md) registers one Pi tool and borrows a session client for each script.

Use Node.js 26. Run `npm ci` and `npm run ci` from the repository root. For the additional worker replacement check, use a Linux host with Docker and run `node packages/workermode/tests/deployment.mjs` after building. It builds a disposable image and uses temporary bind mounts. See [acceptance evidence](docs/prd/pi-tool-worker.md#verification).

This repository uses npm workspaces. The private root manages shared tools and a single `package-lock.json`. Each package under `packages/*` has its own source, tests, and build output.

## Human workflow

Install [prek](https://prek.j178.dev/installation/), then install dependencies and enable the Git hooks. prek manages the Biome and zizmor hook environments:

```sh
npm install
prek install
npm run build
npm start
```

For an existing Husky checkout, run `git config --local --unset core.hooksPath` before `prek install`.

## Workspaces

Run commands from the repository root. `npm run build` and `npm test` run in every workspace. After building, `npm start` runs [`packages/template`](packages/template) and prints `Hello, world!`.

To build or test just the template:

```sh
npm run build --workspace packages/template
npm test --workspace packages/template
```

To add a package:

1. Copy `package.json`, `tsconfig.json`, `src/`, and `tests/` from `packages/template/` into a new directory under `packages/`.
2. Give the package a unique `name` and set `repository.directory` to its path from the repository root.
3. Run `npm install` at the root and commit the updated `package-lock.json`.

Each package extends [`tsconfig.base.json`](tsconfig.base.json) and compiles its own `src/` into `dist/`.

## Automation

```sh
npm run ci
```

GitHub Actions runs this command after `npm ci`. It checks the repository with Biome, then tests and builds all workspaces.

[`prek.toml`](prek.toml) uses the official [Biome hooks](https://github.com/biomejs/pre-commit) to format, organize imports, lint, and apply safe fixes to staged files before each commit. It also uses the official [zizmor hook](https://github.com/zizmorcore/zizmor-pre-commit) with `--pedantic` to audit supported staged YAML files. If a hook changes files, review and stage the changes before retrying the commit.

Run all hooks manually:

```sh
prek run --all-files
```

Keep the Biome hook revision aligned with `@biomejs/biome` in `package.json` and the schema version in `biome.json`. When updating Biome, migrate its configuration with `npm exec -- biome migrate --write`.

GitHub Actions use commit-pinned actions and job-scoped permissions. CI cancels superseded runs. Dependabot waits at least seven days before proposing new dependency versions; security updates are not delayed.

Audit the GitHub Actions and Dependabot configuration:

```sh
prek run zizmor --all-files
```

## Release workflow

In `narumiruna/typescript-template`, the workflow starts, but the release job is skipped. Projects created from this template run the job without changes to the workflow condition.

Before publishing, update `name`, `repository.url`, and `repository.directory` in each workspace's `package.json`. Put each package's `README.md` and `LICENSE` in its workspace. npm does not include these files from the repository root. Set `"private": true` on any workspace you do not want to publish.

Create and commit a changeset with each releasable change:

```sh
npm run changeset
```

When changesets reach `main`, [`.github/workflows/release.yml`](.github/workflows/release.yml) opens or updates a version pull request. Merging that pull request publishes the updated public packages and creates Git tags and GitHub releases.

Release runs are serialized per branch and do not cancel an active release.

Publishing uses npm trusted publishing. Configure each public package's trusted publisher with this GitHub repository and the `release.yml` workflow. Also allow GitHub Actions to create pull requests in the repository's Actions settings.

### GitHub changelog

[Changesets](https://github.com/changesets/changesets/tree/main/packages/changelog-github) links changelog entries to commits, pull requests, and authors during versioning.
GitHub Actions supplies `GITHUB_REPOSITORY` automatically.
Configure the repository's `PAT_TOKEN` secret for the release workflow, which passes it to Changesets as `GITHUB_TOKEN`.

To run `npm run changeset -- version` locally, set `GITHUB_REPOSITORY` to `owner/repo` and provide `GITHUB_TOKEN` with access to that repository.
