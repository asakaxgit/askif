import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAsk, image, isAskError, normalizeDecide } from "askif";
import type { Json } from "askif";
import { clef } from "../src/index.js";
import * as fixture from "../../askif/test/fixtures/system-one.js";

const isRecord = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const result = {
  model: "@cf/cloudflare/clef",
  answers: {
    q0: { type: "noul", noul: 0.97 },
    q1: {
      type: "choice",
      choice: "returns",
      confidence: 0.42,
      probabilities: { returns: 0.61, billing: 0.39 },
    },
    q2: {
      type: "score",
      score: 1.43,
      confidence: 0.35,
      legend: { "0": "a", "1": "b", "2": "c" },
      probabilities: { "0": 0, "1": 0.57, "2": 0.43 },
    },
  },
  usage: { input_tokens: 10, output_tokens: 0 },
};

const envelope = (r: unknown): Response =>
  new Response(JSON.stringify({ success: true, errors: [], messages: [], result: r }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("the Clef backend sends and reads the System One format over REST", async () => {
  const calls: { url: string; headers: Headers; body: Json }[] = [];
  const backend = clef({
    accountId: "acct 1",
    apiToken: "tok",
    model: "clef-flash",
    fetch: async (url, init) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return envelope(result);
    },
  });
  const ask = createAsk({ backend });

  const [odd, team, severity] = await Promise.all([
    ask.is(7, "is odd"),
    ask.switch(7, "Which team?").case("returns", "Exchanges").case("billing"),
    ask.score(7, "How severe?").level("a").level("b").level("c"),
  ]);

  assert.equal(odd, true);
  assert.equal(team.choice, "returns");
  assert.equal(team.confidence, 0.42); // Clef's own confidence is kept
  assert.equal(severity.level, "b");
  assert.equal(severity.confidence, 0.35);

  assert.equal(calls.length, 1); // same-tick calls are one request
  const [call] = calls;
  assert.ok(call);
  assert.equal(call.url, "https://api.cloudflare.com/client/v4/accounts/acct%201/ai/run/@cf/cloudflare/clef-flash");
  assert.equal(call.headers.get("authorization"), "Bearer tok");
  assert.ok(isRecord(call.body));
  assert.equal(call.body["model"], "clef-flash");
  assert.equal(call.body["state"], "7");
  const questions = call.body["questions"];
  assert.ok(isRecord(questions));
  assert.deepEqual(Object.values(questions).map((q) => (isRecord(q) ? q["type"] : null)), [
    "noul",
    "choice",
    "score",
  ]);
  assert.deepEqual(questions["q1"] && isRecord(questions["q1"]) ? questions["q1"]["criteria"] : null, {
    returns: "Exchanges",
    billing: null,
  });
});

test("matches the shared System One contract (same fixture as @askif/jev)", async () => {
  const bodies: unknown[] = [];
  const decided = normalizeDecide(
    await clef({
      accountId: "a",
      apiToken: "t",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return envelope({ model: "@cf/cloudflare/clef", answers: fixture.wireAnswers, usage: { input_tokens: 1, output_tokens: 0 } });
      },
    }).decide(fixture.state, fixture.questions),
  );

  const body = bodies[0];
  assert.ok(isRecord(body));
  assert.deepEqual(body["state"], fixture.state);
  assert.deepEqual(body["questions"], fixture.wireQuestions);
  assert.deepEqual(decided.answers, fixture.expectedAnswers);
  assert.deepEqual(decided.usage, {
    requests: 1,
    model: "@cf/cloudflare/clef",
    inputTokens: 1,
    outputTokens: 0,
  });
});

test("the Clef backend works through a Workers AI binding", async () => {
  const seen: { model: string; input: unknown }[] = [];
  const backend = clef({
    binding: {
      run: async (model, input) => {
        seen.push({ model, input });
        return result; // a binding returns the result without the REST envelope
      },
    },
  });
  const { answers } = normalizeDecide(
    await backend.decide("x", {
      q0: { kind: "yesno", instructions: "ok?" },
      q1: {
        kind: "choice",
        instructions: "which?",
        options: [
          { key: "returns", description: null },
          { key: "billing", description: null },
        ],
      },
      q2: { kind: "scale", instructions: "how?", levels: ["a", "b", "c"] },
    }),
  );
  assert.equal(seen[0]?.model, "@cf/cloudflare/clef");
  assert.deepEqual(answers["q0"], { kind: "yesno", probability: 0.97 });
  assert.deepEqual(answers["q2"], { kind: "scale", probabilities: [0, 0.57, 0.43], confidence: 0.35 });
});

test("missing credentials are BACKEND_UNAVAILABLE", async () => {
  const saved = [process.env["CLOUDFLARE_ACCOUNT_ID"], process.env["CLOUDFLARE_API_TOKEN"]];
  delete process.env["CLOUDFLARE_ACCOUNT_ID"];
  delete process.env["CLOUDFLARE_API_TOKEN"];
  try {
    await assert.rejects(
      () => clef().decide("x", { q: { kind: "yesno", instructions: "ok?" } }),
      (error) => isAskError(error) && error.code === "BACKEND_UNAVAILABLE",
    );
  } finally {
    if (saved[0] !== undefined) process.env["CLOUDFLARE_ACCOUNT_ID"] = saved[0];
    if (saved[1] !== undefined) process.env["CLOUDFLARE_API_TOKEN"] = saved[1];
  }
});

test("HTTP and envelope errors are BACKEND_FAILED", async () => {
  const yesno = { q: { kind: "yesno", instructions: "ok?" } } as const;
  const http = clef({
    accountId: "a",
    apiToken: "t",
    fetch: async () =>
      new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "bad token" }] }), { status: 403 }),
  });
  await assert.rejects(
    () => http.decide("x", yesno),
    (error) => isAskError(error) && error.code === "BACKEND_FAILED" && /403.*bad token/.test(error.message),
  );
  const envelopeError = clef({
    accountId: "a",
    apiToken: "t",
    fetch: async () => new Response(JSON.stringify({ success: false, errors: [{ message: "nope" }], result: null })),
  });
  await assert.rejects(
    () => envelopeError.decide("x", yesno),
    (error) => isAskError(error) && error.code === "BACKEND_FAILED",
  );
});

test("a missing or mismatched answer is BAD_RESPONSE", async () => {
  const backend = clef({
    binding: { run: async () => ({ model: "clef", answers: { q: { type: "choice", choice: "a", probabilities: {}, confidence: 1 } } }) },
  });
  await assert.rejects(
    () => backend.decide("x", { q: { kind: "yesno", instructions: "ok?" } }),
    (error) => isAskError(error) && error.code === "BAD_RESPONSE",
  );
  await assert.rejects(
    () => clef({ binding: { run: async () => ({}) } }).decide("x", { q: { kind: "yesno", instructions: "ok?" } }),
    (error) => isAskError(error) && error.code === "BAD_RESPONSE",
  );
});

test("batches are capped at 64 questions per request", async () => {
  let requests = 0;
  const ask = createAsk({
    maxBatchSize: 1000, // askif's own default is 32; Clef's limit should be the one that applies
    backend: clef({
      binding: {
        run: async (_model, input) => {
          requests += 1;
          const questions = isRecord(input["questions"]) ? input["questions"] : {};
          return {
            model: "clef",
            answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 1 }])),
          };
        },
      },
    }),
  });
  await Promise.all(Array.from({ length: 65 }, (_, i) => ask.is("s", `q${i}`)));
  assert.equal(requests, 2);
});

test("images in the state are sent in Clef's images field", async () => {
  const bodies: unknown[] = [];
  const backend = clef({
    binding: {
      run: async (_model, input) => {
        bodies.push(input);
        return { model: "clef", answers: { q: { type: "noul", noul: 0.5 } } };
      },
    },
  });
  const question = { q: { kind: "yesno", instructions: "Is it a cat?" } } as const;
  const dataUrl = "data:image/png;base64,AAAA";
  const object = { content_type: "image/webp", base64: "BBBB" };

  await backend.decide({ note: "look", photos: [dataUrl, object], count: 2 }, question);
  await backend.decide(dataUrl, question);
  await backend.decide("no image here", question);

  const [mixed, bare, none] = bodies;
  assert.ok(isRecord(mixed) && isRecord(bare) && isRecord(none));
  // Both input forms arrive as { content_type, base64 }, in order of appearance.
  assert.deepEqual(mixed["images"], [{ content_type: "image/png", base64: "AAAA" }, object]);
  assert.deepEqual(mixed["state"], { note: "look", photos: ["[image 1]", "[image 2]"], count: 2 });
  assert.deepEqual(bare["images"], [{ content_type: "image/png", base64: "AAAA" }]);
  assert.equal(bare["state"], "[image 1]");
  assert.equal("images" in none, false);
});

test("an ordinary object that merely has a base64 field is not an image", async () => {
  let sent: unknown;
  const backend = clef({
    binding: {
      run: async (_model, input) => {
        sent = input;
        return { model: "clef", answers: { q: { type: "noul", noul: 0.5 } } };
      },
    },
  });
  const state = { content_type: "text/plain", base64: "aGk=" };
  await backend.decide(state, { q: { kind: "yesno", instructions: "ok?" } });
  assert.ok(isRecord(sent));
  assert.deepEqual(sent["state"], state);
  assert.equal("images" in sent, false);
});

test("more than 4 images are rejected before any request", async () => {
  let requests = 0;
  const backend = clef({ binding: { run: async () => (requests += 1) } });
  const five = Array.from({ length: 5 }, () => "data:image/jpeg;base64,AAAA");
  await assert.rejects(
    () => backend.decide(five, { q: { kind: "yesno", instructions: "ok?" } }),
    (error) => isAskError(error) && error.code === "UNSUPPORTED_INPUT" && /at most 4/.test(error.message),
  );
  assert.equal(requests, 0);
});

test("the generated fixture images are real PNG/JPEG/WebP files and go out intact", async () => {
  const dir = new URL("./fixtures/images/", import.meta.url);
  const sent: unknown[] = [];
  const backend = clef({
    binding: {
      run: async (_model, input) => {
        sent.push(input);
        return { model: "clef", answers: { q: { type: "noul", noul: 0.5 } } };
      },
    },
  });
  const magic = { "image/png": "89504e47", "image/jpeg": "ffd8ff", "image/webp": "52494646" } as const;

  const files = readdirSync(dir).filter((name) => /\.(png|jpg|webp)$/.test(name));
  assert.equal(files.length, 6);
  for (const name of files) {
    const bytes = readFileSync(new URL(name, dir));
    const type = name.endsWith(".png") ? "image/png" : name.endsWith(".webp") ? "image/webp" : "image/jpeg";
    assert.ok(bytes.toString("hex").startsWith(magic[type]), `${name} has the ${type} signature`);
    assert.ok(bytes.length < 20_000, `${name} is small`);

    sent.length = 0;
    await backend.decide({ photo: `data:${type};base64,${bytes.toString("base64")}` }, { q: { kind: "yesno", instructions: "ok?" } });
    const [input] = sent;
    assert.ok(isRecord(input));
    const [sentImage] = Array.isArray(input["images"]) ? input["images"] : [];
    assert.ok(isRecord(sentImage));
    assert.equal(sentImage["content_type"], type);
    assert.equal(Buffer.from(String(sentImage["base64"]), "base64").equals(bytes), true);
  }
});

test("images built with image() are sent, and formats Clef can't read are refused", async () => {
  const sent: unknown[] = [];
  const backend = clef({
    binding: {
      run: async (_model, input) => {
        sent.push(input);
        return { model: "clef", answers: { q: { type: "noul", noul: 0.5 } } };
      },
    },
  });
  const question = { q: { kind: "yesno", instructions: "ok?" } } as const;
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await backend.decide({ photo: image(png) }, question);
  const [input] = sent;
  assert.ok(isRecord(input));
  assert.deepEqual(input["images"], [{ content_type: "image/png", base64: image(png).source.data }]);
  assert.deepEqual(input["state"], { photo: "[image 1]" });

  await assert.rejects(
    () => backend.decide({ photo: image(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) }, question),
    (error) => isAskError(error) && error.code === "UNSUPPORTED_INPUT" && /image\/gif/.test(error.message),
  );
});

test("protection: false keeps the historical Clef body, and errors are clipped", async () => {
  const raws: string[] = [];
  const dirty = "a\u200bb";
  const url = "data:image/png;base64,AAAA";
  const backend = clef({
    accountId: "acct",
    apiToken: "tok",
    fetch: async (_url, init) => {
      raws.push(String(init?.body));
      return envelope({
        model: "clef",
        answers: { q0: { type: "noul", noul: 0.5 } },
        usage: { input_tokens: 1, output_tokens: 0 },
      });
    },
  });
  await createAsk({ backend, protection: false }).is({ note: dirty, photo: url }, "is odd");
  assert.equal(
    raws[0],
    JSON.stringify({
      model: "clef",
      state: { note: dirty, photo: "[image 1]" },
      images: [{ content_type: "image/png", base64: "AAAA" }],
      questions: {
        q0: {
          type: "noul",
          instructions: { condition: "is odd", question: "Is `condition` true of the state?" },
        },
      },
    }),
  );

  raws.length = 0;
  await createAsk({ backend }).is({ note: dirty, photo: url }, "is odd");
  const cleaned = JSON.parse(raws[0] ?? "{}");
  assert.ok(isRecord(cleaned) && isRecord(cleaned["state"]));
  assert.equal(cleaned["state"]["note"], "ab");

  const failing = clef({
    accountId: "acct",
    apiToken: "tok",
    fetch: async () => new Response(`\u0007${"z".repeat(250)}`, { status: 500 }),
  });
  await assert.rejects(
    () => failing.decide("x", { q: { kind: "yesno", instructions: "ok?" } }),
    (error: unknown) =>
      isAskError(error) && error.message === `Clef request failed (HTTP 500): ${"z".repeat(200)}`,
  );
});

const tooLong = (): Response =>
  new Response(
    JSON.stringify({
      success: false,
      errors: [
        {
          code: 3036,
          message:
            "estimated number of input and maximum output tokens (152996) exceeded this model context window limit (65536)",
        },
      ],
    }),
    { status: 413, headers: { "content-type": "application/json" } },
  );

const jpegFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`./fixtures/public-domain/${name}`, import.meta.url)));

/** Base64 of each image Clef was sent, one array per request. */
const recordImages = (
  responses: (() => Response)[],
): { sent: string[][]; fetch: typeof fetch } => {
  const sent: string[][] = [];
  return {
    sent,
    fetch: async (_url, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      const images = isRecord(body) && Array.isArray(body["images"]) ? body["images"] : [];
      sent.push(images.map((i) => (isRecord(i) && typeof i["base64"] === "string" ? i["base64"] : "")));
      const respond = responses[sent.length - 1];
      assert.ok(respond !== undefined, `unexpected request ${sent.length}`);
      return respond();
    },
  };
};

const yes = (): Response => envelope({ answers: { q0: { type: "noul", noul: 0.9 } } });

test("after HTTP 413 the Clef backend retries once with JPEG metadata removed", async () => {
  // dog.jpg has 300 DPI in JFIF and a Photoshop IPTC segment.
  const original = image(jpegFixture("dog.jpg")).source.data;
  const { sent, fetch } = recordImages([tooLong, yes]);
  const ask = createAsk({ backend: clef({ accountId: "a", apiToken: "t", fetch }) });

  assert.equal(await ask.probability({ photo: image(jpegFixture("dog.jpg")) }, "shows a dog"), 0.9);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], [original]);
  const retried = sent[1]?.[0];
  assert.ok(retried !== undefined && retried !== original);
  assert.ok(retried.length < original.length);
});

test("the Clef backend does not retry when the 413 can't be helped or another error happens", async () => {
  const state = { photo: image(jpegFixture("dog.jpg")) };
  const q = { q0: { kind: "yesno", instructions: "shows a dog" } } as const;
  const failed = (status: number) => (error: unknown) =>
    isAskError(error) && error.code === "BACKEND_FAILED" && error.message.includes(`(HTTP ${status})`);

  // cat.jpg has no metadata to remove.
  const noMetadata = recordImages([tooLong]);
  await assert.rejects(
    () => clef({ accountId: "a", apiToken: "t", fetch: noMetadata.fetch }).decide(
      { photo: image(jpegFixture("cat.jpg")) },
      q,
    ),
    failed(413),
  );
  assert.equal(noMetadata.sent.length, 1);

  const serverError = recordImages([() => new Response("boom", { status: 500 })]);
  await assert.rejects(
    () => clef({ accountId: "a", apiToken: "t", fetch: serverError.fetch }).decide(state, q),
    failed(500),
  );
  assert.equal(serverError.sent.length, 1);

  const kept = recordImages([tooLong]);
  await assert.rejects(
    () => clef({ accountId: "a", apiToken: "t", fetch: kept.fetch, imageMetadata: "keep" }).decide(state, q),
    failed(413),
  );
  assert.equal(kept.sent.length, 1);

  // Text only: nothing to strip.
  const text = recordImages([tooLong]);
  await assert.rejects(() => clef({ accountId: "a", apiToken: "t", fetch: text.fetch }).decide("x", q), failed(413));
  assert.equal(text.sent.length, 1);
});

test('imageMetadata "strip" removes JPEG metadata before the first request, also over a binding', async () => {
  const original = image(jpegFixture("dog.jpg")).source.data;
  const { sent, fetch } = recordImages([yes]);
  const backend = clef({ accountId: "a", apiToken: "t", fetch, imageMetadata: "strip" });
  await backend.decide({ photo: image(jpegFixture("dog.jpg")) }, { q0: { kind: "yesno", instructions: "dog" } });
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0]?.[0], original);

  const inputs: unknown[] = [];
  const bound = clef({
    imageMetadata: "strip",
    binding: {
      run: async (_model, input) => {
        inputs.push(input);
        return { answers: { q0: { type: "noul", noul: 0.5 } } };
      },
    },
  });
  await bound.decide({ photo: image(jpegFixture("dog.jpg")) }, { q0: { kind: "yesno", instructions: "dog" } });
  const input = inputs[0];
  assert.ok(isRecord(input) && Array.isArray(input["images"]));
  assert.equal(sent[0]?.[0], isRecord(input["images"][0]) ? input["images"][0]["base64"] : undefined);
});
