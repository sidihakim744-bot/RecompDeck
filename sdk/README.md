# RecompDeck SDK tools

`recompdeck-cli` validates a recomp's `recomplauncher.json` (or its whole release folder) with the
RecompDeck launcher's own checks — the same ones the Developer tools run in the launcher — before
you publish. It reads the release's own file (an AppImage's embedded manifest, when there is one)
and reports every problem it finds: nothing is downloaded, and no Launcher, catalog or network is
needed. The checks are the same for every recomp: no game is treated differently.

## Quickstart

Build it from a RecompDeck checkout (needs Rust 1.90+):

```
cargo build --manifest-path src-tauri/Cargo.toml --bin recompdeck-cli
./target/debug/recompdeck-cli validate path/to/release
./target/debug/recompdeck-cli validate path/to/release/recomplauncher.json --json
```

Or take the tool from a RecompDeck release (`recompdeck-cli-<os>-<arch>.tar.gz`, with the binary
inside), or build it with cargo:

```
cargo install --git https://github.com/sidihakim744-bot/RecompDeck --bin recompdeck-cli
```

`<path>` is a release folder, or the path of its `recomplauncher.json`. The report lists every
check as `ok`, `warn` or `error`, with the file checked and, when there are no errors, ends with
the `RecompDeck Ready` badge line. Warnings never fail the run; errors do.

Exit codes:

| Code | Means |
| ---- | ----- |
| 0 | No errors (warnings allowed): RecompDeck Ready |
| 1 | Errors found: fix them, then validate again |
| 2 | Usage or IO error (bad path, bad command line) |

`--json` prints the full report as JSON (the same shape the launcher's Developer tab reads):
`source`, `file`, `has_file`, `error`, `level`, `flow`, `caps`, `items` (each with `level`,
`text`, `detail`) and `converted` (your file in today's SDK, when it isn't yet).

## GitHub Action

Validate every release of your recomp with the launcher's own checks:

```yaml
name: Validate the release
on: push

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: sidihakim744-bot/RecompDeck/sdk/recompdeck-validate-action@main
        with:
          path: dist/MyGame-linux-x86_64
```

Inputs:

| Input | Default | What it does |
| ----- | ------- | ------------ |
| `path` | `.` | The release folder to validate, or the path of its `recomplauncher.json`. |
| `version` | `latest` | The RecompDeck release to take `recompdeck-cli` from. |
| `from_source` | `false` | `true` builds the tool with `cargo install --git` instead of downloading a release asset. Slower (it builds the launcher's library), and the only way on Windows runners or architectures without an asset. |

The action outputs `ready` (`true`/`false`). It needs `curl`, `jq` and `unzip` or `tar` (all on
GitHub's runners). The release asset it downloads must be named
`recompdeck-cli-<os>-<arch>.tar.gz` (or `.zip`) with the binary inside, for `linux`/`darwin` and
`x86_64`/`aarch64`.

## Badge

A static badge for your README, next to your release download:

```md
[![RecompDeck Ready](https://img.shields.io/badge/RecompDeck-Ready-brightgreen)](https://recomplauncher.com)
```

It says your release follows the RecompDeck standard. Run the action above on every release so the
badge stays honest: a release that fails validation shouldn't ship with it.