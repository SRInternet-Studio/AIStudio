/**
 * Focused test: Gemini refusal detection.
 * Covers both refusal shapes, with normal truncation and malformed payloads
 * asserted as non-refusals.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectGeminiRefusal } from "@/lib/api-client";

test("promptFeedback.blockReason with no candidates is a refusal", () => {
  const msg = detectGeminiRefusal({
    promptFeedback: { blockReason: "SAFETY" },
    usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 },
  });
  assert.ok(msg);
  assert.match(msg as string, /SAFETY/);
});

test("blockReasonMessage is surfaced when present", () => {
  const msg = detectGeminiRefusal({
    promptFeedback: { blockReason: "BLOCKLIST", blockReasonMessage: "term not allowed" },
  });
  assert.match(msg as string, /term not allowed/);
});

test("terminal finishReason SAFETY with no text is a refusal", () => {
  const msg = detectGeminiRefusal({
    candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }],
  });
  assert.ok(msg);
  assert.match(msg as string, /SAFETY/);
});

test("RECITATION / PROHIBITED_CONTENT / OTHER are all refusals", () => {
  for (const reason of ["RECITATION", "PROHIBITED_CONTENT", "OTHER"]) {
    const msg = detectGeminiRefusal({ candidates: [{ content: { parts: [] }, finishReason: reason }] });
    assert.ok(msg, `${reason} must be detected`);
  }
});

test("a finishReason after real output is NOT a refusal (normal truncation)", () => {
  // MAX_TOKENS / STOP with content is an ordinary completed turn.
  assert.equal(detectGeminiRefusal({ candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }] }), null);
  assert.equal(
    detectGeminiRefusal({ candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "MAX_TOKENS" }] }),
    null
  );
});

test("a normal reply with candidates and no block signal is not a refusal", () => {
  assert.equal(
    detectGeminiRefusal({ candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }] }),
    null
  );
});

test("empty / malformed payloads never report a refusal", () => {
  assert.equal(detectGeminiRefusal(undefined), null);
  assert.equal(detectGeminiRefusal(null), null);
  assert.equal(detectGeminiRefusal({}), null);
  assert.equal(detectGeminiRefusal({ candidates: [] }), null);
  assert.equal(detectGeminiRefusal("not an object"), null);
});
