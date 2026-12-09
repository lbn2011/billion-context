import { test } from "node:test";
import assert from "node:assert/strict";
import { truncateLargeToolOutputs } from "../src/truncate-tools.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import type { Config, CoreMessage } from "../src/types.js";

const BIG = (tag: string) => `${tag} ` + "x".repeat(12_000);

function config(protectedTools: string[]): Config {
  return defaultConfig(1000, {
    protectedTools,
    truncate: { threshold: 0.5, terminalEscapeAfter: 3 },
  });
}

function toolPair(id: string, toolName: string, text: string): CoreMessage[] {
  return [
    { id: `${id}-call`, role: "assistant", contentType: "tool-call", toolName, toolCallId: id, text: `{"path":"/${id}"}` },
    { id, role: "tool", contentType: "tool-result", toolName, toolCallId: id, text },
  ];
}

test("#7771 protected candidates are spent AFTER unprotected ones", () => {
  const cfg = config(["read_file"]);
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("protected")),
    ...toolPair("u", "search", BIG("plain")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = truncateLargeToolOutputs(messages, 900, cfg, (text) => Math.ceil(text.length / 4), {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: new Set(["p"]),
  });
  assert.deepEqual(result.truncatedIds, ["u"], "unprotected result is clipped first");
  assert.equal(result.truncatedCount, 1);
  assert.ok((result.messages.find((m) => m.id === "p")!.text ?? "").length > 12_000);
});

test("#7771 a sole protected candidate is still clipped rather than overflowing", () => {
  const cfg = config(["read_file"]);
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("protected")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = truncateLargeToolOutputs(messages, 900, cfg, (text) => Math.ceil(text.length / 4), {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: new Set(["p"]),
  });
  assert.deepEqual(result.truncatedIds, ["p"]);
  assert.ok(result.savedTokens > 0);
});

test("#7771 emergency-truncate node honors protectedTools end to end", () => {
  const cfg = config(["read_file"]);
  const core = createCore();
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("DURABLE-STATE")),
    ...toolPair("u", "search", BIG("plain-output")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 900,
    renderTags: "none",
  });
  const protectedText = result.messages.find((m) => m.id === "p")!.text ?? "";
  const plainText = result.messages.find((m) => m.id === "u")!.text ?? "";
  assert.ok(!protectedText.includes("[truncated for context space]"), "protected result untouched");
  assert.ok(plainText.includes("[truncated for context space]"), "plain result clipped");
  assert.ok(protectedText.length > plainText.length);
});

test("#7771 a protected result lacking toolName is still paired via toolCallId", () => {
  const cfg = config(["read_file"]);
  const core = createCore();
  const messages: CoreMessage[] = [
    // Protected call (has toolName) + its result projected WITHOUT a toolName
    // (host keeps only the toolCallId). The fold gate pairs these; the
    // emergency node must too, or the plain predicate misses the result.
    { id: "p-call", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "cp", text: '{"path":"/durable"}' },
    { id: "p", role: "tool", contentType: "tool-result", toolCallId: "cp", text: BIG("DURABLE-STATE") },
    ...toolPair("u", "search", BIG("plain-output")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 900,
    renderTags: "none",
  });
  const protectedText = result.messages.find((m) => m.id === "p")!.text ?? "";
  const plainText = result.messages.find((m) => m.id === "u")!.text ?? "";
  assert.ok(!protectedText.includes("[truncated for context space]"), "paired protected result untouched");
  assert.ok(plainText.includes("[truncated for context space]"), "plain result clipped");
});

test("#7771 protectedLatestTools: the newest result queues behind ordinary output", () => {
  // protectedLatestTools is a separate judgement from protectedTools; the fold
  // path consults it on its own. A cumulative-snapshot tool's newest result is
  // the current working set, so it must not be the first thing clipped just
  // because it happens to be the largest.
  const cfg = defaultConfig(28_000, {
    protectedLatestTools: ["read_file"],
    truncate: { threshold: 0.5, terminalEscapeAfter: 3 },
  });
  const messages: CoreMessage[] = [
    ...toolPair("old", "read_file", "OLD " + "o".repeat(19_996)), // older read, smaller
    ...toolPair("new", "read_file", "NEW " + "n".repeat(39_996)), // NEWEST, largest
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const count = (text: string) => Math.ceil(text.length / 4);
  const total = messages.reduce((n, m) => n + count(m.text ?? ""), 0);

  // Negative control: with NO protection set the size sort clips the newest
  // (largest) result first — this is the pre-fix behaviour the guard changes.
  const unguarded = truncateLargeToolOutputs(messages, total, cfg, count, {
    protectRecentMessages: 3,
    includeTextMessages: true,
  });
  assert.deepEqual(unguarded.truncatedIds, ["new"], "without the guard, size order wins");

  // Direct truncation with the set the node builds: latest must be guarded.
  const latest = new Set(["new-call", "new"]);
  const r = truncateLargeToolOutputs(messages, total, cfg, count, {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: latest,
  });
  assert.deepEqual(r.truncatedIds, ["old"], "the older (unprotected) read is clipped first");
  assert.ok(!r.truncatedIds?.includes("new"), "the newest read keeps its bytes");

  // And end to end through processTurn: same outcome, no config plumbing missed.
  const turn = createCore().processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: total,
    renderTags: "none",
  });
  const out = (id: string) => turn.messages.find((m) => m.id === id);
  assert.ok(
    !(out("new")?.text ?? "").includes("[truncated for context space]"),
    "latest result survives the metric threshold",
  );
  assert.ok(
    (out("old")?.text ?? "").includes("[truncated for context space]"),
    "ordinary result absorbed the cut",
  );
});


function msg(
  id: string,
  text: string,
  type: CoreMessage["contentType"] = "text",
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role: "user", contentType: type, text, ...extra };
}

// #7771: the emergency-truncate path must hard-exclude protected tool-results
// (Kernel Boundary rule 6) exactly like the fold path — config.protectedTools
// means "this content must not be compressed away", and clipping it at the
// 95% watermark was the one lane that destroyed it.

test("isProtected: a protected size-qualified candidate is never clipped", () => {
  const cfg = defaultConfig(100000, { truncate: { threshold: 0.5 } });
  const big = "L".repeat(10000);
  const messages = [msg("prot", big, "tool-result")];
  const result = truncateLargeToolOutputs(
    messages,
    90000,
    cfg,
    (t) => t.length,
    {
      minOutputTokens: 100,
      keepPrefixChars: 100,
      keepSuffixChars: 100,
      protectRecentMessages: 0,
      isProtected: (m) => m.id === "prot",
    },
  );
  assert.equal(result.truncatedCount, 0);
  assert.equal(result.savedTokens, 0);
  assert.equal(result.messages[0]!.text, big);
  assert.equal(result.protectedExcluded, 1);
  // The protected candidate is NOT a truncatable candidate.
  assert.equal(result.candidatesFound, 0);
});

test("isProtected: non-protected candidates are still clipped alongside protected ones", () => {
  const cfg = defaultConfig(100000, { truncate: { threshold: 0.5 } });
  const big = "L".repeat(10000);
  const messages = [
    msg("prot", big, "tool-result"),
    msg("free", big, "tool-result"),
  ];
  const result = truncateLargeToolOutputs(
    messages,
    90000,
    cfg,
    (t) => t.length,
    {
      minOutputTokens: 100,
      keepPrefixChars: 100,
      keepSuffixChars: 100,
      protectRecentMessages: 0,
      isProtected: (m) => m.id === "prot",
    },
  );
  const prot = result.messages.find((m) => m.id === "prot")!;
  const free = result.messages.find((m) => m.id === "free")!;
  // Protected stays byte-identical; the free one is clipped.
  assert.equal(prot.text, big);
  assert.ok(free.text!.includes("[truncated for context space"));
  assert.equal(result.truncatedCount, 1);
  assert.equal(result.savedTokens > 0, true);
  assert.equal(result.protectedExcluded, 1);
  assert.deepEqual(result.truncatedIds, ["free"]);
});

test("isProtected: protectedExcluded counts every protected size-qualified candidate", () => {
  const cfg = defaultConfig(100000, { truncate: { threshold: 0.5 } });
  const big = "L".repeat(10000);
  const messages = [
    msg("p1", big, "tool-result"),
    msg("p2", big, "tool-result"),
    msg("p3", big, "tool-result"),
  ];
  const result = truncateLargeToolOutputs(
    messages,
    90000,
    cfg,
    (t) => t.length,
    {
      minOutputTokens: 100,
      keepPrefixChars: 100,
      keepSuffixChars: 100,
      protectRecentMessages: 0,
      isProtected: (m) => m.id.startsWith("p"),
    },
  );
  assert.equal(result.truncatedCount, 0);
  assert.equal(result.protectedExcluded, 3);
  assert.equal(result.candidatesFound, 0);
});

test("no isProtected: legacy behavior unchanged (everything size-qualified is clipped)", () => {
  const cfg = defaultConfig(100000, { truncate: { threshold: 0.5 } });
  const big = "L".repeat(10000);
  const messages = [msg("a", big, "tool-result")];
  const result = truncateLargeToolOutputs(
    messages,
    90000,
    cfg,
    (t) => t.length,
    {
      minOutputTokens: 100,
      keepPrefixChars: 100,
      keepSuffixChars: 100,
      protectRecentMessages: 0,
    },
  );
  assert.ok(result.truncatedCount >= 1);
  assert.equal(result.protectedExcluded, 0);
});

// Integration: the exact repro from the issue. A read_file tool-result that
// the host declared protected must survive the emergency-truncate watermark
// untouched — before the fix it was clipped to prefix+marker+suffix.
test("processTurn: protected tool-result survives the emergency watermark (#7771 repro)", () => {
  const core = createCore();
  const config = defaultConfig(1000, {
    protectedTools: ["read_file"],
    truncate: { threshold: 0.5, terminalEscapeAfter: 3 },
  });
  const big = "DURABLE-STATE " + "d".repeat(12_000);
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: "task" },
    {
      id: "c0",
      role: "assistant",
      contentType: "tool-call",
      toolName: "read_file",
      toolCallId: "cp",
      text: '{"path":"/durable"}',
    },
    {
      id: "tp",
      role: "tool",
      contentType: "tool-result",
      toolName: "read_file",
      toolCallId: "cp",
      text: big,
    },
    { id: "u1", role: "user", contentType: "text", text: "ok" },
    { id: "a1", role: "assistant", contentType: "text", text: "done" },
    { id: "u2", role: "user", contentType: "text", text: "next" },
  ];
  const r = core.processTurn({
    messages,
    state: createInitialState(),
    config,
    tokenCount: 900,
    renderTags: "none",
  });
  const out = r.messages.find((m) => m.id === "tp")!;
  // The protected result must be byte-identical — no truncation marker.
  assert.equal(out.text, big);
  assert.ok(!out.text!.includes("[truncated for context space"));
});
