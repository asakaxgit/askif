/** Any JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** What a question is asked about: text, a JSON object, or an array. */
export type State = Json;

/** The image bytes themselves. Build one with `image()`. */
export type Base64ImageSource = {
  readonly kind: "base64";
  /** e.g. "image/png". */
  readonly mediaType: string;
  /** The image bytes, base64-encoded (no `data:` prefix). */
  readonly data: string;
};

/** An http(s) URL. Build one with `imageUrl()`. */
export type UrlImageSource = {
  readonly kind: "url";
  readonly url: string;
  /** e.g. "image/png", when known. */
  readonly mediaType?: string;
};

export type BucketProvider = "r2" | "s3" | "gcs";

/** An object in a storage bucket. Build one with `bucketImage()`. */
export type BucketImageSource = {
  readonly kind: "bucket";
  readonly provider: BucketProvider;
  readonly bucket: string;
  readonly key: string;
  /** e.g. "image/png", when known. */
  readonly mediaType?: string;
};

/** A source askif does not hold the bytes for. `resolveImage` turns one into base64. */
export type RemoteImageSource = UrlImageSource | BucketImageSource;

/**
 * Where an image's bytes come from. A backend reads base64, plus the kinds in its
 * `imageSources`. askif resolves any other kind with `resolveImage` before the backend sees it.
 */
export type ImageSource = Base64ImageSource | RemoteImageSource;

export type ImageSourceKind = ImageSource["kind"];

/**
 * Downloads a remote image for a backend that can't fetch it. Return the bytes, or an
 * `image()` value when you know the media type better than the source does.
 * It only receives sources built by `imageUrl()` / `bucketImage()`, never a look-alike from state JSON.
 */
export type ResolveImage = (source: RemoteImageSource) => Promise<Image | Uint8Array>;

/**
 * An image inside a state. Build one with `image()`, `imageUrl()` or `bucketImage()`.
 * It is plain JSON, so it works anywhere a state does.
 */
export type Image<S extends ImageSource = ImageSource> = {
  readonly type: "image";
  readonly source: S;
};

/** Text the model reads: a plain string, or structured JSON such as `{ what, examples }`. */
export type Description = Json;

/**
 * Default-on input protection. `false` turns all of it off and keeps every backend's
 * request body byte-identical to a build without this layer.
 */
export type ProtectionConfig = {
  /** Remove zero-width, bidi-override, Unicode tag and C0/C1 control characters (keeps \t \n \r). Default true. */
  readonly stripHidden: boolean;
  /** Remove HTML comments `<!-- … -->` from state strings. Default true. */
  readonly stripHtmlComments: boolean;
  /** Most characters in the serialized state (images excluded). Over it, the call fails with UNSUPPORTED_INPUT. Default 200_000. `Infinity` disables. */
  readonly maxStateChars: number;
  /** Most characters in one string inside the state. Longer strings are cut and marked `…[truncated N chars]`. Default 50_000. `Infinity` disables. */
  readonly maxStringChars: number;
  /** "auto": data-URL strings and {content_type, base64} become images. "explicit": only values built with image(). Default "auto". */
  readonly images: "auto" | "explicit";
  /** Route a decision to `.unsure()` (when one is attached) if the state contains prompt-injection markers. Default true. */
  readonly unsureOnInjection: boolean;
};

/** `false` turns protection off. A partial object merges over the current config. */
export type ProtectionOverride = Partial<ProtectionConfig> | false;

/** Passed to `decide` / `decideMany` so a backend can match core's protection for this call. */
export type DecisionContext = {
  readonly protection: boolean;
  readonly images: "auto" | "explicit";
};

/* -------------------------------------------------------------------------- */
/* Backend contract                                                           */
/* -------------------------------------------------------------------------- */

export type YesNoCriteria = {
  readonly true?: Description;
  readonly false?: Description;
};

export type YesNoQuestion = {
  readonly kind: "yesno";
  readonly instructions: Description;
  readonly criteria?: YesNoCriteria;
};

export type ChoiceOption = {
  readonly key: string;
  /** `null` when the key explains itself. */
  readonly description: Description;
};

export type ChoiceQuestion = {
  readonly kind: "choice";
  readonly instructions: Description;
  readonly options: readonly ChoiceOption[];
};

export type ScaleQuestion = {
  readonly kind: "scale";
  readonly instructions: Description;
  /** Ordered from the low end of the scale to the high end. */
  readonly levels: readonly Description[];
};

export type Question = YesNoQuestion | ChoiceQuestion | ScaleQuestion;

export type YesNoAnswer = {
  readonly kind: "yesno";
  /** Probability that the answer is yes, from 0 to 1. */
  readonly probability: number;
};

export type ChoiceAnswer = {
  readonly kind: "choice";
  /** Probability per option key. */
  readonly probabilities: Readonly<Record<string, number>>;
  /** Backend-reported confidence. Computed by askif when absent. */
  readonly confidence?: number;
};

export type ScaleAnswer = {
  readonly kind: "scale";
  /** Probability per level, in level order. */
  readonly probabilities: readonly number[];
  /** Backend-reported confidence. Computed by askif when absent. */
  readonly confidence?: number;
};

export type Answer = YesNoAnswer | ChoiceAnswer | ScaleAnswer;

export type BackendLimits = {
  /**
   * How many images one request may contain. Absent means the backend takes no images.
   * One state over this limit is rejected. A packed call counts each distinct state once and
   * will not exceed it either.
   */
  readonly maxImages?: number;
  readonly maxOptions?: number;
  readonly maxLevels?: number;
  readonly maxQuestionsPerCall?: number;
  /** Most distinct states in one call. Read only when `multiState` is true. */
  readonly maxStatesPerCall?: number;
};

/**
 * One question's outcome from `decide`.
 * `{ error }` fails that question alone; the rest of the call still resolves.
 */
export type QuestionResult = Answer | { readonly error: unknown };

/**
 * Token counts and optional billed cost from one or more backend calls.
 * Backends that do not report usage omit this; ask results then omit `usage` too.
 */
export type Usage = {
  /** How many provider requests contributed. */
  readonly requests?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /**
   * Billed amount when the provider reports one. Kept as a decimal string so
   * gateway precision is not rounded through a binary float on the wire.
   * When several calls report cost, askif sums the numeric strings.
   */
  readonly cost?: string;
  /** Model id when every contributing call used the same one. */
  readonly model?: string;
};

/** One question about one state, as `decideMany` receives it. */
export type DecisionItem = {
  /** Matches the id on the corresponding {@link ItemResult}. */
  readonly id: string;
  readonly state: State;
  readonly question: Question;
  /**
   * Askif's injection scan for `state`, when it already ran.
   * A backend reuses this instead of scanning again. Omitted means the backend scans once itself.
   * Not sent to the model.
   */
  readonly suspected?: boolean;
};

/** One item's outcome from `decideMany`. */
export type ItemResult =
  | { readonly id: string; readonly answer: Answer }
  | { readonly id: string; readonly error: unknown };

/** Enriched `decide` return. A plain answer map is still accepted. */
export type DecideResult = {
  readonly answers: Readonly<Record<string, QuestionResult>>;
  readonly usage?: Usage;
};

/** What `Backend.decide` may return. */
export type DecideOutput = Readonly<Record<string, QuestionResult>> | DecideResult;

/** Enriched `decideMany` return. A plain item list is still accepted. */
export type DecideManyResult = {
  readonly items: readonly ItemResult[];
  readonly usage?: Usage;
};

/** What `Backend.decideMany` may return. */
export type DecideManyOutput = readonly ItemResult[] | DecideManyResult;

/** Anything that can answer yes/no, choice, and scale questions. */
export type Backend = {
  readonly name: string;
  readonly limits?: BackendLimits;
  /**
   * When true, askif may pass same-tick questions about different states to
   * `decideMany` in one call. Omit it to keep one `decide` call per state.
   */
  readonly multiState?: boolean;
  /**
   * Image source kinds this backend reads itself, besides base64 (e.g. `["url"]` for OpenAI).
   * askif resolves every other kind with `resolveImage` first. Omit it for base64 only.
   */
  readonly imageSources?: readonly ImageSourceKind[];
  /**
   * Answer every question about one state. Keys in the result match keys in `questions`.
   * A value of `{ error }` fails only that question.
   * Return `{ answers, usage }` when the provider reports tokens or cost; a plain
   * answer map is still valid and leaves `usage` off the ask result.
   */
  readonly decide: (
    state: State,
    questions: Readonly<Record<string, Question>>,
    context?: DecisionContext,
  ) => Promise<DecideOutput>;
  /**
   * Answer a list of (state, question) items in one call.
   * Required when `multiState` is true; ignored otherwise.
   * Throw only when the whole call failed. `{ error }` fails one item.
   * Distinct states here hold at most `limits.maxImages` images in total, and each state is
   * unchanged, so `extractImages` numbers from 1 inside that state. For one flat image list,
   * call `extractImages(state, { from })` and keep `from` running across states, in this order.
   * Return `{ items, usage }` when the provider reports tokens or cost.
   */
  readonly decideMany?: (
    items: readonly DecisionItem[],
    context?: DecisionContext,
  ) => Promise<DecideManyOutput>;
};

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

export type AskConfig = {
  readonly backend: Backend;
  /** `ask.if` / `ask.is`: probability above which the condition counts as true. */
  readonly threshold: number;
  /** `ask.if` with `.unsure()`: probabilities inside this band are unsure. */
  readonly unsureBand: readonly [number, number];
  /** `ask.switch` / `ask.score` with `.unsure()`: confidence below this is unsure. */
  readonly minConfidence: number;
  /** Most questions sent in one backend call. */
  readonly maxBatchSize: number;
  /**
   * Most distinct states combined into one call, on a backend with `multiState`.
   * `1` keeps one call per state.
   */
  readonly maxStatesPerBatch: number;
  /** Default-on input protection. `false` turns all of it off. */
  readonly protection: ProtectionConfig | false;
  /**
   * Downloads `imageUrl()` / `bucketImage()` images for a backend that doesn't list that kind in
   * `imageSources`. Without it, such a state fails with UNSUPPORTED_INPUT. Each distinct source
   * is resolved once per request.
   */
  readonly resolveImage?: ResolveImage;
};

/** What `createAsk` and `configure` accept. `protection` may be a partial override or `false`. */
export type AskOptions = Partial<Omit<AskConfig, "protection">> & {
  readonly protection?: ProtectionOverride;
};

export type CallOptions = {
  /** Use a different backend for this call. */
  readonly backend?: Backend;
  /** Per-call override: `false` turns protection off, an object overrides fields. */
  readonly protection?: ProtectionOverride;
};

/** Options for one condition. `.elseif()` falls back to the `ask.if` options, then the config. */
export type ConditionOptions = {
  readonly threshold?: number;
  readonly unsureBand?: readonly [number, number];
  /** What counts as a yes and a no, for conditions with a fuzzy boundary. */
  readonly criteria?: YesNoCriteria;
};

export type IfOptions = CallOptions & ConditionOptions;

export type DecisionOptions = CallOptions & {
  readonly minConfidence?: number;
};

/* -------------------------------------------------------------------------- */
/* Results and chains                                                         */
/* -------------------------------------------------------------------------- */

export type Handler<R> = (result: R) => unknown;

type IfResultBase = {
  /** Probability of every condition, in order: the `if`, then each `.elseif()`. */
  readonly probabilities: readonly number[];
  /** Positions of every condition judged unsure, so a handler can see them even when a later branch won. */
  readonly unsureIndexes: readonly number[];
  /** Set when the state tried to steer the answer. Present even if no `.unsure()` handler was attached. */
  readonly flags?: readonly "suspected_injection"[];
  /** Tokens / cost from the backend call(s) that answered this chain, when reported. */
  readonly usage?: Usage;
};

/** The `if` condition held. */
export type IfThenResult = IfResultBase & {
  readonly branch: "then";
  readonly index: 0;
  readonly condition: string;
  /** Probability that `condition` holds, from 0 to 1. */
  readonly probability: number;
};

/** An `.elseif()` condition held (and nothing before it did). */
export type IfElseIfResult = IfResultBase & {
  readonly branch: "elseif";
  /** Position of the `.elseif()`, from 1. */
  readonly index: number;
  readonly condition: string;
  readonly probability: number;
};

/** No condition held. See `probabilities` for how likely each one was. */
export type IfElseResult = IfResultBase & {
  readonly branch: "else";
};

/** A condition fell inside the unsure band. */
export type IfUnsureResult = IfResultBase & {
  readonly branch: "unsure";
  /** Position of the unsure condition: 0 for the `if`, 1.. for each `.elseif()`. */
  readonly index: number;
  readonly condition: string;
  readonly probability: number;
};

export type IfResult = IfThenResult | IfElseIfResult | IfElseResult | IfUnsureResult;

export type Ranked<K extends string> = {
  readonly key: K;
  readonly probability: number;
};

export type SwitchResult<C extends string, All extends string = string> = {
  readonly branch: "case" | "unsure";
  /** The most likely option. */
  readonly choice: C;
  readonly confidence: number;
  /** Every option, most likely first. */
  readonly ranking: readonly Ranked<All>[];
  /** Set when the state tried to steer the answer. */
  readonly flags?: readonly "suspected_injection"[];
  /** Tokens / cost from the backend call that answered this switch, when reported. */
  readonly usage?: Usage;
};

export type ScoreResult<L extends string> = {
  readonly branch: "level" | "unsure";
  /** The most likely level. */
  readonly level: L;
  /** Position of `level`, from 0. */
  readonly index: number;
  /** Probability-weighted position, from 0 to the top level. May fall between levels. */
  readonly score: number;
  /** `score` scaled to 0..1, for comparing scales of different lengths. */
  readonly normalized: number;
  readonly confidence: number;
  /** Probability per level, in level order. */
  readonly probabilities: readonly number[];
  /** Set when the state tried to steer the answer. */
  readonly flags?: readonly "suspected_injection"[];
  /** Tokens / cost from the backend call that answered this score, when reported. */
  readonly usage?: Usage;
};

/** What an unsure condition does to the rest of an `.elseif()` chain. */
export type UnsureOptions = {
  /**
   * `"stop"` (default): the first unsure condition runs the unsure handler and ends the chain,
   * so a later branch never beats an earlier one that might be true.
   * `"skip"`: an unsure condition counts as not matched and the chain moves on; a later clearly
   * true branch wins. If nothing matches and some condition was unsure, the unsure handler runs
   * instead of `else`.
   */
  readonly mode?: "stop" | "skip";
};

export type IfChain = {
  /**
   * Another condition. Every condition is sent in the same batch; the first one, in order,
   * that holds wins and only its handler runs.
   */
  readonly elseif: (
    condition: string,
    handler?: Handler<IfElseIfResult>,
    options?: ConditionOptions,
  ) => ElseIfChain;
  /** Runs when no condition holds. */
  readonly else: (handler: Handler<IfElseResult>) => IfChain;
  /** Runs when the probability falls inside the unsure band. */
  readonly unsure: (handler: Handler<IfUnsureResult>) => IfChain;
  readonly then: PromiseLike<IfResult>["then"];
};

/** An `ask.if` chain with at least one `.elseif()`, where `.unsure()` takes a mode. */
export type ElseIfChain = {
  readonly elseif: IfChain["elseif"];
  readonly else: (handler: Handler<IfElseResult>) => ElseIfChain;
  /** Runs when a probability falls inside the unsure band. See {@link UnsureOptions}. */
  readonly unsure: (handler: Handler<IfUnsureResult>, options?: UnsureOptions) => ElseIfChain;
  readonly then: PromiseLike<IfResult>["then"];
};

export type SwitchChain<K extends readonly string[]> = {
  readonly case: <const C extends string>(
    key: C,
    descriptionOrHandler?: Description | Handler<SwitchResult<C>>,
    handler?: Handler<SwitchResult<C>>,
  ) => SwitchChain<readonly [...K, C]>;
  /** Adds an `other` option the model can pick when nothing else fits. */
  readonly other: (
    descriptionOrHandler?: Description | Handler<SwitchResult<"other">>,
    handler?: Handler<SwitchResult<"other">>,
  ) => SwitchChain<readonly [...K, "other"]>;
  /** Runs when confidence is below `minConfidence`. */
  readonly unsure: (handler: Handler<SwitchResult<string>>) => SwitchChain<K>;
  readonly then: PromiseLike<SwitchResult<K[number], K[number]>>["then"];
};

export type ScoreChain<L extends readonly string[]> = {
  readonly level: <const D extends string>(
    key: D,
    descriptionOrHandler?: Description | Handler<ScoreResult<D>>,
    handler?: Handler<ScoreResult<D>>,
  ) => ScoreChain<readonly [...L, D]>;
  /** Runs when confidence is below `minConfidence`. */
  readonly unsure: (handler: Handler<ScoreResult<string>>) => ScoreChain<L>;
  readonly then: PromiseLike<ScoreResult<L[number]>>["then"];
};

export type Ask = {
  readonly if: (
    state: State,
    condition: string,
    then?: Handler<IfThenResult>,
    options?: IfOptions,
  ) => IfChain;
  readonly switch: (
    state: State,
    question: Description,
    options?: DecisionOptions,
  ) => SwitchChain<readonly []>;
  readonly score: (
    state: State,
    question: Description,
    options?: DecisionOptions,
  ) => ScoreChain<readonly []>;
  /**
   * `if (await ask.is(state, condition)) { ... }`
   *
   * Only the boolean. `suspected_injection` is not on this result; read it from `ask.if`.
   * The flag is best-effort.
   */
  readonly is: (state: State, condition: string, options?: IfOptions) => Promise<boolean>;
  /**
   * Probability (0 to 1) that `condition` holds for `state`.
   *
   * Only the number. `suspected_injection` is not on this result; read it from `ask.if`.
   * The flag is best-effort.
   */
  readonly probability: (state: State, condition: string, options?: IfOptions) => Promise<number>;
  /** Change defaults for this instance. */
  readonly configure: (config: AskOptions) => void;
};
