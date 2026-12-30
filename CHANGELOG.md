# Changelog

## [0.9.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.8.1...v0.9.0) (2026-12-30)


### Features

* align with Engram 3.9 and harden DSH integration ([b8d507b](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/b8d507b599848111cf3dd5f89b9070e1320212f8))

## [0.8.1](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.8.0...v0.8.1) (2026-11-09)


### Bug Fixes

* correct the ambiguous-workspace diagnosis and the spawned server's port ([e8631e6](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/e8631e6789ae7ad7b93e4d1cd781134ca314a9d5))
* **server:** pass the configured port to the spawned server ([0b4fc9a](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/0b4fc9a409be217ab8b5d80ae39285e76bf4cc26))
* **tools:** report the project ambiguity before a registration failure ([2f7f2bb](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/2f7f2bb90cac2e7cf09dc3619dc11aaf1bc8c4bf))

## [0.8.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.7.3...v0.8.0) (2026-11-09)


### Features

* align the tool surface with Engram 3.7.0 ([3cc7e7f](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/3cc7e7f5f1e0aa690ea6fcb81f20607fe3aef5f3))
* **tools:** expose mem_list_projects and forward mem_context compact/max_bytes ([407fde9](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/407fde9c12ba684616bb5b576fb0a26294d6ff3d))


### Bug Fixes

* **deps:** override zod to a patched 4.6 line for the dev tree ([fa1dbc1](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/fa1dbc169f715d9f6c75aa66d4482aaf86a69ab1))
* **tools:** send expected_project to Engram 3.7.0 observation routes ([5af8e21](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/5af8e21b5ce9f61544c711a0fe9dd306b97d8fc2))

## [0.7.3](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.6.1...v0.7.3) (2026-10-01)

The first release to reach the registry since 0.6.1. Identical source to 0.7.1 and
0.7.2, both of which were staged on npm and never approved; a staged version
cannot be published over directly, so the version was re-cut and this one was
published straight to the registry. See 0.7.1 and 0.7.0 below for everything it
contains.

## [0.7.2](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.6.1...v0.7.2) (2026-10-01)

**Staged on npm, but never published**: 0.7.3 supersedes it and is the first
release to reach the registry since 0.6.1. The version number stays spent so no
later release reuses it. Identical source to 0.7.1.

## [0.7.1](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.6.1...v0.7.1) (2026-10-01)

**Staged on npm, but never published**: 0.7.3 supersedes it and is the first
release to reach the registry since 0.6.1. The version number stays spent so no
later release reuses it.

It carries the DeepSeek Harness 0.2.0 compatibility work described under 0.7.0
below as well as the config standardization here.


### Features

* **config:** declare the plugin configuration as an exported schemastery `Config` that cordis validates before `apply` runs. `RawEngramConfig`, `DEFAULT_CONFIG`, the `pick*` fallback helpers and the unknown-key warning are gone; an out-of-range or wrong-typed value, an unknown key, or a malformed `ENGRAM_*` environment value now fails the plugin load with a named error instead of silently falling back to a default.


### Bug Fixes

* **types:** type the Cordis surface from the harness instead of hand-declared copies, so a harness rename such as `agent/session-start` to `agent/created` fails `pnpm run typecheck` instead of compiling silently.


### BREAKING CHANGES

* Invalid or unknown plugin configuration now fails the plugin load instead of falling back to defaults.

## [0.7.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.6.1...v0.7.0) (2026-09-30)

**Prepared and staged on npm, but never published**: 0.7.3 is the first release to
reach the registry since 0.6.1, and it carries this fix. The version number stays
spent so no later release reuses it.

DeepSeek Harness 0.2.0 support. The harness renamed its agent-lifecycle event, so
the plugin now requires 0.2.0-rc.2 or later and no longer supports the 0.1.x line.


### Bug Fixes

* **lifecycle:** warm a session on `agent/created`, the event DSH 0.2.0 renamed `agent/session-start` to. Without it, session warm-up silently stopped running and every capture waited for the first `mem_*` call to rebuild state lazily.


### BREAKING CHANGES

* **lifecycle:** DeepSeek Harness 0.1.x is no longer supported. The `agent/session-start` event this plugin subscribed to does not exist after 0.2.0.

## [0.6.1](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.6.0...v0.6.1) (2026-09-24)


### Bug Fixes

* **transport:** hold the event loop through a retry backoff ([b09745d](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/b09745df461637602bab5f21081a622969c65d9d))

## [0.6.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.5.0...v0.6.0) (2026-09-24)


### Features

* **session:** keep one Engram row per session via the runtime lease ([0a594a5](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/0a594a5c2eedcf65b563fdd8274c45308d2439ed))

## [0.5.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.4.1...v0.5.0) (2026-09-23)


### Features

* **tools:** expose mem_delete and send the Engram bearer token ([730212b](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/730212b5bfe7a7fec6ecfdd6ee7b0307b51f9d09))

## [0.4.1](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.4.0...v0.4.1) (2026-09-22)


### Bug Fixes

* **json:** normalize negative zero so tool output is always lossless JSON ([d9ae1a6](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/d9ae1a625fee2952575313ca17e106db0a685bc7))
* **json:** normalize negative zero so tool output is always lossless JSON ([3662a2b](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/3662a2bd055c4e69cae9622e8e5dc4b69cbc62d9))

## [0.4.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.3.1...v0.4.0) (2026-09-22)


### Features

* **memory:** scope recall to the session project, drop ambient injection, add stats/timeline ([71b8e09](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/71b8e09006ecec51daa6fdafd9e11738f2dd362e))
* **transport:** verify the server instance and report write timeouts honestly ([6ec734c](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/6ec734cebe0a5e2fd1a4d37b325721d09f33fa38))


### Bug Fixes

* **memory:** project-exact recall, on-demand context, and reference-aligned transport ([7a076d8](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/7a076d8c589bd3d16cf085288913e3e80c44f55d))

## [0.3.1](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.3.0...v0.3.1) (2026-09-21)


### Bug Fixes

* **changelog:** correct the 0.3.0 entry, which repeated commits 0.2.0 already shipped ([c27199d](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/c27199d616cc71ab7a986a14815e5c5bcf5fb47c))

## [0.3.0](https://github.com/ForeverYoungPp/dsh-gentle-engram/compare/v0.2.0...v0.3.0) (2026-09-21)

**Tagged and released, but never published to npm**: 0.3.1 is the first release that reached the
registry.

release-please measured this release from v0.1.1, because 0.2.0 was published to npm from a local
token and never tagged in this repository. The entries marked _already in 0.2.0_ are therefore not
new here; only the injection fix is.

### Features

* talk to Engram over HTTP instead of bridging its MCP server ([08c8ab3](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/08c8ab34eedd0cf16f2b706ea992adfbfa753ae2)) — _already in 0.2.0_

### Bug Fixes

* close this plugin's own Engram session when its agent is disposed ([f45a690](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/f45a6907584846730b1a9941b65a8a4e24712326)) — _already in 0.2.0_
* handle Engram project resolution failures ([cfa5752](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/cfa5752f2d1521c211b88b4ceb2b147b7e936dae)) — _already in 0.2.0_
* **injection:** stop re-injecting memory after a compaction, and fit the block ([58aea5f](https://github.com/ForeverYoungPp/dsh-gentle-engram/commit/58aea5ff7039186124b3b1b6a4bfc674c9f405f7))
