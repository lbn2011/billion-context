#!/usr/bin/env node
// Exercise the workflow shell itself with real, large git diff output.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const section = workflow.split("      - name: Side-lane test discipline (#2170)\n        run: |\n")[1];
assert.ok(section, "lane guard shell block exists");
const shell = section.split("\n\n")[0].split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
const suites = ["fork-side-request-lane", "side-lane-truth-table", "side-lane-invariants", "side-request-isolation"];
assert.ok(shell.includes("LANE_SUITE_RE='tests/(" + suites.join("|") + ")\\.test\\.ts'"), "all four suite names remain exact");
const git = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const fixture = mkdtempSync(path.join(os.tmpdir(), "lane-guard-regression-"));
assert.ok(fixture.startsWith(path.join(os.tmpdir(), "lane-guard-regression-")));
const env = { ...process.env, PATH: `${fixture}${path.delimiter}${process.env.PATH}`, RUNNER_TEMP: fixture, LANE_FIXTURE: fixture, REAL_GIT: git };
let failures = 0;
try {
    mkdirSync(path.join(fixture, "old"));
    mkdirSync(path.join(fixture, "new"));
    writeFileSync(path.join(fixture, "old", "input"), "baseline\n");
    // The matching first line precedes enough output to fill the pipe buffer.
    writeFileSync(path.join(fixture, "new", "input"), "+sideRequestLike\n" + Array.from({ length: 30000 }, (_, i) => `row-${i}-${"x".repeat(96)}\n`).join(""));
    writeFileSync(path.join(fixture, "changed-files"), Array.from({ length: 30000 }, (_, i) => `src/unrelated-${i}.ts\n`).join(""));
    writeFileSync(path.join(fixture, "git"), `#!/usr/bin/env bash
set -u
if [[ "$1" != diff ]]; then exit 2; fi
if [[ "\${FIXTURE_GIT_ERROR:-}" == 1 ]]; then exit 2; fi
if [[ "$2" == --name-only ]]; then
  printf '%s\\n' "src/server.ts" "tests/$FIXTURE_SUITE.test.ts"
  cat "$LANE_FIXTURE/changed-files"
  exit $?
fi
if [[ "\${@: -1}" != "$FIXTURE_LANE" ]]; then exit 0; fi
"$REAL_GIT" --no-pager diff --no-index -- "$LANE_FIXTURE/old/input" "$LANE_FIXTURE/new/input"
status=$?
if [[ "$status" == 1 ]]; then exit 0; fi
exit "$status"
`, { mode: 0o700 });
    for (const lane of ["src/server/side-request.ts", "src/server.ts", "src/server/handle.ts"]) {
        const probe = spawnSync("bash", ["-c", `set -o pipefail\ngit diff origin/master...HEAD -- "$FIXTURE_LANE" | grep -qE '^[+-].*sideRequestLike'\nprintf 'PIPESTATUS=%s\\n' "\${PIPESTATUS[*]}"`], { env: { ...env, FIXTURE_LANE: lane }, encoding: "utf8", timeout: 10000 });
        assert.equal(probe.status, 0);
        console.log(`${lane} producer probe: ${probe.stdout.trim()}`);
        for (const suite of ["unrelated", ...suites]) {
            const expected = suite === "unrelated" ? 1 : 0;
            const result = spawnSync("bash", ["-c", shell], { cwd: fixture, env: { ...env, FIXTURE_LANE: lane, FIXTURE_SUITE: suite }, encoding: "utf8", timeout: 10000 });
            const detected = result.stdout.includes("side-lane logic changed:");
            const passed = result.status === expected && detected;
            console.log(JSON.stringify({ lane, suite, expected, actual: result.status, detected, passed, stdout: result.stdout.trim(), stderr: result.stderr.trim(), error: result.error?.message }));
            if (!passed) failures++;
        }
    }
    const unrelated = spawnSync("bash", ["-c", shell], { cwd: fixture, env: { ...env, FIXTURE_LANE: "src/unrelated.ts", FIXTURE_SUITE: "unrelated" }, encoding: "utf8", timeout: 10000 });
    assert.equal(unrelated.status, 0);
    assert.match(unrelated.stdout, /no side-lane logic changes/);
    console.log(`unrelated-only control: ${unrelated.stdout.trim()}`);
    const gitError = spawnSync("bash", ["-c", shell], { cwd: fixture, env: { ...env, FIXTURE_GIT_ERROR: "1" }, encoding: "utf8", timeout: 10000 });
    assert.equal(gitError.status, 2, "a failed diff must fail the gate");
    console.log(`git-error control: exit=${gitError.status}`);
    console.log(`fixture bytes=${readFileSync(path.join(fixture, "new", "input")).length}; changed-files=30002; cases=17; failures=${failures}`);
} finally {
    // fixture is the exact directory returned by mkdtempSync, checked above.
    rmSync(fixture, { recursive: true, force: true });
}
process.exitCode = failures === 0 ? 0 : 1;
