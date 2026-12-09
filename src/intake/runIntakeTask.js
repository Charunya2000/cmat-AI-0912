import { INTAKE_MODE } from "./config.js";
import { parseUploadedFiles } from "./fileParser.js";
import { answerCustomIntakeQuestion, extractWithIngestionApi } from "./llmClient.js";
import { parseAarpDemoProfile } from "./demoAarpParser.js";
import { extractWithLocalRules, normalizeProfile, normalizeMarkets, hasCanonicalMarket, scoreComplexity, detectRisks, recommendPC, recommendQA } from "./rulesEngine.js";
import { FULL_CAPACITY_SCORE } from "./referenceData.js";
import { summarizeIntake } from "./summarizer.js";

const COMPLEXITY_OVERRIDE_LOG_KEY = "cmat.intake.complexity-overrides";
function latestUserText(messages = []) { return [...messages].reverse().find((m) => m.role === "user")?.content?.toLowerCase() || ""; }
function latestUserContent(messages = []) { return [...messages].reverse().find((m) => m.role === "user")?.content || ""; }
function isSummaryRequest(text) { return /summar|overview|triage|intake summary|what did you find|tell me about (this|the rfp|the file|the document)/i.test(text); }
function isQuestionRequest(text) { return /^(why|how|what|when|where|who|can|could|should|would|explain|tell me|walk me|compare)\b/i.test(text) || text.includes("?"); }
function isDirectRecommendationRequest(text) { return /\b(recommend a pc|recommend pc|recommend a proposal consultant|recommend proposal consultant|assign pc|assign proposal consultant|recommended assignment|who should be assigned)\b/i.test(text) && !isQuestionRequest(text); }
function isDirectComplexityRequest(text) { return /\b(score complexity|complexity score|estimate complexity)\b/i.test(text) && !isQuestionRequest(text); }
function isDirectRiskRequest(text) { return /\b(show risks|show red flags|risk report|red flag report|flag risks)\b/i.test(text) && !isQuestionRequest(text); }
function isProceedWithAvailableInfo(text) { return /\b(proceed|continue|go ahead|use available|available information|available info|recommend anyway)\b/i.test(text); }
function isGreeting(text = "") { return /^\s*(hi|hello|hey|good\s+(morning|afternoon|evening)|how\s+(are|r)\s+(you|u)|how'?s\s+it\s+going)\b/i.test(text); }
function isOffTopicQuestion(text = "") { return /\b(weather|temperature|forecast|sports?|stock market|recipe|movie|music|news|tell me a joke|joke)\b/i.test(text); }
function isParameterUpdate(text) { return /\b(set|update|change|correct|add|provide|use|had|have)\b.*\b(client|market|region|location|lcoation|business line|opportunity|request type|due date|deadline|intake date|product|funding|response items|question count|question volume)\b/i.test(text) || /\b(client|market|markets|region|regions|location|locations|lcoation|business line|opportunity type|request type|due date|deadline|intake date|product|funding|response items|question count|question volume)\s*(is|as|to|was|were|=|:)/i.test(text); }
function hasPlaceholderValue(text = "") { return /\[[^\]]+\]|<[^>]+>|\byour\s+(market|region|business|opportunity|value|date|product)\b/i.test(text); }
function formatInvalidParameterPrompt(text = "") {
  const field = /market|region|location|lcoation/i.test(text) ? "market / region"
    : /business/i.test(text) ? "business line"
    : /opportunity/i.test(text) ? "opportunity type"
    : /request type/i.test(text) ? "request type"
    : /product|funding/i.test(text) ? "product / funding type"
    : /intake date/i.test(text) ? "intake date"
    : "field";
  const examples = {
    "market / region": ["Update market / region to California", "Update market / region to Colorado"],
    "business line": ["Update business line to Large Group", "Update business line to National Accounts"],
    "opportunity type": ["Update opportunity type to Renewal", "Update opportunity type to New business"],
    "request type": ["Update request type to RFP", "Update request type to RFR"],
    "product / funding type": ["Update product / funding type to Fully insured medical", "Update product / funding type to Self-funded medical"],
    "intake date": ["Update intake date to 2027-02-22"],
    field: ["Update field to the actual value"],
  };
  return `**I need the actual ${field} value before I recalculate.**\n\nPlease send it like this:\n${examples[field].map((example) => `- ${example}`).join("\n")}\n\nI will recalculate the recommendation as soon as you provide the real value.`;
}
function nextPrompts(...items) {
  return `\n\n**Suggested next prompts**\n${items.map((item) => `- ${item}`).join("\n")}`;
}
function formatGreetingResponse() {
  return "I'm doing well and ready to help with KP CMAT RFP intake and assignment work.\n\nHow can I help? Please upload an RFP, RFI, or RFR file, then I can summarize it, score complexity, flag risks, or recommend a Proposal Consultant.";
}
function formatOutOfScopeResponse() {
  return `I am trained only to answer KP CMAT RFP related enquiries.\n\nPlease upload an RFP, RFI, or RFR file, or ask a CMAT intake, assignment, complexity, risk, or proposal-response question.`;
}
function isMissing(value) {
  if (Array.isArray(value)) {
    const cleanValues = value.map((v) => String(v || "").trim()).filter(Boolean);
    return !cleanValues.length || cleanValues.some((v) => /not detected|unknown|not available/i.test(v));
  }
  return !value || /not detected|unknown|not available/i.test(String(value));
}
function isWeakClassificationValue(value, weakPatterns = []) {
  return isMissing(value) || weakPatterns.some((pattern) => pattern.test(String(value || "")));
}
function cleanList(value) {
  if (Array.isArray(value)) return value.flatMap(cleanList);
  if (value && typeof value === "object") return Object.values(value).flatMap(cleanList);
  return [value].map((item) => String(item || "").trim()).filter(Boolean);
}
function hasRecognizedMarket(value) {
  return hasCanonicalMarket(value);
}
function displayMarkets(value) {
  const markets = normalizeMarkets(value);
  return markets.length ? markets.join(", ") : "Not detected";
}
function toIsoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
function applyDemoDateDefaults(profile) {
  const today = new Date();
  const defaults = [];
  const next = { ...profile };
  if (isMissing(next.intakeDate)) {
    next.intakeDate = toIsoDate(today);
    defaults.push(`Intake date defaulted to today (${next.intakeDate})`);
  }
  return defaults.length ? { ...next, demoDateDefaults: defaults } : profile;
}
function missingCriticalClassificationFields(profile) {
  return [
    { key: "markets", label: "Market / location", value: displayMarkets(profile.markets), missing: isMissing(profile.markets) || !hasRecognizedMarket(profile.markets) },
    { key: "businessLine", label: "Business type / line", value: profile.businessLine, missing: isWeakClassificationValue(profile.businessLine, [/market-specific\s*\/\s*unknown/i, /^fully insured medical/i, /^self-funded/i]) },
    { key: "opportunityType", label: "Opportunity type", value: profile.opportunityType, missing: isWeakClassificationValue(profile.opportunityType, [/^other$/i]) },
    { key: "requestType", label: "Request type", value: profile.requestType, missing: isWeakClassificationValue(profile.requestType, [/questionnaire\s*\/\s*intake request/i]) },
    { key: "product", label: "Product / funding type", value: profile.product, missing: isMissing(profile.product) },
  ].filter((field) => field.missing);
}
function promptForClassificationField(field) {
  const prompts = {
    markets: "Update market region to [actual market]",
    businessLine: "Update business line to [actual business type]",
    opportunityType: "Update opportunity type to [actual opportunity type]",
    requestType: "Update request type to [actual request type]",
    product: "Update product/funding type to [actual product or funding type]",
  };
  return prompts[field.key];
}
function formatClassificationPrompt(profile, missingFields) {
  const markets = displayMarkets(profile.markets);
  const detected = [
    `- **Client / Group**: ${profile.client}`,
    `- **Request type**: ${profile.requestType}`,
    `- **Markets / Regions**: ${markets}`,
    `- **Business type / line**: ${profile.businessLine}`,
    `- **Opportunity type**: ${profile.opportunityType}`,
    `- **Product / funding type**: ${profile.product || "Not detected"}`,
  ].join("\n");
  const prompts = [...new Set(missingFields.map(promptForClassificationField).filter(Boolean))];
  if (missingFields.length) prompts.push("Proceed with available information");
  return `**I need a little more classification detail before I recommend a Proposal Consultant.**\n\nMissing or weak fields:\n${missingFields.map((field) => `- **${field.label}**`).join("\n")}\n\n**Detected so far**\n${detected}\n\nPlease provide the missing details for a better recommendation, or choose to proceed with the information I have.\n\n**Suggested next prompts**\n${prompts.map((prompt) => `- ${prompt}`).join("\n")}`;
}
function contextPrompts({ profile, complexity, risks, rec, mode = "general" }) {
  const prompts = [];
  if (mode === "recommendation") {
    // Keep QA recommendation at the top so it remains visible when UI prompt count is capped.
    prompts.push("Recommend a QA resource for this RFP");
  }
  missingCriticalClassificationFields(profile).forEach((field) => {
    const prompt = promptForClassificationField(field);
    if (prompt) prompts.push(prompt);
  });
  if (rec?.excludedLogic?.length) prompts.push("Show excluded scoring inputs");
  if (rec?.alternatives?.[0]) prompts.push(`Compare ${rec.recommended.name} vs ${rec.alternatives[0].name}`);
  if (rec?.recommended) prompts.push("Explain the assignment rationale in simple terms");
  if (rec?.ptoWindowUsed) prompts.push("Explain the PTO and availability impact");
  if ((complexity?.level || 0) >= 3) prompts.push(`Explain why complexity is Level ${complexity.level}`);
  if ((profile.estimatedResponseItems || profile.questionVolume || 0) > (profile.literalQuestionMarks || 0)) prompts.push("Explain response-item count");
  if (risks?.some((r) => r.severity === "High")) prompts.push("What should I fix before assigning?");
  if (mode === "recommendation") prompts.push("Score complexity (1-5)");
  if (mode !== "risks") prompts.push("Flag risks and red flags");
  if (mode !== "recommendation") prompts.push("Recommend a Proposal Consultant for this RFP");
  prompts.push("Summarize the content");
  return [...new Set(prompts)];
}
function isDirectQaRequest(text = "") { return /\b(recommend a qa|recommend qa|recommend a qa resource|recommend qa resource|assign qa|assign qa resource|qa assignment|qa recommendation|who should be the qa)\b/i.test(text); }
function isComplexityOverrideReportRequest(text = "") {
  return /\b(override analytics|override report|override summary|show overrides|complexity override)\b/i.test(text)
    && /\b(show|view|report|summary|analytics|history)\b/i.test(text);
}
function isComplexityOverrideRequest(text = "") {
  return /\b(override|set|change|update|adjust)\b[^\n]*\bcomplexity\b/i.test(text)
    && /\b(level\s*)?[1-5]\b/i.test(text);
}
function readComplexityOverride(text = "") {
  const fromAction = text.match(/\b(?:override|set|change|update|adjust)\b[^\n]*\bcomplexity\b[^\n]*\b(?:level\s*)?([1-5])\b/i);
  const fromAssignment = text.match(/\bcomplexity\b[^\n]*\b(?:to|as|=)\s*(?:level\s*)?([1-5])\b/i);
  const level = Number((fromAction || fromAssignment)?.[1]);
  if (!Number.isFinite(level) || level < 1 || level > 5) return null;
  const reasonMatch = text.match(/\b(?:because|reason|rationale)\b\s*[:\-]?\s*(.+)$/i);
  return {
    level,
    reason: reasonMatch?.[1]?.trim() || "User override from chat.",
  };
}
function applyComplexityOverride(complexity, override) {
  if (!override) return complexity;
  if (complexity.level === override.level) {
    return {
      ...complexity,
      overrideApplied: false,
      overrideRequested: true,
      overrideLevel: override.level,
      overrideReason: override.reason,
      computedLevel: complexity.level,
    };
  }
  return {
    ...complexity,
    computedLevel: complexity.level,
    level: override.level,
    overrideApplied: true,
    overrideRequested: true,
    overrideLevel: override.level,
    overrideReason: override.reason,
  };
}
function persistComplexityOverride(event) {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const existing = JSON.parse(window.localStorage.getItem(COMPLEXITY_OVERRIDE_LOG_KEY) || "[]");
    const next = [event, ...existing].slice(0, 200);
    window.localStorage.setItem(COMPLEXITY_OVERRIDE_LOG_KEY, JSON.stringify(next));
  } catch (error) {
    console.warn("Failed to persist complexity override event", error);
  }
}
function formatComplexityOverrideReport() {
  if (typeof window === "undefined" || !window.localStorage) {
    return "**Complexity Override Analytics**\n\nOverride analytics are unavailable in this environment.";
  }
  try {
    const events = JSON.parse(window.localStorage.getItem(COMPLEXITY_OVERRIDE_LOG_KEY) || "[]");
    if (!Array.isArray(events) || !events.length) {
      return "**Complexity Override Analytics**\n\nNo override events have been captured yet.";
    }
    const byLevel = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
    const byShift = {};
    let changedCount = 0;
    events.forEach((event) => {
      const toLevel = String(event?.toLevel || "");
      if (byLevel[toLevel] != null) byLevel[toLevel] += 1;
      const fromLevel = String(event?.fromLevel || "?");
      const shiftKey = `${fromLevel}→${toLevel || "?"}`;
      byShift[shiftKey] = (byShift[shiftKey] || 0) + 1;
      if (event?.fromLevel !== event?.toLevel) changedCount += 1;
    });
    const topShifts = Object.entries(byShift)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([shift, count]) => `- ${shift}: ${count}`)
      .join("\n");
    const recent = events.slice(0, 5).map((event) => {
      const stamp = event?.timestamp ? String(event.timestamp).slice(0, 10) : "Unknown date";
      const client = event?.client || "Unknown client";
      const reason = event?.reason || "No reason provided";
      return `- ${stamp}: ${client} (${event?.fromLevel || "?"}→${event?.toLevel || "?"}) — ${reason}`;
    }).join("\n");
    const changedRate = ((changedCount / events.length) * 100).toFixed(1);
    return `**Complexity Override Analytics**\n\n- **Total override events**: ${events.length}\n- **Level changed events**: ${changedCount} (${changedRate}%)\n- **Target levels**: L1 ${byLevel["1"]}, L2 ${byLevel["2"]}, L3 ${byLevel["3"]}, L4 ${byLevel["4"]}, L5 ${byLevel["5"]}\n\n**Most common level shifts**\n${topShifts || "- None"}\n\n**Most recent overrides**\n${recent}`;
  } catch (error) {
    console.warn("Failed to read complexity override analytics", error);
    return "**Complexity Override Analytics**\n\nI could not read override analytics from storage.";
  }
}
function cleanOverrideValue(value = "") {
  return value
    .replace(/[.!?].*$/g, "")
    .replace(/\b(recommend|score|flag|summarize|compare)\b.*$/i, "")
    .replace(/\bfor\s+(pto|scoring|recommendation|assignment)\b.*$/i, "")
    .replace(/\bonly\b/gi, "")
    .trim();
}
function readOverride(text, labels) {
  const labelPattern = labels.join("|");
  const match = text.match(new RegExp(`(?:set|update|change|correct|add|provide|use|had|have)?\\s*(?:the\\s*)?(?:${labelPattern})\\s*(?:is|as|to|was|were|=|:)\\s*([^\\n]+)`, "i"));
  return match ? cleanOverrideValue(match[1]) : null;
}
function readUserOverridesFromText(text = "") {
  const overrides = {};
  const client = readOverride(text, ["client", "client group", "group"]);
  const requestType = readOverride(text, ["request type", "request"]);
  const markets = readOverride(text, ["market region", "markets", "market", "regions", "region", "locations", "location", "lcoation"]);
  const businessLine = readOverride(text, ["business line", "business"]);
  const opportunityType = readOverride(text, ["opportunity type", "opportunity"]);
  const product = readOverride(text, ["product", "funding", "funding type", "product funding", "product / funding type"]);
  const dueDate = readOverride(text, ["due date", "deadline"]);
  const intakeDate = readOverride(text, ["intake date"]);
  const responseItems = readOverride(text, ["estimated response items", "response items", "question volume", "question count"]);
  if (client && !hasPlaceholderValue(client)) overrides.client = client;
  if (requestType && !hasPlaceholderValue(requestType)) overrides.requestType = requestType;
  if (markets && !hasPlaceholderValue(markets)) overrides.markets = markets.split(/,| and /i).map((m) => m.trim()).filter(Boolean);
  if (businessLine && !hasPlaceholderValue(businessLine)) overrides.businessLine = businessLine;
  if (opportunityType && !hasPlaceholderValue(opportunityType)) overrides.opportunityType = opportunityType;
  if (product && !hasPlaceholderValue(product)) overrides.product = product;
  if (dueDate && !hasPlaceholderValue(dueDate)) overrides.dueDate = dueDate;
  if (intakeDate && !hasPlaceholderValue(intakeDate)) overrides.intakeDate = intakeDate;
  if (responseItems && Number.isFinite(Number(responseItems))) {
    overrides.estimatedResponseItems = Number(responseItems);
    overrides.questionVolume = Number(responseItems);
    overrides.questionCountRationale = "Updated by the user in chat.";
  }
  return overrides;
}
function hasUsableParameterUpdate(text = "") {
  return Object.keys(readUserOverridesFromText(text)).length > 0;
}
function applyUserOverrides(profile, messages = []) {
  const overrides = {};
  messages.filter((m) => m.role === "user").forEach((m) => {
    Object.assign(overrides, readUserOverridesFromText(m.content || ""));
  });
  const overriddenFields = Object.keys(overrides);
  const next = { ...profile, ...overrides };
  if (overrides.markets) {
    const validMarkets = normalizeMarkets(overrides.markets);
    next.markets = validMarkets.length ? validMarkets : ["Not detected"];
    next.marketOverrideProvided = true;
    next.multiMarket = validMarkets.filter((m) => !["KPOJ", "FEHB"].includes(m)).length >= 2 || validMarkets.includes("Multi-State");
  }
  return overriddenFields.length ? { ...next, userOverrides: overriddenFields } : profile;
}
function formatLlmOffOptions(profile) {
  return `**LLM custom answers are currently off.**\n\nI can still use the assignment agent and the extracted/local file information. Try one of these supported options:\n\n- **Recommend a Proposal Consultant for this RFP**\n- **Score complexity**\n- **Show risks / red flags**\n- **Summarize intake**\n\n**Available local fields**\n- Client / Group: ${profile.client}\n- Request type: ${profile.requestType}\n- Markets / Regions: ${displayMarkets(profile.markets)}\n- Business line: ${profile.businessLine}\n- Opportunity type: ${profile.opportunityType}\n- Product: ${profile.product || "Not detected"}\n- Question volume estimate: ${profile.questionVolume}\n\nTurn **LLM On** for custom natural-language questions like “explain this in layman's terms” or “what should I tell the intake team?”`;
}
function questionVolumeText(profile) {
  return `- **Visible question marks**: ${profile.literalQuestionMarks ?? "Not counted"}\n- **Estimated response items used for scoring**: ${profile.estimatedResponseItems ?? profile.questionVolume}\n- **Why they differ**: ${profile.questionCountRationale || "Some rows require responses even when they do not end with a question mark."}`;
}
function complexityScoringBasisText(profile, complexity) {
  const basis = complexity.scoringBasis || {};
  const contentEvidence = basis.content?.evidence?.length ? basis.content.evidence.join(", ") : "No explicit content signal found";
  const volumeThresholds = basis.volume?.thresholds || [25, 50, 100, 200];
  const volumeBucket = basis.volume?.bucket || "N/A";
  const opportunityValue = basis.opportunity?.value || profile.opportunityType || "Not detected";
  const opportunityBusiness = basis.opportunity?.businessLine || profile.businessLine || "Not detected";
  const additionalEvidence = basis.additional?.evidence?.length ? basis.additional.evidence.join("; ") : "No additional operational signal found";
  const weights = basis.weights || { content: 0.4, volume: 0.3, opportunity: 0.2, additional: 0.1 };
  return `**Complexity Scoring Basis (AI-Assisted Rules Engine)**\n[[dropdown:Content Basis (Score ${complexity.contentScore}/5)]]\n- Basis summary: ${complexity.contentComplexityReason}\n- Rule applied: ${basis.content?.rule || "Standard content rule"}\n- Detected evidence: ${contentEvidence}\n[[/dropdown]]\n[[dropdown:Volume Basis (Score ${complexity.volumeScore}/5)]]\n- Basis summary: ${profile.questionVolume} estimated response items\n- Threshold bands: L1 <= ${volumeThresholds[0]}, L2 <= ${volumeThresholds[1]}, L3 <= ${volumeThresholds[2]}, L4 <= ${volumeThresholds[3]}, L5 > ${volumeThresholds[3]}\n- Matched band: ${volumeBucket}\n[[/dropdown]]\n[[dropdown:Opportunity Basis (Score ${complexity.opportunityScore}/5)]]\n- Basis summary: ${opportunityValue} / ${opportunityBusiness}\n- Rule applied: ${basis.opportunity?.rule || "Default opportunity mapping"}\n[[/dropdown]]\n[[dropdown:Operational Basis (Score ${complexity.additionalScore}/5)]]\n- Rule applied: ${basis.additional?.rule || "Default operational mapping"}\n- Detected evidence: ${additionalEvidence}\n[[/dropdown]]\n[[dropdown:Final Scoring Method]]\n- Formula: (${complexity.contentScore} × ${weights.content}) + (${complexity.volumeScore} × ${weights.volume}) + (${complexity.opportunityScore} × ${weights.opportunity}) + (${complexity.additionalScore} × ${weights.additional})\n- Weighted result: ${complexity.weighted.toFixed(2)}\n- Final complexity level: ${complexity.computedLevel ?? complexity.level}\n[[/dropdown]]`;
}
function overrideText(profile) {
  return profile.userOverrides?.length ? `\n\n**User-updated fields used**\n${profile.userOverrides.map((f) => `- ${f}`).join("\n")}` : "";
}
function demoDateDefaultText(profile) {
  if (!profile.demoDateDefaults?.length) return "";
  const parts = [];
  if (!isMissing(profile.intakeDate)) parts.push(`Intake ${profile.intakeDate}`);
  return parts.length ? `\n- **Dates**: ${parts.join("; ")}.` : "";
}
function formatComplexity(profile, c, risks = [], rec = null) { return `**Estimated Complexity: Level ${c.level}**\n\n**Score breakdown**\n- **Content Complexity**: ${c.contentScore} / 5\n  - ${c.contentComplexityReason}\n- **Volume of Questions**: ${c.volumeScore} / 5 — based on ${profile.questionVolume} estimated response items\n- **Opportunity Type**: ${c.opportunityScore} / 5 — ${profile.opportunityType}\n- **Additional Factors**: ${c.additionalScore} / 5\n\n${complexityScoringBasisText(profile, c)}\n\n**Question count transparency**\n${questionVolumeText(profile)}\n\n**Weighted score**\n(${c.contentScore} × 0.4) + (${c.volumeScore} × 0.3) + (${c.opportunityScore} × 0.2) + (${c.additionalScore} × 0.1) = **${c.weighted.toFixed(2)} → Level ${c.computedLevel ?? c.level}**${overrideText(profile)}${nextPrompts(...contextPrompts({ profile, complexity: c, risks, rec, mode: "complexity" }))}`; }
function formatRisks(risks) { const order = ["High", "Medium", "Low"]; return `**Risks and Red Flags**\n\n${order.map((s) => { const items = risks.filter((r) => r.severity === s); if (!items.length) return ""; return `**${s} severity**\n${items.map((r) => `- **${r.title}**: ${r.detail}`).join("\n")}`; }).filter(Boolean).join("\n\n")}\n\n**Recommended next step**\nConfirm high-severity items before final assignment. For Level 4–5 work, route to intake lead or huddle for validation.`; }
function pcLine(pc, label) {
  if (!pc) return `- **${label}**: Not required`;
  const cap = pc.capacityScore != null ? `${pc.capacityScore} / 37 (higher = more loaded)` : "Not in capacity snapshot";
  const pto = pc.ptoWindowUsed ? (pc.ptoConflicts?.length ? pc.ptoConflicts.map((p) => `${p[2]} ${p[0]} to ${p[1]}`).join("; ") : "None in assignment window") : "Not used because the full assignment window was not available";
  const skills = pc.matchedSkills?.length ? pc.matchedSkills.join(", ") : "No direct skill tag match";
  return `- **${label}**: ${pc.name} (fit score ${pc.score}%, Level ${pc.level}, ${pc.capsule})\n  - Capacity: ${cap}; active projects: ${pc.activeProjects ?? "N/A"}; avg complexity: ${pc.avgComplexity ?? "N/A"}\n  - PTO: ${pto}\n  - Matched skills: ${skills}`;
}
function scoreDriverText(pc) {
  if (!pc?.scoreBreakdown) return "score details were not available";
  const b = pc.scoreBreakdown;
  const pto = b.ptoFit == null ? "PTO not used" : `PTO ${b.ptoFit}/15`;
  return `level fit ${b.levelFit}/25, skill fit ${b.skillFit}/25, capacity ${b.capacityFit}/20, ${pto}, workload ${b.workloadFit}/5, history ${b.historyFit}/10`;
}
function simpleSelectionReason(pc, alternatives = []) {
  if (!pc) return "No PC could be selected from the eligible pool.";
  const b = pc.scoreBreakdown || {};
  const reasons = [];
  if ((b.skillFit || 0) >= 24) reasons.push(`matched the important skills for this request${pc.matchedSkills?.length ? ` (${pc.matchedSkills.join(", ")})` : ""}`);
  else if (pc.matchedSkills?.length) reasons.push(`had relevant matching skills (${pc.matchedSkills.join(", ")})`);
  if (pc.capacityScore != null && (b.capacityFit || 0) >= 10) reasons.push(`has a lighter capacity load than many alternatives (${pc.capacityScore}/37, where higher means busier)`);
  if ((b.workloadFit || 0) >= 3) reasons.push(`has a manageable active workload (${pc.activeProjects ?? "N/A"} active project${pc.activeProjects === 1 ? "" : "s"})`);
  if ((b.historyFit || 0) >= 7) reasons.push("has strong prior lead history in the historical workload data");
  if ((b.ptoFit || 0) === 15) reasons.push("has no PTO conflict in the assignment window");
  if (!reasons.length) reasons.push("had the best combined score after comparing level, skills, capacity, workload, PTO, and history");
  const closest = alternatives?.[0];
  const comparison = closest ? `\n\n**Closest comparison**\n- ${pc.name}: ${pc.score}%\n- ${closest.name}: ${closest.score}%\n\nIn simple terms, ${pc.name} came out ahead because the combined fit was stronger, not because of one single factor.` : "";
  return `${reasons.map((r) => `- ${r}`).join("\n")}${comparison}`;
}
function availabilitySummary(pc) {
  if (!pc?.ptoWindowUsed) return "PTO was not scored because the assignment window was incomplete.";
  if (pc.ptoConflicts?.length) return `PTO conflict found: ${pc.ptoConflicts.map((p) => `${p[2]} ${p[0]} to ${p[1]}`).join("; ")}.`;
  return "No PTO conflict in the assignment window.";
}
function plainPcRationale(pc, role = "lead") {
  if (!pc) return "- No PC was selected for this role.";
  const b = pc.scoreBreakdown || {};
  const reasons = [];
  if (pc.matchedSkills?.length) reasons.push(`${pc.name} matched the request profile: ${pc.matchedSkills.slice(0, 5).join(", ")}.`);
  if ((b.levelFit || 0) > 0) reasons.push(`${pc.name}'s PC level fits the estimated complexity for this work.`);
  if (pc.capacityScore != null) reasons.push(`${pc.name}'s capacity score is ${pc.capacityScore}/37, where a lower number means less loaded.`);
  if (pc.activeProjects != null) reasons.push(`${pc.name} currently has ${pc.activeProjects} active project${pc.activeProjects === 1 ? "" : "s"}.`);
  if (role === "support" && (b.historyFit || 0) >= 7) reasons.push(`${pc.name} has strong prior support history in the workload data.`);
  else if (role === "lead" && (b.historyFit || 0) >= 7) reasons.push(`${pc.name} has strong prior lead history in the workload data.`);
  reasons.push(availabilitySummary(pc));
  return reasons.map((reason) => `- ${reason}`).join("\n");
}
function supportNeedReason(profile, complexity) {
  const reasons = [];
  if (complexity.level >= 3) reasons.push(`complexity is Level ${complexity.level}`);
  if (profile.multiMarket) reasons.push(`the request spans multiple markets (${displayMarkets(profile.markets)})`);
  if ((profile.questionVolume || 0) > 50) reasons.push(`${profile.questionVolume} estimated response items need review`);
  return reasons.length ? `Support is recommended because ${reasons.join("; ")}.` : "Support is not required based on the current complexity, market, and volume signals.";
}
function recommendationFactorsText(profile, complexity, rec) {
  const marketTags = rec.marketTags?.length ? rec.marketTags.join(", ") : "no specific market tag";
  const pto = rec.ptoWindowUsed
    ? rec.assignmentWindow.internalPtoWindowUsed
      ? "PTO was scored using an internal 3-week availability window."
      : "PTO was scored using the detected assignment window."
    : "PTO was not scored because the full assignment window was incomplete.";
  return [
    `- **Request fit**: ${displayMarkets(profile.markets)}; ${profile.businessLine}; ${profile.opportunityType}; ${profile.product || "Not detected"}.`,
    rec.sourceRoute?.detail ? `- **Source routing**: ${rec.sourceRoute.detail}` : null,
    `- **Eligibility**: Level ${rec.eligibleLevels.join(" or ")} PCs with ${marketTags} alignment were considered.`,
    `- **Workload**: Capacity score, active project count, and average complexity were included.`,
    `- **Availability**: ${pto}`,
    `- **History**: Prior lead/support assignment history is scored separately for the lead and support roles.`,
  ].filter(Boolean).join("\n");
}
function briefAlternateReason(pc) {
  if (!pc) return "score details were not available";
  const reasons = [];
  if (pc.matchedSkills?.length) reasons.push(`matched ${pc.matchedSkills.slice(0, 3).join(", ")}`);
  if (pc.capacityScore != null) {
    const capacity = `capacity ${pc.capacityScore}/${FULL_CAPACITY_SCORE}`;
    reasons.push(pc.capacityScore >= FULL_CAPACITY_SCORE ? `${capacity} (full now; alternate only if capacity frees up)` : capacity);
  }
  if (pc.activeProjects != null) reasons.push(`${pc.activeProjects} active project${pc.activeProjects === 1 ? "" : "s"}`);
  if (pc.ptoWindowUsed) reasons.push(pc.ptoConflicts?.length ? `PTO conflict: ${pc.ptoConflicts.map((p) => `${p[0]} to ${p[1]}`).join("; ")}` : "no PTO conflict");
  return reasons.length ? reasons.join("; ") : "close overall fit across available scoring inputs";
}
function alternatePcText(rec) {
  const alternatives = rec.alternatives?.slice(0, 3) || [];
  if (!alternatives.length) return "\n\n**Alternate PCs**\n- No close alternate PCs were identified from the eligible pool.";
  return `\n\n**Alternate PCs**\n${alternatives.map((pc) => `- **${pc.name}** (${pc.capsule}, ${pc.score}%): ${briefAlternateReason(pc)}.`).join("\n")}`;
}
function possessiveName(name = "") {
  if (!name) return "the selected capsule";
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}
function recommendationContextLine(profile, rec) {
  const pc = rec.recommended;
  if (!pc) return "";
  const markets = displayMarkets(profile.markets);
  const team = pc.teamLead ? `${possessiveName(pc.teamLead)} team` : `${pc.capsule} team`;
  return `> This request is for ${markets}, so I’m selecting from ${team} (${pc.capsule}) based on the strongest scored fit.`;
}
function conciseSelectionReason(pc) {
  if (!pc) return "no eligible Proposal Consultant could be selected";
  const parts = [];
  if (pc.matchedSkills?.length) parts.push(`matched skills (${pc.matchedSkills.slice(0, 3).join(", ")})`);
  if (pc.capacityScore != null) parts.push(`capacity ${pc.capacityScore}/37`);
  if (pc.activeProjects != null) parts.push(`${pc.activeProjects} active project${pc.activeProjects === 1 ? "" : "s"}`);
  return parts.length ? parts.join("; ") : "best combined fit across available scoring inputs";
}
function blockingWarningText(rec) {
  if (!rec.blockingWarnings?.length) return "";
  return `\n\n**Blocking / special handling notes**\n${rec.blockingWarnings.map((warning) => `- **${warning.title}**: ${warning.detail}`).join("\n")}`;
}
function bobAssignmentText(rec) {
  const bob = rec.bobAssignment;
  if (!bob) return "";
  const owner = bob.pctLead || bob.leadPc || "Not listed";
  return `\n\n**Book of Business reference**\n- **Matched source**: ${bob.sourceSheet}\n- **Confidence**: ${bob.confidence} (${bob.matchScore})\n- **Matched client**: ${bob.displayName || bob.proposalName}\n- **Preassigned owner**: ${owner}`;
}
function plainQaRationale(qa, complexity, role = "lead") {
  if (!qa) return "- No QA resource was selected for this role.";
  const b = qa.scoreBreakdown || {};
  const reasons = [];
  if (qa.matchedSkills?.length) reasons.push(`${qa.name} matched the request profile: ${qa.matchedSkills.slice(0, 5).join(", ")}.`);
  if ((b.levelFit || 0) > 0) reasons.push(`${qa.name}'s QA level aligns to the complexity requirement (Level ${complexity.level}).`);
  if (qa.capacityScore != null) reasons.push(`${qa.name}'s capacity score is ${qa.capacityScore}/37, where a lower number means less loaded.`);
  if (qa.activeProjects != null) reasons.push(`${qa.name} currently has ${qa.activeProjects} active project${qa.activeProjects === 1 ? "" : "s"}.`);
  if (role === "support" && (b.historyFit || 0) >= 7) reasons.push(`${qa.name} has strong prior support history in the workload data.`);
  else if (role === "lead" && (b.historyFit || 0) >= 7) reasons.push(`${qa.name} has strong prior lead history in the workload data.`);
  reasons.push(availabilitySummary(qa));
  return reasons.map((reason) => `- ${reason}`).join("\n");
}
function formatQaRecommendation(profile, complexity, qaRec) {
  if (!qaRec || !qaRec.recommended) {
    return "**QA Resource**\nNo QA reviewer could be selected from the eligible pool.";
  }
  return `**QA Resource**\n- **Primary**: ${qaRec.recommended.name} (Level ${qaRec.recommended.level}, ${qaRec.recommended.capsule}) — fit score ${qaRec.recommended.score}%\n${qaRec.support ? `- **Support**: ${qaRec.support.name} (Level ${qaRec.support.level}, ${qaRec.support.capsule}) — fit score ${qaRec.support.score}%\n` : ""}(QA level is one level higher than PC to ensure senior review)\n\n**Rationale for choosing ${qaRec.recommended.name}**\n${plainQaRationale(qaRec.recommended, complexity, "lead")}${qaRec.support ? `\n\n**Rationale for choosing ${qaRec.support.name} as support**\n${plainQaRationale(qaRec.support, complexity, "support")}` : ""}`;
}
function formatRecommendation(profile, complexity, rec, qaRec = null, ruleConfig = null) {
  if (rec.status === "blocked") {
    return `**Assignment blocked: ${rec.reason.title}**\n\n${rec.reason.detail}\n\n**Classification used**\n- **Client / Group**: ${profile.client}\n- **Request type**: ${profile.requestType}\n- **Markets / Regions**: ${displayMarkets(profile.markets)}\n- **Business line**: ${profile.businessLine}\n- **Opportunity type**: ${profile.opportunityType}\n- **Complexity**: Level ${complexity.level}\n- **Assignment window**: ${rec.assignmentWindow.start} to ${rec.assignmentWindow.end}\n\n**Next step**\nRoute this through the required BOB, Director, or huddle process instead of assigning from the open PC pool.`;
  }
  const alt = rec.alternatives?.[0];
  const excluded = rec.excludedLogic?.length ? "PTO/date excluded" : "No exclusions";
  return `${recommendationContextLine(profile, rec)}\n\n**Recommended Proposal Consultant: ${rec.recommended.name}**\n- **Capsule**: ${rec.recommended.capsule}.\n- **Why**: ${conciseSelectionReason(rec.recommended)}.\n- **Fit**: ${rec.recommended.score}%${alt ? ` vs ${alt.name} ${alt.score}%` : ""}.\n  - **Inputs**: ${displayMarkets(profile.markets)}; ${profile.businessLine}; ${profile.opportunityType}; Level ${complexity.level}; ${profile.questionVolume} response items.\n- **Support**: ${rec.support ? `${rec.support.name} (${rec.support.capsule})` : "Not needed"}.\n- **Excluded**: ${excluded}.${demoDateDefaultText(profile)}${bobAssignmentText(rec)}${blockingWarningText(rec)}\n\n**Rationale for choosing ${rec.recommended.name}**\n${plainPcRationale(rec.recommended, "lead")}\n\n**What factors went into this**\n${recommendationFactorsText(profile, complexity, rec)}${alternatePcText(rec)}${nextPrompts(...contextPrompts({ profile, complexity, risks: [], rec, mode: "recommendation" }))}`;
}
async function buildProfile(bundle, llmEnabled = true, modelProvider = "gpt") {
  const { rawText, fileNames, parsedFiles, files } = bundle;
  if (llmEnabled && INTAKE_MODE === "llm-extraction") { try { const llmProfile = await extractWithIngestionApi({ rawText, fileNames, files, provider: modelProvider }); return normalizeProfile({ extractionSource: `LLM-assisted extraction (${modelProvider})`, ...llmProfile }, { ...bundle, rawText: llmProfile.rawText || rawText, fileNames: llmProfile.fileNames || fileNames }); } catch (err) { console.warn("LLM extraction failed; using Assignment Agent fallback", err); } }
  if (INTAKE_MODE === "demo-aarp") { const demoProfile = parseAarpDemoProfile({ rawText, fileNames, parsedFiles }); if (demoProfile) return normalizeProfile(demoProfile, bundle); }
  return normalizeProfile(extractWithLocalRules({ rawText, fileNames, parsedFiles }), bundle);
}
export async function runIntakeTask({ messages, files, llmEnabled = true, modelProvider = "gpt", onToken = null, ruleConfig = null }) {
  const userText = latestUserText(messages);
  const latestText = latestUserContent(messages);
  if (isGreeting(latestText)) return formatGreetingResponse();
  if (isOffTopicQuestion(latestText)) return formatOutOfScopeResponse();
  if (!files?.length) return "**No file uploaded**\n\nPlease upload an RFP workbook first. Excel/CSV parsing runs locally. PDF/DOCX can be supported through the LLM ingestion API or a backend parser.";
  const bundle = await parseUploadedFiles(files);
  bundle.files = files;
  const baseProfile = await buildProfile(bundle, llmEnabled, modelProvider);
  const normalizeBundle = { ...bundle, rawText: baseProfile.rawText || bundle.rawText, fileNames: baseProfile.fileNames || bundle.fileNames };
  const profile = applyDemoDateDefaults(normalizeProfile(applyUserOverrides(baseProfile, messages), normalizeBundle));
  const computedComplexity = scoreComplexity(profile, ruleConfig);
  const complexityOverride = readComplexityOverride(latestText);
  const complexity = applyComplexityOverride(computedComplexity, complexityOverride);
  if (complexityOverride) {
    persistComplexityOverride({
      timestamp: new Date().toISOString(),
      fileNames: bundle.fileNames || [],
      client: profile.client,
      requestType: profile.requestType,
      extractionSource: profile.extractionSource || "Rule-based local extraction",
      fromLevel: computedComplexity.level,
      toLevel: complexityOverride.level,
      reason: complexityOverride.reason,
    });
  }
  const risks = detectRisks(profile, complexity, ruleConfig);
  const rec = recommendPC(profile, complexity, ruleConfig);
  const qaRec = recommendQA(profile, complexity, ruleConfig, rec);
  if (isComplexityOverrideReportRequest(latestText)) return formatComplexityOverrideReport();
  if (isParameterUpdate(latestText) && (!hasUsableParameterUpdate(latestText) || hasPlaceholderValue(latestText))) return formatInvalidParameterPrompt(latestText);
  const missingClassification = missingCriticalClassificationFields(profile);
  const shouldRecommend = isDirectRecommendationRequest(userText) || hasUsableParameterUpdate(latestText) || isProceedWithAvailableInfo(latestText) || isComplexityOverrideRequest(latestText);
  if (shouldRecommend && missingClassification.length && !isProceedWithAvailableInfo(latestText)) return formatClassificationPrompt(profile, missingClassification);
  if (shouldRecommend) return formatRecommendation(profile, complexity, rec, qaRec, ruleConfig);
  if (isDirectComplexityRequest(userText)) return formatComplexity(profile, complexity, risks, rec);
  if (isDirectRiskRequest(userText)) return `${formatRisks(risks)}${nextPrompts(...contextPrompts({ profile, complexity, risks, rec, mode: "risks" }))}`;
  if (isDirectQaRequest(userText)) return `${formatQaRecommendation(profile, complexity, qaRec)}${nextPrompts(...contextPrompts({ profile, complexity, risks, rec, mode: "recommendation" }))}`;
  if (!llmEnabled && !isSummaryRequest(userText)) return formatLlmOffOptions(profile);
  if (llmEnabled && !isSummaryRequest(userText)) {
    try {
      const answer = await answerCustomIntakeQuestion({ question: latestUserContent(messages), profile, complexity, risks, recommendation: rec, messages, provider: modelProvider, onToken });
      return `${answer}${nextPrompts(...contextPrompts({ profile, complexity, risks, rec, mode: "custom" }))}`;
    } catch (err) {
      console.warn("Custom LLM answer failed; using Assignment Agent summary", err);
    }
  }
  const summary = await summarizeIntake({ profile, complexity, risks });
  return `${summary}${nextPrompts(...contextPrompts({ profile, complexity, risks, rec, mode: "summary" }))}`;
}
