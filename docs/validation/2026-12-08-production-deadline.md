# Production first-content deadline bridge

Candidate base: `f40dec30a1fd097c866498af565bd683ed1eb080` on `integration/final`. Scope is the relay call site and one new real HTTP regression file. This is bounded local validation, not current full CI or v6 coexistence acceptance.

The original deadline resolver and loop implementation survived integration, but the relay no longer resolved or passed `firstContentDeadline` and `fcRouteKey`. The repair reconnects the original route/model/global cascade and actual per-route samples. Existing strict reasoning echo, tool-body fingerprint, content-store refresh/adoption, and loop behavior are preserved. Original source references are commits `de68fc62c215eaac99cf6fc4fa00ecd22170ce3c`, `a5cda3c62cae5879b80d9b2d59d8991ee84e6d1b`, and `d0158d5c99b4a3d238510c636d8fab47bae86f92`.

## Actual experiments

| Stage | Result | Wall seconds | Wrapper max RSS KiB | Available memory KiB | Receipt |
| --- | --- | ---: | ---: | ---: | --- |
| Missing bridge, new production cases | 1 pass, 4 fail; ordinary exit 1 | 11.215245177 | 207604 | 1268268 | [/data/context/state/t113-red-3g0e91rt/receipt.json](/data/context/state/t113-red-3g0e91rt/receipt.json) |
| Restored bridge, original one-delta fixture | 4 pass, 1 fail; ordinary exit 1 | 5.690484734 | 208548 | 952124 | [/data/context/state/t113-green-42g8mi8p/receipt.json](/data/context/state/t113-green-42g8mi8p/receipt.json) |
| Restored bridge, two genuine content deltas | 5 pass, 0 fail; exit 0 | 4.430497079 | 205852 | 1042740 | [/data/context/state/t113-green-u8ch3fo0/receipt.json](/data/context/state/t113-green-u8ch3fo0/receipt.json) |
| Original complete deadline suite | 11 pass, 0 fail; exit 0 | 3.788658945 | 133588 | 1030320 | [/data/context/state/t113-existing-rp7fcm0x/receipt.json](/data/context/state/t113-existing-rp7fcm0x/receipt.json) |

Every run had zero cancelled, skipped, or todo cases, and source fingerprints were unchanged during the run. Each directory contains the complete raw TAP. The initial, gap, and Google negative cases reached the test client's 2500 ms timeout before repair. After repair they completed with the intended deadline error, one upstream send, no blind retry, and preserved error context. Explicit zero continues to permit delayed content. Builtin defaults record samples under the real route key; Google path-model settings override a disabled route.

The intermediate failure was at the gap-sample assertion: the fixture emitted only one content delta. The loop measures a gap only after a subsequent content event. The final fixture adds a second genuine content delta and retains the original sample-count assertions. No production sample rule was changed.

All invocations used CPU 0, `RLIMIT_CPU=20`, `timeout --signal=TERM --kill-after=2s 30s`, Node old-space 320 MiB and semi-space 8 MiB, concurrency 1, and immediate admission only above 700 MiB available memory. Mandatory imports were `./tests/preload-storage-baseline.mjs` followed by `tsx`. Environment overrides were `NODE_ENV=test`, `BILI_NATIVE=1`, `BILI_MESSAGE_TIMESTAMPS=0`, and `BILI_PERF_TELEMETRY=0`. The exact Node command was:

```text
node --max-old-space-size=320 --max-semi-space-size=8 --import ./tests/preload-storage-baseline.mjs --import tsx --test --test-concurrency=1 --test-reporter=tap tests/issue3254-production-deadline.test.ts
```

The original-suite invocation substitutes `tests/issue3254-first-content-deadline.test.ts`. Resource counters use Python `RUSAGE_CHILDREN` aggregate wrapper accounting, not exclusive Node CPU/RSS. The runner is [/data/context/state/t113-run-one.py](/data/context/state/t113-run-one.py).

## Frozen candidate and limits

The exact two objects, original-source exports, base, and patch are in [/data/context/state/t113-frozen-qjuhv1t2/manifest.json](/data/context/state/t113-frozen-qjuhv1t2/manifest.json).

| Path | Git blob | SHA-256 |
| --- | --- | --- |
| [relay source](../../src/server/relay.ts) | `d22a5411e6b0b56aa5a0453a5f910e58fbc66a39` | `316bcde9d32ec70b02b42a0f4b9e0e6bee3ad89a73bd7358f011db94edba0c8f` |
| [production regression](../../tests/issue3254-production-deadline.test.ts) | `326423fa8d902f83e1b834bcc7f4794daf8ddd78` | `0ee0a803056302d3edd54a9bc846b2bd432a210a89c121873a041f55279bd816` |

The new test owns and closes actual HTTP servers, sockets, response bodies and timers. It does not spawn subprocesses and needs no isolated-live-file registration. The shared config and loop sources were guarded but not modified.

Independent fresh Standards review by child `11e1c0c4-c201-47ab-b52f-abd0e28bbac1` passed these frozen objects with zero findings. The reviewer inspected the relay boundary, timeout/disable/healthy directions, and ephemeral-port ownership against the repository rules. Independent fresh Spec review by child `b0303371-3280-490d-8f82-892d6b682b64` also passed with zero findings, after comparing all three originating source exports and the candidate. Neither reviewer reran tests. The HTTP suite establishes sample creation and route identity; it does not establish eight-sample adaptive tightening, rewritten-route isolation, or the global tier through HTTP. These remain coverage limits. Current full typecheck, full platform matrix, fault/stub packed gates, Pi/OMP SDK boot, and v6 production/lifecycle/coexistence acceptance remain outside this evidence.

Process deviation: the captain repeatedly supplied the forbidden `sandbox_permissions` field during this continuation, including reads, edits, and bounded probes. The operations returned results, but this is a process violation and is not a compliant-omission claim. No production GUI stop, installed framework change, escalation prompt, full local build, or full local suite was performed.
