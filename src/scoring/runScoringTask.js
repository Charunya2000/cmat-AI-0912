/**
 * runScoringTask.js
 * Kaiser Permanente · CMAT RFP Scoring Agent — Orchestrator
 *
 * Entry point called by callAgentAPI for agentKey === "score".
 * Mirrors the structure of runQaTask.js.
 *
 * Scoring rubric source: ID 32 – Scoring Rubric for RFPs.pptx
 * 7 official criteria, total = 100 points.
 */

import { parseUploadedFiles } from "../intake/fileParser.js";
import { INGESTION_API_URL } from "../intake/config.js";
import { answerCustomScoringQuestion, scoreDimensionsWithLLM, scoreWithRubricLLM, parseFilesWithBackend } from "../intake/llmClient.js";
import { runScoringReview, detectRubricDocument, extractQuestionItemsForScoring } from "./scoringEngine.js";

function latestUserText(messages = []) {
  return [...messages].reverse().find((m) => m.role === "user")?.content?.toLowerCase() || "";
}
function latestUserContent(messages = []) {
  return [...messages].reverse().find((m) => m.role === "user")?.content || "";
}

function normalizeIntentText(text = "") {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s`*_~>#\-\+\d\.\)\(\[\]:"'“”]+/, "")
    .replace(/[\s`*_~>#\-\+\d\.\)\(\[\]:"'“”?!,;:]+$/, "")
    .toLowerCase();
}

function intentMatches(text, actions = [], patterns = []) {
  const t = normalizeIntentText(text);
  return (
    actions.some((a) => {
      const normalized = normalizeIntentText(a);
      return t === normalized || t.includes(normalized);
    }) ||
    patterns.some((pattern) => pattern.test(t))
  );
}

function isDirectScoreRequest(text) {
  return intentMatches(
    text,
    ["score this proposal", "score this", "run scoring", "show scorecard", "scorecard"],
    [
      /\b(score|evaluate|grade)\b.*\b(proposal|draft|response|submission)\b/i,
      /\b(show|give|share)\b.*\b(score|scorecard)\b/i,
      /\boverall\s+score\b/i,
    ]
  );
}
function isDirectGapsRequest(text) {
  return intentMatches(
    text,
    ["find critical gaps", "find gaps", "show gaps", "critical gaps"],
    [/\b(critical\s+gaps?|top\s+gaps?|missing|weak(?:est)?\s+(?:areas?|responses?))\b/i]
  );
}
function isDirectAttentionSummaryRequest(text) {
  return intentMatches(
    text,
    ["show questions requiring action", "questions requiring action", "show question attention summary", "question attention summary", "attention summary"],
    [/\bquestions?\s+requiring\s+action\b/i, /\b(question|response)\s+(attention|priority|action)\s+summary\b/i, /\b(incomplete|needs?\s+attention)\s+questions?\b/i]
  );
}
function isFollowUpQuestionsRequest(text) {
  return intentMatches(
    text,
    [
      "what follow up questions can i ask",
      "what follow-up questions can i ask",
      "show follow up questions",
      "show follow-up questions",
      "what can i ask next",
      "what should i ask next",
    ],
    [
      /\bfollow[ -]?up\s+questions?\b/i,
      /\bwhat\s+can\s+i\s+ask\s+next\b/i,
      /\bwhat\s+should\s+i\s+ask\s+next\b/i,
      /\bnext\s+questions?\s+to\s+ask\b/i,
    ]
  );
}
function isDirectWinPatternsRequest(text) {
  return intentMatches(
    text,
    ["compare to winning patterns", "compare to winning pattern", "win patterns", "winning patterns"],
    [/\b(compare|benchmark)\b.*\b(winning|winner|win(?:ning)?\s+pattern)\b/i, /\bwin\s+probability\b/i]
  );
}
function isScoringMethodologyRequest(text) {
  return intentMatches(
    text,
    [
      "explain scoring weights",
      "explain scoring weightage",
      "explain score calculation",
      "how is the score calculated",
      "what parameters are considered for scoring",
      "what factors are considered for scoring",
      "show scoring weightage",
      "explain dimension scores and top gaps",
    ],
    [
      /\b(parameters?|factors?|criteria|weight(?:age)?|breakdown|calculation|formula)\b.*\b(score|scoring|points?)\b/i,
      /\b(score|scoring|points?)\b.*\b(parameters?|factors?|criteria|weight(?:age)?|breakdown|calculation|formula)\b/i,
      /\bhow\b.*\b(?:got|gave|calculated|arrived)\b.*\b\d+(?:\.\d+)?\s*(?:\/|of)\s*\d+(?:\.\d+)?\b/i,
      /\bwhy\b.*\b\d+(?:\.\d+)?\s*(?:\/|of)\s*\d+(?:\.\d+)?\b/i,
    ]
  );
}
function isCriterionScoreExplanationRequest(text) {
  return /\b(why|how|explain|tell me|walk me)\b[\s\S]*\b(score|scored|points?|pts|\d+(?:\.\d+)?\s*(?:\/|of)\s*\d+(?:\.\d+)?)\b/i.test(String(text || ""));
}
function isQuestionRequest(text) {
  const t = normalizeIntentText(text);
  return /^(why|how|what|when|where|who|can|could|should|would|explain|tell me|walk me|rewrite|summarize)\b/i.test(t) || String(text || "").includes("?");
}

function nextPrompts(...items) {
  return `\n\n**Suggested next prompts**\n${items.map((item) => `- ${item}`).join("\n")}`;
}

function emitProgress(onProgress, snippet) {
  if (typeof onProgress !== "function") return;
  const text = String(snippet || "").trim();
  if (!text) return;
  onProgress(text);
}

function tableCell(value = "") {
  return String(value).replace(/\|/g, "/").replace(/\n+/g, " ").trim();
}

function normalizeMatchText(value = "") {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shortEvidence(value = "") {
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

function dimensionBar(score) {
  const safeScore = Math.max(0, Math.min(100, Number.isFinite(Number(score)) ? Number(score) : 0));
  return `${safeScore}%`;
}

function gradeLabel(grade) {
  const labels = { A: "Excellent", B: "Good", C: "Needs work", D: "Weak", F: "Not ready" };
  return labels[grade] || grade;
}

// Trim long criterion labels to the short name before the first dash/em-dash
function shortLabel(label = "") {
  const cut = label.split(/\s+[-–—]\s+/)[0].trim();
  return cut.length > 50 ? cut.slice(0, 48) + "…" : cut;
}

// Shorten slugified criterion IDs back to a readable short form
function shortCriterionId(id = "") {
  const readable = String(id || "").replace(/-/g, " ").replace(/\s+/g, " ").trim();
  if (!readable) return "";
  return shortLabel(readable);
}

function fitIcon(pct) {
  const safePct = Math.max(0, Math.min(100, Number.isFinite(Number(pct)) ? Number(pct) : 0));
  if (safePct >= 85) return "🟩";
  if (safePct >= 80) return "🟢";
  if (safePct >= 65) return "🟨";
  if (safePct >= 50) return "⚠️";
  return "❌";
}

function fitLabel(pct) {
  const safePct = Math.max(0, Math.min(100, Number.isFinite(Number(pct)) ? Number(pct) : 0));
  if (safePct >= 90) return "Excellent";
  if (safePct >= 80) return "Mostly Met";
  if (safePct >= 65) return "Partially Met";
  if (safePct >= 50) return "At Risk";
  return "Not Met";
}

function itemFitIcon(score) {
  if (score === null) return "📋"; // financial
  if (score >= 4) return "✅";
  if (score >= 3) return "⚠️";
  return "❌";
}

function itemFitLabel(score) {
  if (score === null) return "Financial — Sales/UW";
  if (score >= 4) return "Strong";
  if (score >= 3) return "Adequate";
  if (score >= 2) return "Vague/Partial";
  return "Missing/TBD";
}

function scoringContextPrompts(review) {
  const prompts = [];
  if ((review.allGaps || []).some((g) => g.severity === "Critical")) prompts.push("What should I fix first?");
  if (review.readiness && !review.readiness.clean) prompts.push("Show readiness blockers");
  const weakDims = review.dimensions?.filter((d) => d.internalScore < 60) || [];
  if (weakDims.length) prompts.push(`How do I improve ${weakDims[0].label}?`);
  if (review.dimensions?.length) prompts.push("Explain dimension scores and top gaps");
  prompts.push("What follow-up questions can I ask?");
  prompts.push("Find critical gaps");
  prompts.push("Score this proposal");
  prompts.push("Summarize the content");
  return [...new Set(prompts)];
}

function formatFollowUpQuestions(review, mode = "default") {
  const prompts = [];
  const weakDims = (review.dimensions || []).filter((d) => d.internalScore < 60);
  const hasReadinessIssues = Boolean(review.readiness?.issues?.length);
  const hasFinancialFlags = Boolean(review.financialFlags?.hasFinancialContent);
  const scoredItems = (review.itemScores || []).filter((s) => s.score !== null);
  const incompleteItems = scoredItems
    .filter((s) => s.score <= 2)
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);
  const attentionItems = scoredItems
    .filter((s) => s.score === 3)
    .slice(0, 2);
  const criticalGaps = (review.allGaps || [])
    .filter((g) => g?.severity === "Critical" || g?.severity === "High")
    .slice(0, 3);

  const topicFromItem = (item) => {
    const question = String(item?.questionFull || item?.question || "").replace(/\s+/g, " ").trim();
    return question ? tableCell(question.slice(0, 75)) : `Q${item?.displayNumber || item?.itemId || "?"}`;
  };

  incompleteItems.forEach((item) => {
    prompts.push(`For ${topicFromItem(item)}, what exact evidence, metric, or commitment should we add to make it evaluator-ready?`);
  });

  attentionItems.forEach((item) => {
    prompts.push(`For ${topicFromItem(item)}, how can we strengthen this answer from adequate to strong?`);
  });

  criticalGaps.forEach((gap) => {
    const label = shortLabel(gap?.criterion || "this scoring area");
    prompts.push(`What are the top edits needed to close the ${label} gap first?`);
  });

  weakDims.slice(0, 2).forEach((dim) => {
    prompts.push(`Which sections are pulling down ${dim.label}, and what should we rewrite first?`);
  });

  if (hasReadinessIssues) {
    const topIssue = review.readiness.issues[0];
    if (topIssue?.title) {
      prompts.push(`How do we resolve this readiness blocker first: ${tableCell(topIssue.title)}?`);
    }
    prompts.push("Show readiness blockers");
  }

  if (hasFinancialFlags) prompts.push("What needs Sales/UW input?");

  if (mode === "rubric") {
    prompts.push("Which rubric criteria are hurting the score most?");
    prompts.push("Which attachment deferrals should be summarized inline?");
  } else {
    prompts.push("Which weak answers are administrative fields vs. real proposal gaps?");
    prompts.push("How does this compare to the default CMAT scoring dimensions?");
  }

  if (!prompts.length) {
    prompts.push("What should I fix first?");
    prompts.push("Find critical gaps");
    prompts.push("Explain dimension scores and top gaps");
  }

  return `**Suggested follow-up questions from this document**

Ask any of these next:

${[...new Set(prompts)].map((prompt) => `- ${prompt}`).join("\n")}

These are generated from the current scoring output (weak questions, gaps, dimensions, and blockers).${nextPrompts("Find critical gaps", "Explain dimension scores and top gaps", "Score this proposal")}`;
}

const CANONICAL_SCORING_DIMENSIONS = [
  { id: "completeness", label: "Completeness", weight: 20 },
  { id: "specificity", label: "Specificity", weight: 20 },
  { id: "relevance", label: "Relevance", weight: 20 },
  { id: "persuasiveness", label: "Persuasiveness", weight: 20 },
  { id: "compliance", label: "Compliance", weight: 20 },
];

function clampScore(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function pctForWeightedScore(weightedScore, weight) {
  const safeWeight = Number(weight);
  if (!Number.isFinite(safeWeight) || safeWeight <= 0) return 0;
  return clampScore((Number(weightedScore || 0) / safeWeight) * 100);
}

function formatPoints(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number)) return "0";
  return Number.isInteger(number) ? String(number) : number.toFixed(1).replace(/\.0$/, "");
}

function formulaText(pct, weight, earned) {
  const safePct = clampScore(pct);
  const safeWeight = Number(weight) || 0;
  const safeEarned = Number(earned) || 0;
  const raw = (safePct / 100) * safeWeight;
  const rawText = formatPoints(raw);
  const earnedText = formatPoints(safeEarned);
  return Math.abs(raw - safeEarned) >= 0.25
    ? `${safePct}% x ${formatPoints(safeWeight)} = ${rawText} → ${earnedText} pts`
    : `${safePct}% x ${formatPoints(safeWeight)} = ${earnedText} pts`;
}

function safeJsonClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function stableHash(value = "") {
  const input = String(value || "");
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const RUBRIC_SCORE_CACHE = new Map();
const RUBRIC_SCORE_CACHE_VERSION = "rubric-score-v15-temp-point-three-readability-refresh";
const BACKEND_PARSE_CACHE = new Map();
const SPREADSHEET_EXTENSIONS = new Set(["xlsx", "xls", "xlsm", "csv"]);

const COMPOUND_FILE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function extensionFromName(name = "") {
  const value = String(name || "").trim().toLowerCase();
  const parts = value.split(".");
  return parts.length > 1 ? parts.pop() : "";
}

async function isBackendOnlySpreadsheet(file) {
  const ext = extensionFromName(file?.name || "");
  if (!["xlsx", "xlsm"].includes(ext) || !file?.arrayBuffer) return false;
  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    return COMPOUND_FILE_SIGNATURE.every((value, index) => bytes[index] === value);
  } catch {
    return false;
  }
}

async function hasBackendOnlySpreadsheet(files = []) {
  for (const file of files) {
    if (await isBackendOnlySpreadsheet(file)) return true;
  }
  return false;
}

function shouldPreferParserQuestionExtraction(files = [], rawText = "") {
  if (files.length > 0 && files.every((file) => SPREADSHEET_EXTENSIONS.has(extensionFromName(file?.name || "")))) {
    return true;
  }
  // Structured parser output is more reliable than LLM extraction when many explicit Q markers exist.
  const explicitMarkers = (String(rawText || "").match(/(^|\n)Q\d+:/g) || []).length;
  return explicitMarkers >= 40;
}

function fileCacheSignature(files = []) {
  return files
    .map((file) => [
      file?.name || "",
      file?.size || 0,
      file?.lastModified || 0,
      file?.type || "",
    ].join("|"))
    .join("::");
}

function normalizedProviderKey(provider = "") {
  const selected = String(provider || "gpt").trim().toLowerCase();
  return ["anthropic", "claude", "sonnet"].includes(selected) ? "anthropic" : "gpt";
}

function persistentRubricCacheKey({ responseText, rubricText, rubricFileName, provider, sessionId }) {
  return [
    RUBRIC_SCORE_CACHE_VERSION,
    normalizedProviderKey(provider),
    sessionId || "global",
    rubricFileName || "",
    stableHash(responseText),
    stableHash(rubricText),
  ].join(":");
}

function readPersistentRubricCache(key) {
  if (typeof window === "undefined" || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== RUBRIC_SCORE_CACHE_VERSION || !parsed.result) return null;
    return parsed.result;
  } catch (err) {
    console.warn("Unable to read rubric score cache", err);
    return null;
  }
}

function writePersistentRubricCache(key, result) {
  if (typeof window === "undefined" || !window.localStorage || !result) return;
  try {
    window.localStorage.setItem(key, JSON.stringify({
      version: RUBRIC_SCORE_CACHE_VERSION,
      savedAt: Date.now(),
      result,
    }));
  } catch (err) {
    console.warn("Unable to write rubric score cache", err);
  }
}

async function parseFilesWithBackendCached({ files, cacheScope = "default", filePassword = "" }) {
  const key = [cacheScope, fileCacheSignature(files)].join("::");
  if (BACKEND_PARSE_CACHE.has(key)) return safeJsonClone(BACKEND_PARSE_CACHE.get(key));
  const result = await parseFilesWithBackend({ files, filePassword });
  BACKEND_PARSE_CACHE.set(key, safeJsonClone(result));
  return result;
}

function scoringDeepDiveDataJsonString(data) {
  return JSON.stringify(data);
}

function formatFactorBreakdown(dimension = {}) {
  const factors = Array.isArray(dimension.factorBreakdown) ? dimension.factorBreakdown : [];
  if (!factors.length) return dimension.description || "No factor detail available";
  return factors
    .map((factor) => `${factor.label} (${factor.weight}: ${factor.result})`)
    .join("; ");
}

function buildDefaultScoringDeepDive(review) {
  const dimensions = (Array.isArray(review.dimensions) ? review.dimensions : []).map((d) => {
    const pct = pctForWeightedScore(d.weightedScore, d.weight);
    return {
      id: d.id,
      label: d.label,
      status: fitLabel(pct),
      weight: formatPoints(d.weight),
      earned: `${formatPoints(d.weightedScore)}/${formatPoints(d.weight)}`,
      pct,
      formula: d.calculation || formulaText(pct, d.weight, d.weightedScore),
      considered: formatFactorBreakdown(d),
      strengths: (d.evidence || []).slice(0, 2),
      gaps: d.gaps?.length ? d.gaps.slice(0, 4) : ["No major gap detected"],
      actions: (d.gaps || []).slice(0, 3).map((gap) => `Address: ${gap}`),
    };
  });

  const questionAdjustments = (review.itemScores || [])
    .filter((item) => item.score !== null && item.score <= 3)
    .slice(0, 8)
    .map((item) => ({
      text: `Q${item.itemId}: ${item.question}`,
      whyLow: item.rationale || "Needs stronger evidence and response specificity.",
      missingElements: item.score <= 2
        ? ["Substantive response", "Specific data or commitment", "Clear answer to the requested question"]
        : ["More quantified evidence", "Client-specific tailoring"],
      suggestions: [
        "Answer the question directly before adding supporting context.",
        "Add one concrete metric, named process, timeline, or responsible team.",
        "Tie the answer back to the client's stated requirement.",
      ],
      rewriteExample: "Add a direct commitment, one quantified proof point, and a client-specific implementation or reporting detail.",
    }));

  return {
    mode: "default",
    title: "Dive deeper: point calculation and response adjustments",
    summary: `Overall score ${review.overall}/100 (${review.grade}) across five 20-point CMAT dimensions.`,
    scoreLabel: `${review.overall}/100`,
    denominatorNote: "Default CMAT scoring uses 5 dimensions x 20 points. Financial/rating topics are flagged for Sales/UW and not counted in the document-quality score.",
    formulaNote: "Earned points = dimension coverage % x 20-point weight. Example: 75% x 20 = 15/20.",
    items: dimensions,
    questionAdjustments,
  };
}

function formatDefaultScoringDeepDive(review) {
  return `<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(buildDefaultScoringDeepDive(review))} -->`;
}

function defaultWeakQuestionEntry(item, overrides = {}) {
  const baseText = `Q${item.displayNumber || item.itemId}: ${item.questionFull || item.question || "Untitled question"}`;
  return {
    questionNumber: item.displayNumber || item.itemId,
    rfpQuestionRef: item.questionRef || `Q${item.displayNumber || item.itemId}`,
    rfpQuestionText: item.questionFull || item.question || "Untitled question",
    text: baseText,
    whyLow: item.rationale || "Needs stronger evidence and response specificity.",
    missingElements: item.score <= 2
      ? ["Direct answer to the question", "Specific data or commitment", "Substantive supporting detail"]
      : ["More quantified evidence", "Sharper client-specific detail", "Stronger directness"],
    suggestions: [
      "Answer the question directly before adding supporting context.",
      "Add one concrete metric, named process, timeline, or accountable team.",
      "Tie the response back to the client's stated requirement.",
    ],
    rewriteExample: "Add a direct commitment, one quantified proof point, and a client-specific implementation or reporting detail.",
    score: item.score,
    scoreScale: 5,
    ...overrides,
  };
}

function buildDefaultCriterionGaps(review) {
  const itemScores = Array.isArray(review.itemScores) ? review.itemScores : [];
  const dimensions = Array.isArray(review.dimensions) ? review.dimensions : [];
  const readinessIssues = Array.isArray(review.readiness?.issues) ? review.readiness.issues : [];
  const financialMissing = Array.isArray(review.financialFlags?.missingInfo) ? review.financialFlags.missingInfo : [];

  const scoredItems = itemScores.filter((item) => item.score !== null);
  const incompleteItems = scoredItems.filter((item) => item.score <= 2);
  const attentionItems = scoredItems.filter((item) => item.score === 3);
  const specificityItems = scoredItems.filter((item) => {
    const rationale = String(item.rationale || "").toLowerCase();
    return item.score <= 3 && (/no specific data|vague phrase|very brief|insufficient/.test(rationale));
  });

  const dimensionById = Object.fromEntries(dimensions.map((dimension) => [dimension.id, dimension]));
  const gaps = [];

  const completenessDimension = dimensionById.completeness;
  if (completenessDimension && (incompleteItems.length || completenessDimension.internalScore < 80)) {
    gaps.push({
      criterionLabel: "Completeness",
      currentScore: clampScore(completenessDimension.internalScore),
      weight: completenessDimension.weight || 20,
      summary: incompleteItems.length
        ? `${incompleteItems.length} response${incompleteItems.length === 1 ? "" : "s"} look incomplete, vague, or non-substantive under the default metrics.`
        : `Coverage under Completeness is below target. Primary gaps: ${(completenessDimension.gaps || []).join("; ") || "Missing direct answers or support."}`,
      weakQuestions: incompleteItems.slice(0, 12).map((item) => defaultWeakQuestionEntry(item)),
    });
  }

  const specificityDimension = dimensionById.specificity;
  if (specificityDimension && (specificityItems.length || specificityDimension.internalScore < 80)) {
    gaps.push({
      criterionLabel: "Specificity",
      currentScore: clampScore(specificityDimension.internalScore),
      weight: specificityDimension.weight || 20,
      summary: specificityItems.length
        ? `${specificityItems.length} response${specificityItems.length === 1 ? "" : "s"} need stronger evidence, quantified detail, or clearer commitments.`
        : `Specificity is below target. Primary gaps: ${(specificityDimension.gaps || []).join("; ") || "More direct, measurable proof is needed."}`,
      weakQuestions: specificityItems.slice(0, 12).map((item) => defaultWeakQuestionEntry(item, {
        missingElements: ["Quantified evidence", "Specific commitment or process", "Client-relevant proof point"],
        suggestions: [
          "Replace broad statements with one concrete data point or named process.",
          "Add an implementation detail, owner, or timeline where appropriate.",
          "Use stronger, more specific wording instead of generic claims.",
        ],
      })),
    });
  }

  const complianceDimension = dimensionById.compliance;
  if (complianceDimension && (readinessIssues.length || complianceDimension.internalScore < 80)) {
    gaps.push({
      criterionLabel: "Submission readiness",
      currentScore: clampScore(complianceDimension.internalScore),
      weight: complianceDimension.weight || 20,
      summary: readinessIssues.length
        ? `${readinessIssues.length} submission blocker${readinessIssues.length === 1 ? "" : "s"} should be resolved before treating the draft as ready.`
        : `Compliance readiness is below target. Primary gaps: ${(complianceDimension.gaps || []).join("; ") || "Readiness issues detected."}`,
      weakQuestions: readinessIssues.slice(0, 8).map((issue, index) => ({
        questionNumber: index + 1,
        rfpQuestionRef: `Readiness ${index + 1}`,
        rfpQuestionText: issue.title || "Submission readiness issue",
        text: issue.title || "Submission readiness issue",
        whyLow: issue.title || "Readiness issue detected.",
        missingElements: ["Finalized draft content", "Resolved blocker", "Clean customer-facing text"],
        suggestions: [
          "Resolve the blocker before final scoring or submission.",
          "Replace placeholders or internal-only notes with final client-ready text.",
          "Re-run scoring after the blocker is fixed.",
        ],
        rewriteExample: "Replace placeholder or internal-only language with the final approved response text before submission.",
        score: 0,
        scoreScale: 100,
      })),
    });
  }

  if (financialMissing.length) {
    gaps.push({
      criterionLabel: "Financial / Sales-UW follow-up",
      currentScore: 0,
      weight: 0,
      summary: `${financialMissing.length} financial or pricing follow-up item${financialMissing.length === 1 ? "" : "s"} require Sales/UW input and are not counted in the default document-quality score.`,
      weakQuestions: financialMissing.slice(0, 8).map((item, index) => ({
        questionNumber: index + 1,
        rfpQuestionRef: `Financial ${index + 1}`,
        rfpQuestionText: item,
        text: item,
        whyLow: "Financial/rating detail is missing and requires Sales/UW validation.",
        missingElements: ["Required financial figure", "Validated Sales/UW input", "Client-ready supporting detail"],
        suggestions: [
          "Route the item to Sales/UW for the missing financial or rating detail.",
          "Add the validated figure, assumption, or exhibit reference.",
          "Confirm the final answer aligns with the pricing volume or financial exhibit.",
        ],
        rewriteExample: "Insert the validated financial/rating detail from Sales/UW and reference the appropriate supporting exhibit if required.",
        score: null,
        scoreScale: 100,
      })),
    });
  }

  return gaps.filter((gap) => gap.summary || (gap.weakQuestions && gap.weakQuestions.length));
}

function actionItemsForCriterion(c = {}) {
  const explicit = [
    ...(Array.isArray(c.gaps) ? c.gaps : []),
    ...(Array.isArray(c.missingData) ? c.missingData.map((m) => `Add ${m}`) : []),
  ].filter(Boolean);
  if (explicit.length) return explicit.slice(0, 4);
  return (Array.isArray(c.weaknesses) ? c.weaknesses : []).slice(0, 3).map((w) => `Address: ${w}`);
}

function criterionActionsForDisplay(c = {}, criterionGap = null) {
  const modelActions = Array.isArray(criterionGap?.topActions) ? criterionGap.topActions.filter(Boolean) : [];
  if (modelActions.length) return modelActions.slice(0, 4);
  return actionItemsForCriterion(c);
}

function topStrengthForCriterion(c = {}) {
  return String(c.topStrength || "").trim() || (Array.isArray(c.strengths) ? c.strengths.find(Boolean) : "") || "—";
}

function topGapForCriterion(c = {}) {
  return String(c.topGap || "").trim()
    || (Array.isArray(c.weaknesses) ? c.weaknesses.find(Boolean) : "")
    || (Array.isArray(c.gaps) ? c.gaps.find(Boolean) : "")
    || (Array.isArray(c.missingData) ? c.missingData.find(Boolean) : "")
    || "";
}

function questionCountSummary(review = {}, rubricResult = null) {
  const items = Array.isArray(review.itemScores) ? review.itemScores : [];
  const total = Number.isFinite(Number(review.structuredItems)) ? Number(review.structuredItems) : items.length;
  const scored = items.filter((item) => item.score !== null && item.score !== undefined).length;
  const financial = items.filter((item) => item.financial).length;
  const mappedWeakQuestions = Array.isArray(rubricResult?.criterionGaps)
    ? rubricResult.criterionGaps.reduce((sum, gap) => sum + (Array.isArray(gap.weakQuestions) ? gap.weakQuestions.length : 0), 0)
    : null;
  if (!total && !items.length) return "No structured Q/A items detected";
  const parts = [`${total} extracted Q/A item${total === 1 ? "" : "s"}`];
  if (items.length) parts.push(`${scored} content-scored diagnostic item${scored === 1 ? "" : "s"}`);
  if (financial) parts.push(`${financial} Sales/UW financial item${financial === 1 ? "" : "s"}`);
  if (mappedWeakQuestions != null) {
    parts.push(`${mappedWeakQuestions} weak-question link${mappedWeakQuestions === 1 ? "" : "s"} shown in criterion cards`);
  }
  return parts.join("; ");
}

function wordCountScoringNote(isRubricMode = false) {
  return isRubricMode
    ? "Context only for client-rubric mode; official criterion weights come from the uploaded rubric, not from word count."
    : "Used only by CMAT default Q/A diagnostics to flag blank, very short, or vague responses; it is not a standalone client-rubric weight.";
}

function buildRubricScoringDeepDive(rubricResult = {}, review = {}) {
  const summary = rubricScoreSummary(rubricResult);
  const criterionGaps = Array.isArray(rubricResult.criterionGaps) ? rubricResult.criterionGaps : [];
  const items = summary.criteria.map((c) => {
    if (c.financial) {
      return {
        label: shortLabel(c.label),
        status: "Sales/UW",
        weight: formatPoints(c.weight),
        earned: "Excluded",
        pct: null,
        formula: "Sales/UW financial/rating input",
        considered: (c.missingData || c.weaknesses || []).slice(0, 3).join("; ") || "Financial data not scored from proposal draft",
        topStrength: topStrengthForCriterion(c),
        topGap: topGapForCriterion(c) || "—",
        strengths: (c.strengths || []).slice(0, 2),
        gaps: (c.missingData || c.weaknesses || []).slice(0, 4),
        actions: actionItemsForCriterion(c),
        excluded: true,
      };
    }
    if (c.postSubmission) {
      return {
        label: shortLabel(c.label),
        status: "Post-submission",
        weight: formatPoints(c.weight),
        earned: "Excluded",
        pct: null,
        formula: "Post-submission/interview item",
        considered: "Cannot score from the response document.",
        topStrength: "",
        topGap: "Prepare separately for interview/post-submission evaluation.",
        strengths: [],
        gaps: ["Prepare separately for interview/post-submission evaluation."],
        actions: ["Prepare an interview response plan and role assignments."],
        excluded: true,
      };
    }
    const pct = c.score == null ? pctForWeightedScore(c.weightedScore, c.weight) : clampScore(c.score);
    const earned = c.weightedScore == null ? Math.round((pct / 100) * (Number(c.weight) || 0)) : Number(c.weightedScore) || 0;
    const basis = [
      c.rationale,
      c.strengths?.length ? `Strength: ${c.strengths.slice(0, 1).join("; ")}` : "",
      c.weaknesses?.length ? `Gap: ${c.weaknesses.slice(0, 1).join("; ")}` : "",
      c.gaps?.length ? `Action: ${c.gaps.slice(0, 1).join("; ")}` : "",
    ].filter(Boolean).join(" ");
    const matchingGap = criterionGaps.find((gap) =>
      String(gap.criterionLabel || "").toLowerCase().includes(String(c.label || "").toLowerCase().slice(0, 20)) ||
      String(c.label || "").toLowerCase().includes(String(gap.criterionLabel || "").toLowerCase().slice(0, 20))
    );
    const displayActions = criterionActionsForDisplay(c, matchingGap);
    return {
      label: shortLabel(c.label),
      status: c.salesUwValidation ? `${fitLabel(pct)} · Pending Sales/UW` : fitLabel(pct),
      weight: formatPoints(c.weight),
      earned: `${formatPoints(earned)}/${formatPoints(c.weight)}`,
      pct,
      formula: formulaText(pct, c.weight, earned),
      considered: basis || "Criterion coverage based on the uploaded client rubric and response evidence.",
      modelRationale: c.rationale || "",
      evidenceQuotes: (c.evidenceQuotes || []).slice(0, 3),
      reasoningSource: c.salesUwValidation ? "LLM-scored coverage; Sales/UW validation required" : "LLM-scored coverage",
      topStrength: topStrengthForCriterion(c),
      topGap: topGapForCriterion(c),
      strengths: (c.strengths || []).slice(0, 2),
      gaps: c.weaknesses || c.gaps || [], // Show all gaps, not hardcoded 4
      actions: displayActions,
      questions: Array.isArray(matchingGap?.weakQuestions) ? matchingGap.weakQuestions : [],
    };
  });

  return {
    mode: "rubric",
    title: "Dive deeper: point calculation and proposal adjustments",
    summary: `Scoreable match ${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)} (${summary.scoreablePct}%) against ${rubricResult.rubricName || review?.rubricFileName || "uploaded rubric"}.`,
    scoreLabel: `${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)}`,
    denominatorNote: summary.excludedWeight
      ? `${formatPoints(summary.excludedWeight)} rubric points are excluded because they require post-submission evaluation or no document evidence was available. Sales/UW rows with document evidence are scored preliminarily and marked pending validation.`
      : "All rubric criteria are included in the scoreable denominator.",
    formulaNote: "Earned points = criterion coverage % x criterion weight. Example: 75% x 20 = 15/20.",
    items,
    questionAdjustments: items.flatMap((item) => item.questions || []).slice(0, 8),
  };
}

function formatRubricScoringDeepDive(rubricResult, review) {
  return `<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(buildRubricScoringDeepDive(rubricResult, review))} -->`;
}

function formatRubricScoreExplanation(rubricResult, review) {
  const summary = rubricScoreSummary(rubricResult);
  return `**Scoring Weightage & Point Breakdown** *(Client Rubric Mode)*

**Scoreable match: ${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)} (${summary.scoreablePct}%)**
🎯 Scored against: **${rubricResult.rubricName || review?.rubricFileName || "uploaded client rubric"}**
${formatScoreableDenominatorNote(summary)}

**How points are calculated**
- The client rubric supplies the criteria and point weights.
- For each scoreable criterion: **coverage % x criterion weight = earned points**.
- Example: **15/20** means the response met about **75%** of that criterion: **75% x 20 = 15**.
- Sales/UW items with document evidence receive a preliminary score and are marked for validation; items that cannot be evaluated from the draft remain excluded.

<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(buildRubricScoringDeepDive(rubricResult, review))} -->

${nextPrompts("Find critical gaps", "Score this proposal", "What should I fix first?")}`;
}

const CRITERION_MATCH_STOPWORDS = new Set([
  "and", "the", "of", "for", "plus", "with", "to", "in", "a", "an", "or", "plus", "criteria", "criterion", "scored", "score", "points", "pts",
]);

function criterionMatchTokens(value = "") {
  return normalizeMatchText(value)
    .split(" ")
    .filter((token) => token.length >= 3 && !CRITERION_MATCH_STOPWORDS.has(token));
}

function findReferencedRubricCriterion(criteria = [], text = "") {
  const query = normalizeMatchText(text);
  if (!query) return null;

  const fraction = query.match(/\b(\d+(?:\.\d+)?)\s*(?:\/|of)\s*(\d+(?:\.\d+)?)\b/);
  if (fraction) {
    const requestedEarned = Number(fraction[1]);
    const requestedWeight = Number(fraction[2]);
    const numericMatch = criteria.find((c) =>
      Math.abs(Number(c.weight || 0) - requestedWeight) < 0.2 &&
      Math.abs(Number(c.weightedScore || 0) - requestedEarned) < 0.6
    );
    if (numericMatch) return numericMatch;
  }

  let best = null;
  let bestScore = 0;
  criteria.forEach((c) => {
    const label = String(c.label || "");
    const short = shortLabel(label);
    const normalizedLabel = normalizeMatchText(label);
    const normalizedShort = normalizeMatchText(short);
    const tokens = criterionMatchTokens(label);
    let score = 0;
    if (normalizedShort && query.includes(normalizedShort)) score += 10;
    if (normalizedLabel && query.includes(normalizedLabel)) score += 12;
    score += tokens.filter((token) => query.includes(token)).length * 2;
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  });
  return bestScore >= 2 ? best : null;
}

function formatRubricCriterionScoreExplanation(rubricResult, review, question = "") {
  const summary = rubricScoreSummary(rubricResult);
  const criterion = findReferencedRubricCriterion(summary.criteria, question);
  if (!criterion || criterion.financial || criterion.postSubmission) return null;

  const weight = Number(criterion.weight || 0);
  const earned = criterion.weightedScore == null
    ? Math.round((clampScore(criterion.score) / 100) * weight)
    : Number(criterion.weightedScore) || 0;
  const pct = pctForWeightedScore(earned, weight);
  const label = shortLabel(criterion.label);
  const strengths = (criterion.strengths || []).filter(Boolean);
  const gaps = [
    ...(criterion.weaknesses || []),
    ...(criterion.gaps || []),
    ...(criterion.missingData || []).map((item) => `Missing: ${item}`),
  ].filter(Boolean);
  const kidMode = /\b(kid|child|eli5|simple|simpler|plain\s+english)\b/i.test(question);
  const validationNote = criterion.salesUwValidation || criterion.validationNote
    ? "\n\n**Important:** This row is a preliminary document-evidence score. Sales/UW should validate final financials, ratings, pricing assumptions, and exhibits before the client-facing number is treated as final."
    : "";

  const simpleIntro = kidMode
    ? `Think of **${label}** as a 15-sticker assignment. The response earned **${formatPoints(earned)} stickers out of ${formatPoints(weight)}** because it answered much of what the client wanted, but it did not show every proof item.`
    : `**${label}** earned **${formatPoints(earned)}/${formatPoints(weight)} pts** because the response covered about **${pct}%** of that rubric criterion.`;

  return `**Why ${label} scored ${formatPoints(earned)}/${formatPoints(weight)}**

${simpleIntro}

**Math**
- Coverage used: **${pct}%**
- Formula: **${pct}% x ${formatPoints(weight)} pts = ${formatPoints(earned)} pts**

**What counted in favor**
${strengths.length ? strengths.slice(0, 4).map((item) => `- ${tableCell(item)}`).join("\n") : "- The response had some document evidence for this criterion."}

**What kept it from a full ${formatPoints(weight)}/${formatPoints(weight)}**
${gaps.length ? gaps.slice(0, 6).map((item) => `- ${tableCell(item)}`).join("\n") : "- The response needs more complete, client-ready evidence for this criterion."}

**How to improve it**
${actionItemsForCriterion(criterion).slice(0, 5).map((item) => `- ${tableCell(item)}`).join("\n") || "- Add the missing evidence and make the answer more direct, quantified, and client-specific."}${validationNote}

<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(buildRubricScoringDeepDive(rubricResult, review))} -->

${nextPrompts("Find critical gaps", "What follow-up questions can I ask?", "Score this proposal")}`;
}

function parseEarnedPair(value = "") {
  const match = String(value || "").match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  if (!match) return { earned: null, weight: null };
  return { earned: Number(match[1]), weight: Number(match[2]) };
}

function latestScoringDeepDiveData(messages = []) {
  for (const message of [...messages].reverse()) {
    if (message?.role !== "assistant") continue;
    const match = String(message.content || "").match(/<!--\s*scoring-deep-dive-data:\s*([\s\S]*?)\s*-->/);
    if (!match) continue;
    try {
      const data = JSON.parse(match[1]);
      if (data?.mode === "rubric" && Array.isArray(data.items)) return data;
    } catch {
      // Ignore malformed embedded data and continue searching older assistant messages.
    }
  }
  return null;
}

function cachedCriterionScoreContext(messages = [], question = "") {
  const data = latestScoringDeepDiveData(messages);
  if (!data?.items?.length) return null;
  const criteria = data.items
    .filter((item) => !item.excluded)
    .map((item) => {
      const parsed = parseEarnedPair(item.earned);
      return {
        ...item,
        label: item.label || "",
        weight: parsed.weight ?? Number(item.weight || 0),
        weightedScore: parsed.earned ?? null,
        score: Number.isFinite(Number(item.pct)) ? Number(item.pct) : null,
      };
    });
  const item = findReferencedRubricCriterion(criteria, question);
  return item ? { data, item } : null;
}

function formatCachedCriterionScoreExplanation(messages = [], question = "") {
  const cached = cachedCriterionScoreContext(messages, question);
  if (!cached) return null;
  const { data, item } = cached;
  const earnedPair = parseEarnedPair(item.earned);
  const earned = earnedPair.earned ?? Number(item.weightedScore || 0);
  const weight = earnedPair.weight ?? Number(item.weight || 0);
  if (!weight || earned == null) return null;
  const pct = Number.isFinite(Number(item.pct)) ? Number(item.pct) : pctForWeightedScore(earned, weight);
  const kidMode = /\b(kid|child|eli5|simple|simpler|plain\s+english)\b/i.test(question);
  const label = shortLabel(item.label || "Selected criterion");
  const simpleIntro = kidMode
    ? `Think of **${label}** as a ${formatPoints(weight)}-sticker assignment. The response earned **${formatPoints(earned)} stickers out of ${formatPoints(weight)}** because it answered much of what the client wanted, but it did not show every proof item.`
    : `**${label}** earned **${formatPoints(earned)}/${formatPoints(weight)} pts** because the response covered about **${pct}%** of that rubric criterion.`;
  const validationNote = /sales\/uw|pending/i.test(`${item.status || ""} ${item.considered || ""}`)
    ? "\n\n**Important:** This row is a preliminary document-evidence score. Sales/UW should validate final financials, ratings, pricing assumptions, and exhibits before the client-facing number is treated as final."
    : "";

  return `**Why ${label} scored ${formatPoints(earned)}/${formatPoints(weight)}**

${simpleIntro}

**Math**
- Coverage used: **${pct}%**
- Formula: **${item.formula || `${pct}% x ${formatPoints(weight)} pts = ${formatPoints(earned)} pts`}**

**What counted in favor**
${(item.strengths || []).length ? item.strengths.slice(0, 4).map((entry) => `- ${tableCell(entry)}`).join("\n") : "- The response had some document evidence for this criterion."}

**What kept it from a full ${formatPoints(weight)}/${formatPoints(weight)}**
${(item.gaps || []).length ? item.gaps.slice(0, 6).map((entry) => `- ${tableCell(entry)}`).join("\n") : "- The response needs more complete, client-ready evidence for this criterion."}

**How to improve it**
${(item.actions || []).length ? item.actions.slice(0, 5).map((entry) => `- ${tableCell(entry)}`).join("\n") : "- Add the missing evidence and make the answer more direct, quantified, and client-specific."}${validationNote}

<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(data)} -->

${nextPrompts("Find critical gaps", "What follow-up questions can I ask?", "Score this proposal")}`;
}

async function answerCachedCriterionScoreWithModel({ messages = [], question = "", provider = "gpt", sessionId = "" }) {
  const cached = cachedCriterionScoreContext(messages, question);
  if (!cached || !INGESTION_API_URL) return null;
  const { data, item } = cached;
  const modelAnswer = await answerCustomScoringQuestion({
    question,
    scoringReview: {
      mode: "rubric-criterion-followup",
      instruction: "Answer the user's question using only selectedCriterion and scorecardSummary. Keep the math intact. Do not invent facts beyond the supplied strengths/gaps/actions.",
      selectedCriterion: item,
      scorecardSummary: {
        title: data.title,
        summary: data.summary,
        scoreLabel: data.scoreLabel,
        denominatorNote: data.denominatorNote,
        formulaNote: data.formulaNote,
      },
    },
    rawText: "",
    provider,
    sessionId,
    conversationHistory: compactConversationHistory(messages),
    contextSummary: "Grounded criterion-specific score explanation from the previously rendered scorecard deep-dive data.",
  });
  return `${modelAnswer.trim()}

<!-- scoring-deep-dive-data: ${scoringDeepDiveDataJsonString(data)} -->

${nextPrompts("Find critical gaps", "What follow-up questions can I ask?", "Score this proposal")}`;
}

function rubricScoreSummary(rubricResult = {}) {
  const criteria = Array.isArray(rubricResult.criteria) ? rubricResult.criteria : [];
  const scoreableCriteria = criteria.filter((c) => !c.financial && !c.postSubmission);
  const excludedCriteria = criteria.filter((c) => c.financial || c.postSubmission);
  const totalWeight = criteria.reduce((sum, c) => sum + (Number(c.weight) || 0), 0);
  const scoreableWeight = scoreableCriteria.reduce((sum, c) => sum + (Number(c.weight) || 0), 0);
  const excludedWeight = excludedCriteria.reduce((sum, c) => sum + (Number(c.weight) || 0), 0);
  const scoredPoints = scoreableCriteria.reduce((sum, c) => sum + (Number(c.weightedScore) || 0), 0);
  const scoreablePct = scoreableWeight > 0 ? clampScore((scoredPoints / scoreableWeight) * 100) : 0;
  return { criteria, scoreableCriteria, excludedCriteria, totalWeight, scoreableWeight, excludedWeight, scoredPoints, scoreablePct };
}

function formatExcludedCriteriaList(excludedCriteria = []) {
  return excludedCriteria
    .map((c) => `${shortLabel(c.label)} (${formatPoints(c.weight)} pts${c.financial ? ", Sales/UW" : c.postSubmission ? ", post-submission" : ""})`)
    .join("; ");
}

function formatScoreableDenominatorNote(summary) {
  if (!summary.excludedWeight) return "";
  const excludedList = formatExcludedCriteriaList(summary.excludedCriteria);
  return `\n**Why denominator is ${formatPoints(summary.scoreableWeight)}, not ${formatPoints(summary.totalWeight || 100)}**\n` +
    `${formatPoints(summary.excludedWeight)} rubric points are outside document scoring for this calculation and are excluded from this match calculation: ${excludedList}.`;
}

function scoreGrade(score) {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

function normalizeLlmDimensions(dimensions = [], fallbackDimensions = []) {
  if (!Array.isArray(dimensions) || !dimensions.length) return null;
  const usedIndexes = new Set();
  const normalized = [];

  for (const canonical of CANONICAL_SCORING_DIMENSIONS) {
    const directIndex = dimensions.findIndex((d, index) => {
      if (usedIndexes.has(index)) return false;
      const id = String(d?.id || "").toLowerCase();
      const label = String(d?.label || "").toLowerCase();
      return id === canonical.id || label === canonical.label.toLowerCase();
    });
    const fallback = fallbackDimensions.find((d) => d.id === canonical.id) || {};
    const source = directIndex >= 0 ? dimensions[directIndex] : null;
    if (directIndex >= 0) usedIndexes.add(directIndex);
    if (!source) return null;

    const internalScore = source.internalScore == null && source.weightedScore != null
      ? pctForWeightedScore(source.weightedScore, canonical.weight)
      : clampScore(source.internalScore, fallback.internalScore ?? 0);
    const weightedScore = Math.round((internalScore / 100) * canonical.weight);
    normalized.push({
      ...fallback,
      ...source,
      id: canonical.id,
      label: canonical.label,
      weight: canonical.weight,
      internalScore,
      weightedScore,
      gaps: Array.isArray(source.gaps) ? source.gaps.filter(Boolean) : fallback.gaps || [],
      evidence: Array.isArray(source.evidence) ? source.evidence : fallback.evidence || [],
    });
  }

  return normalized;
}

// ── Scorecard (main view) — Fit Analysis style ────────────────────────────────
function formatScorecard(review) {
  const matchPct = review.overall;
  const fitSummary = `Overall score: **${review.overall}/100**`;

  // Dimension rows
  const dimRows = (review.dimensions || []).map((d) => {
    const pct = pctForWeightedScore(d.weightedScore, d.weight);
    const icon = fitIcon(pct);
    const label = fitLabel(pct);
    const gapNote = d.gaps?.length ? shortEvidence(d.gaps.slice(0, 2).join("; ")) : "—";
    return `| ${icon} ${label} | ${tableCell(d.label)} | ${Number(d.weightedScore) || 0}/${d.weight} pts | ${dimensionBar(pct)} | ${tableCell(gapNote)} |`;
  });

  const dimTable = dimRows.length
    ? `| Status | Dimension | Score | Coverage | Top gaps |\n|---|---|---|---|---|\n${dimRows.join("\n")}`
    : "No dimensions scored.";

  const scoringMethodBadge = review.scoredBy === "llm"
    ? "🤖 *Dimensions scored by AI (LLM holistic analysis)*"
    : "📐 *Dimensions scored by rule-based engine (pattern matching)*";
  const extractionLabel = review.questionExtractionSource === "llm"
    ? "LLM-first"
    : review.questionExtractionSource === "parser-fallback"
      ? "LLM-first (parser fallback)"
      : "Parser-first";

  return `**RFP Response Scoring Agent**

**Match: ${matchPct}%**
${review.summary}

${fitSummary}

**Document context**
- Files: ${review.fileNames.join(", ")}
- Question extraction: ${extractionLabel}
- Sections / sheets: ${review.sectionNames?.length ? review.sectionNames.join(", ") : "Not detected"}
- Questions found: ${questionCountSummary(review)}
- Word count: ${review.wordCount} (${wordCountScoringNote(false)})

**Default Scoring Dimensions**
${scoringMethodBadge}
${dimTable}

${formatDefaultScoringDeepDive(review)}
${nextPrompts(...scoringContextPrompts(review))}`;
}

// ── Gaps detail view ──────────────────────────────────────────────────────────
function formatGaps(review) {
  const scoredItems = (review.itemScores || []).filter((s) => s.score !== null);
  const incompleteItems = scoredItems.filter((s) => s.score <= 2).sort((a, b) => a.score - b.score);
  const attentionItems = scoredItems.filter((s) => s.score === 3).sort((a, b) => a.score - b.score);
  const topGapItems = [...incompleteItems, ...attentionItems].slice(0, 10);
  const criterionGaps = buildDefaultCriterionGaps(review);
  const dataEmbed = `<!-- criterion-gaps-data: ${JSON.stringify(criterionGaps || [])} -->`;

  const renderQuestionGroup = (label, items, limit = 8) => {
    if (!items.length) return "";
    return `**${label} (${items.length})**\n${
      items.slice(0, limit).map((s) =>
        `- **Q${s.itemId}** (${tableCell(s.question.slice(0, 60))}): ${tableCell(s.rationale || "Needs stronger specificity and evidence.")}`
      ).join("\n")
    }\n\n`;
  };

  // Dimension-level gaps (when no per-item data)
  const dimGapSection = !scoredItems.length
    ? (review.allGaps || []).map((g) => {
        const icon = g.severity === "Critical" ? "❌" : g.severity === "High" ? "⚠️" : "🔵";
        return `${icon} **${g.criterion}** (${g.weight} pts, coverage ${g.score}%): ${g.gaps.length ? g.gaps.join("; ") : "Low overall coverage"}`;
      }).join("\n")
    : "";

  const readinessSection = review.readiness?.issues?.length
    ? `**⛔ Submission blockers**\n${review.readiness.issues.map((i) => `- **${i.severity}**: ${i.title}`).join("\n")}\n\n`
    : "";

  const vagueNote = (review.vagueCount || 0) >= 5
    ? `**⚠️ Vague language**: ${review.vagueCount} instances of non-committal phrasing (e.g., "as applicable", "TBD", "varies") — replace with specific commitments and data.\n\n`
    : "";

  const financialSection = review.financialFlags?.hasFinancialContent
    ? `📋 **Financial / Rating Section — Sales/UW Input Required**\n${review.financialFlags.detected.map((d) => `- ${d}`).join("\n")}${review.financialFlags.missingInfo?.length ? `\n\n⚠️ Missing information to flag:\n${review.financialFlags.missingInfo.map((m) => `- ${m}`).join("\n")}` : ""}\n*${review.financialFlags.note}*\n\n`
    : "";

  const gapsList = topGapItems.length
    ? `**Gaps:**\n\n${topGapItems.map((s) => `- **Q${s.itemId}** (${tableCell(s.question.slice(0, 60))}): ${tableCell(s.rationale || "Needs stronger specificity and evidence.")}`).join("\n")}\n\n`
    : "";

  const matchPct = review.overall;

  return `**Critical Gaps — Default Metrics**

Scoreable match **${review.overall}/100 (${review.grade})** using the CMAT default 5-dimension framework.

**Document context**
- Questions found: ${questionCountSummary(review)}
- Word count: ${review.wordCount}

${criterionGaps.length ? `${dataEmbed}
**📊 Gaps by metric**
${criterionGaps.length} default-metric areas need attention. Use the cards below to open the weak-question popup and review targeted suggestions.

` : ""}**Gap Analysis — ${review.fileNames.join(", ")}**

**Match: ${matchPct}%** | ⚠️ ${attentionItems.length} Questions need strengthening · ❌ ${incompleteItems.length} Questions incomplete · 📋 ${(review.itemScores || []).filter((s) => s.financial).length} Financial (Sales/UW)

${readinessSection}${gapsList}${renderQuestionGroup("❌ Incomplete questions (missing/vague response)", incompleteItems)}${renderQuestionGroup("⚠️ Questions needing attention (adequate but weak)", attentionItems)}${dimGapSection ? `**Dimension gaps**\n${dimGapSection}\n\n` : ""}${vagueNote}${financialSection}**Scoring framework** (default metrics)
- Completeness: 20 pts | Specificity: 20 pts | Relevance: 20 pts | Persuasiveness: 20 pts | Compliance: 20 pts
- Financial/rating sections are not scored — flagged for Sales/UW input
- Formula: dimension coverage % x 20-point weight = earned points (for example, 75% x 20 = 15/20)${nextPrompts(...scoringContextPrompts(review))}`;
}

// ── Questions requiring action (no per-question numeric scoring table) ─────────
function formatAttentionSummary(review) {
  if (!review.itemScores?.length) {
    return `**Questions Requiring Action — ${review.fileNames.join(", ")}**\n\nNo structured Q/A items detected. The file may be a free-form narrative rather than a questionnaire. Supported formats:\n- Numbered paragraphs: \`1. Question text\` then answer\n- Responsive export: \`Q1: Question\` / \`Response: Answer\`\n\nOverall score: **${review.overall}/100**${nextPrompts(...scoringContextPrompts(review))}`;
  }

  const scoredItems = review.itemScores.filter((s) => s.score !== null);
  const financialItems = review.itemScores.filter((s) => s.financial).length;
  const incomplete = scoredItems.filter((s) => s.score <= 2);
  const needsAttention = scoredItems.filter((s) => s.score === 3);

  const actionReason = (item) => {
    const question = String(item.questionFull || item.question || "");
    const rationale = String(item.rationale || "").toLowerCase();
    if (/network discount|discount/i.test(question)) return 'response should answer the requested discount/value metric directly instead of pivoting to a different value narrative';
    if (/out[-\s]?of[-\s]?network|penalt/i.test(question)) return "vague; does not directly address out-of-network penalties";
    if (/referral|preferred-provider/i.test(question)) return "partial answer; does not explain how preferred-provider referrals are encouraged or monitored";
    if (/three|3[-\s]?year|virginia|data/i.test(question)) return "needs Virginia-specific historical data or a clear inline summary rather than relying on attachments";
    if (/not applicable|fully insured/i.test(rationale)) return 'answered as "Not applicable" or scoped out; verify whether a short substantive explanation is still needed';
    if (/no specific data|brief|vague/i.test(rationale)) return "needs direct answer, quantified support, or client-specific evidence";
    return item.rationale || "needs stronger directness, specificity, and evidence";
  };

  const questionTopic = (item) => {
    const question = String(item.questionFull || item.question || "").replace(/\s+/g, " ").trim();
    if (/network discount|discount/i.test(question)) return "network discount %";
    if (/out[-\s]?of[-\s]?network|penalt/i.test(question)) return "out-of-network penalties";
    if (/referral|preferred-provider/i.test(question)) return "referral monitoring";
    if (/three|3[-\s]?year|virginia|data/i.test(question)) return "3-year Virginia data";
    if (/cost|fee|rate|pharmacy|rebate|pricing/i.test(question)) return "cost/pricing response";
    return tableCell(question.slice(0, 48));
  };

  const listQuestions = (items, fallback) => items.length
    ? items.slice(0, 10).map((s) => `- **Q${s.displayNumber || s.itemId}** (${questionTopic(s)}): ${tableCell(actionReason(s))}`).join("\n")
    : `- ${fallback}`;

  const fullyInsuredCostItems = review.itemScores.filter((s) =>
    s.financial && /not applicable|fully insured/i.test(`${s.questionFull || s.question || ""} ${s.rationale || ""}`)
  );
  const rawFullyInsuredDeferrals = (String(review.rawText || "").match(/not applicable.{0,80}fully insured|fully insured.{0,80}not applicable/gi) || []).length;
  const costScopeNote = fullyInsuredCostItems.length || rawFullyInsuredDeferrals >= 2
    ? `\n- **Multiple Section VI cost questions**: answered as *"Not applicable to this fully insured proposal"*; technically valid where applicable, but add a short explanation or exhibit reference so evaluators do not read it as skipped content.\n`
    : "";

  return `**Questions Requiring Action — ${review.fileNames.join(", ")}**

**${incomplete.length + needsAttention.length} action items surfaced** | ❌ Priority fixes: **${incomplete.length}** | ⚠️ Strengthen: **${needsAttention.length}** | 📋 Financial/Cost review: **${financialItems}**

**❌ Priority fixes**
${listQuestions(incomplete, "No incomplete questions detected.")}
${costScopeNote}

**⚠️ Strengthen these answers**
${listQuestions(needsAttention, "No medium-risk questions detected.")}

*This is an action list, not a word-count report; it focuses on directness, missing evidence, client-specificity, and deferrals.*${nextPrompts(...scoringContextPrompts(review))}`;
}

function formatLlmOffOptions(review) {
  return `**LLM custom scoring answers are currently off.**\n\nI can still run the Scoring Agent rules engine from the uploaded draft. Try:\n\n- **Score this proposal**\n- **Find critical gaps**\n- **Compare to winning patterns**\n\n**Available scoring data**\n- Files: ${review.fileNames.join(", ")}\n- Structured items: ${review.structuredItems}\n- Word count: ${review.wordCount}\n- Overall score: ${review.overall}/100 (${review.grade})\n\nTurn **LLM On** for custom questions like "explain what I should fix first" or "rewrite this section."`;
}

function formatLlmUnavailable(review, detail) {
  return `**LLM custom scoring answer is unavailable right now.**\n\n${detail}\n\n**Action needed**\n- Set \`VITE_INGESTION_API_URL\` in frontend env (example: \`http://127.0.0.1:8000/extract-profile\`)\n- Ensure parser backend is running and reachable\n\n${formatScorecard(review)}`;
}

function formatRubricChatUnavailable(review, detail) {
  const normalized = /failed to fetch/i.test(String(detail || ""))
    ? "Backend scoring service is unreachable from the frontend (network/CORS/backend process issue)."
    : detail;
  return `**LLM custom scoring answer is unavailable right now.**

${normalized}

I detected a client rubric, so I am **not** replacing the answer with the default 100-point scorecard. That would mix two scoring methods and can be misleading.

**Action needed**
- Ensure the parser/scoring backend is running and reachable.
- Ask **"Score this proposal"** again to regenerate the client-rubric scorecard.
- Or reply **"use default metrics"** if you intentionally want the default CMAT scorecard instead.

**Current rubric context**
- Response: ${review?.fileNames?.join(", ") || "uploaded file"}
- Rubric: ${review?.rubricFileName || "uploaded rubric"}`;
}

function formatRubricUnavailable(review, detail) {
  const normalized = /failed to fetch/i.test(String(detail || ""))
    ? "Backend scoring service is unreachable from the frontend (network/CORS/backend process issue)."
    : detail;
  return `**Rubric file could not be scored reliably.**

${normalized}

I did **not** convert this to a default 100-point score because a client rubric was uploaded and that would be misleading.

**Action needed**
- Ensure the parser/scoring backend is running and reachable.
- Ask **"Score this proposal"** again.
- Or reply **"use default metrics"** to intentionally score with the default CMAT dimensions.`;
}

function formatRubricBackendRequired(review) {
  return `**Rubric scoring needs the backend LLM service.**

I detected a client scoring rubric, but rubric scoring requires the parser/scoring backend. I did **not** silently score this as if the rubric was used.

**Action needed**
- Start/configure the backend with \`VITE_INGESTION_API_URL\`, then ask "Score this proposal" again.
- Or reply **"use default metrics"** to score only against CMAT default metrics for now.

**Current files**
- Response: ${review.fileNames?.length ? review.fileNames.join(", ") : "Not detected"}
- Rubric: ${review.rubricFileName || "uploaded rubric"}${nextPrompts("Use default metrics", "Score this proposal", "Find critical gaps")}`;
}

function formatRubricOnlyUpload(review) {
  return `**Response draft missing**

I detected a scoring rubric, but I do not see a KP response draft to score against it.

Please upload the completed draft proposal, questionnaire response, or Responsive export alongside the rubric, then ask "Score this proposal."${nextPrompts("Score this proposal", "Use default metrics")}`;
}

function prependRubricFallbackNotice(body, detail) {
  if (!detail) return body;
  const normalized = /failed to fetch/i.test(String(detail || ""))
    ? "Backend scoring service is unreachable from the frontend (network/CORS/backend process issue)."
    : detail;
  return `**Rubric file could not be scored reliably.**\n\n${normalized}\n\nI used the default scoring metrics instead for this run.\n\n${body}`;
}

function looksLikeRubricFileName(name = "") {
  const normalized = String(name || "").replace(/[_-]+/g, " ");
  return /\b(rubric|scoring\s*(?:rubric|criteria|sheet|matrix|guide)|evaluation\s*(?:criteria|sheet|matrix)|criteria\s*weight|weights?)\b/i.test(normalized);
}

function shouldSurfaceBackendParseFailure(err, filePassword = "") {
  const detail = String(err?.message || err || "").toLowerCase();
  if (filePassword) return true;
  return /(password_required|password_invalid|password\s+required|invalid\s+password|password\s+protected)/i.test(detail);
}

// ── File parsing ──────────────────────────────────────────────────────────────
async function buildScoringBundle(files, llmEnabled, filePassword = "") {
  const local = await parseUploadedFiles(files);
  local.files = files;
  const backendOnlySpreadsheet = await hasBackendOnlySpreadsheet(files);
  const allSpreadsheetUploads = files.length > 0 && files.every((file) => SPREADSHEET_EXTENSIONS.has(extensionFromName(file?.name || "")));

  // Detect rubric by parsed content first, then fall back to filename. Keep the
  // parsed-file index so backend re-parsing never mixes rubric text into response text.
  const rubricIndexFromText = local.parsedFiles.findIndex((f) => detectRubricDocument(f.text || ""));
  const rubricIndexFromName = files.findIndex((f) => looksLikeRubricFileName(f.name || ""));
  const rubricIndex = rubricIndexFromText >= 0 ? rubricIndexFromText : rubricIndexFromName;
  const rubricEntry = rubricIndex >= 0 ? local.parsedFiles[rubricIndex] : null;
  const rubricUpload = rubricIndex >= 0 ? files[rubricIndex] : null;

  if (rubricEntry) {
    const responseFiles = local.parsedFiles.filter((_, index) => index !== rubricIndex);
    local.rubricText = rubricEntry.text || "";
    local.rubricFileName = rubricEntry.name || rubricUpload?.name || "";
    local.rawText = responseFiles.map((f) => `${f.name}\n${f.text || ""}`).join("\n\n");
    local.fileNames = responseFiles.map((f) => f.name).filter(Boolean);
    local.rubricOnly = responseFiles.length === 0;

    // Always backend-parse the rubric file so Python's table/OCR extraction is used,
    // not the JS local parse which may produce different text that fails criteria detection.
    if (llmEnabled && INGESTION_API_URL && rubricUpload) {
      try {
        const rubricBackend = await parseFilesWithBackendCached({ files: [rubricUpload], cacheScope: "rubric", filePassword });
        if (rubricBackend.rawText) local.rubricText = rubricBackend.rawText;
      } catch (err) {
        if (shouldSurfaceBackendParseFailure(err, filePassword)) throw err;
        console.warn("Backend rubric parsing failed; using local parse result", err);
      }
    }
    // Parse only response-side unsupported files with backend (keeps rubric out of response text).
    const responseUploads = files.filter((_, index) => index !== rubricIndex);
    const allResponseUploadsAreSpreadsheets = responseUploads.length > 0 && responseUploads.every((file) => SPREADSHEET_EXTENSIONS.has(extensionFromName(file?.name || "")));
    const hasUnsupportedResponse = backendOnlySpreadsheet || responseFiles.some((f) => f.unsupported) || allResponseUploadsAreSpreadsheets;
    if (llmEnabled && INGESTION_API_URL && hasUnsupportedResponse && responseUploads.length) {
      try {
        const backend = await parseFilesWithBackendCached({ files: responseUploads, cacheScope: "response", filePassword });
        local.rawText = backend.rawText || local.rawText;
        local.fileNames = backend.fileNames || local.fileNames;
        local.parserErrors = backend.errors || [];
      } catch (err) {
        if (allResponseUploadsAreSpreadsheets) throw err;
        if (shouldSurfaceBackendParseFailure(err, filePassword)) throw err;
        console.warn("Backend response parsing failed; using local parse result", err);
      }
    }
    return local;
  }

  const hasUnsupported = backendOnlySpreadsheet || local.parsedFiles.some((f) => f.unsupported) || allSpreadsheetUploads;
  if (!llmEnabled || !hasUnsupported) return local;
  try {
    const backend = await parseFilesWithBackendCached({ files, cacheScope: "all", filePassword });
    return {
      ...local,
      rawText: backend.rawText || local.rawText,
      fileNames: backend.fileNames || local.fileNames,
      parserErrors: backend.errors || [],
      parsedFiles: local.parsedFiles.map((f) => ({ ...f, unsupported: false })),
    };
  } catch (err) {
    if (allSpreadsheetUploads) throw err;
    if (shouldSurfaceBackendParseFailure(err, filePassword)) throw err;
    console.warn("Backend scoring parsing failed; using local parse result", err);
    return local;
  }
}

function normalizeRubricResult(rubricResult = {}, review = {}, responseText = "") {
  const normalized = safeJsonClone(rubricResult) || {};
  const criteria = Array.isArray(normalized.criteria) ? normalized.criteria : [];
  criteria.forEach((c) => {
    if (!c || c.postSubmission) return;
    const hasModelScore = c.score != null || c.weightedScore != null;
    if (c.financial && hasModelScore) {
      c.financial = false;
      c.salesUwValidation = true;
      c.validationNote = c.validationNote || "LLM document-evidence score; Sales/UW should validate dollar amounts, assumptions, ratings, and final guarantees.";
    }
    if (c.weightedScore == null && c.score != null && c.weight) {
      c.weightedScore = Math.round((clampScore(c.score) / 100) * (Number(c.weight) || 0));
    }
    if (c.score == null && c.weightedScore != null && c.weight) {
      c.score = pctForWeightedScore(c.weightedScore, c.weight);
    }
  });

  if (!Array.isArray(normalized.criterionGaps) || normalized.criterionGaps.length === 0) {
    normalized.criterionGaps = criteria
      .filter((c) => !c.postSubmission && Number(c.score ?? pctForWeightedScore(c.weightedScore, c.weight)) < 85)
      .map((c) => ({
        criterionId: c.id || "",
        criterionLabel: c.label || "",
        currentScore: Number((c.score ?? pctForWeightedScore(c.weightedScore, c.weight)) || 0),
        weight: Number(c.weight || 0),
        summary: c.topGap || c.rationale || `Gaps in ${c.label}: ${(c.gaps || c.weaknesses || []).join("; ")}`,
        topActions: [],
        weakQuestions: [],
      }));
  }

  normalized.criterionGaps = normalized.criterionGaps.map((gap) => {
    const criterion = criteria.find((c) =>
      String(gap.criterionLabel || "").toLowerCase().includes(String(c.label || "").toLowerCase().slice(0, 20)) ||
      String(c.label || "").toLowerCase().includes(String(gap.criterionLabel || "").toLowerCase().slice(0, 20))
    ) || {};
    return {
      ...gap,
      currentScore: Number(gap.currentScore ?? criterion.score ?? 0),
      weight: Number(gap.weight || criterion.weight || 0),
      summary: String(gap.summary || criterion.topGap || criterion.rationale || "").trim(),
      topActions: Array.isArray(gap.topActions) ? gap.topActions.filter(Boolean) : [],
      weakQuestions: Array.isArray(gap.weakQuestions) ? gap.weakQuestions : [],
    };
  });

  return normalized;
}

async function scoreWithRubricCached({ responseText, rubricText, fileNames, rubricFileName, provider, sessionId }) {
  const key = [
    normalizedProviderKey(provider),
    sessionId || "global",
    rubricFileName || "",
    stableHash(responseText),
    stableHash(rubricText),
  ].join(":");
  if (RUBRIC_SCORE_CACHE.has(key)) return safeJsonClone(RUBRIC_SCORE_CACHE.get(key));
  const persistentKey = persistentRubricCacheKey({ responseText, rubricText, rubricFileName, provider, sessionId });
  const persisted = readPersistentRubricCache(persistentKey);
  if (persisted) {
    RUBRIC_SCORE_CACHE.set(key, safeJsonClone(persisted));
    return safeJsonClone(persisted);
  }
  const result = await scoreWithRubricLLM({ responseText, rubricText, fileNames, rubricFileName, provider, sessionId });
  RUBRIC_SCORE_CACHE.set(key, safeJsonClone(result));
  writePersistentRubricCache(persistentKey, safeJsonClone(result));
  return result;
}

// ── Rubric scorecard (client-provided evaluation criteria) ────────────────────
function formatRubricScorecard(rubricResult, review) {
  const summary = rubricScoreSummary(rubricResult);
  const criteria = summary.criteria;
  const issues = rubricResult.documentIssues || {};

  // Main scoring table
  const rows = criteria.map((c) => {
    if (c.financial) {
      return `| 📋 Sales/UW | ${tableCell(shortLabel(c.label))} | Excluded (${formatPoints(c.weight)} pts) | Not scored | ${tableCell(shortEvidence(topStrengthForCriterion(c)))} | ${tableCell(shortEvidence(topGapForCriterion(c) || "—"))} |`;
    }
    if (c.postSubmission) {
      return `| 🗓️ Post-sub | ${tableCell(shortLabel(c.label))} | Excluded (${formatPoints(c.weight)} pts) | Not scored | — | Cannot score from document |`;
    }
    const pct = pctForWeightedScore(c.weightedScore, c.weight);
    const icon = fitIcon(pct);
    const status = c.salesUwValidation ? `${fitLabel(pct)} · Sales/UW validation` : fitLabel(pct);
    return `| ${icon} ${status} | ${tableCell(shortLabel(c.label))} | **${formatPoints(c.weightedScore)}/${formatPoints(c.weight)} pts** | ${dimensionBar(pct)} | ${tableCell(shortEvidence(topStrengthForCriterion(c)))} | ${tableCell(shortEvidence(topGapForCriterion(c) || "—"))} |`;
  });

  const mainTable = `| Status | Criterion | Score | Coverage | Top strength | Top gap |\n|---|---|---|---|---|---|\n${rows.join("\n")}`;
  const denominatorNote = formatScoreableDenominatorNote(summary);

  // Document-level issues — the headline analysis
  const issueSections = [];
  if (issues.wrongClientMentions?.length) {
    issueSections.push(`🚨 **Potential non-client/template references (${issues.wrongClientMentions.length})** — review for client fit; penalties apply only when tied to a scored criterion\n${
      issues.wrongClientMentions.map((m) => `▸*"${tableCell(m.quote)}"* — wrongly references **${m.wrongClient}**${m.criterion ? ` (affects: ${shortCriterionId(m.criterion)})` : ""}`).join("\n")
    }`);
  }
  if (issues.refusedGuarantees?.length) {
    issueSections.push(`❌ **Refused guarantees (${issues.refusedGuarantees.length})** — competitors may offer these\n${
      issues.refusedGuarantees.map((g) => `▸*"${tableCell(g.quote)}"*${g.criterion ? ` — affects ${shortCriterionId(g.criterion)}` : ""}`).join("\n")
    }`);
  }
  if (issues.deferralsToAttachments?.length) {
    issueSections.push(`📎 **Defers to attachments without inline detail (${issues.deferralsToAttachments.length})**\n${
      issues.deferralsToAttachments.slice(0, 5).map((d) => `▸*"${tableCell(d.quote)}"*${d.criterion ? ` — ${shortCriterionId(d.criterion)}` : ""}`).join("\n")
    }`);
  }
  if (issues.genericLanguage?.length) {
    issueSections.push(`💬 **Generic / not tailored to client (${issues.genericLanguage.length})**\n${
      issues.genericLanguage.slice(0, 5).map((g) => `▸${g.description}${g.criterion ? ` — ${shortCriterionId(g.criterion)}` : ""}`).join("\n")
    }`);
  }

  const issuesBlock = issueSections.length
    ? `\n**📍 Document-level issues** *(LLM scan of full response)*\n\n${issueSections.join("\n\n")}\n`
    : "\n**📍 Document-level issues** *(LLM scan of full response)*\n\n✅ No major cross-document issues were returned by the scan after cleanup.\n";

  return `**RFP Response Scoring Agent** *(Client Rubric Mode)*

**Scoreable match: ${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)} (${summary.scoreablePct}%)**
🎯 *Scored against client rubric: **${rubricResult.rubricName || "uploaded rubric"}***
${denominatorNote}

**Document context**
- Response: ${review?.fileNames?.join(", ") || "uploaded file"}
- Rubric: ${review?.rubricFileName || "uploaded rubric"}
- Question extraction: ${review?.questionExtractionSource === "llm" ? "LLM-first" : review?.questionExtractionSource === "parser-fallback" ? "LLM-first (parser fallback)" : "Parser-first"}
- Questions found: ${questionCountSummary(review, rubricResult)}
- Word count: ${review?.wordCount ?? "—"} (${wordCountScoringNote(true)})
- Scoring basis: client rubric weights and response evidence. Word count helps with diagnostics only; it is not a client scoring factor.

**Scoring by Criterion**
${mainTable}

${formatRubricScoringDeepDive(rubricResult, review)}

*Legend:* coverage bars use a smooth red-to-yellow-to-green gradient · 🟩 ≥85% strong · 🟢 80–84% mostly met · 🟨 65–79% partially met · 🟧 50–64% at risk · 🟥 <50% not met · Sales/UW validation = preliminary document score · 🗓️ post-submission excluded
${issuesBlock}
${nextPrompts("Find critical gaps", "Score this proposal", "Summarize the content")}`;
}

// ── Rubric-mode critical gaps view ────────────────────────────────────────────
function formatRubricGaps(rubricResult, review) {
  const summary = rubricScoreSummary(rubricResult);
  const criteria = summary.criteria;
  const issues = rubricResult.documentIssues || {};
  const scoredItems = (review.itemScores || []).filter((s) => s.score !== null);
  const topQuestionGaps = scoredItems
    .filter((s) => s.score <= 3)
    .sort((a, b) => a.score - b.score)
    .slice(0, 10);

  // Per-criterion gap detail
  const criterionDetails = criteria
    .filter((c) => !c.financial && !c.postSubmission && (c.score || 0) < 80)
    .sort((a, b) => (a.score || 0) - (b.score || 0))
    .map((c) => {
      const parts = [];
      parts.push(`### ${fitIcon(c.score)} ${shortLabel(c.label)} — ${c.weightedScore}/${c.weight} pts`);
      if (c.weaknesses?.length) parts.push(`**Weaknesses:**\n${c.weaknesses.map((w) => `- ${w}`).join("\n")}`);
      if (c.missingData?.length) parts.push(`**Missing data:**\n${c.missingData.map((m) => `- ${m}`).join("\n")}`);
      if (c.evidenceQuotes?.length) parts.push(`**Evidence:** ${c.evidenceQuotes.map((q) => `*"${q}"*`).join(" · ")}`);
      if (c.gaps?.length) parts.push(`**Action items:**\n${c.gaps.map((g) => `- ${g}`).join("\n")}`);
      return parts.join("\n");
    });

  const financialGaps = criteria
    .filter((c) => c.financial && c.missingData?.length)
    .map((c) => `▸**${shortLabel(c.label)}** (Sales/UW): ${c.missingData.join("; ")}`);

  const questionGapBlock = topQuestionGaps.length
    ? `**Gaps:**\n\n${topQuestionGaps.map((s) => `- **Q${s.itemId}** (${tableCell(s.question.slice(0, 60))}): ${tableCell(s.rationale || "Needs stronger specificity and direct response.")}`).join("\n")}\n`
    : "";

  // Document-level cross-cutting issues
  const docIssues = [];
  if (issues.wrongClientMentions?.length) {
    docIssues.push(`🚨 **Wrong-client mentions** *(critical — scoring penalties applied)*\n${issues.wrongClientMentions.map((m) => `- *"${m.quote}"* — wrongly references **${m.wrongClient}**`).join("\n")}`);
  }
  if (issues.refusedGuarantees?.length) {
    docIssues.push(`❌ **Refused guarantees** *(competitors may offer these)*\n${issues.refusedGuarantees.map((g) => `▸*"${g.quote}"*${g.criterion ? ` — affects ${shortCriterionId(g.criterion)}` : ""}`).join("\n")}`);
  }
  if (issues.deferralsToAttachments?.length) {
    docIssues.push(`📎 **Deferrals without inline summary** *(evaluator can't easily compare)*\n${issues.deferralsToAttachments.map((d) => `▸*"${d.quote}"*${d.criterion ? ` — ${shortCriterionId(d.criterion)}` : ""}`).join("\n")}`);
  }
  if (issues.genericLanguage?.length) {
    docIssues.push(`💬 **Generic / boilerplate language**\n${issues.genericLanguage.map((g) => `▸${g.description}${g.criterion ? ` — ${shortCriterionId(g.criterion)}` : ""}`).join("\n")}`);
  }

  return `**Critical Gaps — Rubric Analysis**
🎯 *${rubricResult.rubricName || "Client"} rubric* · Scoreable match **${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)} (${summary.scoreablePct}%)**
${formatScoreableDenominatorNote(summary)}

${docIssues.length ? `**📍 Document-level issues**\n\n${docIssues.join("\n\n")}\n\n---\n` : ""}
${questionGapBlock ? `${questionGapBlock}\n` : ""}
**📊 Gaps by criterion** *(weakest first)*

${criterionDetails.join("\n\n") || "All scored criteria are above 80%."}

${financialGaps.length ? `\n**📋 Financial information missing (Sales/UW)**\n${financialGaps.join("\n")}` : ""}

${nextPrompts("Score this proposal", "Summarize the content", "What should I fix first?")}`;
}

// ── Rubric-mode critical gaps view (criterion-centric with interactive modals) ─────
function formatRubricGapsWithCriterion(rubricResult, review) {
  const summary = rubricScoreSummary(rubricResult);
  const issues = rubricResult.documentIssues || {};
  const criterionGaps = rubricResult.criterionGaps || [];

  // Build quality warnings section
  const qualityWarnings = [];
  if (issues.wrongClientMentions?.length) {
    qualityWarnings.push({
      type: 'wrong-client',
      icon: '🚨',
      title: 'Wrong-client mentions',
      subtitle: 'Critical — scoring penalties applied',
      items: issues.wrongClientMentions.map((m) => `*"${m.quote}"* — references **${m.wrongClient}**`),
    });
  }
  if (issues.refusedGuarantees?.length) {
    qualityWarnings.push({
      type: 'refused',
      icon: '❌',
      title: 'Refused guarantees',
      subtitle: 'Competitors may offer these',
      items: issues.refusedGuarantees.map((g) => `*"${g.quote}"*${g.criterion ? ` — affects ${shortCriterionId(g.criterion)}` : ''}`),
    });
  }
  if (issues.deferralsToAttachments?.length) {
    qualityWarnings.push({
      type: 'deferrals',
      icon: '📎',
      title: 'Deferrals without inline summary',
      subtitle: 'Evaluator can\'t easily compare',
      items: issues.deferralsToAttachments.map((d) => `*"${d.quote}"*${d.criterion ? ` — ${shortCriterionId(d.criterion)}` : ''}`),
    });
  }
  if (issues.genericLanguage?.length) {
    qualityWarnings.push({
      type: 'generic',
      icon: '💬',
      title: 'Generic / boilerplate language',
      subtitle: '',
      items: issues.genericLanguage.map((g) => `${g.description}${g.criterion ? ` — ${shortCriterionId(g.criterion)}` : ''}`),
    });
  }

  // Format quality warnings block
  const warningsBlock = qualityWarnings.length
    ? `**⚠️ Quality warnings**\n\n${qualityWarnings
        .map((w) => `${w.icon} **${w.title}**${w.subtitle ? ` *(${w.subtitle})*` : ''}\n${w.items.map((i) => `▸ ${i}`).join('\n')}`)
        .join('\n\n')}\n`
    : '**⚠️ Quality warnings**\nNo major document-level quality warnings were returned by the rubric scan after cleanup.\n';

  const sortedCriterionGaps = [...criterionGaps].sort((a, b) => (a.currentScore || 0) - (b.currentScore || 0));

  // Embed criterionGaps as JSON data for frontend consumption (allows interactive modal rendering)
  const dataJson = JSON.stringify(sortedCriterionGaps || []);
  const dataEmbed = `<!-- criterion-gaps-data: ${dataJson} -->`;
  const gapCount = sortedCriterionGaps.length;

  return `**Critical Gaps — Rubric Analysis**
🎯 *${rubricResult.rubricName || 'Client'} rubric* · Scoreable match **${formatPoints(summary.scoredPoints)}/${formatPoints(summary.scoreableWeight)} (${summary.scoreablePct}%)**
${formatScoreableDenominatorNote(summary)}

**Document context**
- Questions found: ${questionCountSummary(review)}
- Word count: ${review?.wordCount ?? "—"} (${wordCountScoringNote(true)})

${warningsBlock}
**📊 Gaps by criterion**
${gapCount ? `${gapCount} scored criteria need attention. Use the cards below to open the weak-question popup and review targeted suggestions.` : 'All scored criteria are above 80%.'}

${dataEmbed}

${nextPrompts("Score this proposal", "Summarize the content", "What should I fix first?")}`;
}

// ── Solicitation warning ──────────────────────────────────────────────────────
function formatSolicitationWarning(review) {
  return `**⚠️ Wrong file type detected — this looks like a client RFP solicitation, not a KP response**

The file **${review.fileNames.join(", ")}** appears to be the **client's Request for Proposal** (instructions to bidders, evaluation criteria, legal terms), not Kaiser Permanente's drafted response to an RFP.

**The Scoring Agent scores KP's response drafts**, not the RFP itself.

**What to upload instead:**
- ✅ **KP's completed questionnaire** (e.g., \`KPMAS_RFP_FINAL.docx\`, \`KPIC_RFP_FINAL.docx\`)
- ✅ **A Responsive export** of KP's answers (Q1:/Response: format)
- ✅ **Any Word/Excel file containing KP's actual written responses**

**What this file contains:**
- Submission instructions and logistics
- Evaluation criteria and scoring weights
- Legal terms, contract boilerplate, BAA
- Requirements the client expects bidders to address

**If you want to review the RFP's evaluation criteria**, try:
- "What criteria does this RFP use to score proposals?" (requires LLM backend)

${nextPrompts("What criteria does this RFP use to score proposals?", "Summarize RFP requirements", "What should KP address in this RFP?")}`;
}

// ── Rubric prompt (when no rubric uploaded and user hasn't opted to skip) ────
function formatRubricPrompt(review) {
  return `**📋 Do you have the client's scoring rubric?**

Uploading the client's official evaluation rubric (the criteria + weights they'll use to score bidders) gives you a much sharper analysis — the agent will score against **their** criteria, flag wrong-client mentions, refused guarantees, and deferrals per criterion.

**Currently uploaded:**
- Response document: ${review.fileNames.join(", ")}
- Rubric: *(none detected)*

---

**Choose how to proceed:**

🎯 **Option 1 — Upload the rubric** *(recommended)*
- Drop the client's scoring rubric file (PPTX, DOCX, PDF) into the chat alongside the response
- Then ask "Score this proposal"
- Best for: Spotsylvania-style RFPs where the client publishes a scoring sheet

📐 **Option 2 — Use default metrics**
- 5-dimension framework: Completeness (20), Specificity (20), Relevance (20), Persuasiveness (20), Compliance (20)
- Source: CMAT default scoring metrics
- Best for: when no client rubric is provided
- Reply with **"use default metrics"** to proceed

${nextPrompts("Use default metrics", "Score this proposal", "Find critical gaps")}`;
}

// Returns true if the user has indicated they want to proceed without a rubric.
function userOptedToSkipRubric(messages = []) {
  return messages.some((m) => {
    if (m.role !== "user") return false;
    return /\b(use\s+default(?:\s+metrics)?|skip\s+rubric|no\s+rubric|proceed\s+without|use\s+(?:the\s+)?qa\s+job\s+aid|default\s+scoring|without\s+rubric)\b/i.test(m.content || "");
  });
}

function buildCompactScoringContext(review = {}, question = "") {
  const dimensions = (review.dimensions || []).map((d) => ({
    id: d.id,
    label: d.label,
    score: d.weightedScore,
    weight: d.weight,
    calculation: d.calculation,
    factorsConsidered: formatFactorBreakdown(d),
    topGaps: (d.gaps || []).slice(0, 2),
  }));
  const topIssues = (review.allGaps || [])
    .slice(0, 8)
    .map((g) => {
      const label = g.title || g.dimension || g.criterion || "Issue";
      const detail = Array.isArray(g.gaps) ? g.gaps.join("; ") : g.detail || g.evidence || "";
      return `${label}: ${shortEvidence(detail)}`;
    });
  const relevantText = String(review.rawText || "");
  const compactText = relevantText.length > 12000 ? `${relevantText.slice(0, 7000)}\n...\n${relevantText.slice(-5000)}` : relevantText;
  return JSON.stringify(
    {
      question,
      overall: review.overall,
      fileNames: review.fileNames || [],
      dimensions,
      scoringGuide: review.scoringGuide || [],
      assumptions: review.assumptions || [],
      topIssues,
      compactDocumentExcerpt: compactText,
    },
    null,
    2
  );
}

function compactConversationHistory(messages = []) {
  return messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-6)
    .map((m) => ({ role: m.role, content: String(m.content || "").slice(0, 1500) }));
}

// ── Main export ───────────────────────────────────────────────────────────────
export async function runScoringTask({
  messages,
  files,
  llmEnabled = true,
  modelProvider = "gpt",
  sessionId = "",
  questionExtractionMode = "llm",
  filePassword = "",
  onToken = null,
  onProgress = null,
}) {
  if (!files?.length) return "**No draft uploaded**\n\nPlease upload a draft proposal, RFP response, or Responsive export first.";

  emitProgress(onProgress, "Inspecting uploaded files and workbook structure");

  const userText = latestUserText(messages);
  const wantsCriterionScoreExplanation = isCriterionScoreExplanationRequest(userText);
  if (wantsCriterionScoreExplanation) {
    const cachedExplanation = formatCachedCriterionScoreExplanation(messages, userText);
    if (cachedExplanation) {
      if (llmEnabled && INGESTION_API_URL) {
        try {
          const modelAnswer = await answerCachedCriterionScoreWithModel({
            messages,
            question: latestUserContent(messages),
            provider: modelProvider,
            sessionId,
          });
          if (modelAnswer) return modelAnswer;
        } catch (err) {
          console.warn("Model criterion follow-up failed; using cached deterministic explanation", err);
        }
      }
      return cachedExplanation;
    }
  }

  emitProgress(onProgress, "Parsing response content and detecting rubric context");
  const bundle = await buildScoringBundle(files, llmEnabled, filePassword);
  emitProgress(onProgress, bundle.rubricText ? "Rubric detected; preparing rubric-aligned evaluation" : "No rubric detected; preparing default scoring dimensions");
  const resolvedQuestionExtractionMode =
    String(questionExtractionMode || "llm").toLowerCase() === "llm" &&
    shouldPreferParserQuestionExtraction(files, bundle.rawText)
      ? "parser"
      : questionExtractionMode;
  emitProgress(onProgress, resolvedQuestionExtractionMode === "llm" ? "Extracting Q/A pairs with LLM-first extraction" : "Extracting Q/A pairs with parser-first extraction");
  const extractedQuestionItems = await extractQuestionItemsForScoring({
    rawText: bundle.rawText,
    mode: resolvedQuestionExtractionMode,
    provider: modelProvider,
  });
  emitProgress(onProgress, `Found ${Array.isArray(extractedQuestionItems.items) ? extractedQuestionItems.items.length : 0} question-response items`);
  let review = runScoringReview({
    ...bundle,
    questionItems: extractedQuestionItems.items,
    questionExtractionSource: extractedQuestionItems.source,
  });
  if (bundle.rubricFileName) review = { ...review, rubricFileName: bundle.rubricFileName };
  let rubricModeError = "";
  const wantsMethodology = isScoringMethodologyRequest(userText);
  const wantsStructuredAction =
    isDirectScoreRequest(userText) ||
    isDirectGapsRequest(userText) ||
    isFollowUpQuestionsRequest(userText) ||
    isDirectAttentionSummaryRequest(userText) ||
    isDirectWinPatternsRequest(userText) ||
    wantsMethodology ||
    wantsCriterionScoreExplanation;

  // Intercept solicitation documents for scoring actions, but still allow custom
  // questions such as "what criteria does this RFP use?" to use grounded chat.
  if (review.docType === "solicitation" && wantsStructuredAction) return formatSolicitationWarning(review);

  // ── No rubric uploaded? Ask once before falling back to default metrics ──
  if (wantsStructuredAction && !wantsMethodology && !bundle.rubricText && !userOptedToSkipRubric(messages)) {
    return formatRubricPrompt(review);
  }

  if (
    wantsStructuredAction &&
    bundle.rubricText &&
    !userOptedToSkipRubric(messages) &&
    (!llmEnabled || !INGESTION_API_URL)
  ) {
    return formatRubricBackendRequired(review);
  }

  // ── Rubric mode: client's scoring sheet uploaded alongside the response ──
  if (wantsStructuredAction && bundle.rubricText && llmEnabled && INGESTION_API_URL) {
    try {
      emitProgress(onProgress, "Scoring rubric dimensions against response evidence");
      const rawRubricResult = await scoreWithRubricCached({
        responseText: bundle.rawText,
        rubricText: bundle.rubricText,
        fileNames: bundle.fileNames,
        rubricFileName: bundle.rubricFileName,
        provider: modelProvider,
        sessionId,
      });
      const rubricResult = normalizeRubricResult(rawRubricResult, review, bundle.rawText);
      if (rubricResult?.criteria?.length) {
        emitProgress(onProgress, "Compiling rubric scorecard and top gaps summary");
        const rubricReview = { ...review, rubricFileName: bundle.rubricFileName };
        if (wantsMethodology || wantsCriterionScoreExplanation) {
          const criterionExplanation = formatRubricCriterionScoreExplanation(rubricResult, rubricReview, userText);
          if (criterionExplanation) return criterionExplanation;
          return formatRubricScoreExplanation(rubricResult, rubricReview);
        }
        if (isDirectGapsRequest(userText)) {
          return formatRubricGapsWithCriterion(rubricResult, rubricReview);
        }
        if (isFollowUpQuestionsRequest(userText)) return formatFollowUpQuestions(rubricReview, "rubric");
        if (isDirectAttentionSummaryRequest(userText)) return formatAttentionSummary(rubricReview);
        return formatRubricScorecard(rubricResult, rubricReview);
      }
    } catch (err) {
      rubricModeError = err instanceof Error ? err.message : String(err);
      console.warn("Rubric scoring failed; not falling back to default scoring metrics unless explicitly requested", err);
    }
  }

  if (wantsStructuredAction && rubricModeError && bundle.rubricText && !userOptedToSkipRubric(messages)) {
    return formatRubricUnavailable(review, rubricModeError);
  }

  // ── Default metrics mode (no rubric, or user explicitly opted into defaults) ──

  // LLM holistic dimension scoring (1 call) — overlays rule-based dimension scores when backend available
  if (wantsStructuredAction && llmEnabled && INGESTION_API_URL) {
    try {
      emitProgress(onProgress, "Calculating default dimension coverage and weighted scores");
      const llmResult = await scoreDimensionsWithLLM({
        rawText: bundle.rawText,
        fileNames: bundle.fileNames,
        provider: modelProvider,
        sessionId,
      });
      const llmDims = normalizeLlmDimensions(llmResult?.dimensions, review.dimensions || []);
      if (llmDims) {
        const llmOverall = Math.max(0, Math.min(100, llmDims.reduce((sum, d) => sum + (d.weightedScore || 0), 0)));
        review = { ...review, dimensions: llmDims, criteria: llmDims, overall: llmOverall, grade: scoreGrade(llmOverall), scoredBy: "llm" };
      }
    } catch (err) {
      console.warn("LLM dimension scoring failed; using rule-based scores", err);
    }
  }

  if (isDirectScoreRequest(userText)) {
    if (rubricModeError) return formatRubricUnavailable(review, rubricModeError);
    return formatScorecard(review);
  }
  if (wantsMethodology) return prependRubricFallbackNotice(formatDefaultScoringDeepDive(review), rubricModeError);
  if (isFollowUpQuestionsRequest(userText)) return prependRubricFallbackNotice(formatFollowUpQuestions(review), rubricModeError);
  if (isDirectGapsRequest(userText)) return prependRubricFallbackNotice(formatGaps(review), rubricModeError);
  if (isDirectAttentionSummaryRequest(userText)) return prependRubricFallbackNotice(formatAttentionSummary(review), rubricModeError);
  if (isDirectWinPatternsRequest(userText)) return prependRubricFallbackNotice(formatGaps(review), rubricModeError);

  if (!llmEnabled) {
    if (bundle.rubricText && !userOptedToSkipRubric(messages)) return formatRubricChatUnavailable(review, "LLM is off, so rubric follow-up questions cannot be answered from the backend right now.");
    return formatLlmOffOptions(review);
  }
  if (!INGESTION_API_URL) {
    const detail = "Frontend is missing `VITE_INGESTION_API_URL`, so custom scoring questions cannot call the backend.";
    if (bundle.rubricText && !userOptedToSkipRubric(messages)) return formatRubricChatUnavailable(review, detail);
    return formatLlmUnavailable(review, detail);
  }

  try {
    emitProgress(onProgress, "Streaming grounded scoring answer");
    return await answerCustomScoringQuestion({
      question: latestUserContent(messages),
      scoringReview: review,
      rawText: review.rawText || "",
      provider: modelProvider,
      sessionId,
      conversationHistory: compactConversationHistory(messages),
      contextSummary: buildCompactScoringContext(review, latestUserContent(messages)),
      onToken,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (bundle.rubricText && !userOptedToSkipRubric(messages)) return formatRubricChatUnavailable(review, `Backend custom scoring call failed: ${detail}`);
    return formatLlmUnavailable(review, `Backend custom scoring call failed: ${detail}`);
  }
}
