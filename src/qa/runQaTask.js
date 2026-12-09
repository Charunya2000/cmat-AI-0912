import { parseUploadedFiles } from "../intake/fileParser.js";
import { INGESTION_API_URL } from "../intake/config.js";
import { answerCustomQaQuestion, parseFilesWithBackend } from "../intake/llmClient.js";
import { filterQaIssues, runQaReview } from "./qaEngine.js";

function latestUserText(messages = []) {
  return [...messages].reverse().find((m) => m.role === "user")?.content?.toLowerCase() || "";
}

function latestUserContent(messages = []) {
  return [...messages].reverse().find((m) => m.role === "user")?.content || "";
}

function isQuestionRequest(text) {
  return /^(why|how|what|when|where|who|can|could|should|would|explain|tell me|walk me|rewrite)\b/i.test(text) || text.includes("?");
}

function isDirectBrandReviewRequest(text) {
  return /\b(check brand|brand review|terminology review|style review)\b/i.test(text) && !isQuestionRequest(text);
}

function isDirectStyleGuideReviewRequest(text) {
  return /\b(style guide review|check style guide|style guide|quality check|copy edit|copyedit|style and citations|citation review)\b/i.test(text) && !isQuestionRequest(text);
}

function isDirectComplianceReviewRequest(text) {
  return /\b(check compliance|compliance review|legal review|flag compliance)\b/i.test(text) && !isQuestionRequest(text);
}

function isDirectQaReviewRequest(text) {
  return /\b(run full qa|full qa review|qa review|proof this|proofread)\b/i.test(text) && !isQuestionRequest(text);
}
function nextPrompts(...items) {
  return `\n\n**Suggested next prompts**\n${items.map((item) => `- ${item}`).join("\n")}`;
}
function qaContextPrompts(review, mode = "full") {
  const prompts = [];
  if (review.counts.high > 0) prompts.push("What should I fix first?");
  if (review.issues.some((i) => ["Style guide terminology", "Brand terminology", "Voice and tone", "Formatting"].includes(i.category))) prompts.push("Draft suggested wording fixes");
  if (review.issues.some((i) => i.category === "Citations")) prompts.push("Show citation/source issues");
  if (review.issues.some((i) => i.category === "Compliance/legal" || i.category === "Confidentiality")) prompts.push("Explain the compliance risks");
  if (review.readiness < 80) prompts.push("How do I improve readiness score?");
  if (mode !== "style") prompts.push("Run style guide quality check");
  if (mode !== "compliance") prompts.push("Flag compliance & legal issues");
  prompts.push("Summarize the content");
  return [...new Set(prompts)];
}

function issueLines(issues) {
  if (!issues.length) return "- No issues found for this view.";
  const order = ["High", "Medium", "Low"];
  const rows = order.flatMap((severity) =>
    issues
      .filter((issue) => issue.severity === severity)
      .map((issue) => `| ${tableCell(issue.severity)} | ${tableCell(issue.category)} | ${tableCell(issue.title)} | ${tableCell(actionForIssue(issue))} | ${tableCell(issue.evidence?.[0] ? shortEvidence(issue.evidence[0]) : "No snippet")} |`)
  );
  return [
    "| Priority | Category | Finding | Suggested action | Evidence snippet |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function shortEvidence(value = "") {
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

function tableCell(value = "") {
  return String(value).replace(/\|/g, "/").replace(/\n+/g, " ").trim();
}

function actionForIssue(issue) {
  if (issue.category === "Readiness") return "Resolve before QA";
  if (issue.category === "Confidentiality") return "Remove or rewrite internal-only text";
  if (issue.category === "Style guide terminology") return "Apply KP style-guide wording";
  if (issue.category === "Citations") return "Add or confirm source citation";
  if (issue.category === "Voice and tone") return "Rewrite in active, consistent voice";
  if (issue.category === "Formatting") return "Clean formatting/export artifact";
  if (issue.category === "Compliance/legal") return "Review with compliance/legal nuance";
  if (issue.category === "Content quality") return "Customize and make customer-specific";
  if (issue.category === "Completeness") return "Add direct answer or explanation";
  if (issue.category === "Consistency") return "Verify the dates and references are intentionally different";
  if (issue.category === "Brand terminology") return "Use full Kaiser Permanente terminology where needed";
  if (issue.category === "Parsing") return "Re-parse with backend or verify the source file";
  if (issue.category === "Initial QA") return "Ready for human QA review";
  return "Review and resolve";
}

function readinessText(review) {
  const d = review.readinessDeductions || { high: review.counts.high * 15, medium: review.counts.medium * 6, low: Math.max(0, review.counts.low - 1) * 2 };
  return `**Readiness signal: ${review.readiness}/100**\n- Starts at 100, then subtracts capped deductions for likely QA risk.\n- Current deductions: ${d.high} high-priority, ${d.medium} medium-priority, ${d.low} low-priority.`;
}

function modeInfo(mode) {
  if (mode === "style" || mode === "brand") {
    return {
      heading: "Style guide review",
      label: "Style-guide focused",
      detail: "Shows style-guide terminology, voice/tone, formatting, and citation findings. It hides compliance/legal-only and general consistency findings, plus completeness and readiness findings.",
    };
  }
  if (mode === "compliance") {
    return {
      heading: "Compliance & legal issue review",
      label: "Compliance focused",
      detail: "Shows only compliance/legal and confidentiality findings.",
    };
  }
  return {
    heading: "Full QA review",
    label: "Full QA",
    detail: "Shows every detected category, including style-guide, formatting, citations, compliance/legal, completeness, readiness, and consistency findings.",
  };
}

function issueCounts(issues) {
  return {
    high: issues.filter((issue) => issue.severity === "High").length,
    medium: issues.filter((issue) => issue.severity === "Medium").length,
    low: issues.filter((issue) => issue.severity === "Low").length,
  };
}

function formatQaReview(review, mode = "full") {
  const issues = filterQaIssues(review, mode);
  const modeMeta = modeInfo(mode);
  const displayed = issueCounts(issues);
  return `**${modeMeta.heading}**\n\n${readinessText(review)}\n\n**Review scope**\n- **Mode**: ${modeMeta.label} — ${modeMeta.detail}\n- **Files**: ${review.fileNames.join(", ")}\n- **Sections / sheets**: ${review.sectionNames.length ? review.sectionNames.join(", ") : "Not detected"}\n- **Question-like items**: ${review.questionCount}\n- **Word count estimate**: ${review.wordCount}\n- **Audience / strategy signals**: ${review.audienceSignals.length ? review.audienceSignals.join(", ") : "Not detected"}\n- **Displayed issue counts**: ${displayed.high} high, ${displayed.medium} medium, ${displayed.low} low\n- **Overall detected issue counts**: ${review.counts.high} high, ${review.counts.medium} medium, ${review.counts.low} low\n\n**Findings by priority**\n${issueLines(issues)}\n\n**Assumptions**\n${review.assumptions.map((a) => `- ${a}`).join("\n")}\n\n**Recommended next step**\nAddress high-priority findings first, then re-run QA. For Level 4-5 or high-visibility work, route to management QA per CMAT guidance.${nextPrompts(...qaContextPrompts(review, mode))}`;
}

function formatStyleGuideOverview(review) {
  const issues = filterQaIssues(review, "style");
  const displayed = issueCounts(issues);
  
  // Group issues by category for quick overview
  const byCategory = {};
  issues.forEach((issue) => {
    if (!byCategory[issue.category]) {
      byCategory[issue.category] = [];
    }
    byCategory[issue.category].push(issue);
  });

  // Build a concise summary table
  const categoryRows = Object.entries(byCategory)
    .sort((a, b) => {
      const severityOrder = { "High": 0, "Medium": 1, "Low": 2 };
      const aSeverity = Math.min(...a[1].map(i => severityOrder[i.severity] || 3));
      const bSeverity = Math.min(...b[1].map(i => severityOrder[i.severity] || 3));
      return aSeverity - bSeverity;
    })
    .map(([category, categoryIssues]) => {
      const severities = categoryIssues.reduce((acc, i) => {
        acc[i.severity] = (acc[i.severity] || 0) + 1;
        return acc;
      }, {});
      const severityStr = Object.entries(severities)
        .sort((a, b) => ({ "High": 0, "Medium": 1, "Low": 2 }[a[0]] - { "High": 0, "Medium": 1, "Low": 2 }[b[0]]))
        .map(([sev, count]) => `${count} ${sev}`)
        .join(", ");
      return `| ${tableCell(category)} | ${severityStr} | ${tableCell(categoryIssues.slice(0, 3).map(i => i.title).join("; "))}${categoryIssues.length > 3 ? `... +${categoryIssues.length - 3}` : ""} |`;
    });

  // Group issues by priority for attention level display (matching Document Reader)
  // Immediate = High + Medium, Less attention = Low
  const immediateIssues = issues.filter(i => i.severity === "High" || i.severity === "Medium");
  const lessAttentionIssues = issues.filter(i => i.severity === "Low");

  let allIssuesText = "";
  if (immediateIssues.length > 0) {
    allIssuesText += `**Immediate attention (${immediateIssues.length})**\n${immediateIssues.map((issue) => `- **${issue.title}** (${issue.severity}): ${actionForIssue(issue)}`).join("\n")}\n\n`;
  }
  if (lessAttentionIssues.length > 0) {
    allIssuesText += `**Less attention (${lessAttentionIssues.length})**\n${lessAttentionIssues.map((issue) => `- **${issue.title}** (${issue.severity}): ${actionForIssue(issue)}`).join("\n")}`;
  }

  return `**Style guide inconsistencies overview**

**Readiness signal: ${review.readiness}/100**

**Major issues by category**
| Category | Priority breakdown | Top examples |
|---|---|---|
${categoryRows.join("\n")}

**Quick stats**
- **Total displayed issues**: ${issues.length}
- **Immediate attention**: ${immediateIssues.length} | **Less attention**: ${lessAttentionIssues.length}
- **Files**: ${review.fileNames.join(", ")}
- **Word count**: ${review.wordCount}

${allIssuesText}

${nextPrompts("What should I fix first?", "Draft suggested wording fixes", "Run full QA review")}`;
}

function formatLlmOffOptions(review) {
  return `**LLM custom QA answers are currently off.**\n\nI can still run QA Review Agent checks from the uploaded draft. Try one of these options:\n\n- **Run full QA review**\n- **Run style guide quality check**\n- **Flag compliance & legal issues**\n\n**Available local QA data**\n- Files: ${review.fileNames.join(", ")}\n- Sections / sheets: ${review.sectionNames.length ? review.sectionNames.join(", ") : "Not detected"}\n- Question-like items: ${review.questionCount}\n- Word count estimate: ${review.wordCount}\n- Current issue counts: ${review.counts.high} high, ${review.counts.medium} medium, ${review.counts.low} low\n\nTurn **LLM On** for custom QA questions like “rewrite this more clearly” or “explain what I should fix first.”`;
}

function formatLlmUnavailable(review, detail) {
  return `**LLM custom QA answer is unavailable right now.**\n\n${detail}\n\n**Action needed**\n- Set \`VITE_INGESTION_API_URL\` in frontend env (example: \`http://127.0.0.1:8000/extract-profile\`)\n- Ensure parser backend is running and reachable\n\n${formatQaReview(review)}`;
}

async function buildQaBundle(files, llmEnabled) {
  const local = await parseUploadedFiles(files);
  local.files = files;
  const hasUnsupported = local.parsedFiles.some((f) => f.unsupported);
  if (!llmEnabled || !hasUnsupported) return local;
  try {
    const backend = await parseFilesWithBackend({ files });
    return {
      ...local,
      rawText: backend.rawText || local.rawText,
      fileNames: backend.fileNames || local.fileNames,
      parserErrors: backend.errors || [],
      parsedFiles: local.parsedFiles.map((f) => ({ ...f, unsupported: false })),
    };
  } catch (err) {
    console.warn("Backend QA parsing failed; using local parse result", err);
    return local;
  }
}

export async function runQaTask({ messages, files, llmEnabled = true, modelProvider = "gpt", onToken = null }) {
  if (!files?.length) return "**No draft uploaded**\n\nPlease upload a draft proposal, Responsive export, or QA workbook first.";
  const bundle = await buildQaBundle(files, llmEnabled);
  const review = runQaReview(bundle);
  const userText = latestUserText(messages);

  if (isDirectStyleGuideReviewRequest(userText) || isDirectBrandReviewRequest(userText)) return formatStyleGuideOverview(review);
  if (isDirectComplianceReviewRequest(userText)) return formatQaReview(review, "compliance");
  if (isDirectQaReviewRequest(userText)) return formatQaReview(review);

  if (!llmEnabled) return formatLlmOffOptions(review);
  if (!INGESTION_API_URL) return formatLlmUnavailable(review, "Frontend is missing `VITE_INGESTION_API_URL`, so custom QA cannot call backend `/qa-chat`.");
  try {
    return await answerCustomQaQuestion({ question: latestUserContent(messages), qaReview: review, rawText: review.rawText, provider: modelProvider, onToken });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return formatLlmUnavailable(review, `Backend custom QA call failed: ${detail}`);
  }
}
