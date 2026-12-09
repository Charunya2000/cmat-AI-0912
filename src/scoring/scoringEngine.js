/**
 * scoringEngine.js
 * Kaiser Permanente · CMAT RFP Scoring Agent
 *
 * Scores a draft proposal response using default document-level scoring metrics
 * — works for any RFP, with or without a client-provided rubric.
 *
 * SCORING DIMENSIONS (total = 100 pts):
 *   1. Completeness    20 pts — all question parts are addressed
 *   2. Specificity     20 pts — concrete numbers, entities, dates vs. boilerplate
 *   3. Relevance       20 pts — tailored to this buyer/context
 *   4. Persuasiveness  20 pts — clear benefit-oriented case, not just descriptive text
 *   5. Compliance      20 pts — format/readiness compliance (placeholders, unresolved items)
 *
 * FINANCIAL / RATING SECTION (not scored — flagged for Sales/UW input):
 *   Cost, fee structure, pricing, pharmacy costs, financial stability ratings — the agent
 *   identifies missing financial information but does not score these sections.
 *   (National Accounts: financial/rating responses are part of full RFP;
 *    Market RFPs: financial/rating exhibit or Pricing Volume)
 *
 * Source: CMAT default scoring metrics (document-level).
 *   Note: Client-specific rubrics (e.g., Spotsylvania County's rubric, ID 32)
 *   are used when available; otherwise these defaults apply.
 */

const uniq = (items) => [...new Set(items.filter(Boolean))];
const countMatches = (text, regex) => (text.match(regex) || []).length;

// ─────────────────────────────────────────────────────────────────────────────
// SCORING ASSUMPTIONS
// ─────────────────────────────────────────────────────────────────────────────
const SCORING_ASSUMPTIONS = [
  "Scoring uses CMAT default metrics when no client rubric is provided.",
  "Completeness (20): checks if question parts are substantively answered (financial items excluded).",
  "Specificity (20): rewards concrete entities, numbers, dates, percentages; penalizes boilerplate/vague phrasing.",
  "Relevance (20): checks for client/location tailoring and generic-copy risk.",
  "Persuasiveness (20): checks benefit-oriented language and clear value proposition.",
  "Compliance (20): deducts for placeholders, TBDs, internal notes, and unresolved submission blockers.",
  "Financial/rating sections (cost, fees, pricing, pharmacy costs, financial stability) are NOT scored — flagged for Sales/UW input.",
  "Question-level diagnostics are used to build attention summaries (not a strict per-question scoring rubric).",
  "A human reviewer still owns final evaluation. The Scoring Agent assists but does not replace evaluation committee judgment.",
];

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
function snippets(text, regex, limit = 3) {
  const matches = [];
  let match;
  const global = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
  while ((match = global.exec(text)) !== null && matches.length < limit) {
    const start = Math.max(0, match.index - 40);
    const end = Math.min(text.length, match.index + match[0].length + 80);
    matches.push(text.slice(start, end).replace(/\s+/g, " ").trim());
  }
  return matches;
}

// ─────────────────────────────────────────────────────────────────────────────
// VAGUE LANGUAGE (reduces quality score)
// ─────────────────────────────────────────────────────────────────────────────
const VAGUE_PATTERNS = [
  /\b(as\s*applicable|as\s*appropriate|as\s*needed|varies|see\s*attached|refer\s*to|per\s*policy|as\s*required)\b/gi,
  /\b(we\s*(?:may|might|could|would\s*consider|work\s*to|strive|aim|try\s*to))\b/gi,
  /\b(TBD|to\s*be\s*determined|to\s*be\s*provided|N\/A|not\s*applicable|not\s*available|not\s*provided)\b/gi,
];

// ─────────────────────────────────────────────────────────────────────────────
// FINANCIAL SECTION PATTERNS (flagged for Sales/UW — not scored)
// ─────────────────────────────────────────────────────────────────────────────

// Topics that indicate financial content present in the document
const FINANCIAL_TOPIC_PATTERNS = [
  { check: /\b(admin(?:istrative)?\s*fee|fee\s*schedule|fee\s*structure)\b/i, label: "Administrative fee schedule" },
  { check: /\b(premium|monthly\s*rate|annual\s*rate|quoted?\s*rate)\b/i, label: "Premium / rate structure" },
  { check: /\b(stop\s*loss|specific\s*deductible|aggregate\s*(?:stop|deductible))\b/i, label: "Stop-loss terms" },
  { check: /\b(pharmacy|Rx|prescription)\s*(cost|rate|fee|pricing|rebate)\b/i, label: "Pharmacy/Rx cost or rebate" },
  { check: /\b(financial\s*(?:stability|strength|rating|exhibit))\b/i, label: "Financial stability / rating" },
  { check: /\b(AM\s*Best|Moody|S&P|Standard\s*(?:&|and)\s*Poor|Fitch)\b/i, label: "Third-party financial ratings" },
  { check: /\b(rebate|drug\s*rebate|manufacturer\s*rebate)\b/i, label: "Rebate methodology" },
];

// Marks a Q/A item's question as financial (excluded from completeness scoring)
const FINANCIAL_QUESTION_PATTERN = /\b(cost|fee|pric(?:e|ing)|rate|premium|stop.?loss|rebate|pharmacy\s*cost|Rx\s*cost|financial\s*(?:stability|rating)|AM\s*Best|revenue|reserve|surplus)\b/i;

// ─────────────────────────────────────────────────────────────────────────────
// DEFAULT SCORING DIMENSIONS (5 dimensions, total = 100 pts)
// ─────────────────────────────────────────────────────────────────────────────
const SCORING_DIMENSIONS = [
  {
    id: "completeness",
    label: "Completeness",
    weight: 20,
    description: "All parts of non-financial questions are addressed with substantive responses.",
    coreSignals: [
      /\b(yes[,.]?\s|confirmed|available|included|provided)\b/i,
      /\b(we\s+(?:do|can|offer|provide|have|support|are))\b/i,
      /\b(our\s+(?:team|plan|program|approach|model|service|process|commitment))\b/i,
    ],
    depthSignals: [
      /\b(specifically|in\s+particular|for\s+example|for\s+instance|such\s+as)\b/i,
      /\b(additionally|furthermore|moreover|in\s+addition)\b/i,
    ],
    gapPatterns: [
      { check: /\b(yes|confirmed|available|provided)\b/i, label: "Clear yes/confirmation responses present" },
      { check: /\b(our|we|KP|Kaiser\s*Permanente)\b/i, label: "First-person KP responses (not generic)" },
      { check: /\b(specifically|for\s+example|for\s+instance)\b/i, label: "Specific examples or supporting detail" },
    ],
  },
  {
    id: "specificity",
    label: "Specificity",
    weight: 20,
    description: "Concrete details, entities, numbers, dates, and percentages vs. generic boilerplate.",
    coreSignals: [
      /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})\b/,
      /\b\d+(?:\.\d+)?%\b/,
      /\b\d[\d,]+\s*(?:members?|providers?|physicians?|hospitals?|locations?|employees?|days?|years?)\b/i,
      /\b(20\d{2}|q[1-4]\s*20\d{2}|january|february|march|april|may|june|july|august|september|october|november|december)\b/i,
    ],
    depthSignals: [
      /\b(specifically|for\s+example|for\s+instance|e\.g\.|including)\b/i,
      /\b(attachment|appendix|exhibit)\b/i,
    ],
    gapPatterns: [
      { check: /\b\d+(?:\.\d+)?%\b/, label: "Concrete percentages or numeric KPIs" },
      { check: /\b\d[\d,]+\s*(?:members?|providers?|hospitals?|years?)\b/i, label: "Named quantitative volume metrics" },
      { check: /\b(20\d{2}|january|february|march|april|may|june|july|august|september|october|november|december)\b/i, label: "Concrete timeline/date references" },
    ],
  },
  {
    id: "relevance",
    label: "Relevance",
    weight: 20,
    description: "Content is tailored to the buyer's context (industry, geography, organization specifics).",
    coreSignals: [
      /\b(spotsylvania|county|public\s+schools|school\s+district|virginia|va)\b/i,
      /\b(your\s+(?:organization|employees|members|group|district)|for\s+you|client[-\s]specific|tailored)\b/i,
      /\b(requirement|requested|as\s+asked|per\s+question)\b/i,
    ],
    depthSignals: [
      /\b(local|regional|market|service\s+area)\b/i,
      /\b(implementation\s+for|transition\s+for|support\s+for)\b/i,
    ],
    gapPatterns: [
      { check: /\b(your\s+(?:organization|district|group)|tailored|client[-\s]specific)\b/i, label: "Client-tailored language present" },
      { check: /\b(spotsylvania|virginia|va|public\s+schools)\b/i, label: "Buyer/location-specific references present" },
    ],
  },
  {
    id: "persuasiveness",
    label: "Persuasiveness",
    weight: 20,
    description: "Responses make a benefit-oriented case, not just descriptive statements.",
    coreSignals: [
      /\b(this\s+means\s+for\s+you|so\s+that\s+you|help\s+you|enables?\s+you|results?\s+in)\b/i,
      /\b(reduce|improve|increase|accelerate|lower|optimi[sz]e|protect)\b/i,
      /\b(value|outcome|impact|benefit|advantage|differentiator)\b/i,
    ],
    depthSignals: [
      /\b(therefore|as\s+a\s+result|which\s+leads\s+to|so\s+you\s+can)\b/i,
      /\b(proven|demonstrated|track\s+record|evidence)\b/i,
    ],
    gapPatterns: [
      { check: /\b(benefit|outcome|impact|value)\b/i, label: "Benefit-oriented language present" },
      { check: /\b(reduce|improve|increase|accelerate|lower)\b/i, label: "Clear improvement claims present" },
    ],
  },
  {
    id: "compliance",
    label: "Compliance",
    weight: 20,
    description: "Format/readiness compliance: placeholders, internal notes, unresolved blockers, and obvious structural issues.",
    coreSignals: [
      /\b(final|approved|complete|submitted|confirmed)\b/i,
      /\b(attached|appendix|exhibit|included)\b/i,
    ],
    depthSignals: [
      /\b(compliant|meets\s+requirements|aligned\s+to\s+requirements)\b/i,
    ],
    gapPatterns: [],
    negativeSignals: [
      { check: /\b(TBD|to\s*be\s*determined|to\s*be\s*provided|to\s*be\s*confirmed)\b/i, label: "TBD / unconfirmed responses", severity: "Critical" },
      { check: /\b(TODO|PLACEHOLDER|FILL\s*IN|INSERT\s*HERE|NEEDS?\s*(?:UPDATE|REVISION))\b/i, label: "Placeholder text", severity: "Critical" },
      { check: /\[.*?(insert|update|todo|tbd|add|replace|fill).*?\]/i, label: "Bracket placeholders [INSERT/UPDATE]", severity: "Critical" },
      { check: /\b(DRAFT\s*ONLY|DO\s*NOT\s*SEND|INTERNAL\s*USE\s*ONLY|FOR\s*INTERNAL)\b/i, label: "Internal-only marker", severity: "Critical" },
      { check: /\b(remove\s*before\s*(?:sending|submitting)|do\s*not\s*distribute)\b/i, label: "Distribution restriction note", severity: "High" },
    ],
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Q/A STRUCTURE EXTRACTION
// Handles two formats found in real KP RFP response docs:
//   Format A (Responsive export): Q1: <question>\nResponse: <answer>
//   Format B (numbered paragraphs): 1. <question text>\n<answer paragraphs>\n2. ...
// Section headers (ALL CAPS lines) are detected to reset context, not as questions.
// ─────────────────────────────────────────────────────────────────────────────
const NA_PATTERN = /^\s*(n\/a|not\s*applicable|not\s*available|not\s*provided|none|no\s*response|TBD|to\s*be\s*determined)\s*$/i;

// Lines that look like a numbered question: "1." or "1)" at start, followed by meaningful text
const NUMBERED_Q_RE = /^(\d{1,3})[.)]\s{1,4}(.{10,})/;
// Section header: ALL CAPS line, 4+ chars, no sentence-case mixed in — indicates a new section
const SECTION_HEADER_RE = /^[A-Z][A-Z\s\/\-&]{3,}[A-Z]$/;

// Lines that look like appendix/exhibit references — skip as questions
const APPENDIX_LINE_RE = /^(?:appendix|exhibit|attachment|schedule|section)\s+[A-Z0-9]/i;
// Lines that look like sub-bullet items in a list (letter or roman numeral prefix)
const SUB_BULLET_RE = /^(?:[a-z]\.|[ivxlc]+\.|•|-)\s/i;

function looksLikeQuestionHeading(text = "") {
  const value = String(text || "").trim();
  if (!value) return false;
  if (/[?]$/.test(value)) return true;
  if (/\b(please|describe|explain|provide|confirm|identify|indicate|list|define|include|specify|outline|what|how|when|who|will|do|does|are|is|can|could)\b/i.test(value)) return true;
  if (/\b(requirements?|qualifications?|proposal\s+aligns|coverage\s+for|claims\s+processing|performance\s+guarantees|provider\s+access|audit\s+rights|cobra|hipaa|aca|pbm|mhpaea|wellness|customer\s+support)\b/i.test(value)) return true;
  return false;
}

function normalizedQuestionRef(source = "", displayNumber = "") {
  if (!displayNumber) return "";
  if (source === "section") return `Section ${displayNumber}`;
  if (source === "explicit") return `Q${displayNumber}`;
  return `Attachment G Q${displayNumber}`;
}

function parseDelimitedQaLine(line = "") {
  if (!line.includes("|")) return null;
  const parts = line.split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const normalized = parts.map((part) => part.replace(/\s+/g, " ").trim());
  const lower = normalized.map((part) => part.toLowerCase());

  const questionLabelIndex = lower.findIndex((part) => /^(?:q(?:uestion)?|prompt|requirement)s?\b/.test(part));
  const responseLabelIndex = lower.findIndex((part) => /^(?:response|answer|reply|kp response)\b/.test(part));
  if (questionLabelIndex >= 0 && responseLabelIndex >= 0) {
    const question = normalized[questionLabelIndex + 1] || "";
    const response = normalized[responseLabelIndex + 1] || "";
    if (!question || /^questions?$/i.test(question) || /^responses?$/i.test(response)) return null;
    return { question, response };
  }

  if (/^(?:q\s*)?\d{1,3}[\).:\-]?$|^\d{1,3}$/i.test(normalized[0]) && normalized[1]?.length > 10) {
    return { question: normalized[1], response: normalized.slice(2).join(" ") };
  }

  if (/[?]$/.test(normalized[0]) && normalized.slice(1).join(" ").length > 0) {
    return { question: normalized[0], response: normalized.slice(1).join(" ") };
  }

  return null;
}

function extractQaItems(text = "") {
  const lines = String(text || "").split(/\r?\n/);
  const rawItems = [];
  let current = null;
  let globalId = 0;
  let currentSectionPrefix = "";

  const flush = () => {
    if (current) {
      if (!current.responses.length && current._responseBuffer) {
        current.responses.push({ label: "Response", value: current._responseBuffer.trim() });
      }
      delete current._responseBuffer;
      rawItems.push(current);
      current = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === "---" || SECTION_HEADER_RE.test(line)) { flush(); continue; }

    const delimited = parseDelimitedQaLine(line);
    if (delimited) {
      flush();
      globalId++;
      rawItems.push({
        id: globalId,
        question: delimited.question,
        responses: [{ label: "Response", value: delimited.response || "" }],
        source: "table",
        displayNumber: String(globalId),
        questionRef: normalizedQuestionRef("table", String(globalId)),
        hasResponseLabel: true,
      });
      continue;
    }

    // ── Format A: Q1: style ────────────────────────────────────────────────
    const qAMatch = line.match(/^Q(\d+):\s*(.*)/i);
    if (qAMatch) {
      flush();
      globalId++;
      current = {
        id: globalId,
        question: qAMatch[2].trim(),
        responses: [],
        source: "explicit",
        displayNumber: qAMatch[1],
        questionRef: normalizedQuestionRef("explicit", qAMatch[1]),
      };
      continue;
    }

    if (current && /^(\*+\s*)?(.*?response)\s*:\s*(.*)/i.test(line)) {
      const m = line.match(/^(\*+\s*)?(.*?response)\s*:\s*(.*)/i);
      current.responses.push({ label: m[2].trim(), value: m[3].trim() });
      current.hasResponseLabel = true;
      continue;
    }

    if (current && current.responses.length && !NUMBERED_Q_RE.test(line)) {
      const last = current.responses[current.responses.length - 1];
      last.value = last.value ? `${last.value}\n${line}` : line;
      continue;
    }

    if (current && !current.responses.length && !NUMBERED_Q_RE.test(line)) {
      current.question = `${current.question} ${line}`;
      continue;
    }

    // ── Format B: "1. Question text" numbered paragraphs ──────────────────
    const sectionMatch = line.match(/^([IVX]{1,6}\.\d{1,3})[.)]?\s+(.{8,})/i);
    if (sectionMatch && looksLikeQuestionHeading(sectionMatch[2])) {
      flush();
      globalId++;
      currentSectionPrefix = sectionMatch[1].toUpperCase();
      current = {
        id: globalId,
        question: sectionMatch[2].trim(),
        responses: [],
        _responseBuffer: "",
        source: "section",
        displayNumber: currentSectionPrefix,
        questionRef: normalizedQuestionRef("section", currentSectionPrefix),
      };
      continue;
    }

    const qBMatch = line.match(NUMBERED_Q_RE);
    if (qBMatch) {
      // Skip appendix references and sub-bullet patterns masquerading as numbered items
      if (APPENDIX_LINE_RE.test(qBMatch[2]) || SUB_BULLET_RE.test(qBMatch[2]) || !looksLikeQuestionHeading(qBMatch[2])) {
        if (current && current._responseBuffer !== undefined) {
          current._responseBuffer = current._responseBuffer
            ? `${current._responseBuffer}\n${line}`
            : line;
        }
        continue;
      }
      flush();
      globalId++;
      current = {
        id: globalId,
        question: qBMatch[2].trim(),
        responses: [],
        _responseBuffer: "",
        source: currentSectionPrefix ? "section-numbered" : "numbered",
        displayNumber: qBMatch[1],
        questionRef: normalizedQuestionRef("numbered", qBMatch[1]),
      };
      continue;
    }

    // Continuation of Format B response
    if (current && current._responseBuffer !== undefined) {
      current._responseBuffer = current._responseBuffer
        ? `${current._responseBuffer}\n${line}`
        : line;
    }
  }
  flush();

  // Keep explicit Q/Response items even when the response is blank/TBD so gaps can surface.
  // For looser numbered-list extraction, still filter likely boilerplate unless the line is question-like.
  return rawItems.filter((item) => {
    const responseText = item.responses.map((r) => r.value || "").join(" ").trim();
    const responseWords = responseText.split(/\s+/).filter(Boolean).length;
    if (item.source === "explicit" || item.source === "table" || item.hasResponseLabel) return true;
    if (!responseText || NA_PATTERN.test(responseText)) return /[?]$/.test(item.question || "");
    return responseWords > 8 || /[?]$/.test(item.question || "");
  });
}

function extractSpreadsheetLikeQaItems(text = "") {
  const lines = String(text || "").split(/\r?\n/);
  const items = [];
  let nextId = 1;

  for (const rawLine of lines) {
    const line = String(rawLine || "").trim();
    if (!line.includes("|")) continue;
    const cells = line.split("|").map((part) => cleanCell(part)).filter(Boolean);
    if (cells.length < 2) continue;

    // Skip obvious header rows.
    const headerRow = cells.map((value) => value.toLowerCase());
    if (headerRow.some((value) => /^(question|prompt|requirement|response|answer|comments?)s?$/.test(value))) {
      continue;
    }

    let questionIndex = cells.findIndex((value) => looksLikeQuestionHeading(value));
    if (questionIndex < 0) {
      questionIndex = cells.findIndex((value) => value.length >= 35 && /\b(please|describe|provide|confirm|indicate|list|explain|attest|submit|upload|will|can|do\s+you|are\s+you|what|how|why|which|who|when|where)\b/i.test(value));
    }
    if (questionIndex < 0) continue;

    const question = cells[questionIndex];
    let response = cells.slice(questionIndex + 1).join(" ").trim();
    if (!response) {
      response = cells
        .filter((_, index) => index !== questionIndex)
        .find((value) => value.length > 3 && !looksLikeQuestionHeading(value)) || "";
    }

    items.push({
      id: nextId,
      question,
      responses: [{ label: "Response", value: response }],
      source: "table",
      displayNumber: String(nextId),
      questionRef: normalizedQuestionRef("table", String(nextId)),
      hasResponseLabel: true,
    });
    nextId += 1;
  }

  return items;
}

function cleanCell(value = "") {
  return String(value || "").replace(/\s+/g, " ").trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// PER-ITEM SCORING (0–5 scale; financial items marked N/A)
// Fields: scoring_source=AI, score_value, override_flag
// ─────────────────────────────────────────────────────────────────────────────
function scoreQaItem(item) {
  const responseText = item.responses.map((r) => r.value || "").join(" ").trim();
  const isFinancial = FINANCIAL_QUESTION_PATTERN.test(item.question || "");
  const base = {
    itemId: item.id,
    displayNumber: item.displayNumber || String(item.id),
    questionRef: item.questionRef || normalizedQuestionRef(item.source, item.displayNumber || String(item.id)),
    question: item.question.slice(0, 80),
    questionFull: item.question,
  };

  if (isFinancial) {
    return {
      ...base,
      score: null,
      scoreSource: "N/A",
      overrideFlag: false,
      rationale: "Financial/rating item — not scored; flagged for Sales/UW input.",
      financial: true,
    };
  }

  if (!responseText || NA_PATTERN.test(responseText)) {
    return { ...base, score: 1, scoreSource: "AI", overrideFlag: false, rationale: "N/A or TBD response — not substantive." };
  }
  if (responseText.split(/\s+/).length < 5) {
    return { ...base, score: 2, scoreSource: "AI", overrideFlag: false, rationale: "Very brief response — likely insufficient." };
  }

  const words = responseText.split(/\s+/).length;
  const hasNumbers = /\b\d[\d,]*(?:\.\d+)?\s*(?:%|billion|million|members?|providers?|years?)\b/i.test(responseText);
  const vagueCount = VAGUE_PATTERNS.reduce((sum, p) => sum + countMatches(responseText, p), 0);
  const hasKpStrengths = /\b(NCQA|HEDIS|integrated|quality|award|accredited|star\s*rating|Kaiser\s*Permanente|KP)\b/i.test(responseText);

  let score = 3;
  if (words >= 80 && hasNumbers && hasKpStrengths) score = 5;
  else if (words >= 50 && (hasNumbers || hasKpStrengths)) score = 4;
  else if (words < 20 || vagueCount >= 3) score = 2;

  const rationale = `${words} words. ${hasNumbers ? "Contains specific data." : "No specific data."} ${hasKpStrengths ? "KP differentiators present." : ""} ${vagueCount > 0 ? `${vagueCount} vague phrase(s).` : ""}`.trim();
  return { ...base, score, scoreSource: "AI", overrideFlag: false, rationale };
}

// ─────────────────────────────────────────────────────────────────────────────
// DIMENSION SCORING
// ─────────────────────────────────────────────────────────────────────────────
function scoreDimension(dimension, text, qaItems = []) {
  if (dimension.id === "compliance") return scoreComplianceDimension(dimension, text);

  const coreHits = dimension.coreSignals.filter((p) => p.test(text)).length;
  const depthHits = dimension.depthSignals.filter((p) => p.test(text)).length;
  const totalCore = dimension.coreSignals.length;
  const totalDepth = dimension.depthSignals.length;

  const coverageScore = totalCore > 0 ? Math.round((coreHits / totalCore) * 60) : 0;
  const depthScore = totalDepth > 0 ? Math.round((depthHits / totalDepth) * 40) : 0;
  const signalScore = Math.min(100, coverageScore + depthScore);
  let internalScore = signalScore;
  const factorBreakdown = [
    {
      label: "Core response signals",
      weight: "60% of dimension score",
      result: `${coreHits}/${totalCore} detected`,
      notes: dimension.gapPatterns?.length
        ? dimension.gapPatterns.map((g) => g.label)
        : ["Evidence of a substantive response"],
    },
    {
      label: "Depth/detail signals",
      weight: "40% of dimension score",
      result: `${depthHits}/${totalDepth} detected`,
      notes: ["Examples, supporting detail, attachments, or explicit expansion language"],
    },
  ];

  // Completeness: blend signal-based score with Q/A completion rate when items exist
  if (dimension.id === "completeness" && qaItems.length) {
    const nonFinancial = qaItems.filter((item) => !FINANCIAL_QUESTION_PATTERN.test(item.question || ""));
    const pool = nonFinancial.length ? nonFinancial : qaItems;
    const answered = pool.filter((item) => {
      const rt = item.responses.map((r) => r.value || "").join(" ").trim();
      return rt && !NA_PATTERN.test(rt) && rt.split(/\s+/).length >= 5;
    }).length;
    const completionRate = Math.round((answered / pool.length) * 100);
    internalScore = Math.round((signalScore + completionRate) / 2);
    factorBreakdown.push({
      label: "Structured Q/A completion",
      weight: "50% blend for Completeness when questions are detected",
      result: `${answered}/${pool.length} non-financial questions answered (${completionRate}%)`,
      notes: ["Blank, TBD, N/A, and very short answers reduce this factor"],
    });
  }

  // Quality: penalize vague language density
  if (dimension.id === "specificity") {
    const wordCount = text.split(/\s+/).filter(Boolean).length;
    if (wordCount > 50) {
      const vagueCount = VAGUE_PATTERNS.reduce((sum, p) => sum + countMatches(text, p), 0);
      const vagueDensity = (vagueCount / wordCount) * 1000;
      const penalty = Math.min(25, Math.round(vagueDensity * 3));
      internalScore = Math.max(0, internalScore - penalty);
      if (penalty > 0) {
        factorBreakdown.push({
          label: "Vague-language penalty",
          weight: "Up to -25 points inside Specificity",
          result: `-${penalty} internal points`,
          notes: ["Phrases like TBD, varies, as applicable, and refer to reduce specificity"],
        });
      }
    }
  }

  const weightedScore = Math.round((internalScore / 100) * dimension.weight);
  const gaps = dimension.gapPatterns.filter((g) => !g.check.test(text)).map((g) => g.label);
  const evidence = dimension.coreSignals
    .filter((p) => p.test(text))
    .flatMap((p) => snippets(text, p, 1))
    .slice(0, 2);

  return {
    id: dimension.id,
    label: dimension.label,
    weight: dimension.weight,
    description: dimension.description,
    internalScore,
    weightedScore,
    coreHits,
    depthHits,
    gaps,
    evidence,
    factorBreakdown,
    calculation: `${internalScore}% x ${dimension.weight} pts = ${weightedScore}/${dimension.weight} pts`,
  };
}

function scoreComplianceDimension(dimension, text) {
  const negativeSignals = dimension.negativeSignals || [];
  const issues = negativeSignals.filter((n) => n.check.test(text));
  const criticalCount = issues.filter((n) => n.severity === "Critical").length;
  const highCount = issues.filter((n) => n.severity === "High").length;
  const deduction = Math.min(100, criticalCount * 30 + highCount * 15);
  const internalScore = Math.max(0, 100 - deduction);
  const weightedScore = Math.round((internalScore / 100) * dimension.weight);
  const coreHits = dimension.coreSignals.filter((p) => p.test(text)).length;
  const depthHits = dimension.depthSignals.filter((p) => p.test(text)).length;
  const gaps = issues.map((n) => n.label);
  return {
    id: dimension.id,
    label: dimension.label,
    weight: dimension.weight,
    description: dimension.description,
    internalScore,
    weightedScore,
    coreHits,
    depthHits,
    gaps,
    evidence: [],
    readinessIssues: issues,
    factorBreakdown: [
      {
        label: "Submission readiness baseline",
        weight: "Starts at 100% inside Compliance",
        result: `${criticalCount} critical / ${highCount} high issue(s)`,
        notes: ["Critical placeholders/internal notes deduct 30 each; high distribution blockers deduct 15 each"],
      },
    ],
    calculation: `${internalScore}% x ${dimension.weight} pts = ${weightedScore}/${dimension.weight} pts`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// FINANCIAL FLAGS (not scored — identified for Sales/UW review)
// ─────────────────────────────────────────────────────────────────────────────
function detectFinancialFlags(text, qaItems = []) {
  const detected = FINANCIAL_TOPIC_PATTERNS.filter((p) => p.check.test(text)).map((p) => p.label);
  if (!detected.length) return { hasFinancialContent: false, detected: [], missingInfo: [], note: null };

  const missingInfo = [];
  if (/\b(fee\s*schedule|admin(?:istrative)?\s*fee)\b/i.test(text) && !/\$\s?\d[\d,]*/.test(text)) {
    missingInfo.push("Administrative fee amounts not populated (dollar figures missing)");
  }
  if (/\b(stop\s*loss)\b/i.test(text) && !/\b\d[\d,]+\s*(deductible|specific|aggregate|per\s*member)\b/i.test(text)) {
    missingInfo.push("Stop-loss deductible amounts not specified");
  }
  if (/\b(pharmacy|Rx)\s*(cost|rebate|rate)\b/i.test(text) && !/\b\d+(?:\.\d+)?%\b/.test(text)) {
    missingInfo.push("Pharmacy/rebate percentages not populated");
  }
  if (/\b(premium|monthly\s*rate)\b/i.test(text) && !/\$\s?\d[\d,]*/.test(text)) {
    missingInfo.push("Premium or rate figures not populated");
  }

  const financialItems = qaItems.filter((item) => FINANCIAL_QUESTION_PATTERN.test(item.question || ""));
  const unfilledFinancial = financialItems.filter((item) => {
    const rt = item.responses.map((r) => r.value || "").join(" ").trim();
    return !rt || NA_PATTERN.test(rt);
  });
  if (unfilledFinancial.length) {
    missingInfo.push(`${unfilledFinancial.length} financial Q/A item(s) have no response — require Sales/UW input`);
  }

  return {
    hasFinancialContent: true,
    detected,
    missingInfo,
    note: "Not scored — financial/rating sections require Sales/UW input. National Accounts: financial responses are part of the full RFP. Market RFPs: financial/rating exhibit or Pricing Volume.",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// DOCUMENT TYPE DETECTION
// Distinguishes a raw client RFP/solicitation from a KP response document.
// A solicitation contains instructions TO bidders; a response contains KP's answers.
// ─────────────────────────────────────────────────────────────────────────────
const SOLICITATION_SIGNALS = [
  /\b(request\s*for\s*proposal|request\s*for\s*quote|request\s*for\s*information|sealed\s*proposal|sealed\s*bid)\b/i,
  /\b(offeror\s+shall|proposer\s+shall|bidder\s+shall|all\s+offerors?\s+must)\b/i,
  /\b(proposals?\s+(?:must|shall|are\s+due|will\s+be)\s+(?:be\s+)?submitted)\b/i,
  /\b(issue\s+date|due\s+date|proposal\s+due|questions?\s+(?:must\s+be|are\s+due))\b/i,
  /\b(solicitation|invitation\s+to\s+bid|competitive\s+range|evaluation\s+committee)\b/i,
  /\b(statement\s+of\s+work|scope\s+of\s+services|scope\s+of\s+work)\b/i,
];
// These signal KP authored the document (not merely mentioned as a candidate)
const KP_RESPONSE_SIGNALS = [
  /\b(kaiser\s*permanente|MAPMG|permanente\s*medical\s*group|mid.atlantic\s*permanente)\b/i,
  /\b(our\s+(?:HMO|network|plan|program|members?|team|approach|integrated\s+model))\b/i,
  /\b(we\s+(?:offer|provide|are\s+pleased|have\s+served|commit\s+to|deliver))\b/i,
];

// Rubric signals: client-provided evaluation scoring sheet (criteria + weights)
const RUBRIC_SIGNALS = [
  /\b(item\s+criteria\s+weight|criteria\s+weight|scoring\s+criteria|evaluation\s+criteria)\b/i,
  /\b(award\s+criteria|selection\s+criteria|evaluation\s+factors?|scoring\s+rubric)\b/i,
  /\bTotal\s+100\b/i,
];

function detectDocumentType(text) {
  const solicitationHits = SOLICITATION_SIGNALS.filter((p) => p.test(text)).length;
  const responseHits = KP_RESPONSE_SIGNALS.filter((p) => p.test(text)).length;

  if (solicitationHits >= 2 && responseHits === 0) return "solicitation";
  if (solicitationHits >= 3 && responseHits < 3) return "solicitation";
  return "response";
}

// Detects whether a document is a client-provided scoring rubric.
// Looks for numbered criteria lines ending in a point value, plus weight/criteria language.
export function detectRubricDocument(text) {
  const value = String(text || "");
  const rubricSignalHits = RUBRIC_SIGNALS.filter((p) => p.test(value)).length;
  // Numbered/table criteria lines: "1. Criterion ... 20", "Criterion | 20", or "Criterion (20)".
  const numberedCriteriaLines = (value.match(/^\s*(?:(?:q\s*)?\d{1,3}[\).:\-]?\s*)?[A-Za-z][A-Za-z0-9&(),/'".\-\s]{4,}?(?:\s+|\s*[-:]\s*)\d{1,3}\s*(?:pts?|points?|%)?\s*$/gim) || []).length;
  const tableCriteriaLines = (value.match(/^[^\n|]+\|\s*\d{1,3}\s*(?:pts?|points?|%)?\s*$/gim) || []).length;
  const parentheticalCriteriaLines = (value.match(/^\s*(?:(?:q\s*)?\d{1,3}[\).:\-]?\s*)?[A-Za-z][A-Za-z0-9&(),/'".\-\s]{4,}?\s*\(\s*\d{1,3}\s*\)\s*$/gim) || []).length;
  return rubricSignalHits >= 1 && (numberedCriteriaLines + tableCriteriaLines + parentheticalCriteriaLines) >= 2;
}

export async function extractQuestionItemsForScoring({ rawText = "" } = {}) {
  const primary = extractQaItems(String(rawText || ""));
  if (primary.length > 0) {
    return { items: primary, source: "parser" };
  }
  const spreadsheetLike = extractSpreadsheetLikeQaItems(String(rawText || ""));
  return { items: spreadsheetLike, source: spreadsheetLike.length ? "parser-spreadsheet-fallback" : "parser" };
}


function scoreSubmissionReadiness(text, parsedFiles = []) {
  const issues = [];

  const placeholderEvidence = snippets(text, /\b(TBD|TODO|PLACEHOLDER|INSERT|DRAFT\s*ONLY|NEEDS\s*UPDATE|XXX)\b|\[[^\]]*(insert|update|todo|tbd)[^\]]*\]/i);
  if (placeholderEvidence.length) issues.push({ title: "Placeholder or unfinished text", evidence: placeholderEvidence, severity: "Critical" });

  const internalEvidence = snippets(text, /\b(internal\s*use\s*only|remove\s*before\s*(?:sending|submitting|submission)|do\s*not\s*send|for\s*kp\s*internal)\b/i);
  if (internalEvidence.length) issues.push({ title: "Internal notes in draft", evidence: internalEvidence, severity: "Critical" });

  const unsupportedFiles = parsedFiles.filter((f) => f.unsupported).map((f) => f.name);
  if (unsupportedFiles.length) issues.push({ title: "Files could not be fully parsed", evidence: unsupportedFiles, severity: "High" });

  return { issues, clean: issues.length === 0 };
}

// ─────────────────────────────────────────────────────────────────────────────
// LETTER GRADE & SUMMARY
// ─────────────────────────────────────────────────────────────────────────────
function letterGrade(score) {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

function scoreSummary(overall, readiness) {
  if (!readiness.clean) return "Draft contains critical issues (placeholders or internal notes) — resolve before submission.";
  if (overall >= 85) return "Strong proposal — comprehensive, specific, and showcases KP differentiators effectively.";
  if (overall >= 70) return "Solid draft with room to strengthen response completeness and quality.";
  if (overall >= 55) return "Needs improvement — gaps in coverage, depth, or KP-specific detail.";
  return "Significant work needed — responses are incomplete or lack required specificity.";
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN EXPORT
// ─────────────────────────────────────────────────────────────────────────────
export function runScoringReview({ rawText, fileNames = [], parsedFiles = [], questionItems = [] }) {
  const text = rawText || "";
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const sectionNames = uniq(parsedFiles.flatMap((f) => f.sheetNames || []));

  // Detect if this is a raw client solicitation vs. a KP response
  const docType = detectDocumentType(text);

  const qaItems = Array.isArray(questionItems) && questionItems.length ? questionItems : extractQaItems(text);

  // Score each default dimension
  const dimensions = SCORING_DIMENSIONS.map((dim) => scoreDimension(dim, text, qaItems));
  const overall = Math.min(100, dimensions.reduce((sum, d) => sum + d.weightedScore, 0));
  const grade = letterGrade(overall);

  // Financial flags (not scored)
  const financialFlags = detectFinancialFlags(text, qaItems);

  // Per-item Q/A scoring (financial items score=null/N/A)
  const itemScores = qaItems.map(scoreQaItem);
  const scoredItems = itemScores.filter((s) => s.score !== null);
  const avgItemScore = scoredItems.length
    ? Math.round((scoredItems.reduce((sum, s) => sum + s.score, 0) / scoredItems.length) * 10) / 10
    : null;

  // Submission readiness
  const readiness = scoreSubmissionReadiness(text, parsedFiles);

  // Gaps across dimensions
  const allGaps = dimensions
    .filter((d) => d.gaps.length || d.internalScore < 60)
    .map((d) => ({
      criterion: d.label,   // 'criterion' key kept for formatter compatibility
      weight: d.weight,
      score: d.internalScore,
      gaps: d.gaps,
      severity: d.internalScore < 30 ? "Critical" : d.internalScore < 60 ? "High" : "Medium",
    }));

  const vagueCount = VAGUE_PATTERNS.reduce((sum, p) => sum + countMatches(text, p), 0);

  return {
    fileNames,
    sectionNames,
    wordCount,
    structuredItems: qaItems.length,
    docType,         // "response" | "solicitation"
    overall,
    grade,
    summary: scoreSummary(overall, readiness),
    dimensions,
    criteria: dimensions,     // alias for formatter backward compatibility
    scoringGuide: SCORING_DIMENSIONS.map((d) => ({
      id: d.id,
      label: d.label,
      weight: d.weight,
      description: d.description,
    })),
    itemScores,
    avgItemScore,
    readiness,
    allGaps,
    vagueCount,
    financialFlags,
    assumptions: SCORING_ASSUMPTIONS,
    rawText: text,
  };
}