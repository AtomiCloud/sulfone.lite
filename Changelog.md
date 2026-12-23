## [4.12.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.11.0...v4.12.0) (2026-12-23)


### ✨ Features ✨

* **probe:** report what every probe cost and what its proof rests on ([8aef7c0](https://github.com/AtomiCloud/sulfone.lite/commit/8aef7c015b9caf62a915a79ca75c6e7329702dff))


### 🐛 Bug Fixes 🐛

* **probe:** cost details can never fail a run ([f41c930](https://github.com/AtomiCloud/sulfone.lite/commit/f41c930475c99192fe97ec3e1d6a451b5bad8c18))
* **probe:** say when runsAlone does not hold, tighten a test ([4af72e2](https://github.com/AtomiCloud/sulfone.lite/commit/4af72e2707e663ccbbbe8e60974ed1b75bb76635))

## [4.11.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.10.2...v4.11.0) (2026-12-23)


### ✨ Features ✨

* add the hash-sweep and sweep-only probe control modes ([5bc16d1](https://github.com/AtomiCloud/sulfone.lite/commit/5bc16d1dbb8b7656d65b88998a8b359d0a321691))
* **probe:** run healthy probes side by side ([02e8e91](https://github.com/AtomiCloud/sulfone.lite/commit/02e8e91a9af83ad2638818e16696e1822ebf8ea9))


### 🐛 Bug Fixes 🐛

* **probe:** a check that stops applying fails the end sweep ([7057902](https://github.com/AtomiCloud/sulfone.lite/commit/70579029d64fc39ca1e3720885466a3518d03dd7))
* **probe:** close small gaps around stopped runs and options ([2613862](https://github.com/AtomiCloud/sulfone.lite/commit/26138624be0c2d86016b67eacef6f1d8e84ade5a))
* **probe:** keep checks apart in --compare, leave no stale report ([62d60f0](https://github.com/AtomiCloud/sulfone.lite/commit/62d60f0aa6f3226d87400cbb79ce77e5357c8caf))
* **probe:** keep the sandbox folder names of the old engine ([9d846a8](https://github.com/AtomiCloud/sulfone.lite/commit/9d846a8799ab33d80bb318e470463250804d1e27))
* **probe:** only a recorded first outcome can be lost ([260e00c](https://github.com/AtomiCloud/sulfone.lite/commit/260e00c4ce470e7c8713557e415df5b8b7975a93))


### 🧪 Tests 🧪

* **probe:** add leftover groups and extended attributes ([b31a114](https://github.com/AtomiCloud/sulfone.lite/commit/b31a1142350baeaa182f6a35a43e3c858e060150))
* **probe:** allow for the order in which a sandbox is copied ([6b6261b](https://github.com/AtomiCloud/sulfone.lite/commit/6b6261b38ee60d7607adaa2138929cd4fceec3d0))

## [4.10.2](https://github.com/AtomiCloud/sulfone.lite/compare/v4.10.1...v4.10.2) (2026-10-30)


### 📜 Documentation 📜

* **skills:** cover the template republish cascade in updating skill ([#27](https://github.com/AtomiCloud/sulfone.lite/issues/27)) ([e796326](https://github.com/AtomiCloud/sulfone.lite/commit/e7963267a4ed44c5d76ddac2e43c1de943420ec7))


### 🐛 Bug Fixes 🐛

* **merge:** treat copy-scope text as text for resolvers ([#41](https://github.com/AtomiCloud/sulfone.lite/issues/41)) ([7be384c](https://github.com/AtomiCloud/sulfone.lite/commit/7be384c2f195b42f89601457a8c6b567c5107612))

## [4.10.1](https://github.com/AtomiCloud/sulfone.lite/compare/v4.10.0...v4.10.1) (2026-10-30)


### 🐛 Bug Fixes 🐛

* **core:** batch of core/testing/update robustness fixes ([#38](https://github.com/AtomiCloud/sulfone.lite/issues/38)) ([c443caa](https://github.com/AtomiCloud/sulfone.lite/commit/c443caa51e83ddfa0818ecf0e910956fa94580c8))
* **web:** keep pending search across typing and theme ([#40](https://github.com/AtomiCloud/sulfone.lite/issues/40)) ([4fdd606](https://github.com/AtomiCloud/sulfone.lite/commit/4fdd606832a02dff00e4eecfcfb01cd3ec9a915d))

## [4.10.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.9.2...v4.10.0) (2026-10-30)


### 🐛 Bug Fixes 🐛

* cache, runner, bundler and registry-client concurrency and safety ([#35](https://github.com/AtomiCloud/sulfone.lite/issues/35)) ([8fff3b7](https://github.com/AtomiCloud/sulfone.lite/commit/8fff3b703d7400376a00204bb6d06d4acebb2abb))
* **core:** keep the executable bit through create and update ([#30](https://github.com/AtomiCloud/sulfone.lite/issues/30)) ([280bfb9](https://github.com/AtomiCloud/sulfone.lite/commit/280bfb9eb3f5a32499c7cc9fa5007dd39aedbf37))
* **update:** make cyanprint update robust (hard links, local templates, git isolation, state determinism) ([#32](https://github.com/AtomiCloud/sulfone.lite/issues/32)) ([97de5fa](https://github.com/AtomiCloud/sulfone.lite/commit/97de5fae3ba6a2d4b7878b938bcbd10abf6c351d))
* **worker,web:** make registry storage retry-safe, atomic, bounded; harden web shell ([#34](https://github.com/AtomiCloud/sulfone.lite/issues/34)) ([22f2e1e](https://github.com/AtomiCloud/sulfone.lite/commit/22f2e1ef429fbcf90b1060936ee7455d00895512))
* **testing:** never rm -rf the user --out dir or a test root ([#29](https://github.com/AtomiCloud/sulfone.lite/issues/29)) ([97575a5](https://github.com/AtomiCloud/sulfone.lite/commit/97575a5881779bb25d01a30f772d55aa37bda477))
* **probe:** process lifetime, timeouts, determinism and cwd-independent resolution ([#33](https://github.com/AtomiCloud/sulfone.lite/issues/33)) ([bc735d8](https://github.com/AtomiCloud/sulfone.lite/commit/bc735d8c761588c354b0038b212b0c4141cee85a))
* **release:** ship linux binaries with the standard ELF interpreter ([#36](https://github.com/AtomiCloud/sulfone.lite/issues/36)) ([20ee860](https://github.com/AtomiCloud/sulfone.lite/commit/20ee86056b262f044751195ce3fc6be0e6c6dba3))
* **release:** stop bun install from breaking semantic-release mid-run ([#39](https://github.com/AtomiCloud/sulfone.lite/issues/39)) ([fdf78cc](https://github.com/AtomiCloud/sulfone.lite/commit/fdf78cc5e1aaf5e2aaeea5a49c58be751b93dd08))
* **cli:** trust --version, slim push start body, real trust pins, prompt hardening ([#31](https://github.com/AtomiCloud/sulfone.lite/issues/31)) ([ae02e12](https://github.com/AtomiCloud/sulfone.lite/commit/ae02e12fc4df4574f0f333083f34e6e363b6487a))


### 🧪 Tests 🧪

* **web:** gate shell e2e on a settled router before navigating ([#37](https://github.com/AtomiCloud/sulfone.lite/issues/37)) ([9425d8c](https://github.com/AtomiCloud/sulfone.lite/commit/9425d8c4ca578176c6dfeb03b8c4c469932a61b9))

## [4.9.2](https://github.com/AtomiCloud/sulfone.lite/compare/v4.9.1...v4.9.2) (2026-07-25)


### 🐛 Bug Fixes 🐛

* **probe:** collect retained marks whose directory is already gone ([#26](https://github.com/AtomiCloud/sulfone.lite/issues/26)) ([9aea789](https://github.com/AtomiCloud/sulfone.lite/commit/9aea789a5f64987a6ffe3d9ab5fec9ea64967fb9))

## [4.9.1](https://github.com/AtomiCloud/sulfone.lite/compare/v4.9.0...v4.9.1) (2026-07-25)


### 🐛 Bug Fixes 🐛

* **probe:** own the run-state root instead of the caller TMPDIR ([#25](https://github.com/AtomiCloud/sulfone.lite/issues/25)) ([fa776a4](https://github.com/AtomiCloud/sulfone.lite/commit/fa776a4a0c529c02c46c0590873275f64ed3b502)), closes [#24](https://github.com/AtomiCloud/sulfone.lite/issues/24)

## [4.9.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.8.0...v4.9.0) (2026-07-23)


### ✨ Features ✨

* **probe:** harden sandbox snapshots and diagnostics ([#17](https://github.com/AtomiCloud/sulfone.lite/issues/17)) ([80a37f3](https://github.com/AtomiCloud/sulfone.lite/commit/80a37f38bd28f72847e9e0ce1d1450de91b89f3f)), closes [#14](https://github.com/AtomiCloud/sulfone.lite/issues/14)


### 🐛 Bug Fixes 🐛

* **registry:** refresh cyan template seed ([#18](https://github.com/AtomiCloud/sulfone.lite/issues/18)) ([9f72a45](https://github.com/AtomiCloud/sulfone.lite/commit/9f72a457479e4fa6035f1fb96f57f0aba43b51b5)), closes [#17](https://github.com/AtomiCloud/sulfone.lite/issues/17)

## [4.8.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.7.0...v4.8.0) (2026-07-12)


### 📜 Documentation 📜

* **testing:** configFile also accepts YAML config files ([f8bd4dd](https://github.com/AtomiCloud/sulfone.lite/commit/f8bd4dd46a17495527d0199b631f8eaa6a8efc38))
* **skills:** hermeticity, pinning, features, and bespoke kind skills ([128bbb5](https://github.com/AtomiCloud/sulfone.lite/commit/128bbb5fae9e89e53e7ffd3378085994d265789f))


### ✨ Features ✨

* **contracts:** add async deterministic.load hermetic gateway ([02b085b](https://github.com/AtomiCloud/sulfone.lite/commit/02b085b6a5cbd9b7ea93df2448d3deb7f548365c))
* **worker:** seed default cyan account from a deploy-provided hash ([b2b3bb3](https://github.com/AtomiCloud/sulfone.lite/commit/b2b3bb35c4d4d26685c755c7f1c8f68db752c887))


### 🐛 Bug Fixes 🐛

* **review:** address CodeRabbit findings on PR [#10](https://github.com/AtomiCloud/sulfone.lite/issues/10) ([345111f](https://github.com/AtomiCloud/sulfone.lite/commit/345111f15aa5450ef2f48b8aad860eae5249d5a4))
* **testing:** reject sibling segment in template merge assertions ([2db5b36](https://github.com/AtomiCloud/sulfone.lite/commit/2db5b365e448f17e8b639cfcd238d0cc78c0ab2c))

## [4.7.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.6.0...v4.7.0) (2026-07-05)


### ✨ Features ✨

* **probe:** contract, feature declaration, publish surface, fixtures ([f6decb0](https://github.com/AtomiCloud/sulfone.lite/commit/f6decb0dbb05ba7aee4ee544d8ffe7bad56559e3))
* **probe:** engine — sandbox, matrix, resolution, manifest, built-ins ([52656dd](https://github.com/AtomiCloud/sulfone.lite/commit/52656dd3163f28e9fc904c7422e7fecec381d6e7))
* **probe:** surface — command, test-flow tier, skill, meta-template ([1974c77](https://github.com/AtomiCloud/sulfone.lite/commit/1974c7786d615f1616b56dad748f9b5f64ebb55f))


### 🐛 Bug Fixes 🐛

* **probe:** address CodeRabbit review findings on PR [#8](https://github.com/AtomiCloud/sulfone.lite/issues/8) ([3e8c764](https://github.com/AtomiCloud/sulfone.lite/commit/3e8c7642d22b9dacfbd383b7da986652ee4958dd))

## [4.6.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.5.0...v4.6.0) (2026-07-03)


### ✨ Features ✨

* **core:** static composition, global resolvers, git-merge update ([36e5d1f](https://github.com/AtomiCloud/sulfone.lite/commit/36e5d1ffdbd01bddf2985da3cb217cbe682e2d22))


### 🐛 Bug Fixes 🐛

* **test:** keep artifact test fixtures byte-exact under treefmt ([593672b](https://github.com/AtomiCloud/sulfone.lite/commit/593672b865743dd5ddf60c1a9f9e5c54ef1ba1dc))

## [4.5.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.4.0...v4.5.0) (2026-07-02)


### ✨ Features ✨

* **lite:** backdrop placeholders and defaults-based re-runs ([6f03aa7](https://github.com/AtomiCloud/sulfone.lite/commit/6f03aa7ec6e12280832b0b509df92ca865566dd5))
* **lite:** prefill placeholders and carry answers across re-runs ([3403409](https://github.com/AtomiCloud/sulfone.lite/commit/34034096ced13f342291ac51d2b0f5f8886376af))
* **lite:** render prompt descriptions at the bottom of list prompts ([ce11e7a](https://github.com/AtomiCloud/sulfone.lite/commit/ce11e7a2e5d3c707cc9f4b6da9ea56b56eae9d0f))


### 🐛 Bug Fixes 🐛

* **lite:** guard re-run suggestions and correct prompt docs ([b03f024](https://github.com/AtomiCloud/sulfone.lite/commit/b03f024f20d8fabfdde36ada5343196c7dd53f3a))

## [4.4.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.3.0...v4.4.0) (2026-07-02)


### ✨ Features ✨

* **lite:** render prompt descriptions below the input ([7c88ef9](https://github.com/AtomiCloud/sulfone.lite/commit/7c88ef90c4c9c0da5480efc6a4456329ecf2ec3a))


### 🐛 Bug Fixes 🐛

* **lite:** sync bun.lock with release version bumps ([da93621](https://github.com/AtomiCloud/sulfone.lite/commit/da9362110b6120e4efc6ca9166ea24d9a1ea00bb))

## [4.3.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.2.0...v4.3.0) (2026-07-02)


### ✨ Features ✨

* **lite:** compile cyanprint in nix and bundle source artifacts ([2fcbc4d](https://github.com/AtomiCloud/sulfone.lite/commit/2fcbc4d936ff19bf458af13d773e3b578de07638))
* **lite:** prompt placeholders, descriptions, and option help ([6c974a2](https://github.com/AtomiCloud/sulfone.lite/commit/6c974a28ee5a35b50d2d6deea2f1bea760bdb53b))


### 🐛 Bug Fixes 🐛

* **lite:** bump package.json version on release ([d36881f](https://github.com/AtomiCloud/sulfone.lite/commit/d36881fd1eb6ff9c527b571f55c5fdde9056b465))
* **lite:** guide trace users when a project template cannot resolve ([ca2a663](https://github.com/AtomiCloud/sulfone.lite/commit/ca2a663fbd99755727ab4bcd231c54a0206bb335))
* **lite:** harden source runtime bundle materialization ([9531151](https://github.com/AtomiCloud/sulfone.lite/commit/9531151d824c63e1e989ba57d177ee3503016780))
* **lite:** include lock files in the source runtime cache key ([d26ba3b](https://github.com/AtomiCloud/sulfone.lite/commit/d26ba3bfbe1ce215bf16560bfffddb26d9613f88))

## [4.2.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.1.0...v4.2.0) (2026-07-02)


### ✨ Features ✨

* **lite:** prompt validation, progress steps, project trace ([e7d2149](https://github.com/AtomiCloud/sulfone.lite/commit/e7d2149b5fa4154cf0280605bcfde2154a57b319))


### 🐛 Bug Fixes 🐛

* **lite:** exclude e2e fixture archives from treefmt ([1365c10](https://github.com/AtomiCloud/sulfone.lite/commit/1365c10464242b339fc748c10056b29b6084707e))


### 🧪 Tests 🧪

* **lite:** add parity matrix rows for presets, uniqueness, and trace ([f920e7c](https://github.com/AtomiCloud/sulfone.lite/commit/f920e7ca3f9cc46d3e0a14ff961cd8476404ab44))
* **lite:** run all 39 parity cases as real e2e tests ([67a9663](https://github.com/AtomiCloud/sulfone.lite/commit/67a966321f6a5b834bf91a90206163e5cc3138d2))

## [4.1.0](https://github.com/AtomiCloud/sulfone.lite/compare/v4.0.1...v4.1.0) (2026-07-02)


### 📜 Documentation 📜

* **lite:** deepen official artifact skills ([6591ae5](https://github.com/AtomiCloud/sulfone.lite/commit/6591ae5a7328bdaecd20f3c362b73ee1c77a926f))


### ✨ Features ✨

* **lite:** composition features, registry hardening, readable e2e ([08ab6ce](https://github.com/AtomiCloud/sulfone.lite/commit/08ab6ce3e040f73c760aac44ef6be30193d2ad6a))
* **lite:** stabilize auth and official artifacts ([b990397](https://github.com/AtomiCloud/sulfone.lite/commit/b990397b7a7c081f3d6d68e707b2e63160c216c2))


### 🐛 Bug Fixes 🐛

* **lite:** build seed archive from clean template tree ([9eb3032](https://github.com/AtomiCloud/sulfone.lite/commit/9eb3032e39fae923a3dc454579d79fb94a1ecb41))
* **lite:** resync meta template fixtures and seed after formatting ([1fc0989](https://github.com/AtomiCloud/sulfone.lite/commit/1fc09891387a60d656cf618fc28a3025943a76e7))


### 🧪 Tests 🧪

* **lite:** make artifact validations command based ([0f5d147](https://github.com/AtomiCloud/sulfone.lite/commit/0f5d147ecff5e668977264ba7106a0b6955a42b7))

## [4.0.1](https://github.com/AtomiCloud/sulfone.lite/compare/v4.0.0...v4.0.1) (2026-06-29)


### 🐛 Bug Fixes 🐛

* **no-release:** correct v4 changelog ([2ba48d2](https://github.com/AtomiCloud/sulfone.lite/commit/2ba48d2d2f5228aa1e67a4aaea8f6ef200985464))
* **no-release:** prevent opennext hijacking registry deploy ([9310afc](https://github.com/AtomiCloud/sulfone.lite/commit/9310afc8ed02817bd205b8d65d3b96aff5c5be27))
* secure production registry seeds ([b8c9362](https://github.com/AtomiCloud/sulfone.lite/commit/b8c9362d96d4b3c0f920b90701ede5898bc36b33))

## [4.0.0](https://github.com/AtomiCloud/sulfone.lite/releases/tag/v4.0.0) (2026-06-29)

### Features

* add cyanprint v4 lite runtime ([92dbe15](https://github.com/AtomiCloud/sulfone.lite/commit/92dbe15d712fb57fce49d3668b3e9a4b6724a758))
* wire cloudflare deploy and package publishing ([eed8b6a](https://github.com/AtomiCloud/sulfone.lite/commit/eed8b6aa8bc27fc922bdb0795c6d50f101a29d46))

### Documentation

* add developer standards and skills ([c9f6e08](https://github.com/AtomiCloud/sulfone.lite/commit/c9f6e085aaf9e17c27ecc3a8c4abb446aebd4624))
* add typescript quality standard ([2345155](https://github.com/AtomiCloud/sulfone.lite/commit/234515543a4116a021a28998e93a4dea8e851184))
