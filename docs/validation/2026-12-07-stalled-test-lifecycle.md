# Stalled-test lifecycle: actual bounded validation

Date: December 7, 2026 (Asia/Shanghai). Task t145, captain attempt 2, f31b07b7-3428-4448-b15b-2e018a74e011. The user explicitly authorized captain implementation and bounded verification. Current branch is `integration/final`, HEAD `10a72e356d858b000810da13fd0179697574a5e0`. No commit, push, index change, production-process change, dependency installation, build or full-suite run occurred in this task.

## Outcome

A real reason for the nudge worker hanging is now reproduced and isolated. The original fixture opens an HTTP listener before evaluating unbound `extraCompress`, outside its cleanup region. The selected test reports the ReferenceError in approximately 9 milliseconds but leaves the worker alive until the 30-second timeout. Moving cleanup ownership before resource acquisition preserves the exact error while allowing normal failed-test termination in 1.57 seconds.

Restoring the actual scenario options removes that unbound-variable error. The same test then exits promptly with a different real assertion failure: three requests were classified as business requests, where two are expected. The old 200-token classifier and the current production default/config handoff are a separate unresolved contract; no assertions or production defaults were changed to force a pass.

The first pricing test passes both before and after its cleanup change. This preserves that functional check; it does not reproduce or conclusively explain every historical pricing worker hang.

## Actual invocations

All five invocations used CPU 0, RLIMIT_CPU 20 seconds, V8 old space 320 MiB and semi-space 8 MiB, concurrency 1, storage-baseline and tsx preloads, TERM after 30 seconds with KILL after 2 additional seconds, an immediate MemAvailable gate of at least 700 MiB, and Python resource accounting. They ran serially. No other runtime lease was active.

Child environment overrides were `NODE_ENV=test`, `BILI_NATIVE=1`, `BILI_MESSAGE_TIMESTAMPS=0`, and `BILI_PERF_TELEMETRY=0`. Each receipt records the complete argv, source identity and raw log. Resource readings are wrapper RUSAGE_CHILDREN high-water/CPU deltas, not a claim of Node-exclusive accounting; timeout termination can limit descendant accounting.

| Stage | Actual result | Wall seconds | Recorded max RSS KiB | MemAvailable KiB | Receipt |
| --- | --- | ---: | ---: | ---: | --- |
| Original nudge | ReferenceError, then hard timeout; exit 124; no completed TAP plan | 30.041903 | 51048 | 1213256 | `/data/context/state/t145-baseline-gacnwjkd/receipt.json` |
| Cleanup-only A | Same ReferenceError; completed TAP 0 pass / 1 fail, no skip/cancel/todo; exit 1 | 1.570005 | 158976 | 1353216 | `/data/context/state/t145-cleanup-A-7a8333rr/receipt.json` |
| Scenario-contract B | Actual `3 !== 2` business-request assertion; completed TAP 0 pass / 1 fail; exit 1 | 1.579742 | 181860 | 1299020 | `/data/context/state/t145-scenario-B-pijfym95/receipt.json` |
| Original pricing | Exactly 1 pass, 0 fail/skip/cancel/todo; exit 0 | 5.342911 | 173980 | 1391720 | `/data/context/state/t145-price-original-766zru8h/receipt.json` |
| Cleanup C pricing | Same named test: exactly 1 pass, 0 fail/skip/cancel/todo; exit 0 | 1.723617 | 180084 | 1326680 | `/data/context/state/t145-price-cleanup-C-tfae9o9p/receipt.json` |

Nudge selector: `^#7011 openai: decision question and accepted directive follow the genuine user turn$` in `tests/nudge-model-decided.test.ts`.

Pricing selector: `^priceProfile stamp: provider-level priceProfile stamps session\.metadata; a later unstamped lane clears it \(#1279\)$` in `tests/price-profile-stamp.test.ts`.

Every receipt directory contains `raw.tap`. The original nudge error is at source line 136; cleanup A preserves it at line 193; B reaches the genuine assertion at line 255. No whole file or other wire-lane run is claimed.

## Applied source and frozen review scope

Only two repository test files were modified, by applying the reviewed stage patches with exact baseline hashes and `git apply --check`. All original assertion-start lines remain unchanged. Stage A is only the intermediate diagnostic; the current nudge file is B.

- `tests/nudge-model-decided.test.ts`: original SHA-256 d7dbb00132cb8c2dbfe7ab1fe93fa90b3bdfd8181300b2dde9eb200709024992; current a5358442c49cf16145963168532ee7d3399a5e71f3f7fca65435acf2b5c391b3; frozen blob 5c8ceb365d8ac6414b93e7d8f5e0aca060919cd6.
- `tests/price-profile-stamp.test.ts`: original SHA-256 f7dd67c1372f0d45ce9072bef82e645a63e9df788bbc246bcaa893b0c20b9c8a; current 3c13048e9e089d5cc9279e2dc462b038cef1c375e22156a9fac17cb47274b901; frozen blob 78011563e61dddf77bbc1d514332816115f1555f.

Immutable manifest, complete before/after files and the 34,375-byte candidate patch are under `/data/context/state/t145-frozen-lo239kke/`. The index is empty, HEAD is unchanged, and `git diff --check` passes for these two paths. Final `/proc` inspection found no matching Node test processes left in this checkout. No production or GUI process was stopped.

Two independent read-only Standards and Spec reviewers were sent this exact frozen scope; their judgments are pending at report creation. Earlier failed attempts and defective external drafts are retained. Native captain calls in this task omitted `sandbox_permissions` entirely. The coordinator rejected direct task creation with assignee `captain`; creating a held member handoff and native reassignment established the actual captain attempt before implementation.

## Independent review supplement — 2026-12-08

Both independent read-only reviewers returned PASS for the exact two frozen test objects: Standards reviewer `0e4231a5-e5cc-4646-ae08-9326ebe2043d` and Spec reviewer `2fa31002-22c4-42f7-a829-92a43051df20`. Both retained the actual nudge functional failure and all unrun acceptance limits. They did not run tests or approve production pricing; the separate zero-price repair is recorded under task t146. The original report-time pending statement and raw evidence above are preserved.

## Limits and next work

- Nudge functional acceptance remains RED (`3 !== 2`); the full nudge suite is UNRUN.
- Only the first pricing case was compared; the remaining pricing cases and failure-injection behavior are UNRUN.
- The independent zero-price fabrication finding in the separate 112/132 production union remains unresolved. This task did not alter production pricing.
- Kernel/package builds, typechecking, host SDK/API integration, v6 production/lifecycle/coexistence acceptance and a fresh full GitHub Actions matrix remain pending. Historical CI is not reclassified as green.
