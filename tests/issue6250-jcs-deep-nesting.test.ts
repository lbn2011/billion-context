import { test } from "node:test";
import assert from "node:assert/strict";
import { jcsStringify } from "../src/chain-checkpoint.ts";

// #6250: jcsStringify recursed once per nesting level, so an
// attacker-controlled request body with ~3000 nested arrays/objects threw
// RangeError ("Maximum call stack size exceeded") inside
// computeRequestDigest and failed the whole request. JSON.stringify itself is
// iterative and serializes the same payload fine.

test("#6250 deeply nested objects serialize without RangeError", () => {
    let value: unknown = "leaf";
    for (let i = 0; i < 5000; i++) value = { a: value };
    assert.equal(jcsStringify(value), JSON.stringify(value));
});

test("#6250 deeply nested arrays serialize without RangeError", () => {
    let value: unknown = 1;
    for (let i = 0; i < 5000; i++) value = [value];
    assert.equal(jcsStringify(value), JSON.stringify(value));
});

test("#6250 canonical byte shape is unchanged", () => {
    assert.equal(
        jcsStringify({ b: [1, { d: true, c: null }], a: "x", 2: 0, 1: 0 }),
        '{"1":0,"2":0,"a":"x","b":[1,{"c":null,"d":true}]}',
    );
    assert.equal(jcsStringify(-0), "-0");
    assert.equal(jcsStringify(undefined), "null");
    assert.equal(jcsStringify([]), "[]");
    assert.equal(jcsStringify({}), "{}");
});
