# Absolute configuration zero-price repair — 2026-12-08

Base HEAD: `10a72e356d858b000810da13fd0179697574a5e0`. No commit, push, typecheck, build, install or full-suite run.

## Contract and scoped repair

The old helper discarded finite zero values and guessed missing cache-read/output prices while the actual handle marked the result absolute. Config input/output/cache-read must now all be finite and non-negative; zero remains explicit. Missing, negative or non-finite required components, and invalid explicit cache-write components, select the existing non-absolute ratio fallback. Optional absent cache-write retains the existing input-basis convention; supplied cache-write zero is preserved. Registry defaults and ratio economics are unchanged.

Only the budget helper is changed in production. The unit fixture and three real HTTP-to-session-metadata regressions preserve strict prices, absolute flags and provenance assertions. The previous t145 cleanup remains intact. Eleven other frozen caller/retirement objects retain exact SHA256; their unrun acceptances remain unrun.

## Actual bounded red/green evidence

| Profile | Phase | Passed/total | Failed | Exit | Wall seconds | RSS KiB | Available KiB |
|---|---|---:|---:|---:|---:|---:|---:|
| unit | red | 3/10 | 7 | 1 | 2.125613 | 141388 | 1101292 |
| http | red | 0/3 | 3 | 1 | 1.718128 | 187340 | 1080360 |
| unit | green | 10/10 | 0 | 0 | 2.228406 | 142488 | 1154656 |
| http | green | 3/3 | 0 | 0 | 1.971947 | 179056 | 1168084 |

Every run checked exact selected names, zero cancellations/skips/todos, unchanged guarded source hashes and HEAD. Red failures are actual assertions, not setup failures or timeouts. HTTP red observed configured read/output zeros become 0.1/4, all-free configuration become an empty ratio object, and incomplete prices become fabricated absolute rates.

## Commands, limits and raw receipts

One exclusive captain runtime slot; invocations ran serially. CPU affinity 0, RLIMIT_CPU 20s, V8 old-space 320 MiB + semi-space 8 MiB, timeout TERM at 30s/KILL after 2s, test concurrency 1; immediate MemAvailable >=700 MiB admission. Mandatory storage-baseline + tsx imports, explicit test/native/timestamp/telemetry environment. Resource numbers are RUSAGE_CHILDREN wrapper high-water and aggregate CPU deltas, not Node-exclusive measurement. The exact argv, all source SHA256, full selected names, environment and raw SHA256 are in each receipt.

- Receipt: `/data/context/state/t146-unit-red-lf6wd5nd/receipt.json`; raw: `/data/context/state/t146-unit-red-lf6wd5nd/raw.tap`.
  ```text
  timeout --signal=TERM --kill-after=2s 30s taskset -c 0 node --max-old-space-size=320 --max-semi-space-size=8 --import ./tests/preload-storage-baseline.mjs --import tsx --test --test-concurrency=1 --test-reporter=tap '--test-name-pattern=^absolute price config ' tests/absolute-price-config.test.ts
  ```

- Receipt: `/data/context/state/t146-http-red-gk8ycxhs/receipt.json`; raw: `/data/context/state/t146-http-red-gk8ycxhs/raw.tap`.
  ```text
  timeout --signal=TERM --kill-after=2s 30s taskset -c 0 node --max-old-space-size=320 --max-semi-space-size=8 --import ./tests/preload-storage-baseline.mjs --import tsx --test --test-concurrency=1 --test-reporter=tap '--test-name-pattern=^priceProfile stamp: (explicit zero rates retain absolute provenance|all-zero rates remain explicitly free|incomplete absolute rates retain honest ratio mode)$' tests/price-profile-stamp.test.ts
  ```

- Receipt: `/data/context/state/t146-unit-green-udiipig_/receipt.json`; raw: `/data/context/state/t146-unit-green-udiipig_/raw.tap`.
  ```text
  timeout --signal=TERM --kill-after=2s 30s taskset -c 0 node --max-old-space-size=320 --max-semi-space-size=8 --import ./tests/preload-storage-baseline.mjs --import tsx --test --test-concurrency=1 --test-reporter=tap '--test-name-pattern=^absolute price config ' tests/absolute-price-config.test.ts
  ```

- Receipt: `/data/context/state/t146-http-green-jagjhu0d/receipt.json`; raw: `/data/context/state/t146-http-green-jagjhu0d/raw.tap`.
  ```text
  timeout --signal=TERM --kill-after=2s 30s taskset -c 0 node --max-old-space-size=320 --max-semi-space-size=8 --import ./tests/preload-storage-baseline.mjs --import tsx --test --test-concurrency=1 --test-reporter=tap '--test-name-pattern=^priceProfile stamp: (explicit zero rates retain absolute provenance|all-zero rates remain explicitly free|incomplete absolute rates retain honest ratio mode)$' tests/price-profile-stamp.test.ts
  ```

## Frozen source and acceptance limits

Manifest: `/data/context/state/t146-frozen-rweq0fft/manifest.json`; complete three-file delta: `/data/context/state/t146-frozen-rweq0fft/candidate.patch`.
- `src/server/budget.ts`: `a693561b2343a8b51b7dd9260d16df15bd584d39dd5743b6d733da9b1ce14053`, Git blob `d7029758e8e130a0024f6770aeb7c5a70bd451a5`.
- `tests/absolute-price-config.test.ts`: `d492290b7a6f476e33dba8840d5ce1bca88c2124d302ac2fa43c8cd542f71f70`, Git blob `fa465b0d4c53872882ac795a6636cce759ffdd90`.
- `tests/price-profile-stamp.test.ts`: `9e08dc4a964ab25207cf2809c6ebd6abd385e47817b87eb0fc2aa1069b48d038`, Git blob `a44f4c5432922d7383582c07d9cf34a918b72dbc`.

Independent read-only Standards and Spec reviews are pending. Earlier failed review and red receipts are preserved; this record does not retroactively clear them. No assertion/selection weakening, guessed zero, logger bypass, production/GUI service stop, version change or sandbox escalation occurred. All captain tool calls omitted sandbox_permissions. Runtime slot is released with no background jobs started. Original nudge 3!=2 functional failure, broader config fields, true SDK boot, assembled feature acceptance, full types and GitHub CI remain unresolved.

## Independent source review supplement — 2026-12-08

Both independent reviewers returned PASS for the exact three frozen objects: Standards reviewer `0e4231a5-e5cc-4646-ae08-9326ebe2043d` and Spec reviewer `2fa31002-22c4-42f7-a829-92a43051df20`. Standards explicitly confirms the earlier zero-price/honest-output blocker is resolved in this candidate; its historical NEEDS_REVISION verdict remains intact for the old helper. Both reviews used read-only frozen exports, not a moving worktree or runtime. Their PASS does not clear full CI, registry conventions, the unselected pricing cases or assembled behavior.

After these probes, HEAD advanced to `2d14dca8693699b4e6822ba2a053e3aab6d1a2fc` solely for the separately reviewed t145 fixture-cleanup commit. Probed t146 source bytes remain identical; no test result is relabeled as a run on a different source snapshot.
