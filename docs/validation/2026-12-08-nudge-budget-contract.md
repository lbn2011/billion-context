# Nudge budget contract and isolated role failure

Validation performed 2026-12-09 (Asia/Shanghai), against HEAD `6aa5968f4f2555fa581664a69300fdc2e04de1f1` with only two fixture literals changed in `tests/nudge-model-decided.test.ts`: side-request classification `<= 200` becomes `<= 1024`, and the exact expected budget becomes `1024`. No production code or other assertions changed in this step.

Original #5030 intentionally raised the budget to 1024 to avoid starving visible answers on reasoning models (`src/nudge-decide.ts:24–32`). Current documentation and unit assertions agree. The saved #5030 test export uses 1024; the later #7011 test export retains 200. Read-only tasks t148 and t150 established that conflict. The existing t145 failure `3 !== 2` remains historical evidence; it is not relabeled as a production request duplication.

## Actual bounded invocation

```text
python3 /data/context/state/t145-scenario-B-pijfym95/run-one.py t151-budget1024 tests/nudge-model-decided.test.ts d60b9f42840f51b57d9bf4a8e882c650300f1134952bf3b712b25bb76ff80a4c '^#7011 openai: decision question and accepted directive follow the genuine user turn$'
```

The existing runner labels receipts `task: t145`; `stage: t151-budget1024` identifies this invocation. It records the complete timeout/taskset/Node argv and environment. CPU affinity 0; RLIMIT_CPU 20 seconds; Node old-space 320 MiB, semi-space 8 MiB; TERM after 30 seconds and KILL after another 2; concurrency 1; mandatory storage baseline import then tsx. Immediate available memory was 1,285,724 KiB, exceeding the 700 MiB admission threshold.

Actual result: Node exit **1**, one selected test, **0 pass / 1 fail / 0 cancelled / 0 skipped / 0 todo**. The wrapper exits 0 because it successfully records an ordinary failing test; that wrapper exit is not a green test verdict. Elapsed time 2.682759244926274 seconds; wrapper aggregate child high-water RSS 179,700 KiB. RUSAGE_CHILDREN accounting is not exclusive Node accounting. Source SHA-256 remained `d60b9f42840f51b57d9bf4a8e882c650300f1134952bf3b712b25bb76ff80a4c`; HEAD remained unchanged.

The strict two-business-request and exact side-budget assertions passed before the next assertion failed:

```text
the proxy owns the trailing instruction
actual: 'user'
expected: 'developer'
assertInstructionTail tests/nudge-model-decided.test.ts:269
caller tests/nudge-model-decided.test.ts:280
```

Raw TAP: [/data/context/state/t145-t151-budget1024-kf6kxxxn/raw.tap](/data/context/state/t145-t151-budget1024-kf6kxxxn/raw.tap), SHA-256 `37e9e08ddfd18e40aba6043c1a19944532b64174667192feb76ac0d13cd9c89f`.
Receipt: [/data/context/state/t145-t151-budget1024-kf6kxxxn/receipt.json](/data/context/state/t145-t151-budget1024-kf6kxxxn/receipt.json).

## Role repair and typed accounting regression

The user selected the originating #7011 role contract for OpenAI-chat and Responses: append the proxy's nudge and decision instruction as a trailing `developer` message. Anthropic and Google remain on their existing trailing `user` carrier pending a separate compatibility decision. `/root/wt/final/AGENTS.md` and `docs/technical-notes.md` now state that protocol split.

The production patch restores the original role-compatibility ladder for decision calls: start with configured/builtin/learned roles, retry an explicit developer-role rejection as system, and use user only after an explicit off-head-system placement rejection. Every attempt rebuilds from the source body and re-signs it. The advisory/fallback assertion now projects messages through the real OpenAI or Responses codec, checks the added tail is one core message with the exact nudge text, and verifies `estimateCoreMessages` accounts for it while `estimateWireOverhead` remains unchanged. This preserves the distinction between message-array content and out-of-array system/tool overhead.

## Actual bounded typed-matrix invocation

```text
python3 /data/context/state/t145-scenario-B-pijfym95/run-one.py t154-role-matrix-typed tests/nudge-model-decided.test.ts e17424e0bcea3a78b8c2a2853e8d1b94ec421e655aa448c99a2e5e863f2709a7 '^(?:#7011|#2228:)'
```

The run stayed at HEAD `6aa5968f4f2555fa581664a69300fdc2e04de1f1`. It selected 18 cases: **18 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**, Node exit 0, elapsed 6.254595649 seconds. Admission memory was 1,145,472 KiB. CPU affinity 0, RLIMIT_CPU 20 seconds, Node old-space 320 MiB and semi-space 8 MiB, TERM at 30 seconds and KILL after 2, concurrency 1, mandatory storage baseline then tsx. Aggregate wrapper high-water RSS was 301,764 KiB; this uses `RUSAGE_CHILDREN` and is not Node-exclusive accounting.

Raw TAP: [/data/context/state/t145-t154-role-matrix-typed-yo2wzjs0/raw.tap](/data/context/state/t145-t154-role-matrix-typed-yo2wzjs0/raw.tap), SHA-256 `91312359876e2e1565ba220dc335c10bc27375b77a72b56042d9524bdd8d710b`.

## Independent review and documentation correction

Standards reviewer `1b27186c-1567-4ed8-aa7d-a9063b71864d` reported PASS with no actionable findings. Spec reviewer `b2bfcc28-7427-406d-804a-89d3950be3d2` reported PASS against #7011 lines 100 and 116–119. Both reviews were read-only and ran no tests or typecheck. Supplemental Standards reviewer `0e098d76-c7e9-419e-a3db-fadce6eef968` found that the new validation record lacked the two index registrations required by AGENTS.md lines 231–232. Both documentation indexes now link this record and explain its English-only evidence format. This correction changes documentation only; the tested production and test bytes remain unchanged. The same supplemental reviewer subsequently confirmed closure: both index entries register this record and explain its single-language format, satisfying AGENTS.md lines 231–232. No remaining finding was reported.

## Remaining scope

This is a bounded targeted regression result, not full CI, typecheck, the whole nudge test file, SDK boot, or v6 production/lifecycle/coexistence acceptance. The independent #5030 timeout/reasoning configuration closures are not validated by this matrix. Independent Standards and Spec reviews inspected the role patch against `6aa5968f4f2555fa581664a69300fdc2e04de1f1`; both reported no actionable code findings. A supplemental Standards audit found a missing documentation-index registration, recorded above.

The originating production files were exported without changing the working tree to `/data/context/state/nudge-originals-8507hml1/manifest.json`: exact #7011 commit `0bd2308260ea266e266e8189ce08c2ac661ac1ce` and resolved #5030 commit `9e8fb6fce`. These are reference evidence, not an instruction to replace whole files.

Historical process deviations from earlier continuation remain recorded in their prior reports. The typed probe, export and current report edit omitted `sandbox_permissions`. No installed framework/GUI changes, production service stop, local full build/typecheck/suite, commit, or push occurred for this nudge matrix. The bounded run completed and its lease was released.
