import { isBotActor } from "./coderabbit-review.js";
import { reviewerIdForBot } from "./review-bot-comments.js";

type BotSeverity = "critical" | "major" | "minor" | "nit" | "unknown";
type FindingClassification =
  | { classification: "bot"; severity: BotSeverity }
  | { classification: "unclassified"; severity?: never };

const codeRabbitSeverities: ReadonlyMap<string, BotSeverity> = new Map([
  ["🔴 Critical", "critical"],
  ["🟠 Major", "major"],
  ["🟡 Minor", "minor"],
  ["🔵 Trivial", "nit"],
  ["Critical", "critical"],
  ["Major", "major"],
  ["Minor", "minor"],
  ["Trivial", "nit"],
]);

function codeRabbitSeverity(body: string): BotSeverity {
  const emojiHeaders = body.matchAll(/^_(?:⚠️ Potential issue|🛠️ Refactor suggestion|🧹 Nitpick)_ \| _([^_\r\n]+)_(?: \| [^\r\n]*)?\s*$/gm);
  const iconHeaders = body.matchAll(/^\*\*<picture><img src="https:\/\/storage\.googleapis\.com\/coderabbit_public_assets\/review-comment-icons-v1\/[^"\r\n]+\.svg"[^>\r\n]*><\/picture> ([^*\r\n]+)\*\*(?: · [^\r\n]*)?\s*$/gm);
  const markers = [...emojiHeaders, ...iconHeaders];
  if (markers.length !== 1) return "unknown";
  return codeRabbitSeverities.get(markers[0][1]) ?? "unknown";
}

const severityAdapters: ReadonlyMap<string, (body: string) => BotSeverity> = new Map([
  ["coderabbit", codeRabbitSeverity],
]);

interface OpeningActor {
  login?: string;
  __typename?: string;
}

export function classifyOpeningComment(actor: OpeningActor | null | undefined, body: string): FindingClassification {
  const login = typeof actor?.login === "string" ? actor.login.toLowerCase() : "";
  if (!isBotActor({ __typename: actor?.__typename, login })) return { classification: "unclassified" };

  const reviewer = reviewerIdForBot(login.replace(/\[bot\]$/, ""));
  const adapter = reviewer === undefined ? undefined : severityAdapters.get(reviewer);
  return { classification: "bot", severity: adapter?.(body) ?? "unknown" };
}

/** Project the opening comment with its classification and bounded excerpt. */
export function observeReviewThreadOpening(comments: readonly { author?: OpeningActor | null; body?: unknown }[]) {
  const opening = comments[0];
  const body = String(opening?.body || "");
  return { ...classifyOpeningComment(opening?.author, body), body_preview: body.slice(0, 140) };
}
