import assert from "node:assert/strict";
import { test } from "node:test";
import { createAsk, mergeUsage, mock, normalizeDecide, normalizeDecideMany } from "../src/index.js";
import type { Usage } from "../src/index.js";

test("normalizeDecide keeps a plain answer map", () => {
  const answers = { q0: { kind: "yesno" as const, probability: 0.9 } };
  assert.deepEqual(normalizeDecide(answers), { answers });
});

test("normalizeDecide reads { answers, usage }", () => {
  const answers = { q0: { kind: "yesno" as const, probability: 0.4 } };
  const usage: Usage = { requests: 1, inputTokens: 12, cost: "0.01", model: "x" };
  assert.deepEqual(normalizeDecide({ answers, usage }), { answers, usage });
});

test("normalizeDecide treats question id answers as a map entry", () => {
  const answers = { answers: { kind: "yesno" as const, probability: 0.2 } };
  assert.deepEqual(normalizeDecide(answers), { answers });
});

/** Runtime hole a typed backend would not emit; mirrors a malformed provider entry. */
const withHole = <T extends Record<string, unknown>>(map: T, key: string): T => {
  Reflect.set(map, key, undefined);
  return map;
};

test("normalizeDecide keeps a partial plain map for accept to fail one question", () => {
  const answers = withHole({ q0: { kind: "yesno" as const, probability: 0.9 } }, "q1");
  assert.deepEqual(normalizeDecide(answers), { answers });
});

test("normalizeDecide keeps a partial enriched map for accept to fail one question", () => {
  const answers = withHole({ q0: { kind: "yesno" as const, probability: 0.9 } }, "q1");
  const usage: Usage = { requests: 1, inputTokens: 3 };
  assert.deepEqual(normalizeDecide({ answers, usage }), { answers, usage });
});

test("normalizeDecide ignores unknown keys on usage instead of dropping it", () => {
  const answers = { q0: { kind: "yesno" as const, probability: 0.5 } };
  const usage = { requests: 1, inputTokens: 9 };
  Reflect.set(usage, "latencyMs", 42);
  assert.deepEqual(normalizeDecide({ answers, usage }), {
    answers,
    usage: { requests: 1, inputTokens: 9, latencyMs: 42 },
  });
});

test("normalizeDecideMany keeps a plain item list", () => {
  const items = [{ id: "a", answer: { kind: "yesno" as const, probability: 1 } }];
  assert.deepEqual(normalizeDecideMany(items), { items });
});

test("normalizeDecideMany keeps a partial items list", () => {
  const items = [{ id: "a", answer: { kind: "yesno" as const, probability: 1 } }];
  Reflect.set(items, 1, { id: "b", answer: undefined });
  assert.deepEqual(normalizeDecideMany({ items }), { items });
});

test("mergeUsage sums tokens and cost, and drops model when they differ", () => {
  assert.deepEqual(
    mergeUsage(
      { requests: 1, inputTokens: 10, outputTokens: 2, cost: "0.0010", model: "a" },
      { requests: 2, inputTokens: 5, outputTokens: 1, cost: "0.0020", model: "a" },
    ),
    { requests: 3, inputTokens: 15, outputTokens: 3, cost: "0.0030", model: "a" },
  );
  assert.equal(
    mergeUsage({ model: "a", inputTokens: 1 }, { model: "b", inputTokens: 1 })?.model,
    undefined,
  );
});

test("mergeUsage counts a shared object once", () => {
  const shared: Usage = { requests: 1, inputTokens: 40, cost: "0.10" };
  assert.deepEqual(mergeUsage(shared, shared, shared), shared);
});

test("ask.if / ask.switch / ask.score expose usage from the mock backend", async () => {
  const usage: Usage = {
    requests: 1,
    inputTokens: 17,
    outputTokens: 0,
    cost: "0.00001155",
    model: "mock-model",
  };
  const backend = mock(
    (question) => {
      if (question.kind === "yesno") return { kind: "yesno", probability: 0.9 };
      if (question.kind === "choice") {
        return {
          kind: "choice",
          probabilities: Object.fromEntries(question.options.map((option, index) => [option.key, index === 0 ? 0.8 : 0.2])),
        };
      }
      return { kind: "scale", probabilities: question.levels.map((_, index) => (index === 0 ? 0.7 : 0.3 / (question.levels.length - 1))) };
    },
    undefined,
    { usage },
  );
  const ask = createAsk({ backend });

  const ifResult = await ask.if("cat", "is animal");
  assert.equal(ifResult.branch, "then");
  assert.deepEqual(ifResult.usage, usage);

  const switchResult = await ask.switch("refund", "team").case("returns").case("billing");
  assert.equal(switchResult.choice, "returns");
  assert.deepEqual(switchResult.usage, usage);

  const scoreResult = await ask.score("note", "rating").level("low").level("high");
  assert.equal(scoreResult.level, "low");
  assert.deepEqual(scoreResult.usage, usage);
});

test("an if ladder with several conditions still reports one shared usage", async () => {
  const usage: Usage = { requests: 1, inputTokens: 99, model: "batch" };
  const backend = mock((question) => {
    if (question.kind !== "yesno") throw new Error("expected yesno");
    const condition =
      typeof question.instructions === "object" &&
      question.instructions !== null &&
      !Array.isArray(question.instructions)
        ? question.instructions["condition"]
        : undefined;
    return { kind: "yesno", probability: condition === "second" ? 0.9 : 0.1 };
  }, undefined, { usage });
  const ask = createAsk({ backend });
  const result = await ask.if("x", "first").elseif("second");
  assert.equal(result.branch, "elseif");
  assert.deepEqual(result.usage, usage);
  assert.equal(backend.calls.length, 1);
});
