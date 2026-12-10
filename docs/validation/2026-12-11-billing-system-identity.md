# Billing system identity restoration — 2026-12-11

## Scope and source provenance

Task t155 restores the real #7714 identity consumers on `integration/final`, base `1cd4f35b86cae5c76705a8107cc32e79365108e8`. CI run [48380745286](https://github.com/lbn2011/billion-context/actions/runs/48380745286) executed its parent `3e8cf6cb93a436275667c969f9014741f7f6f937` and failed. Its billing test reported `adding cc_prev_msg (+42 chars) must not change systemFp` in both proxy and plugin modes. This is not a full-CI acceptance record.

Original commits `fbbe555bd29968e08304cb38875aec62df7102ad` and `216a2a27a146cf7af060be7d9db0ec2d672c2c0d` establish the intended billing-block identity exclusion. Their exact relevant patches were exported under `/data/context/state/ci-3e8-full-fd7jlx42/` as `billing-original-fbbe555bd.patch` and `billing-original-216a2a27a.patch`. The current code retained the original typed `systemExcludingBilling` helper but lost its production fingerprint caller and the persona filter. The existing helper's non-array/string contract is retained; no duplicate strip helper or new protocol is introduced.

Five focused hunks across three source files restore those connections:

- Export the existing `isBillingAttributionText` predicate from `src/preflight.ts` for its real request-entry caller.
- In `src/server/handle.ts`, exclude billing-attribution texts only from the Anthropic persona identity view. Current system forwarding is untouched.
- In `src/server/prepare-anthropic.ts`, fingerprint `systemExcludingBilling(clientSystem)`. Summary-side billing extraction remains based on the original client system.

The unchanged real HTTP tests assert exact upstream billing and prompt bytes, correct prompt-switch/cache attribution, lane-token identity in proxy/plugin modes, genuine persona changes, leading whitespace and block relocation, mid-sentence negative matching and billing-only arrays. No test, assertion, model-facing string, config, version, schema or accepted-egress authority was changed for this repair.

The reviewed source candidate is isolated from concurrent v6 WIP in `/data/context/state/t155-billing-frozen-dm26rady/manifest.json` and `billing-only.patch`. The three candidate files are derived from the pinned base with only these five hunks. Actual local probes ran the live working files, including existing unrelated handle v6 hunks; the manifest records both candidate and live SHA-256 values. These probes are not exact-tree verification of the isolated candidate or authoritative remote full-CI validation.

## Actual bounded regression evidence

The reusable runner is `/data/context/state/ci-3e8-full-fd7jlx42/run-billing.py`. The baseline already included the restored predicate export and coordinated persona filter, while the fingerprint caller remained unfiltered. It therefore isolates the real fingerprint defect without an unrelated missing-export startup failure.

| Stage | Exact invocation | Actual Node result | Wall seconds / aggregate child max RSS KiB | Evidence directory |
|---|---|---|---|---|
| Baseline | `python3 /data/context/state/ci-3e8-full-fd7jlx42/run-billing.py baseline tests/billing-header-system-fp.test.ts 6` | exit 1; 6 tests, 2 pass, 4 fail | 21.951924308 / 217692 | `/data/context/state/t155-baseline-wdq8ubzh/` |
| Restored caller | `python3 /data/context/state/ci-3e8-full-fd7jlx42/run-billing.py repaired tests/billing-header-system-fp.test.ts 6` | exit 0; 6/6 pass | 22.457711786 / 214872 | `/data/context/state/t155-repaired-_z4e65p2/` |
| Original controls | `python3 /data/context/state/ci-3e8-full-fd7jlx42/run-billing.py original-controls tests/issue7714-billing-header-identity.test.ts 3` | exit 0; 3/3 pass | 6.687014780 / 177676 | `/data/context/state/t155-original-controls-kuzpw4dt/` |

Every directory contains `receipt.json` and complete `raw.tap`. All runs had zero cancelled, skipped or todo cases. The wrapper exits zero for a verified expected baseline RED; its receipt separately records the real Node exit 1. The final two runs passed unchanged assertions. Raw SHA-256 values are, respectively, `69da47f33a18652f5b180e0cbc515f89b6ad26eb755428f16565c9e4c8980131`, `87b8e043159fa441c5a7e339db8d6030b4dc3c54647c1f16e06b767fa4fa7b05` and `01e59176759a2335d29400dc58faf7de1991cbf42a3d002f8c17671822dde95e`.

Every run checked immediate `MemAvailable >= 716800 KiB`: actual 1193388, 1185568 and 1161716 KiB. CPU affinity was 0, inherited `RLIMIT_CPU` was 20 seconds, Node old-space 320 MiB and semi-space 8 MiB, serial test concurrency, `timeout --signal=TERM --kill-after=2s 30s`, with a separate 35-second process-group kill guard. Mandatory imports were `./tests/preload-storage-baseline.mjs` then `tsx`; environment overrides were `NODE_ENV=test`, `BILI_NATIVE=1`, `BILI_MESSAGE_TIMESTAMPS=0`, `BILI_PERF_TELEMETRY=0`. RUSAGE_CHILDREN values are wrapper-aggregate high-water/CPU accounting, not Node-exclusive memory. Each run recorded stable HEAD and identical before/after hashes for the helper, fingerprint caller, request entry and owning test.

Final live SHA-256: preflight `2d5dbe7eca3d5c83f37b03701ffdc9f22e2b82cecfc500ec2e393b43d6eca370`; prepare-anthropic `ed2a7f537d5b5a7600850eef90452ebbad866a0d67e9318f89544e70a823a06e`; handle `6917b01bce3175898d385e4a3c9244c83a58de673ceaca35df1db07020d64535`. Owning whole-six test SHA-256 `7a55498f3f597932e73023c6766a840175449835361cf5e150ff80fca58ab4d8`; original whole-three SHA-256 `2f7ba535e09e558ad2ff696c6f40d8e0eb491ca09cfa1a9dcf4605f82b255da6`.

## Review and process boundary

Fresh independent reviews of the frozen five-hunk candidate completed in parallel. Standards reviewer `d472fae8-e981-4dba-9a34-95a0035c8c0c`: PASS, zero findings, limited to the immutable candidate and repository rules. Spec reviewer `14a4e4ff-e530-483d-99cc-2a20eaec1ac4`: PASS, zero high-confidence findings; both named identity views are restored and the original string pass-through contract is supported by the earlier helper/test specification. Both reviewers explicitly withheld broader-WIP and full-CI approval. Identity/session-binding changes remain human-gated for any merge under AGENTS §7.4. No merge was performed. Selective commit/push and remote verification of the resulting source tree are pending.

The initial m08f attempt reported a forbidden `sandbox_permissions` argument on an external scratch-file write and stopped repository mutation. The captain then took over t155. The coordinated handle owner m02g also disclosed forbidden permission-field calls during its broader t117 work; no clean process clearance is claimed for those operations. Earlier t117 attempt5 reported seven such calls. These are execution-policy violations; they are distinct from application test failures. The captain's calls in this repair omit that field. All three probe jobs were collected and the local test lease released. No full local suite, typecheck, build or installation ran.

The broad integration objective remains open: CI still has 531 current type diagnostics, eleven failed test jobs and five cancelled test jobs at its executed head. Independent current matrix/typecheck reports describe those failures; this nine-case restoration does not resolve them all or establish completed v6/host acceptance.
