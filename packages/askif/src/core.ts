import { isAskError, makeAskError } from "./errors.js";
import type { AskError } from "./errors.js";
import { DEFAULT_PROTECTION, effectiveProtection, looksInjected, reduceDescription, reduceState } from "./guard.js";
import { extractImages, image, isImage, isTrustedImage } from "./image.js";
import type {
  Answer,
  Ask,
  AskConfig,
  AskOptions,
  Backend,
  CallOptions,
  ChoiceAnswer,
  ChoiceQuestion,
  DecisionContext,
  DecisionOptions,
  Description,
  Handler,
  ElseIfChain,
  IfChain,
  IfElseIfResult,
  IfElseResult,
  IfOptions,
  IfResult,
  IfThenResult,
  IfUnsureResult,
  Image,
  ImageSourceKind,
  Json,
  ProtectionConfig,
  Question,
  QuestionResult,
  Ranked,
  RemoteImageSource,
  ScaleAnswer,
  ScaleQuestion,
  ScoreChain,
  ScoreResult,
  State,
  SwitchChain,
  SwitchResult,
  UnsureOptions,
  Usage,
  YesNoAnswer,
  YesNoCriteria,
  YesNoQuestion,
} from "./types.js";
import { mergeUsage, normalizeDecide, normalizeDecideMany, usageFields } from "./usage.js";

const DEFAULTS = {
  threshold: 0.5,
  unsureBand: [0.2, 0.8],
  minConfidence: 0.5,
  maxBatchSize: 32,
  maxStatesPerBatch: 16,
  protection: DEFAULT_PROTECTION,
} as const satisfies Omit<AskConfig, "backend">;

const injectionFlags = (
  suspected: boolean,
): { readonly flags: readonly ["suspected_injection"] } | Record<string, never> =>
  suspected ? { flags: ["suspected_injection"] as const } : {};

const OTHER_DESCRIPTION = "None of the other options fit";

/* -------------------------------------------------------------------------- */
/* Math                                                                       */
/* -------------------------------------------------------------------------- */

/** 1 minus normalized entropy: 1 when all probability is on one outcome, 0 when it is flat. */
export const confidenceOf = (probabilities: readonly number[]): number => {
  if (probabilities.length < 2) return 1;
  const entropy = probabilities.reduce((sum, p) => (p > 0 ? sum - p * Math.log(p) : sum), 0);
  return Math.min(1, Math.max(0, 1 - entropy / Math.log(probabilities.length)));
};

const argmax = (values: readonly number[]): number =>
  values.reduce((best, value, index) => (value > (values[best] ?? -Infinity) ? index : best), 0);

/* -------------------------------------------------------------------------- */
/* Chain runner: starts on the next microtask so the whole chain is attached  */
/* -------------------------------------------------------------------------- */

type Runner<R> = {
  readonly assertOpen: (method: string) => void;
  readonly result: () => Promise<R>;
};

const makeRunner = <R>(execute: () => Promise<R>): Runner<R> => {
  let promise: Promise<R> | undefined;
  let awaited = false;
  const run = (): Promise<R> => (promise ??= execute());

  queueMicrotask(() => {
    run().catch((error: unknown) => {
      // Nobody awaited this chain, so surface the error instead of losing it.
      if (!awaited) console.error("askif:", error);
    });
  });

  return {
    assertOpen: (method) => {
      if (promise !== undefined) {
        throw makeAskError(
          "CHAIN_STARTED",
          `.${method}() was called after the question was sent. Chain every call in one expression.`,
        );
      }
    },
    result: () => {
      awaited = true;
      return run();
    },
  };
};

const isKey = <K extends readonly string[]>(keys: K, value: string): value is K[number] =>
  keys.some((key) => key === value);

const splitArgs = <H>(
  descriptionOrHandler: Description | H | undefined,
  handler: H | undefined,
  fallback: Description,
): { readonly description: Description; readonly handler: H | undefined } =>
  typeof descriptionOrHandler === "function"
    ? { description: fallback, handler: descriptionOrHandler }
    : { description: descriptionOrHandler ?? fallback, handler };

const checkCount = (what: "options" | "levels", count: number, max: number | undefined): void => {
  if (count < 2) {
    throw makeAskError("INVALID_QUESTION", `A question needs at least 2 ${what}, got ${count}.`);
  }
  if (max !== undefined && count > max) {
    throw makeAskError(
      "INVALID_QUESTION",
      `This backend accepts at most ${max} ${what}, got ${count}.`,
    );
  }
};

/* -------------------------------------------------------------------------- */
/* createAsk                                                                  */
/* -------------------------------------------------------------------------- */

type Pending = {
  readonly question: Question;
  readonly state: State;
  /** `JSON.stringify(state)`, computed once. Batching compares states by it. */
  readonly stateKey: string;
  /** Images in `state`. A repeated state contributes this once per request. */
  readonly imageCount: number;
  /** `state` holds an image the backend can't read itself, so `resolveImage` runs before the call. */
  readonly remote: boolean;
  /** One injection scan of `state`, shared by every question in the batch. */
  readonly suspected: boolean;
  readonly context: DecisionContext;
  readonly resolve: (answer: Answer, usage?: Usage) => void;
  readonly reject: (error: unknown) => void;
};

type Ticket = {
  readonly answer: Promise<Answer>;
  readonly usage: Promise<Usage | undefined>;
  readonly suspected: boolean;
  readonly routeUnsure: boolean;
};

type Answered = {
  readonly answer: Answer;
  readonly suspected: boolean;
  readonly routeUnsure: boolean;
  readonly usage: Usage | undefined;
};

type Batch = {
  readonly backend: Backend;
  readonly state: State;
  /** One injection scan for this reduced state. Later questions reuse it. */
  readonly suspected: boolean;
  readonly items: Pending[];
};

type SwitchCase = {
  readonly key: string;
  readonly description: Description;
  readonly handler: Handler<SwitchResult<string>> | undefined;
};

type ScoreLevel = {
  readonly key: string;
  readonly description: Description;
  readonly handler: Handler<ScoreResult<string>> | undefined;
};

export const createAsk = (init: { readonly backend: Backend } & AskOptions): Ask => {
  const { protection: protectionInit, ...rest } = init;
  let config: AskConfig = {
    ...DEFAULTS,
    ...rest,
    protection: effectiveProtection(DEFAULT_PROTECTION, protectionInit),
  };

  /* ---------------------------- batching ---------------------------- */

  const queues = new Map<Backend, Map<string, Batch>>();
  let flushScheduled = false;

  const questionLimit = (backend: Backend): number =>
    Math.max(1, Math.min(config.maxBatchSize, backend.limits?.maxQuestionsPerCall ?? Infinity));

  // Backends that don't opt in stay at one state per call, whatever the config says.
  const stateLimit = (backend: Backend): number => {
    if (backend.multiState !== true || backend.decideMany === undefined) return 1;
    return Math.max(1, Math.min(config.maxStatesPerBatch, backend.limits?.maxStatesPerCall ?? Infinity));
  };

  const rejectAll = (backend: Backend, items: readonly Pending[], error: unknown): void => {
    const wrapped = isAskError(error)
      ? error
      : makeAskError("BACKEND_FAILED", `The ${backend.name} backend failed.`, error);
    items.forEach((item) => item.reject(wrapped));
  };

  const badAnswer = (backend: Backend, item: Pending, cause?: unknown): AskError => {
    if (isAskError(cause)) return cause;
    return makeAskError(
      "BAD_RESPONSE",
      `The ${backend.name} backend returned no ${item.question.kind} answer for a question.`,
      cause,
    );
  };

  const isFailure = (result: QuestionResult): result is { readonly error: unknown } => !("kind" in result);

  const accept = (
    backend: Backend,
    item: Pending,
    result: QuestionResult | undefined,
    usage?: Usage,
  ): void => {
    if (result === undefined || isFailure(result)) {
      item.reject(badAnswer(backend, item, result === undefined ? undefined : result.error));
      return;
    }
    if (result.kind === item.question.kind) item.resolve(result, usage);
    else item.reject(badAnswer(backend, item));
  };

  const reads = (backend: Backend, kind: ImageSourceKind): boolean =>
    kind === "base64" || (backend.imageSources?.includes(kind) ?? false);

  // Origin and path only: a presigned URL's query string is a credential and must not reach an error log.
  const describeSource = (source: RemoteImageSource): string => {
    if (source.kind === "bucket") return `the ${source.provider} image ${source.bucket}/${source.key}`;
    const url = URL.canParse(source.url) ? new URL(source.url) : undefined;
    return `the url image ${url === undefined ? "(unparseable)" : `${url.origin}${url.pathname}`}`;
  };

  /** `resolveImage`'s result as a trusted base64 image. */
  const download = async (source: RemoteImageSource): Promise<Image> => {
    const resolver = config.resolveImage;
    if (resolver === undefined) throw makeAskError("UNSUPPORTED_INPUT", `No resolveImage for ${describeSource(source)}.`);
    try {
      const resolved = await resolver(source);
      if (resolved instanceof Uint8Array) return image(resolved, source.mediaType);
      if (resolved.source.kind !== "base64") {
        throw makeAskError("UNSUPPORTED_INPUT", `resolveImage returned a ${resolved.source.kind} image; return bytes or image().`);
      }
      return image(resolved.source.data, resolved.source.mediaType);
    } catch (error) {
      if (isAskError(error)) throw error;
      throw makeAskError("UNSUPPORTED_INPUT", `resolveImage failed for ${describeSource(source)}.`, error);
    }
  };

  /** `state` with each image the backend can't read swapped for its download. `cache` dedupes sources in one request. */
  const resolveState = async (backend: Backend, state: State, cache: Map<string, Promise<Image>>): Promise<State> => {
    const walk = async (value: Json): Promise<Json> => {
      if (Array.isArray(value)) return Promise.all(value.map(walk));
      if (value === null || typeof value !== "object") return value;
      if (isImage(value)) {
        const { source } = value;
        if (source.kind === "base64" || reads(backend, source.kind) || !isTrustedImage(value)) return value;
        const key = JSON.stringify(source);
        const pending = cache.get(key) ?? download(source);
        cache.set(key, pending);
        return pending;
      }
      const entries = await Promise.all(Object.entries(value).map(async ([key, entry]) => [key, await walk(entry)] as const));
      return Object.fromEntries(entries);
    };
    return walk(state);
  };

  /** Resolves remote images once per distinct state. Items whose download failed are rejected and dropped. */
  const resolveItems = async (backend: Backend, items: readonly Pending[]): Promise<Pending[]> => {
    if (!items.some((item) => item.remote)) return [...items];
    const cache = new Map<string, Promise<Image>>();
    const states = new Map<string, Promise<State>>();
    const ready = await Promise.all(
      items.map(async (item): Promise<Pending | undefined> => {
        if (!item.remote) return item;
        const resolving = states.get(item.stateKey) ?? resolveState(backend, item.state, cache);
        states.set(item.stateKey, resolving);
        try {
          return { ...item, state: await resolving, remote: false };
        } catch (error) {
          item.reject(error);
          return undefined;
        }
      }),
    );
    return ready.filter((item) => item !== undefined);
  };

  const send = async (backend: Backend, pending: readonly Pending[]): Promise<void> => {
    const items = await resolveItems(backend, pending);
    const first = items[0];
    if (first === undefined) return;
    const questions = Object.fromEntries(items.map((item, i) => [`q${i}`, item.question]));
    try {
      const { answers, usage } = normalizeDecide(await backend.decide(first.state, questions, first.context));
      items.forEach((item, i) => accept(backend, item, answers[`q${i}`], usage));
    } catch (error) {
      rejectAll(backend, items, error);
    }
  };

  const sendMany = async (backend: Backend, pending: readonly Pending[]): Promise<void> => {
    const items = await resolveItems(backend, pending);
    const decideMany = backend.decideMany;
    const first = items[0];
    const distinct = new Set(items.map((item) => item.stateKey));
    // One state keeps the original `decide` wire format: no composite, no rewritten question.
    if (decideMany === undefined || first === undefined || distinct.size < 2) {
      if (first !== undefined) await send(backend, items);
      return;
    }
    const payload = items.map((item, i) => ({
      id: `q${i}`,
      state: item.state,
      question: item.question,
      suspected: item.suspected,
    }));
    try {
      const { items: results, usage } = normalizeDecideMany(await decideMany(payload, items[0]?.context));
      const byId = new Map(results.map((result) => [result.id, result]));
      items.forEach((item, i) => {
        const result = byId.get(`q${i}`);
        if (result === undefined) accept(backend, item, undefined, usage);
        else if ("error" in result) accept(backend, item, { error: result.error }, usage);
        else accept(backend, item, result.answer, usage);
      });
    } catch (error) {
      rejectAll(backend, items, error);
    }
  };

  // Items arrive grouped by state (first-seen state, then that state's questions, in call order).
  // A chunk closes when another question would pass the question limit, another state would pass
  // the state limit, or another state's images would pass maxImages. Images are counted once per
  // distinct state. States are not rewritten: `[image N]` stays local to each state.
  const pack = (
    items: readonly Pending[],
    maxQuestions: number,
    maxStates: number,
    maxImages: number,
  ): Pending[][] => {
    const chunks: Pending[][] = [];
    let current: Pending[] = [];
    const states = new Set<string>();
    let images = 0;
    const close = (): void => {
      if (current.length === 0) return;
      chunks.push(current);
      current = [];
      states.clear();
      images = 0;
    };
    for (const item of items) {
      const key = item.stateKey;
      const seen = states.has(key);
      const addsImages = seen ? 0 : item.imageCount;
      const overBudget =
        current.length >= maxQuestions ||
        (!seen && states.size >= maxStates) ||
        (addsImages > 0 && images + addsImages > maxImages);
      if (current.length > 0 && overBudget) close();
      // Membership is checked again: a chunk that just closed does not already contain this state.
      if (!states.has(key)) images += item.imageCount;
      current.push(item);
      states.add(key);
    }
    close();
    return chunks;
  };

  const flush = (): void => {
    flushScheduled = false;
    const pending = [...queues.entries()];
    queues.clear();
    for (const [backend, byState] of pending) {
      const items = [...byState.values()].flatMap((batch) => batch.items);
      // A protected call and a `protection: false` call in the same tick must not share a request.
      const groups = new Map<string, Pending[]>();
      for (const item of items) {
        const key = JSON.stringify(item.context);
        const group = groups.get(key);
        if (group === undefined) groups.set(key, [item]);
        else group.push(item);
      }
      const maxQuestions = questionLimit(backend);
      const maxStates = stateLimit(backend);
      const maxImages = backend.limits?.maxImages ?? 0;
      const many = maxStates > 1 && backend.decideMany !== undefined;
      for (const group of groups.values()) {
        for (const chunk of pack(group, maxQuestions, maxStates, maxImages)) {
          void (many ? sendMany(backend, chunk) : send(backend, chunk));
        }
      }
    }
  };

  /** A state with images only goes to a backend that takes that many; otherwise base64 would be sent as text. */
  const imageProblem = (backend: Backend, found: number): string | undefined => {
    const max = backend.limits?.maxImages ?? 0;
    if (found === 0 || found <= max) return undefined;
    return max === 0
      ? `The ${backend.name} backend does not accept images.`
      : `The ${backend.name} backend accepts at most ${max} images per state, got ${found}.`;
  };

  const enqueue = (backend: Backend, state: State, question: Question, options: CallOptions): Ticket => {
    let suspected = false;
    let routeUnsure = false;
    let settleUsage: (usage: Usage | undefined) => void = () => undefined;
    const usage = new Promise<Usage | undefined>((resolveUsage) => {
      settleUsage = resolveUsage;
    });
    const answer = new Promise<Answer>((resolve, reject) => {
      try {
        const protection = effectiveProtection(config.protection, options.protection);
        const reduced = protection === false ? state : reduceState(state, protection);
        const context: DecisionContext = {
          protection: protection !== false,
          images: protection === false ? "auto" : protection.images,
        };
        const byState = queues.get(backend) ?? new Map<string, Batch>();
        // Serialized once per question. A URL or bucket image keeps this short; base64 is the bulk of it.
        const stateKey = JSON.stringify(reduced);
        const key = `${JSON.stringify(context)}${stateKey}`;
        const existing = byState.get(key);
        // One scan per reduced state. A chain of conditions on that state reuses the first result.
        suspected = existing !== undefined ? existing.suspected : protection !== false && looksInjected(reduced);
        routeUnsure = protection !== false && protection.unsureOnInjection && suspected;
        const found = extractImages(reduced, context.images === "explicit" ? { only: "image" } : {}).images;
        const unread = found.find((entry) => !reads(backend, entry.source.kind));
        const problem =
          imageProblem(backend, found.length) ??
          (unread !== undefined && config.resolveImage === undefined
            ? `The ${backend.name} backend can't fetch ${unread.source.kind} images. Pass resolveImage to createAsk to download them.`
            : undefined);
        if (problem !== undefined) {
          settleUsage(undefined);
          reject(makeAskError("UNSUPPORTED_INPUT", problem));
          return;
        }
        queues.set(backend, byState);
        const batch = existing ?? { backend, state: reduced, items: [], suspected };
        byState.set(key, batch);
        batch.items.push({
          question,
          state: reduced,
          stateKey,
          imageCount: found.length,
          remote: unread !== undefined,
          context,
          suspected,
          resolve: (value, reported) => {
            settleUsage(reported);
            resolve(value);
          },
          reject: (error) => {
            settleUsage(undefined);
            reject(error);
          },
        });
        if (!flushScheduled) {
          flushScheduled = true;
          // Two hops: chains start on the next microtask, so a direct call like
          // ask.is() made in the same tick must wait for them to join the batch.
          queueMicrotask(() => queueMicrotask(flush));
        }
      } catch (error) {
        settleUsage(undefined);
        reject(error);
      }
    });
    return { answer, usage, suspected, routeUnsure };
  };

  const cleanDescription = (value: Description, protection: ProtectionConfig | false): Description =>
    protection === false ? value : reduceDescription(value, protection);

  const protectionOf = (options: CallOptions): ProtectionConfig | false =>
    effectiveProtection(config.protection, options.protection);

  const backendOf = (options: CallOptions): Backend => options.backend ?? config.backend;

  const askYesNo = async (
    backend: Backend,
    state: State,
    question: YesNoQuestion,
    options: CallOptions,
  ): Promise<Answered & { readonly answer: YesNoAnswer }> => {
    const protection = protectionOf(options);
    const { criteria } = question;
    const cleaned: YesNoQuestion =
      protection === false
        ? question
        : {
            kind: "yesno",
            instructions: cleanDescription(question.instructions, protection),
            ...(criteria === undefined
              ? {}
              : {
                  criteria: {
                    ...(criteria.true === undefined ? {} : { true: cleanDescription(criteria.true, protection) }),
                    ...(criteria.false === undefined ? {} : { false: cleanDescription(criteria.false, protection) }),
                  },
                }),
          };
    const ticket = enqueue(backend, state, cleaned, options);
    const [answer, usage] = await Promise.all([ticket.answer, ticket.usage]);
    if (answer.kind !== "yesno") throw makeAskError("BAD_RESPONSE", "Expected a yes/no answer.");
    return { answer, suspected: ticket.suspected, routeUnsure: ticket.routeUnsure, usage };
  };

  const askChoice = async (
    backend: Backend,
    state: State,
    question: ChoiceQuestion,
    options: CallOptions,
  ): Promise<Answered & { readonly answer: ChoiceAnswer }> => {
    const protection = protectionOf(options);
    const cleaned: ChoiceQuestion =
      protection === false
        ? question
        : {
            kind: "choice",
            instructions: cleanDescription(question.instructions, protection),
            options: question.options.map((option) => ({
              key: option.key,
              description: cleanDescription(option.description, protection),
            })),
          };
    const ticket = enqueue(backend, state, cleaned, options);
    const [answer, usage] = await Promise.all([ticket.answer, ticket.usage]);
    if (answer.kind !== "choice") throw makeAskError("BAD_RESPONSE", "Expected a choice answer.");
    return { answer, suspected: ticket.suspected, routeUnsure: ticket.routeUnsure, usage };
  };

  const askScale = async (
    backend: Backend,
    state: State,
    question: ScaleQuestion,
    options: CallOptions,
  ): Promise<Answered & { readonly answer: ScaleAnswer }> => {
    const protection = protectionOf(options);
    const cleaned: ScaleQuestion =
      protection === false
        ? question
        : {
            kind: "scale",
            instructions: cleanDescription(question.instructions, protection),
            levels: question.levels.map((level) => cleanDescription(level, protection)),
          };
    const ticket = enqueue(backend, state, cleaned, options);
    const [answer, usage] = await Promise.all([ticket.answer, ticket.usage]);
    if (answer.kind !== "scale") throw makeAskError("BAD_RESPONSE", "Expected a scale answer.");
    if (answer.probabilities.length !== cleaned.levels.length) {
      throw makeAskError(
        "BAD_RESPONSE",
        `Expected ${cleaned.levels.length} level probabilities, got ${answer.probabilities.length}.`,
      );
    }
    return { answer, suspected: ticket.suspected, routeUnsure: ticket.routeUnsure, usage };
  };

  /* ----------------------------- yes/no ----------------------------- */

  const yesNoQuestion = (condition: string, criteria: YesNoCriteria | undefined): YesNoQuestion => ({
    kind: "yesno",
    // Keeps a short phrase like "is animal" readable as a claim about the state.
    instructions: { condition, question: "Is `condition` true of the state?" },
    ...(criteria === undefined ? {} : { criteria }),
  });

  const measure = async (
    state: State,
    condition: string,
    options: IfOptions = {},
  ): Promise<{
    readonly probability: number;
    readonly suspected: boolean;
    readonly routeUnsure: boolean;
    readonly usage: Usage | undefined;
  }> => {
    const result = await askYesNo(backendOf(options), state, yesNoQuestion(condition, options.criteria), options);
    return {
      probability: result.answer.probability,
      suspected: result.suspected,
      routeUnsure: result.routeUnsure,
      usage: result.usage,
    };
  };

  const probability = async (state: State, condition: string, options: IfOptions = {}): Promise<number> =>
    (await measure(state, condition, options)).probability;

  const is = async (state: State, condition: string, options: IfOptions = {}): Promise<boolean> =>
    (await probability(state, condition, options)) > (options.threshold ?? config.threshold);

  const askIf = (
    state: State,
    condition: string,
    thenHandler?: Handler<IfThenResult>,
    options: IfOptions = {},
  ): IfChain => {
    // Each condition is judged on its own terms; only what is shared across the chain carries over.
    const { criteria, ...shared } = options;
    void criteria;
    const conditions: { readonly condition: string; readonly options: IfOptions }[] = [{ condition, options }];
    const elseifHandlers: (Handler<IfElseIfResult> | undefined)[] = [];
    let elseHandler: Handler<IfElseResult> | undefined;
    let unsureHandler: Handler<IfUnsureResult> | undefined;
    let unsureMode: NonNullable<UnsureOptions["mode"]> = "stop";

    const judge = (p: number, o: IfOptions, steer: boolean): "then" | "else" | "unsure" => {
      if (unsureHandler !== undefined && steer) return "unsure";
      if (unsureHandler !== undefined) {
        const [low, high] = o.unsureBand ?? config.unsureBand;
        if (p > high) return "then";
        if (p < low) return "else";
        return "unsure";
      }
      return p > (o.threshold ?? config.threshold) ? "then" : "else";
    };

    const runner = makeRunner(async (): Promise<IfResult> => {
      // Asked together, so they share one batch; later branches are discarded if an earlier one wins.
      const outcomes = await Promise.all(conditions.map((c) => measure(state, c.condition, c.options)));
      const probabilities = outcomes.map((outcome) => outcome.probability);
      const suspected = outcomes.some((outcome) => outcome.suspected);
      const usage = mergeUsage(...outcomes.map((outcome) => outcome.usage));
      const unsureIndexes: number[] = [];
      const base = { probabilities, unsureIndexes, ...injectionFlags(suspected), ...usageFields(usage) };

      const unsureAt = async (index: number): Promise<IfResult> => {
        const result: IfUnsureResult = {
          ...base,
          branch: "unsure",
          index,
          condition: conditions[index]?.condition ?? "",
          probability: probabilities[index] ?? 0,
        };
        await unsureHandler?.(result);
        return result;
      };

      for (const [i, c] of conditions.entries()) {
        const verdict = judge(probabilities[i] ?? 0, c.options, outcomes[i]?.routeUnsure === true);
        if (verdict === "unsure") {
          unsureIndexes.push(i);
          if (unsureMode === "stop") return unsureAt(i);
        }
        if (verdict !== "then") continue;
        const held = { ...base, condition: c.condition, probability: probabilities[i] ?? 0 };
        if (i === 0) {
          const result: IfThenResult = { ...held, branch: "then", index: 0 };
          await thenHandler?.(result);
          return result;
        }
        const result: IfElseIfResult = { ...held, branch: "elseif", index: i };
        await elseifHandlers[i - 1]?.(result);
        return result;
      }

      const firstUnsure = unsureIndexes[0];
      if (firstUnsure !== undefined) return unsureAt(firstUnsure);
      const result: IfElseResult = { ...base, branch: "else" };
      await elseHandler?.(result);
      return result;
    });

    const chain: ElseIfChain = {
      elseif: (elseifCondition, handler, elseifOptions = {}) => {
        runner.assertOpen("elseif");
        conditions.push({ condition: elseifCondition, options: { ...shared, ...elseifOptions } });
        elseifHandlers.push(handler);
        return chain;
      },
      else: (handler) => {
        runner.assertOpen("else");
        elseHandler = handler;
        return chain;
      },
      unsure: (handler, unsureOptions = {}) => {
        runner.assertOpen("unsure");
        unsureHandler = handler;
        unsureMode = unsureOptions.mode ?? "stop";
        return chain;
      },
      then: (onFulfilled, onRejected) => runner.result().then(onFulfilled, onRejected),
    };
    return chain;
  };

  /* ----------------------------- choice ----------------------------- */

  const askSwitch = (
    state: State,
    question: Description,
    options: DecisionOptions = {},
  ): SwitchChain<readonly []> => {
    const cases: SwitchCase[] = [];
    let unsureHandler: Handler<SwitchResult<string>> | undefined;

    const runner = makeRunner(async (): Promise<SwitchResult<string>> => {
      const backend = backendOf(options);
      checkCount("options", cases.length, backend.limits?.maxOptions);
      const { answer, suspected, routeUnsure, usage } = await askChoice(
        backend,
        state,
        {
          kind: "choice",
          instructions: question,
          options: cases.map(({ key, description }) => ({ key, description })),
        },
        options,
      );

      const ranking: Ranked<string>[] = cases
        .map(({ key }) => ({ key, probability: answer.probabilities[key] ?? 0 }))
        .sort((a, b) => b.probability - a.probability);
      const top = ranking[0];
      if (top === undefined) throw makeAskError("BAD_RESPONSE", "The choice answer was empty.");

      const confidence = answer.confidence ?? confidenceOf(ranking.map((r) => r.probability));
      const unsure =
        unsureHandler !== undefined &&
        (routeUnsure || confidence < (options.minConfidence ?? config.minConfidence));
      const result = {
        branch: unsure ? "unsure" : "case",
        choice: top.key,
        confidence,
        ranking,
        ...injectionFlags(suspected),
        ...usageFields(usage),
      } satisfies SwitchResult<string>;

      const handler = unsure ? unsureHandler : cases.find((c) => c.key === top.key)?.handler;
      await handler?.(result);
      return result;
    });

    const chainOf = <K extends readonly string[]>(keys: K): SwitchChain<K> => {
      const addCase = <C extends string>(
        method: string,
        key: C,
        descriptionOrHandler: Description | Handler<SwitchResult<C>> | undefined,
        handlerArg: Handler<SwitchResult<C>> | undefined,
        fallback: Description,
      ): SwitchChain<readonly [...K, C]> => {
        runner.assertOpen(method);
        if (cases.some((c) => c.key === key)) {
          throw makeAskError("INVALID_QUESTION", `Option "${key}" is declared twice.`);
        }
        const { description, handler } = splitArgs(descriptionOrHandler, handlerArg, fallback);
        cases.push({
          key,
          description,
          // This handler only runs when `key` is the choice.
          handler: handler && ((result) => handler({ ...result, choice: key })),
        });
        return chainOf([...keys, key] as const);
      };

      const chain: SwitchChain<K> = {
        case: (key, descriptionOrHandler, handler) =>
          addCase("case", key, descriptionOrHandler, handler, null),
        other: (descriptionOrHandler, handler) =>
          addCase("other", "other", descriptionOrHandler, handler, OTHER_DESCRIPTION),
        unsure: (handler) => {
          runner.assertOpen("unsure");
          unsureHandler = handler;
          return chain;
        },
        then: (onFulfilled, onRejected) =>
          runner
            .result()
            .then((result): SwitchResult<K[number], K[number]> => {
              const { choice } = result;
              if (!isKey(keys, choice)) {
                throw makeAskError(
                  "CHAIN_STARTED",
                  "Await the last value of the chain, after every .case() has been added.",
                );
              }
              const ranking = result.ranking.flatMap((r) =>
                isKey(keys, r.key) ? [{ key: r.key, probability: r.probability }] : [],
              );
              return { ...result, choice, ranking };
            })
            .then(onFulfilled, onRejected),
      };
      return chain;
    };

    return chainOf([] as const);
  };

  /* ----------------------------- scale ------------------------------ */

  const askScore = (
    state: State,
    question: Description,
    options: DecisionOptions = {},
  ): ScoreChain<readonly []> => {
    const levels: ScoreLevel[] = [];
    let unsureHandler: Handler<ScoreResult<string>> | undefined;

    const runner = makeRunner(async (): Promise<ScoreResult<string>> => {
      const backend = backendOf(options);
      checkCount("levels", levels.length, backend.limits?.maxLevels);
      const { answer, suspected, routeUnsure, usage } = await askScale(
        backend,
        state,
        {
          kind: "scale",
          instructions: question,
          levels: levels.map((l) => l.description),
        },
        options,
      );

      const { probabilities } = answer;
      // Most likely level, not the rounded score: a 50/50 split between the two
      // ends must not land on a middle level that got no probability.
      const index = argmax(probabilities);
      const top = levels[index];
      if (top === undefined) throw makeAskError("BAD_RESPONSE", "The scale answer was empty.");

      const score = probabilities.reduce((sum, p, i) => sum + p * i, 0);
      const confidence = answer.confidence ?? confidenceOf(probabilities);
      const unsure =
        unsureHandler !== undefined &&
        (routeUnsure || confidence < (options.minConfidence ?? config.minConfidence));
      const result = {
        branch: unsure ? "unsure" : "level",
        level: top.key,
        index,
        score,
        normalized: score / (levels.length - 1),
        confidence,
        probabilities,
        ...injectionFlags(suspected),
        ...usageFields(usage),
      } satisfies ScoreResult<string>;

      await (unsure ? unsureHandler : top.handler)?.(result);
      return result;
    });

    const chainOf = <L extends readonly string[]>(keys: L): ScoreChain<L> => {
      const chain: ScoreChain<L> = {
        level: (key, descriptionOrHandler, handlerArg) => {
          runner.assertOpen("level");
          if (levels.some((l) => l.key === key)) {
            throw makeAskError("INVALID_QUESTION", `Level "${key}" is declared twice.`);
          }
          // The key is not sent to the model, so a bare key doubles as the description.
          const { description, handler } = splitArgs(descriptionOrHandler, handlerArg, key);
          levels.push({
            key,
            description,
            handler: handler && ((result) => handler({ ...result, level: key })),
          });
          return chainOf([...keys, key] as const);
        },
        unsure: (handler) => {
          runner.assertOpen("unsure");
          unsureHandler = handler;
          return chain;
        },
        then: (onFulfilled, onRejected) =>
          runner
            .result()
            .then((result): ScoreResult<L[number]> => {
              const { level } = result;
              if (!isKey(keys, level)) {
                throw makeAskError(
                  "CHAIN_STARTED",
                  "Await the last value of the chain, after every .level() has been added.",
                );
              }
              return { ...result, level };
            })
            .then(onFulfilled, onRejected),
      };
      return chain;
    };

    return chainOf([] as const);
  };

  return {
    if: askIf,
    switch: askSwitch,
    score: askScore,
    is,
    probability,
    configure: (partial) => {
      const { protection, ...rest } = partial;
      config = {
        ...config,
        ...rest,
        ...(protection === undefined ? {} : { protection: effectiveProtection(config.protection, protection) }),
      };
    },
  };
};
