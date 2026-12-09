const uniq = (items) => [...new Set(items.filter(Boolean))];
const countMatches = (text, regex) => (text.match(regex) || []).length;
const esc = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const QA_ASSUMPTIONS = [
  "QA v1 uses source-guided QA Review Agent checks, not an official QA scoring system.",
  "Severity is heuristic and based on the KP style guide, QA/proofreading job aids, and common proposal-review checks.",
  "High priority means a readiness, confidentiality, parsing, or submission-blocking issue that should be resolved before QA signoff.",
  "Medium priority means a style-guide, citation, or compliance-sensitive issue that should be reviewed before submission.",
  "Low priority means a cleanup, consistency, formatting, or tone issue that improves polish but usually does not block review.",
  "The QA Review Agent checks for likely issues; a human QAer still owns final review.",
  "LLM custom answers can explain and suggest wording, but the QA Review Agent owns the issue list.",
];

const STYLE_GUIDE_TERMS = [
  {
    pattern: /\bKP\b/g,
    title: "Internal acronym used in customer-facing copy",
    detail: "The KP style guide says not to use internally created acronyms in external communications, such as KP. Use Kaiser Permanente unless the acronym is part of approved source content.",
  },
  {
    pattern: /\bcustomer service\b/gi,
    title: "Use member-services terminology",
    detail: "The QA and Proofreading Overview lists Member services and Member Service Contact Center as preferred proposal terminology, not customer service.",
  },
  {
    pattern: /\band\/or\b/gi,
    title: "Avoid and/or phrasing",
    detail: "The KP style guide says to avoid and/or whenever possible because it feels stiff and works against the recommended conversational tone.",
  },
];

function addIssue(issues, severity, category, title, detail, evidence = []) {
  issues.push({ severity, category, title, detail, evidence: evidence.slice(0, 3) });
}

function snippets(text, regex, limit = 3) {
  const matches = [];
  let match;
  const global = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
  while ((match = global.exec(text)) && matches.length < limit) {
    const start = Math.max(0, match.index - 45);
    const end = Math.min(text.length, match.index + match[0].length + 80);
    matches.push(text.slice(start, end).replace(/\s+/g, " ").trim());
  }
  return matches;
}

function hasCitationSignal(text) {
  return /\b(source:|according to|cited|citation|footnote|endnote|accessed|published|journal|study|survey|report|research|data from|per\s+(?:research|studies|study|report))\b|\[\d+\]|\(\d{4}\)|\^\d+|(?:^|\n)\s*(?:\*|\d+)\s*[A-Z][^\n]*(?:,|\.)\s*(?:\d{4}|accessed)/i.test(text);
}

function stripFileNameHeaders(text, fileNames) {
  return fileNames.reduce((next, name) => next.replace(new RegExp(`(^|\\n)${esc(name)}\\n`, "g"), "$1"), text);
}

function readinessScore(counts) {
  const highDeduction = Math.min(36, counts.high * 15);
  const mediumDeduction = Math.min(36, counts.medium * 6);
  const lowDeduction = Math.min(12, Math.max(0, counts.low - 1) * 2);
  return {
    score: Math.max(0, Math.min(100, 100 - highDeduction - mediumDeduction - lowDeduction)),
    deductions: { high: highDeduction, medium: mediumDeduction, low: lowDeduction },
  };
}

function detectAudienceSignals(text) {
  const signals = [];
  if (/renewal|rfr/i.test(text)) signals.push("Renewal");
  if (/new sale|new business|prospect/i.test(text)) signals.push("New Sales/Prospect");
  if (/public sector|county|city of|school district|government/i.test(text)) signals.push("Public Sector");
  if (/broker|consultant|mercer|aon|wtw|lockton/i.test(text)) signals.push("Broker/consultant audience");
  return uniq(signals);
}

function cleanQaValue(value = "") {
  const text = String(value || "").trim();
  if (/^\(?\s*(none|no response|not provided)\s*\)?$/i.test(text)) return "";
  return text;
}

function extractStructuredQaItems(text = "") {
  const lines = String(text || "").split(/\r?\n/);
  const items = [];
  let current = null;
  let active = null;

  const flush = () => {
    if (!current) return;
    current.responses = current.responses
      .map((response) => ({ ...response, value: cleanQaValue(response.value) }))
      .filter((response) => response.value);
    current.comments = cleanQaValue(current.comments);
    if (current.question || current.responses.length || current.comments) items.push(current);
    current = null;
    active = null;
  };

  for (const rawLine of lines) {
    const line = String(rawLine || "").trim();
    if (!line) continue;
    if (line === "---") {
      flush();
      continue;
    }
    if (line.startsWith("##")) continue;

    const qMatch = line.match(/^Q(\d+):\s*(.*)/i);
    const responseMatch = line.match(/^(\*+\s*)?(.*?response)\s*:\s*(.*)/i);
    const commentMatch = line.match(/^Comments:\s*(.*)/i);

    if (qMatch) {
      flush();
      current = { id: Number(qMatch[1]), question: qMatch[2].trim(), responses: [], comments: "" };
      active = "question";
    } else if (responseMatch && current) {
      current.responses.push({ label: responseMatch[2].trim(), value: responseMatch[3].trim() });
      active = "response";
    } else if (commentMatch && current) {
      current.comments = commentMatch[1].trim();
      active = "comments";
    } else if (current && active === "response" && current.responses.length) {
      const last = current.responses[current.responses.length - 1];
      last.value = last.value ? `${last.value}\n${line}` : line;
    } else if (current && active === "comments") {
      current.comments = current.comments ? `${current.comments}\n${line}` : line;
    } else if (current && active === "question") {
      current.question = current.question ? `${current.question} ${line}` : line;
    }
  }
  flush();
  return items;
}

function reviewableQaText(text = "") {
  const items = extractStructuredQaItems(text);
  if (!items.length) return { text, questionCount: Math.max(countMatches(text, /\?/g), countMatches(text, /(^|\n)\s*(?:Q\s*)?\d+[\.)\t ]/gi)) };

  const reviewText = items
    .flatMap((item) => [
      ...item.responses.map((response) => response.value),
      item.comments,
    ])
    .filter(Boolean)
    .join("\n\n");
  return { text: reviewText || text, questionCount: items.length };
}

export function runQaReview({ rawText, fileNames = [], parsedFiles = [] }) {
  const sourceText = rawText || "";
  const text = stripFileNameHeaders(sourceText, fileNames);
  const reviewable = reviewableQaText(text);
  const qaText = reviewable.text;
  const issues = [];
  const questionCount = reviewable.questionCount;
  const wordCount = qaText.split(/\s+/).filter(Boolean).length;
  const sectionNames = uniq(parsedFiles.flatMap((f) => f.sheetNames || []));

  const placeholderEvidence = snippets(qaText, /\b(TBD|TODO|PLACEHOLDER|INSERT|DRAFT ONLY|NEEDS UPDATE|XXX)\b|\[[^\]]*(insert|update|todo|tbd)[^\]]*\]/i);
  if (placeholderEvidence.length) {
    addIssue(issues, "High", "Readiness", "Placeholder or unfinished text detected", "QA guidance says responses entering QA should be in final-draft shape. These markers suggest the draft may not be ready.", placeholderEvidence);
  }

  const internalEvidence = snippets(qaText, /\b(internal use only|remove before (?:sending|submitting|submission)|do not send|do not include (?:in (?:final|customer|client)|with (?:proposal|response))|for kp internal|(?:^|\n)\s*(?:reviewer note|comment):|tracked changes)\b/i);
  if (internalEvidence.length) {
    addIssue(issues, "High", "Confidentiality", "Possible internal note or reviewer instruction", "Internal notes should not appear in customer-facing proposal responses.", internalEvidence);
  }

  const unsupported = parsedFiles.filter((f) => f.unsupported).map((f) => f.name);
  if (unsupported.length) {
    addIssue(issues, "High", "Parsing", "Some files could not be parsed locally", "Use LLM/backend parsing for PDF or Word files before relying on QA results.", unsupported);
  }

  const brokenEncoding = snippets(qaText, /�|\?{3,}|_{5,}|\.{6,}/);
  if (brokenEncoding.length) {
    addIssue(issues, "Medium", "Formatting", "Possible formatting or encoding artifacts", "The draft may contain broken characters, long blanks, or export artifacts that should be cleaned before submission.", brokenEncoding);
  }

  const doubleSpaceEvidence = snippets(qaText, /[.!?]\s{2,}\S/);
  if (doubleSpaceEvidence.length) {
    addIssue(issues, "Low", "Formatting", "Multiple spaces after punctuation", "The QA and Proofreading Overview says to use only one space after punctuation.", doubleSpaceEvidence);
  }

  if (/['\u2019]/.test(qaText) && /'/.test(qaText) && /\u2019/.test(qaText)) {
    addIssue(issues, "Low", "Formatting", "Mixed apostrophe styles", "The KP style guide says not to mix straight and smart apostrophes in the same website, application, or platform.", snippets(qaText, /(?:\w'\w|\w\u2019\w)/, 3));
  }

  STYLE_GUIDE_TERMS.forEach((rule) => {
    const evidence = snippets(qaText, rule.pattern);
    if (evidence.length) {
      addIssue(issues, "Medium", "Style guide terminology", rule.title, rule.detail, evidence);
    }
  });

  const passiveEvidence = snippets(qaText, /\b(?:is|are|was|were|be|been|being|will be|can be|should be)\s+\w+ed\b/i)
    .filter((evidence) => !/\b(?:are (?:designed|required|developed|used|established|provided)|is (?:designed|used|recommended|managed|required|included)|will be (?:provided|monitored|reviewed|announced|included)|can be (?:provided|used|reviewed))\b/i.test(evidence));
  if (passiveEvidence.length) {
    addIssue(issues, "Low", "Voice and tone", "Passive voice may weaken the response", "The QA and Proofreading Overview recommends a consistent, active voice and a conversational tone when possible.", passiveEvidence);
  }

  const statisticEvidence = snippets(qaText, /\b(?:\d+(?:\.\d+)?%|\$\s?\d[\d,]*(?:\.\d+)?|\d[\d,]+\s+(?:members|employees|patients|providers|physicians)|\d+(?:\.\d+)?\s+(?:times|percent|per\s+(?:member|employee|year)))/i);
  if (statisticEvidence.length && !hasCitationSignal(qaText)) {
    addIssue(issues, "Medium", "Citations", "Fact or statistic may need a source", "The KP citations guide says properly citing sources is key for fact-based writing, credibility, reputation protection, and legal/regulatory risk.", statisticEvidence);
  }

  const legalEvidence = snippets(qaText, /\b(guarantee|warrant|ensure compliance|fully compliant|will comply|no risk|always|never)\b/i);
  if (legalEvidence.length) {
    addIssue(issues, "Medium", "Compliance/legal", "Absolute or compliance-sensitive language", "Absolute commitments and compliance claims may need careful review or qualification.", legalEvidence);
  }

  const notApplicableEvidence = snippets(qaText, /\b(n\/a|not applicable|not available|not provided|unable to answer)\b/i);
  if (notApplicableEvidence.length) {
    addIssue(issues, "Low", "Completeness", "Non-answer language appears in the draft", "QA guidance says if a question cannot be answered yes, explain what can be provided and translate strengths into customer benefits.", notApplicableEvidence);
  }

  const years = uniq((qaText.match(/\b20\d{2}\b/g) || []));
  if (years.length > 3) {
    addIssue(issues, "Low", "Consistency", "Multiple years detected", "Check that plan year, renewal year, prior-year results, and effective dates are intentionally different.", years);
  }

  if (questionCount > 0 && wordCount / Math.max(questionCount, 1) < 20) {
    addIssue(issues, "Medium", "Completeness", "Responses may be too brief for question volume", "The draft has many question-like items relative to text volume. Confirm responses directly answer all parts.", [`${questionCount} question-like items`, `${wordCount} words`]);
  }

  if (!/kaiser permanente/i.test(qaText) && /kaiser/i.test(qaText)) {
    addIssue(issues, "Low", "Brand terminology", "Brand reference may be incomplete", "Check whether references should use full 'Kaiser Permanente' terminology per style guidance.", snippets(qaText, /\bkaiser\b/i));
  }

  if (!issues.length) {
    addIssue(issues, "Low", "Initial QA", "No major QA Review Agent issues detected", "The QA Review Agent did not find obvious placeholders, internal notes, or high-risk wording. Human QA is still required.", []);
  }

  const high = issues.filter((i) => i.severity === "High").length;
  const medium = issues.filter((i) => i.severity === "Medium").length;
  const low = issues.filter((i) => i.severity === "Low").length;
  const readiness = readinessScore({ high, medium, low });

  return {
    fileNames,
    sectionNames,
    questionCount,
    wordCount,
    audienceSignals: detectAudienceSignals(text),
    issues,
    counts: { high, medium, low },
    readiness: readiness.score,
    readinessDeductions: readiness.deductions,
    assumptions: QA_ASSUMPTIONS,
    rawText: sourceText,
  };
}

export function filterQaIssues(review, mode) {
  if (mode === "style") return review.issues.filter((i) => ["Style guide terminology", "Brand terminology", "Voice and tone", "Formatting", "Citations"].includes(i.category));
  if (mode === "brand") return review.issues.filter((i) => ["Style guide terminology", "Brand terminology", "Formatting", "Voice and tone"].includes(i.category));
  if (mode === "compliance") return review.issues.filter((i) => ["Compliance/legal", "Confidentiality"].includes(i.category));
  return review.issues;
}
