# CodeReview symbol parser provenance

`src/code-review/symbols/manifest.ts` pins the producer, parser, extractor, classifier, and
grammar labels. The adapter and changed-section producer implement the CodeReview contract and
have no runtime dependency on Oaink or its private engine. The named read-only source reference
in the task was used to compare narrow extraction and classification behavior; it is not shipped.

The runtime dependency is `web-tree-sitter@0.27.1`. Grammar WASM files are sourced at build time
from the exact `@repomix/tree-sitter-wasms@0.1.17` package. The build copies these assets beside
the worker; installed execution resolves only the bundled copies. SHA-256 hashes below identify
the exact assets used for this build:

| Asset                         | Grammar identity label          | Upstream grammar source                                                         | SHA-256                                                            |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `web-tree-sitter.wasm`        | `web-tree-sitter@0.27.1`        | [tree-sitter](https://github.com/tree-sitter/tree-sitter)                       | `beca80e44cccbf2299ed4d1e3fa6462a9a6fe818aeebf847547a392227ce4acc` |
| `tree-sitter-typescript.wasm` | `tree-sitter-typescript@0.23.2` | [tree-sitter-typescript](https://github.com/tree-sitter/tree-sitter-typescript) | `13677574a6375e1b12e98579850c55a4db5952ad8bacd673110007ac7cfd7e69` |
| `tree-sitter-tsx.wasm`        | `tree-sitter-typescript@0.23.2` | [tree-sitter-typescript](https://github.com/tree-sitter/tree-sitter-typescript) | `28fd7df7f2531af8deefa41c42b1f38a42b16141f8864d335439704eaf6cb465` |
| `tree-sitter-javascript.wasm` | `tree-sitter-javascript@0.25.0` | [tree-sitter-javascript](https://github.com/tree-sitter/tree-sitter-javascript) | `06ad932f038e999733c8aae0b7ff0c8bd22953c10a681d39c69c77e6e707c90e` |
| `tree-sitter-rust.wasm`       | `tree-sitter-rust@0.24.0`       | [tree-sitter-rust](https://github.com/tree-sitter/tree-sitter-rust)             | `a96b69c6fdf9d75b7df225af7e3544443cbd91c518dff3d7864bbef2463f57f0` |
| `tree-sitter-python.wasm`     | `tree-sitter-python@0.25.0`     | [tree-sitter-python](https://github.com/tree-sitter/tree-sitter-python)         | `36d25eee776af6293dc67bdf6f8f820af6a26bbc49e335cc4821dfd5a0dac685` |

The upstream WASM distribution is pinned to npm integrity
`sha512-tc3HnFqdMF1pXhIMzG3aTaBDpIiHK2tPfn3fwqA6P3WTbHa+1EuuTubbKshvmN7xCHP5Ojz0/VW4R+XvR88KOw==`
and source commit `1876d74fb86d4e45efade2176b71d776f430e7e6`. Its build manifest declares the
grammar package ranges; this project's manifest pins the task's specific grammar identity labels,
while the asset hashes bind the exact published WASM bytes. Third-party notices for the runtime,
grammar sources, and WASM distribution package are included beside this file.
