/**
 * @l0
 * @deterministic
 * @ci
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyOpeningComment, observeReviewThreadOpening } from "./finding-severity.js";

interface Recording {
  severity: string;
  url: string;
  node: {
    author: { login: string; __typename: string };
    body: string;
  };
}

const recordings: Recording[] = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/coderabbit-severity/opening-comments.json", import.meta.url), "utf8",
));
const criticalOpening = recordings[0].node;
const marker = criticalOpening.body.split("\n")[0];

describe("review-thread opening observation", () => {
  it.each(recordings)("classifies the recorded $severity opening at $url", ({ node, severity }) => {
    expect(observeReviewThreadOpening([node])).toEqual({
      classification: "bot",
      severity,
      body_preview: node.body.slice(0, 140),
    });
  });

  it("classifies the icon header whose severity label is outside the preview", () => {
    const { node } = recordings[1];
    expect(node.body.indexOf(" Major**")).toBeGreaterThan(139);
    const observed = observeReviewThreadOpening([node]);
    expect(observed.body_preview).toHaveLength(140);
    expect(observed.body_preview).not.toContain("Major");
    expect(observed.severity).toBe("major");
  });

  it.each([
    { login: "coderabbitai", __typename: "Bot" },
    { login: "CodeRabbitAI[BOT]", __typename: "User" },
  ])("recognizes the CodeRabbit bot login $login", (actor) => {
    expect(classifyOpeningComment(actor, criticalOpening.body)).toEqual({
      classification: "bot", severity: "critical",
    });
  });

  it.each([
    { login: "coderabbitai", __typename: "User" },
    { login: "coderabbitai" },
    null,
    undefined,
  ])("requires bot actor evidence even when the body contains a marker (%j)", (actor) => {
    expect(classifyOpeningComment(actor, criticalOpening.body)).toEqual({ classification: "unclassified" });
  });

  it.each(["copilot-pull-request-reviewer[bot]", "chatgpt-codex-connector[bot]"])(
    "classifies unsupported reviewer %s as unknown even with a CodeRabbit marker",
    (login) => {
      expect(classifyOpeningComment({ login }, criticalOpening.body)).toEqual({
        classification: "bot", severity: "unknown",
      });
    },
  );

  it.each([
    ["missing", ""],
    ["unrecognized", marker.replace("🔴 Critical", "🟣 Severe")],
    ["ambiguous", [marker, marker.replace("🔴 Critical", "🟠 Major")].join("\n")],
  ])("returns unknown for a %s marker", (_reason, body) => {
    expect(classifyOpeningComment(criticalOpening.author, body)).toEqual({ classification: "bot", severity: "unknown" });
  });

  it("takes neither the actor nor the severity marker from replies", () => {
    expect(observeReviewThreadOpening([{ body: "Opening comment" }, criticalOpening])).toEqual({
      classification: "unclassified", body_preview: "Opening comment",
    });
    expect(observeReviewThreadOpening([{ ...criticalOpening, body: "Opening comment" }, criticalOpening])).toEqual({
      classification: "bot", severity: "unknown", body_preview: "Opening comment",
    });
  });
});
