import type {
  DecideManyOutput,
  DecideManyResult,
  DecideOutput,
  DecideResult,
  ItemResult,
  QuestionResult,
  Usage,
} from "./types.js";

export type { DecideManyOutput, DecideManyResult, DecideOutput, DecideResult, Usage };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** True when `value` looks like an Answer / error result, not an answers map. */
const looksLikeQuestionResult = (value: unknown): boolean =>
  isRecord(value) && ("kind" in value || "error" in value);

const isQuestionResultMap = (value: unknown): value is Readonly<Record<string, QuestionResult>> =>
  isRecord(value) && Object.values(value).every((entry) => looksLikeQuestionResult(entry));

const isItemResultList = (value: unknown): value is readonly ItemResult[] =>
  Array.isArray(value) &&
  value.every(
    (item) => isRecord(item) && typeof item["id"] === "string" && ("answer" in item || "error" in item),
  );

/**
 * Accepts the historical answer map or `{ answers, usage? }`.
 * A question id of `"answers"` whose value is a QuestionResult stays a map entry.
 */
export const normalizeDecide = (output: DecideOutput): DecideResult => {
  if (isRecord(output) && isQuestionResultMap(output["answers"])) {
    const usage = output["usage"];
    return {
      answers: output["answers"],
      ...(isUsage(usage) ? { usage } : {}),
    };
  }
  if (isQuestionResultMap(output)) return { answers: output };
  return { answers: {} };
};

export const normalizeDecideMany = (output: DecideManyOutput): DecideManyResult => {
  if (Array.isArray(output)) return { items: output };
  if (isRecord(output) && isItemResultList(output["items"])) {
    const usage = output["usage"];
    return {
      items: output["items"],
      ...(isUsage(usage) ? { usage } : {}),
    };
  }
  return { items: [] };
};

export const isUsage = (value: unknown): value is Usage => {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  return keys.every((key) => {
    if (key === "model" || key === "cost") {
      const field = value[key];
      return field === undefined || typeof field === "string";
    }
    if (key === "requests" || key === "inputTokens" || key === "outputTokens") {
      const field = value[key];
      return field === undefined || (typeof field === "number" && Number.isFinite(field));
    }
    return false;
  });
};

const addOptional = (a: number | undefined, b: number | undefined): number | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
};

/** Sum decimal cost strings. Non-numeric parts drop the combined cost. */
const addCost = (a: string | undefined, b: string | undefined): string | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const left = Number(a);
  const right = Number(b);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return undefined;
  const decimals = Math.max(fractionDigits(a), fractionDigits(b));
  const sum = left + right;
  return decimals > 0 ? sum.toFixed(decimals) : String(sum);
};

const fractionDigits = (value: string): number => {
  const dot = value.indexOf(".");
  return dot === -1 ? 0 : value.length - dot - 1;
};

const sameModel = (a: string | undefined, b: string | undefined): string | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a === b ? a : undefined;
};

/** Combines usage from several backend calls. Empty input yields `undefined`. */
export const mergeUsage = (...parts: readonly (Usage | undefined)[]): Usage | undefined => {
  // Questions that shared one `decide` receive the same object; count it once.
  const seen = new Set<Usage>();
  const list: Usage[] = [];
  for (const part of parts) {
    if (part === undefined || seen.has(part)) continue;
    seen.add(part);
    list.push(part);
  }
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];

  let requests: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cost: string | undefined;
  let model: string | undefined;
  let costBroken = false;

  for (const part of list) {
    requests = addOptional(requests, part.requests);
    inputTokens = addOptional(inputTokens, part.inputTokens);
    outputTokens = addOptional(outputTokens, part.outputTokens);
    model = sameModel(model, part.model);
    if (!costBroken) {
      const next = addCost(cost, part.cost);
      if (part.cost !== undefined && next === undefined && cost !== undefined) costBroken = true;
      else cost = next;
    }
  }

  if (
    requests === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    (costBroken || cost === undefined) &&
    model === undefined
  ) {
    return undefined;
  }

  return {
    ...(requests === undefined ? {} : { requests }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costBroken || cost === undefined ? {} : { cost }),
    ...(model === undefined ? {} : { model }),
  };
};

/** Spreads `usage` onto a result object when present. */
export const usageFields = (usage: Usage | undefined): { readonly usage: Usage } | Record<string, never> =>
  usage === undefined ? {} : { usage };
