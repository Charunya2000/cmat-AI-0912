import { FULL_CAPACITY_SCORE, PC_ROSTER, QA_ROSTER } from "./referenceData.js";
import { findBobAssignment } from "./bobData.js";

const COMPLIANCE_KEYWORDS = ["HIPAA", "PPACA", "ACA", "MHPAEA", "No Surprises Act", "NSA", "CAA", "Transparency in Coverage", "RxDC", "MSP", "Medicare Secondary Payer", "Gag Clause", "NQTL", "QTL", "ERISA", "COBRA", "IRS", "6055", "6056", "1095-B", "1094-B", "SBC", "EHB", "Minimum Value"];
const BROKERS = ["WTW", "Willis Towers Watson", "Mercer", "Lockton", "Aon", "Alight", "Businessolver"];
const uniq = (arr) => [...new Set(arr.filter(Boolean))];
const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const count = (text, terms) => terms.reduce((sum, term) => sum + ((text.match(new RegExp(esc(term), "gi")) || []).length), 0);
const norm = (v = "") => String(v).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const isMissingValue = (value) => !value || /^(not detected|unknown|not available|n\/a|none)$/i.test(String(value).trim());

const MARKET_ALIASES = [
  ["California", /\b(california|kpca|ca large|ca strategic|covered ca)\b/i],
  ["Colorado", /\b(colorado|kpco|\bco\b)\b/i],
  ["Georgia", /\b(georgia|kpga|\bga\b)\b/i],
  ["Hawaii", /\b(hawaii|kphi|\bhi\b)\b/i],
  ["Mid-Atlantic", /\b(mid[- ]atlantic(?: states| region)?|mas|kpmas|maryland|virginia|district of columbia|washington\s*,?\s*d\.?c\.?)\b/i],
  ["Northwest", /\b(northwest|kpnw|oregon|portland)\b/i],
  ["Washington", /\b(washington(?!\s*(?:,?\s*d\.?c\.?|dc\b))|kpwa|\bwa\b)\b/i],
  ["Multi-State", /\b(multi[- ]state|multi[- ]market|multiple markets)\b/i],
  ["National Accounts", /\b(national accounts|\bna\b|kpna)\b/i],
  ["FEHB", /\bfehb|federal employee health benefit/i],
  ["KPOJ", /\bkpoj|kaiser permanente on the job|occupational health|occ health/i]
];

const SOURCE_MARKET_ROUTES = [
  {
    market: "Mid-Atlantic",
    capsule: "Capsule I",
    teamLead: "Melody Dennis",
    preferredNames: ["Eileen Hillman", "Celeste Polster"],
    detail: "PC Assignment Guidelines list Mid-Atlantic States under Eileen Hillman / Celeste Polster and place Mid-Atlantic in Melody Dennis' Capsule I."
  },
  {
    market: "California",
    capsule: "Capsule I",
    teamLead: "Melody Dennis",
    preferredNames: [],
    detail: "PC Assignment Guidelines place California Large, California Strategic, and California KPOJ in Melody Dennis' Capsule I."
  },
  {
    market: "Colorado",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Cynthia Standley", "Angelique Westfall"],
    detail: "PC Assignment Guidelines list Colorado under Cynthia Standley / Angelique Westfall in Keva Peairs' Capsule II."
  },
  {
    market: "Hawaii",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Karen Sela", "Jemalle Hebron"],
    detail: "PC Assignment Guidelines place Hawaii in Keva Peairs' Capsule II."
  },
  {
    market: "Northwest",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Joanna Raher", "Suzanne Badillo"],
    detail: "PC Assignment Guidelines list Northwest under Joanna Raher / Suzanne Badillo in Keva Peairs' Capsule II."
  },
  {
    market: "Washington",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Bonnie Benson", "Denee Levineau"],
    detail: "PC Assignment Guidelines place Washington in Keva Peairs' Capsule II."
  }
];

function flattenStrings(value) {
  if (Array.isArray(value)) return value.flatMap(flattenStrings);
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, val]) => {
      const fromValue = flattenStrings(val);
      return val === true ? [key, ...fromValue] : fromValue;
    });
  }
  return value == null ? [] : [String(value)];
}

function splitFieldValues(value) {
  return flattenStrings(value)
    .flatMap((item) => item.split(/\s*(?:,|;|\||\/|\n|\r|\band\b)\s*/i))
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeMarkets(value) {
  return uniq(splitFieldValues(value).map((item) => MARKET_ALIASES.find(([, pattern]) => pattern.test(item))?.[0]).filter(Boolean));
}

export function hasCanonicalMarket(value) {
  return normalizeMarkets(value).length > 0;
}

function canonicalProduct(value) {
  const text = norm(flattenStrings(value).join(" "));
  if (!text || isMissingValue(text)) return null;
  if (/\b(fully insured|full insured|fi|insured medical|premium)\b/.test(text)) return "Fully insured medical";
  if (/\b(self funded|self insured|aso|tpa|kpic)\b/.test(text)) return "Self-funded / ASO / TPA";
  if (/\bmedicare\b/.test(text)) return "Medicare";
  if (/\bmedicaid\b/.test(text)) return "Medicaid";
  if (/\bmedical|health plan|hmo|ppo|epo\b/.test(text)) return "Medical";
  return null;
}

function canonicalBusinessLine(value) {
  const text = norm(value);
  if (!text || isMissingValue(text)) return null;
  if (/\bnational accounts?\b/.test(text)) return "National Accounts";
  if (/\b(multi market|multi state|multiple markets)\b/.test(text)) return "Multi-market";
  if (/\b(large group|strategic|mid large|mid size)\b/.test(text)) return "Large Group / Strategic";
  if (/\bsmall group\b/.test(text)) return "Small Group";
  if (/\bfehb|federal employee\b/.test(text)) return "FEHB";
  if (/\bkpoj|occupational health|on the job\b/.test(text)) return "KPOJ";
  return null;
}

function canonicalRequestType(value) {
  const text = norm(value);
  if (!text || isMissingValue(text)) return null;
  if (/\bnetwork adequacy|geo analysis|census analysis\b/.test(text)) return "Network Adequacy";
  if (/\brfr\b|request for renewal|renewal request/.test(text)) return "RFR / Renewal Request";
  if (/\brfp\b|request for proposal/.test(text)) return "RFP";
  if (/\brfi\b|request for information/.test(text)) return "RFI";
  if (/\bquestionnaire|intake request|survey\b/.test(text)) return "Questionnaire / Intake Request";
  return null;
}

function isNetworkPrimaryText(value = "") {
  return /(network adequacy|geo analysis|census analysis).{0,80}\b(request|assignment|analysis|file|project|scope|workflow)\b|\b(request|assignment|project|scope|work type|workflow)\b.{0,80}(network adequacy|geo analysis|census analysis)/i.test(value);
}

function canonicalOpportunityType(value) {
  const text = norm(value);
  if (!text || isMissingValue(text)) return null;
  const renewalWithExpansion = /\brenewal\b.{0,30}\b(expansion|expand|expanded|expanding)\b|\b(expansion|expand|expanded|expanding)\b.{0,30}\brenewal\b|\brenewal with expansion\b/.test(text);
  if (/\bat risk\b/.test(text)) return "At-Risk Account";
  if (/\bpublic sector|county|city of|school district|government\b/.test(text)) return "Public Sector";
  if (/\b(new business|new sale|prospect)\b/.test(text)) return "New Business / Prospect";
  if (renewalWithExpansion) return "Renewal with Expansion";
  if (/\bexpansion\b/.test(text) && /\b(opportunity|scope|account|book|group)\b/.test(text) && /\brenewal\b/.test(text)) return "Renewal with Expansion";
  if (/\brenewal|rfr\b/.test(text)) return "Renewal";
  if (/^other$/.test(text)) return "Other";
  return null;
}

function estimateResponseItems(rawText) {
  const literalQuestionMarks = (rawText.match(/\?/g) || []).length;
  const requestPatterns = [
    /\bplease\s+(confirm|provide|describe|explain|complete|share|include|attach|submit)\b/gi,
    /\bconfirm\s+(if|that|whether)\b/gi,
    /\bdescribe\s+(how|your|the)\b/gi,
    /\bprovide\s+(all|any|the|a)\b/gi,
  ];
  const promptHits = requestPatterns.reduce((sum, pattern) => sum + ((rawText.match(pattern) || []).length), 0);
  const numberedRows = (rawText.match(/(^|\n)\s*(\d+[\.)]|[a-z]\.)\s+/gi) || []).length;
  return Math.max(literalQuestionMarks, promptHits, numberedRows);
}

function inferOpportunityTypeFromText(rawText = "") {
  const text = norm(rawText);
  if (!text) return "Other";
  if (/\bat risk\b/.test(text)) return "At-Risk Account";
  if (/\bpublic sector|county|city of|school district|government\b/.test(text)) return "Public Sector";
  if (/\bnew sale|prospect|new business\b/.test(text)) return "New Business / Prospect";
  if (/\brenewal\b.{0,30}\b(expansion|expand|expanded|expanding)\b|\b(expansion|expand|expanded|expanding)\b.{0,30}\brenewal\b|\brenewal with expansion\b/.test(text)) return "Renewal with Expansion";
  if (/\brenewal|request for renewal|\brfr\b/.test(text)) return "Renewal";
  return "Other";
}

function resolveEstimatedResponseItems(profile, rawText) {
  const deterministic = estimateResponseItems(rawText);
  const extracted = Number(profile.estimatedResponseItems || profile.questionVolume || 0);
  if (!Number.isFinite(extracted) || extracted <= 0) return deterministic;
  if (/updated by the user/i.test(profile.questionCountRationale || "")) return extracted;
  if (deterministic >= 50 && extracted > Math.ceil(deterministic * 1.25)) return deterministic;
  return extracted;
}

function parseDate(value) {
  if (!value || value === "Not detected") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const dateOnly = (date) => date.toISOString().slice(0, 10);
function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}
const overlapsWindow = (range, start, end) => {
  const ptoStart = parseDate(range[0]);
  const ptoEnd = parseDate(range[1]);
  return Boolean(ptoStart && ptoEnd && ptoStart <= end && ptoEnd >= start);
};

function requiredPcLevels(level) {
  if (level <= 2) return [2, 3];
  if (level <= 4) return [3, 4];
  return [4, 5];
}

function requiredQaLevels(level) {
  // QA should be one level higher than PC
  const pcLevels = requiredPcLevels(level);
  return pcLevels.map((l) => Math.min(5, l + 1)).sort((a, b) => a - b);
}

function assignmentRuleConfig(ruleConfig = null) {
  return ruleConfig?.assignment || {};
}

function complexityRuleConfig(ruleConfig = null) {
  return ruleConfig?.complexity || {};
}

function riskRuleConfig(ruleConfig = null) {
  return ruleConfig?.risk || {};
}

function sourceAssignmentRoute(profile, ruleConfig = null) {
  const markets = normalizeMarkets(profile.markets);
  const assignmentRules = assignmentRuleConfig(ruleConfig);
  const overrides = assignmentRules.marketCapsuleOverrides || {};
  const overrideRoutes = markets
    .map((market) => ({ market, capsule: overrides[market] }))
    .filter((entry) => entry.capsule === "Capsule I" || entry.capsule === "Capsule II");
  if (overrideRoutes.length) {
    const capsules = uniq(overrideRoutes.map((entry) => entry.capsule));
    if (capsules.length > 1) {
      return {
        type: "cross-capsule",
        capsule: null,
        teamLead: null,
        preferredNames: [],
        matchedMarkets: overrideRoutes.map((entry) => entry.market),
        detail: `Rule overrides route these markets across multiple capsules (${overrideRoutes.map((entry) => `${entry.market} -> ${entry.capsule}`).join(", ")}); route through huddle before assignment.`
      };
    }
    const capsule = capsules[0];
    const teamLead = capsule === "Capsule I" ? "Melody Dennis" : "Keva Peairs";
    return {
      type: "market-guidance",
      capsule,
      teamLead,
      preferredNames: [],
      matchedMarkets: overrideRoutes.map((entry) => entry.market),
      detail: `Rule override routes ${overrideRoutes.map((entry) => entry.market).join(", ")} to ${capsule}.`
    };
  }
  const semanticText = norm(`${profile.businessLine || ""} ${profile.requestType || ""} ${profile.primaryWorkType || ""} ${markets.join(" ")}`);
  if (markets.includes("FEHB") || /\b(fehb|federal employee)\b/.test(semanticText)) {
    return {
      type: "bob-reference",
      capsule: "Capsule II",
      teamLead: "Keva Peairs",
      preferredNames: [],
      matchedMarkets: ["FEHB"],
      detail: "PC Assignment Guidelines say FEHB/Military Health should refer to BOB assignments; Capsule II owns FEHB routing context."
    };
  }
  if (markets.includes("Multi-State") || /\bmulti state\b/.test(semanticText)) {
    return {
      type: "multi-state-huddle",
      capsule: "Capsule II",
      teamLead: "Keva Peairs",
      preferredNames: [],
      matchedMarkets: ["Multi-State"],
      detail: "PC Assignment Guidelines place Multi-State in Keva Peairs' Capsule II and call for huddle review."
    };
  }
  const matchedRoutes = SOURCE_MARKET_ROUTES.filter((route) => markets.includes(route.market));
  if (!matchedRoutes.length) return null;
  const capsules = uniq(matchedRoutes.map((route) => route.capsule));
  const matchedMarkets = matchedRoutes.map((route) => route.market);
  if (capsules.length > 1) {
    return {
      type: "cross-capsule",
      capsule: null,
      teamLead: null,
      preferredNames: [],
      matchedMarkets,
      detail: `Detected markets span more than one source-guidance capsule (${matchedMarkets.join(", ")}), so the assignment should be validated in huddle.`
    };
  }
  const preferredRoute = matchedRoutes.find((route) => route.preferredNames.length) || matchedRoutes[0];
  return {
    ...preferredRoute,
    type: "market-guidance",
    matchedMarkets,
    detail: matchedRoutes.length > 1
      ? `PC Assignment Guidelines route ${matchedMarkets.join(" and ")} through ${preferredRoute.teamLead}' ${preferredRoute.capsule}; ${preferredRoute.detail}`
      : preferredRoute.detail
  };
}

function detectMarkets(rawText) {
  return uniq(MARKET_ALIASES.filter(([, pattern]) => pattern.test(rawText)).map(([name]) => name));
}

function businessLineFromMarkets(markets, rawText) {
  if (markets.includes("National Accounts")) return "National Accounts";
  if (markets.includes("Multi-State") || markets.filter((m) => !["Not detected", "KPOJ", "FEHB"].includes(m)).length > 1) return "Multi-market";
  if (/large group|strategic/i.test(rawText)) return "Large Group / Strategic";
  if (/small group/i.test(rawText)) return "Small Group";
  return "Market-specific / Unknown";
}

function profileSkillTags(profile) {
  const text = norm(`${profile.rawText || ""} ${profile.businessLine || ""} ${profile.opportunityType || ""} ${profile.product || ""}`);
  const rawOnly = norm(profile.rawText || "");
  const fundingText = norm(`${profile.product || ""} ${profile.businessLine || ""}`);
  const marketText = norm(normalizeMarkets(profile.markets).join(" "));
  const tags = [];
  const add = (tag, pattern) => { if (pattern.test(text)) tags.push(tag); };
  const addMarket = (tag, pattern) => { if (pattern.test(marketText)) tags.push(tag); };
  add("consulting", /\b(aon|mercer|wtw|willis|lockton|broker|consultant)\b/);
  add("national-new", /\bnational\b.{0,50}\b(new|prospect)\b|\b(new|prospect)\b.{0,50}\bnational\b/);
  add("national-renewal", /\bnational\b.{0,50}\brenewal\b|\brenewal\b.{0,50}\bnational\b/);
  if (/\b(multi state|multi states|multiple states)\b/.test(rawOnly) || normalizeMarkets(profile.markets).includes("Multi-State")) tags.push("multi-state");
  add("fehb", /fehb|federal employee/);
  add("military", /military/);
  add("mid-large", /large group|mid large|mid size|strategic/);
  add("medicare", /medicare/);
  add("private-exchange", /private exchange|pex/);
  add("public-exchange", /public exchange|hix|exchange/);
  add("kpoj", /kpoj|occupational health|occ health|on the job/);
  add("medicaid", /medicaid/);
  addMarket("ca-large-strategic", /california|ca large|strategic|covered ca/);
  addMarket("colorado", /colorado|\bco\b/);
  addMarket("georgia", /georgia|\bga\b/);
  addMarket("hawaii", /hawaii|\bhi\b/);
  addMarket("mid-atlantic", /mid atlantic|mas|maryland|virginia/);
  addMarket("northwest", /northwest|oregon|kpnw/);
  addMarket("washington", /washington|\bwa\b/);
  if (/\b(self funded|self insured|aso|tpa|kpic)\b/.test(fundingText) && !/\bfully insured\b/.test(fundingText)) tags.push("self-funded");
  return uniq(tags);
}

function requestedMarketTags(tags) {
  const marketTags = new Set([
    "ca-large-strategic",
    "colorado",
    "georgia",
    "hawaii",
    "mid-atlantic",
    "northwest",
    "washington",
  ]);
  return tags.filter((tag) => marketTags.has(tag));
}

export function extractWithLocalRules({ rawText, fileNames, parsedFiles }) {
  const lower = rawText.toLowerCase();
  const markets = detectMarkets(rawText);
  const broker = BROKERS.find((b) => lower.includes(b.toLowerCase())) || "Not detected";
  const dueDateMatch = rawText.match(/(?:due date|due|response is due|submission deadline|internal due date|requested due date)[^\n\r]{0,60}?([A-Z][a-z]+\s+\d{1,2},\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})/i);
  const planYearMatch = rawText.match(/\b(20\d{2})\b/);
  let client = fileNames[0]?.replace(/[_-]/g, " ").replace(/\.(xlsx|xlsm|xls|csv|pdf|docx?)$/i, "").trim() || "Not detected";
  if (/\bAARP\b/i.test(rawText)) client = "AARP";
  else if (/\bWalmart\b/i.test(rawText)) client = "Walmart";
  else if (/\bGarney\b/i.test(rawText)) client = "Garney";
  else if (/Oil Changers|Valvoline/i.test(rawText)) client = "Oil Changers / Valvoline";
  else if (/Medifast|Jason Pharmaceuticals/i.test(rawText)) client = "Jason Pharmaceuticals / Medifast";

  const networkTerms = /network adequacy|geo analysis|census analysis/i;
  const networkPrimary = /(network adequacy|geo analysis|census analysis).{0,80}(request|assignment|analysis|file|project)|request.{0,80}(network adequacy|geo analysis|census analysis)/i.test(rawText);
  let requestType = "Questionnaire / Intake Request";
  if (networkPrimary) requestType = "Network Adequacy";
  else if (/request for renewal|\bRFR\b/i.test(rawText)) requestType = "RFR / Renewal Request";
  else if (/request for proposal|\bRFP\b/i.test(rawText)) requestType = "RFP";
  else if (/request for information|\bRFI\b/i.test(rawText)) requestType = "RFI";

  const opportunityType = inferOpportunityTypeFromText(rawText);

  const detectedMarkets = markets.length ? markets : ["Not detected"];
  return {
    extractionSource: "Assignment Agent local extraction",
    client,
    broker,
    requestType,
    planYear: planYearMatch?.[1] || "Not detected",
    intakeDate: "Not detected",
    dueDate: dueDateMatch?.[1] || "Not detected",
    markets: detectedMarkets,
    businessLine: businessLineFromMarkets(detectedMarkets, rawText),
    opportunityType,
    product: /fully insured/i.test(rawText) ? "Fully insured medical" : /self[- ]funded|self[- ]insured|ASO|TPA|KPIC/i.test(rawText) ? "Self-funded / ASO / TPA" : "Not detected",
    primaryWorkType: networkPrimary ? "Network Adequacy" : /renewal|request for renewal|\bRFR\b/i.test(rawText) ? "Renewal" : requestType,
    networkAdequacyScope: networkPrimary ? "primary-assignment" : networkTerms.test(rawText) ? "mentioned-only" : "not-present",
    classificationConfidence: "medium",
    classificationEvidence: [],
    literalQuestionMarks: (rawText.match(/\?/g) || []).length,
    estimatedResponseItems: estimateResponseItems(rawText),
    questionCountRationale: "Estimated response items include question marks plus rows written as requests, confirmations, provide/describe prompts, and table rows requiring response.",
    responseAreas: uniq(parsedFiles.flatMap((f) => f.sheetNames || [])),
    complianceTopics: COMPLIANCE_KEYWORDS.filter((t) => lower.includes(t.toLowerCase())),
    requiredAttachments: /attachment|required documentation|customer packet|rate worksheet|binder|hardcopy/i.test(rawText) ? ["Detected required documentation / attachments"] : [],
    missingInformation: dueDateMatch ? [] : ["Submission deadline"],
    questionVolume: estimateResponseItems(rawText),
    evidence: []
  };
}

export function normalizeProfile(profile, bundle) {
  const rawText = bundle.rawText || "";
  const extractedMarkets = normalizeMarkets(profile.markets);
  const detected = extractedMarkets.length ? extractedMarkets : profile.marketOverrideProvided ? [] : detectMarkets(rawText);
  const markets = detected.length ? detected : ["Not detected"];
  const networkPresent = /network adequacy|geo analysis|census analysis/i.test(rawText);
  const renewalPresent = /\b(request for renewal|rfr|renewal)\b/i.test(`${rawText} ${profile.requestType || ""} ${profile.opportunityType || ""}`);
  const networkPrimary = profile.networkAdequacyScope === "primary-assignment" || isNetworkPrimaryText(rawText);
  const extractedRequestType = canonicalRequestType(profile.requestType);
  const requestType = networkPresent && !networkPrimary && renewalPresent
    ? "RFR / Renewal Request"
    : extractedRequestType || canonicalRequestType(profile.primaryWorkType) || canonicalRequestType(rawText) || "Questionnaire / Intake Request";
  const opportunityType = canonicalOpportunityType(profile.opportunityType) || canonicalOpportunityType(rawText) || "Other";
  const businessLine = canonicalBusinessLine(profile.businessLine) || businessLineFromMarkets(markets, rawText);
  const product = canonicalProduct(profile.product) || canonicalProduct(profile.businessLine) || canonicalProduct(profile.markets) || canonicalProduct(rawText) || "Not detected";
  const extractedResponseItems = Number(profile.estimatedResponseItems || profile.questionVolume || 0);
  const responseItems = resolveEstimatedResponseItems(profile, rawText);
  const responseRationale = extractedResponseItems > 0 && responseItems !== extractedResponseItems
    ? "Adjusted to the parsed document response-item count because the extracted estimate was materially higher than the visible response prompts."
    : profile.questionCountRationale || "Estimated response items include rows that require answers even when they do not end with a question mark.";
  return {
    ...profile,
    fileNames: bundle.fileNames,
    rawText,
    parsedFiles: bundle.parsedFiles,
    intakeDate: profile.intakeDate || "Not detected",
    dueDate: profile.dueDate || "Not detected",
    markets,
    businessLine,
    requestType,
    opportunityType,
    product,
    primaryWorkType: networkPresent && !networkPrimary && renewalPresent ? "Renewal" : canonicalRequestType(profile.primaryWorkType) || requestType || "Other",
    networkAdequacyScope: networkPrimary ? "primary-assignment" : networkPresent ? "mentioned-only" : profile.networkAdequacyScope || "not-present",
    classificationConfidence: profile.classificationConfidence || "low",
    classificationEvidence: profile.classificationEvidence || profile.evidence || [],
    responseAreas: profile.responseAreas || [],
    literalQuestionMarks: (rawText.match(/\?/g) || []).length,
    estimatedResponseItems: responseItems,
    questionCountRationale: responseRationale,
    questionVolume: responseItems,
    complianceHits: count(rawText, COMPLIANCE_KEYWORDS),
    multiMarket: markets.filter((m) => !["Not detected", "KPOJ", "FEHB"].includes(m)).length >= 2 || markets.includes("Multi-State"),
    unsupportedFiles: bundle.parsedFiles.filter((f) => f.unsupported).map((f) => f.name)
  };
}

export function scoreComplexity(profile, ruleConfig = null) {
  const rawText = profile.rawText || "";
  const rawLower = rawText.toLowerCase();
  const q = profile.questionVolume || 0;
  const detectTermHits = (terms = []) => terms.filter((term) => rawLower.includes(String(term).toLowerCase()));
  const complexityRules = complexityRuleConfig(ruleConfig);
  const volumeThresholds = Array.isArray(complexityRules.volumeThresholds) && complexityRules.volumeThresholds.length >= 4
    ? complexityRules.volumeThresholds
    : [25, 50, 100, 200];
  const volumeScore = q <= volumeThresholds[0] ? 1 : q <= volumeThresholds[1] ? 2 : q <= volumeThresholds[2] ? 3 : q <= volumeThresholds[3] ? 4 : 5;
  const volumeBucket = volumeScore === 1 ? `0-${volumeThresholds[0]}`
    : volumeScore === 2 ? `${volumeThresholds[0] + 1}-${volumeThresholds[1]}`
      : volumeScore === 3 ? `${volumeThresholds[1] + 1}-${volumeThresholds[2]}`
        : volumeScore === 4 ? `${volumeThresholds[2] + 1}-${volumeThresholds[3]}`
          : `>${volumeThresholds[3]}`;
  let contentScore = 2;
  let contentComplexityReason = "The file has standard proposal content without strong indicators of SME-heavy, compliance-heavy, or rate-package work.";
  let contentRule = "Default standard-content rule.";
  let contentEvidence = [];
  if (/rates?\s*&?\s*benefits only|rates only|benefits only/i.test(rawText)) {
    contentScore = 1;
    contentComplexityReason = "The content appears limited to rates and/or benefits, so the response work is comparatively simple.";
    contentRule = "Rates/benefits-only pattern matched.";
    contentEvidence = detectTermHits(["rates only", "benefits only", "rates & benefits only"]);
  } else if (/extensive SME|multi-part|essay|charts? with medical data|new language|custom analysis/i.test(rawText)) {
    contentScore = 5;
    contentComplexityReason = "The file contains signals of highly customized or SME-heavy work, such as multi-part narrative answers, custom analysis, medical-data charts, or new language.";
    contentRule = "SME-heavy/custom-analysis signals matched.";
    contentEvidence = detectTermHits(["extensive sme", "multi-part", "essay", "medical data", "new language", "custom analysis"]);
  } else if (/SME engagement|subject matter expert|performance guarantees|underwriting|rate development/i.test(rawText)) {
    contentScore = 4;
    contentComplexityReason = "The file includes higher-effort content such as underwriting, rate development, performance guarantees, or SME-related work. That makes it more complex than a standard questionnaire.";
    contentRule = "Underwriting/performance/SME indicators matched.";
    contentEvidence = detectTermHits(["sme engagement", "subject matter expert", "performance guarantees", "underwriting", "rate development"]);
  } else if (profile.complianceHits >= 3 || q > 50) {
    contentScore = 3;
    contentComplexityReason = "The file has either multiple compliance topics or a larger response workload, so it is moderately complex.";
    contentRule = "Compliance density or higher response workload rule triggered.";
    if (profile.complianceHits >= 3) contentEvidence.push(`${profile.complianceHits} compliance keyword hits`);
    if (q > 50) contentEvidence.push(`${q} response items (> 50)`);
  } else if (q === 0) {
    contentScore = 1;
    contentComplexityReason = "No clear response questions were detected, so content complexity is low.";
    contentRule = "No detected response-item rule triggered.";
    contentEvidence = ["0 estimated response items"];
  }
  const opp = `${profile.opportunityType || ""} ${profile.businessLine || ""}`;
  const opportunityScore = /At-Risk|Public Sector|National Accounts.*New|New Business|Prospect/i.test(opp) ? 5
    : /Expansion|Multi-State/i.test(opp) ? 3
      : /Renewal/i.test(opp) ? 1
        : 3;
  const opportunityRule = opportunityScore === 5
    ? "At-risk/public-sector/new-business mapping rule."
    : opportunityScore === 3
      ? "Expansion/multi-state mapping rule."
      : opportunityScore === 1
        ? "Renewal mapping rule."
        : "Default opportunity mapping rule.";
  const operationalTermHits = detectTermHits(["binder", "hardcopy", "accelerated", "urgent", "expedited", "compressed schedule", "unique complex", "strategic"]);
  const marketCount = normalizeMarkets(profile.markets).length;
  const additionalTriggered = marketCount >= 6 || operationalTermHits.length > 0;
  const additionalScore = additionalTriggered ? 5 : 1;
  const additionalRule = additionalTriggered
    ? "High operational-complexity rule (broad market spread or urgency/special-handling signals)."
    : "Low operational-complexity default rule.";
  const additionalEvidence = [
    `market count=${marketCount}`,
    operationalTermHits.length ? `operational signals: ${operationalTermHits.join(", ")}` : "operational signals: none",
  ];
  const weights = complexityRules.weights || {};
  const wContent = Number.isFinite(Number(weights.content)) ? Number(weights.content) : 0.4;
  const wVolume = Number.isFinite(Number(weights.volume)) ? Number(weights.volume) : 0.3;
  const wOpportunity = Number.isFinite(Number(weights.opportunity)) ? Number(weights.opportunity) : 0.2;
  const wAdditional = Number.isFinite(Number(weights.additional)) ? Number(weights.additional) : 0.1;
  const weighted = (contentScore * wContent) + (volumeScore * wVolume) + (opportunityScore * wOpportunity) + (additionalScore * wAdditional);
  return {
    contentScore,
    contentComplexityReason,
    volumeScore,
    opportunityScore,
    additionalScore,
    weighted,
    level: Math.max(1, Math.min(5, Math.round(weighted))),
    scoringBasis: {
      content: {
        rule: contentRule,
        evidence: contentEvidence.length ? contentEvidence : ["No explicit high-complexity keyword evidence detected"],
      },
      volume: {
        questionVolume: q,
        thresholds: volumeThresholds,
        bucket: volumeBucket,
      },
      opportunity: {
        value: profile.opportunityType || "Not detected",
        businessLine: profile.businessLine || "Not detected",
        rule: opportunityRule,
      },
      additional: {
        rule: additionalRule,
        evidence: additionalEvidence,
      },
      weights: {
        content: wContent,
        volume: wVolume,
        opportunity: wOpportunity,
        additional: wAdditional,
      },
    },
  };
}

function specialHandling(profile, complexity, ruleConfig = null, bobAssignment = null) {
  if (bobAssignment && bobAssignment.confidence !== "low") {
    const owner = bobAssignment.pctLead || bobAssignment.leadPc || "Not listed";
    return {
      type: "bob-preassignment",
      title: "BOB/preassignment required",
      detail: `Matched 2026 BoB assignment (${bobAssignment.sourceSheet}) with ${bobAssignment.confidence} confidence. Confirm preassignment owner (${owner}) before using open roster ranking.`,
    };
  }
  const semanticText = norm(`${profile.businessLine} ${profile.opportunityType} ${profile.requestType} ${profile.primaryWorkType} ${normalizeMarkets(profile.markets).join(" ")}`);
  if (profile.networkAdequacyScope === "primary-assignment" || /network adequacy/.test(norm(`${profile.requestType} ${profile.primaryWorkType}`))) return { type: "network-adequacy", title: "Network adequacy workflow", detail: "Network adequacy is the primary work type, so it follows separate queue rules from the Intake Job Aid." };
  const text = semanticText;
  if (/national accounts/.test(text) && /renewal|rfr/.test(text)) return { type: "bob-preassignment", title: "BOB/preassignment required", detail: "National Accounts renewals are preassigned through BOB/CWMT. Confirm the preassigned PC instead of free-ranking the roster." };
  if (/\b(fehb|federal employee|military health)\b/.test(text)) return { type: "bob-preassignment", title: "BOB/preassignment required", detail: "PC Assignment Guidelines say FEHB/Military Health should refer to BOB assignments. Confirm the preassigned PC while showing the best available roster fit." };
  if (/\bmulti state\b/.test(text)) return { type: "huddle-review", title: "Huddle review recommended", detail: "PC Assignment Guidelines say Multi-State assignments should be discussed in huddle before final assignment." };
  const directorMarkets = ["Colorado", "Georgia", "Mid-Atlantic"];
  const riskRules = riskRuleConfig(ruleConfig);
  const seniorReviewMinLevel = Number.isFinite(Number(riskRules.seniorReviewMinLevel)) ? Number(riskRules.seniorReviewMinLevel) : 4;
  const markets = normalizeMarkets(profile.markets);
  if (complexity.level >= seniorReviewMinLevel && markets.some((m) => directorMarkets.some((dm) => norm(m).includes(norm(dm))))) return { type: "consult-director", title: "Consult Director", detail: `Complexity ${complexity.level} for ${markets.join(", ")} should be routed to Director/huddle per assignment guidance.` };
  return null;
}

export function detectRisks(profile, complexity, ruleConfig = null) {
  const risks = [];
  const riskRules = riskRuleConfig(ruleConfig);
  const complianceHitsMedium = Number.isFinite(Number(riskRules.complianceHitsMedium)) ? Number(riskRules.complianceHitsMedium) : 8;
  const seniorReviewMinLevel = Number.isFinite(Number(riskRules.seniorReviewMinLevel)) ? Number(riskRules.seniorReviewMinLevel) : 4;
  const bobAssignment = findBobAssignment(profile);
  const special = specialHandling(profile, complexity, ruleConfig, bobAssignment);
  if (!profile.dueDate || profile.dueDate === "Not detected") risks.push({ severity: "High", title: "Missing deadline", detail: "No clear submission deadline was detected." });
  if (profile.unsupportedFiles?.length) risks.push({ severity: "High", title: "Unsupported file parsing", detail: `Could not parse locally: ${profile.unsupportedFiles.join(", ")}.` });
  if (special) risks.push({ severity: "High", title: special.title, detail: special.detail });
  if (profile.multiMarket) {
    const markets = normalizeMarkets(profile.markets);
    risks.push({ severity: "Medium", title: "Multi-market response", detail: `Detected markets: ${markets.length ? markets.join(", ") : "Not detected"}.` });
  }
  if (profile.complianceHits >= complianceHitsMedium || profile.complianceTopics?.length >= 3) risks.push({ severity: "Medium", title: "Compliance-heavy content", detail: "Multiple regulatory/compliance topics detected." });
  if (/premium rates|rate development|underwriting|fees|ASO|administrative fees/i.test(profile.rawText || "")) risks.push({ severity: "Medium", title: "Rate / fee package required", detail: "Detected rate, underwriting, ASO, or premium-related content." });
  if (complexity.level >= seniorReviewMinLevel) risks.push({ severity: "Medium", title: "Senior review recommended", detail: `Complexity Level ${complexity.level} should be validated by capsule lead or huddle.` });
  if (!risks.length) risks.push({ severity: "Low", title: "No major red flags detected", detail: "Rules engine did not identify major risks." });
  return risks;
}

function scoreCandidate(pc, profile, complexity, role, windowStart, windowEnd, ptoWindowUsed) {
  const levels = requiredPcLevels(complexity.level);
  const requestedTags = profileSkillTags(profile);
  const matchedSkills = pc.s.filter((skill) => requestedTags.includes(skill));
  const ptoConflicts = ptoWindowUsed ? pc.p.filter((range) => overlapsWindow(range, windowStart, windowEnd)) : [];
  const levelFit = levels.includes(pc.l) ? 25 : 0;
  const skillFit = requestedTags.length ? Math.min(25, matchedSkills.length * 6) : 12;
  const capacityFit = pc.cap == null ? 8 : Math.max(0, Math.round((1 - pc.cap / FULL_CAPACITY_SCORE) * 20));
  const ptoFit = ptoWindowUsed ? (ptoConflicts.length ? 0 : 15) : null;
  const workloadFit = pc.a == null ? 2 : Math.max(0, 5 - pc.a);
  const historyFit = Math.min(10, Math.round(((pc.h?.[role] || 0) / 2)));
  const scoreBreakdown = { levelFit, skillFit, capacityFit, ptoFit, workloadFit, historyFit };
  const rawScore = levelFit + skillFit + capacityFit + (ptoFit ?? 0) + workloadFit + historyFit;
  const maxScore = ptoWindowUsed ? 100 : 85;
  return {
    name: pc.n,
    level: pc.l,
    capsule: pc.c,
    teamLead: pc.d,
    capacityScore: pc.cap,
    activeProjects: pc.a,
    avgComplexity: pc.avg,
    score: Math.max(0, Math.min(100, Math.round((rawScore / maxScore) * 100))),
    scoreBreakdown,
    matchedSkills,
    requestedTags,
    ptoConflicts,
    ptoWindowUsed,
    history: pc.h
  };
}

function splitBobPeopleField(value = "") {
  return String(value || "")
    .split(/\r?\n|,|;|\||\//)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item) => !/^(n\/?a|not assigned|request if needed|--)$/i.test(item));
}

function parseEmailLocalParts(value = "") {
  const emailMatch = String(value || "").toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  if (!emailMatch) return null;
  const local = emailMatch[0].split("@")[0];
  const parts = local.split(".").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  return {
    first: parts[0],
    last: parts[parts.length - 1],
  };
}

function resolveRosterNameFromBobToken(token = "", roster = PC_ROSTER) {
  const emailParts = parseEmailLocalParts(token);
  if (emailParts) {
    const byEmail = roster.find((pc) => {
      const parts = String(pc.n || "").toLowerCase().split(/\s+/).filter(Boolean);
      if (parts.length < 2) return false;
      const first = parts[0];
      const last = parts[parts.length - 1];
      return first.startsWith(emailParts.first) && last.startsWith(emailParts.last);
    });
    if (byEmail) return byEmail.n;
  }

  const normalized = norm(token);
  if (!normalized) return null;
  const byName = roster.find((pc) => {
    const rosterName = norm(pc.n);
    return rosterName === normalized || rosterName.includes(normalized) || normalized.includes(rosterName);
  });
  return byName?.n || null;
}

function resolveRosterNamesFromBobField(value = "", roster = PC_ROSTER) {
  return uniq(splitBobPeopleField(value).map((token) => resolveRosterNameFromBobToken(token, roster)).filter(Boolean));
}

function pickBobLeadName(bobAssignment = null) {
  if (!bobAssignment) return null;
  const fields = [bobAssignment.pctLead, bobAssignment.leadPc, bobAssignment.regionalSupport];
  for (const field of fields) {
    const resolved = resolveRosterNamesFromBobField(field, PC_ROSTER);
    if (resolved.length) return resolved[0];
  }
  return null;
}

function pickBobSupportName(bobAssignment = null, excludedNames = []) {
  if (!bobAssignment) return null;
  const excluded = new Set(excludedNames.filter(Boolean));
  const fields = [bobAssignment.supportPcs, bobAssignment.secondarySupport, bobAssignment.regionalSupport];
  for (const field of fields) {
    const resolved = resolveRosterNamesFromBobField(field, PC_ROSTER).filter((name) => !excluded.has(name));
    if (resolved.length) return resolved[0];
  }
  return null;
}

function pickBobQaPrimaryName(bobAssignment = null) {
  if (!bobAssignment) return null;
  const resolved = resolveRosterNamesFromBobField(bobAssignment.qaReviewer, QA_ROSTER);
  return resolved[0] || null;
}

function pickBobQaSupportName(bobAssignment = null, excludedNames = []) {
  if (!bobAssignment) return null;
  const excluded = new Set(excludedNames.filter(Boolean));
  const resolved = resolveRosterNamesFromBobField(bobAssignment.qaReviewer, QA_ROSTER).filter((name) => !excluded.has(name));
  return resolved[1] || resolved[0] || null;
}

function collectBobPcNames(bobAssignment = null) {
  if (!bobAssignment) return [];
  return uniq([
    ...resolveRosterNamesFromBobField(bobAssignment.pctLead, PC_ROSTER),
    ...resolveRosterNamesFromBobField(bobAssignment.leadPc, PC_ROSTER),
    ...resolveRosterNamesFromBobField(bobAssignment.supportPcs, PC_ROSTER),
    ...resolveRosterNamesFromBobField(bobAssignment.secondarySupport, PC_ROSTER),
    ...resolveRosterNamesFromBobField(bobAssignment.regionalSupport, PC_ROSTER),
  ]);
}

function collectBobQaNames(bobAssignment = null) {
  if (!bobAssignment) return [];
  return uniq(resolveRosterNamesFromBobField(bobAssignment.qaReviewer, QA_ROSTER));
}

function applyBobAffinity(scoredCandidates = [], bobNames = []) {
  const bobSet = new Set((bobNames || []).filter(Boolean));
  if (!bobSet.size) return scoredCandidates;
  return scoredCandidates
    .map((candidate) => {
      const bonus = bobSet.has(candidate.name) ? 6 : 0;
      return {
        ...candidate,
        score: Math.max(0, Math.min(100, candidate.score + bonus)),
        scoreBreakdown: {
          ...(candidate.scoreBreakdown || {}),
          bobFit: bonus,
        },
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function recommendPC(profile, complexity, ruleConfig = null) {
  const assignmentRules = assignmentRuleConfig(ruleConfig);
  const bobAssignment = findBobAssignment(profile);
  const special = specialHandling(profile, complexity, ruleConfig, bobAssignment);
  const sourceRoute = sourceAssignmentRoute(profile, ruleConfig);
  const eligibleLevels = requiredPcLevels(complexity.level);
  const intakeDate = parseDate(profile.intakeDate);
  const dueDate = parseDate(profile.dueDate);
  const internalPtoWindowEnd = intakeDate && !dueDate ? addDays(intakeDate, 21) : null;
  const effectiveWindowEnd = dueDate || internalPtoWindowEnd;
  const ptoWindowUsed = Boolean(intakeDate && effectiveWindowEnd && effectiveWindowEnd >= intakeDate);
  const windowEnd = ptoWindowUsed ? effectiveWindowEnd : null;
  const excludedLogic = [];
  if (!intakeDate) excludedLogic.push("Intake date was not available, so PTO-window validation was not used.");
  if (intakeDate && dueDate && dueDate < intakeDate) excludedLogic.push("Assignment window is invalid, so PTO-window validation was not used.");
  const assignmentWindow = {
    start: intakeDate ? dateOnly(intakeDate) : "Intake date not available",
    end: ptoWindowUsed ? dateOnly(effectiveWindowEnd) : dueDate ? dateOnly(dueDate) : "Assignment window end not available",
    ptoWindowUsed,
    internalPtoWindowUsed: Boolean(internalPtoWindowEnd),
  };
  const requestedTags = profileSkillTags(profile);
  const bobPreferredPcNames = collectBobPcNames(bobAssignment);
  const bobOverrideAllowed = Boolean(bobAssignment && bobAssignment.confidence !== "low");
  const blockingWarnings = special ? [special] : [];
  if (sourceRoute?.type === "cross-capsule") {
    blockingWarnings.push({
      type: "cross-capsule-routing",
      title: "Cross-capsule huddle recommended",
      detail: sourceRoute.detail,
    });
  }
  const marketTags = requestedMarketTags(requestedTags);
  const levelAlignedPool = PC_ROSTER.filter((pc) => eligibleLevels.includes(pc.l));
  let eligiblePool = levelAlignedPool;
  let supportPool = levelAlignedPool;
  let alternativePool = levelAlignedPool;
  if (!eligiblePool.length) {
    blockingWarnings.push({
      type: "no-level-aligned-pc",
      title: "No level-aligned Proposal Consultant found",
      detail: `No Proposal Consultant matched the expected PC levels: ${eligibleLevels.join(", ")}. Showing the best available roster fit instead.`,
    });
    eligiblePool = PC_ROSTER;
    supportPool = PC_ROSTER;
    alternativePool = PC_ROSTER;
  }
  if (sourceRoute?.capsule) {
    const capsulePool = eligiblePool.filter((pc) => pc.c === sourceRoute.capsule);
    if (capsulePool.length) {
      eligiblePool = capsulePool;
      supportPool = capsulePool;
      alternativePool = capsulePool;
    } else {
      blockingWarnings.push({
        type: "no-source-capsule-pc",
        title: "No source-guidance capsule match found",
        detail: `No level-aligned Proposal Consultant was available in ${sourceRoute.capsule}; scoring falls back to the full level-aligned pool.`,
      });
    }
  }
  if (sourceRoute?.preferredNames?.length) {
    const preferredPool = eligiblePool.filter((pc) => sourceRoute.preferredNames.includes(pc.n));
    if (preferredPool.length) {
      eligiblePool = preferredPool;
    } else {
      blockingWarnings.push({
        type: "no-source-preferred-pc",
        title: "No source-guidance preferred PC match found",
        detail: `The source-guidance preferred PCs (${sourceRoute.preferredNames.join(", ")}) were not level-aligned or available in the routed capsule; scoring uses the routed capsule pool.`,
      });
    }
  }
  if (marketTags.length) {
    const marketLeadPool = eligiblePool.filter((pc) => pc.s.some((skill) => marketTags.includes(skill)));
    const marketSupportPool = supportPool.filter((pc) => pc.s.some((skill) => marketTags.includes(skill)));
    const marketAlternativePool = alternativePool.filter((pc) => pc.s.some((skill) => marketTags.includes(skill)));
    if (marketLeadPool.length) {
      eligiblePool = marketLeadPool;
    } else {
      blockingWarnings.push({
        type: "no-market-aligned-pc",
        title: "No market-aligned Proposal Consultant found",
        detail: `No eligible Proposal Consultant matched the detected market tags: ${marketTags.join(", ")}.`,
      });
    }
    if (marketSupportPool.length) supportPool = marketSupportPool;
    if (marketAlternativePool.length) alternativePool = marketAlternativePool;
  }
  const scoredLeads = applyBobAffinity(
    eligiblePool.map((pc) => scoreCandidate(pc, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed)).sort((a, b) => b.score - a.score),
    bobPreferredPcNames,
  );
  const bobLeadName = pickBobLeadName(bobAssignment);
  const bobLeadPc = bobLeadName ? PC_ROSTER.find((pc) => pc.n === bobLeadName) : null;
  let lead = scoredLeads.find((pc) => pc.matchedSkills.length || requestedTags.length === 0) || scoredLeads[0];
  if (bobOverrideAllowed && bobLeadPc) {
    lead = scoreCandidate(bobLeadPc, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed);
    lead.preassignedByBob = true;
    lead.preassignmentSource = bobAssignment.sourceSheet;
    blockingWarnings.push({
      type: "bob-preassignment-match",
      title: "Book of Business preassignment matched",
      detail: `Using BOB preassigned lead ${bobLeadPc.n} from ${bobAssignment.sourceSheet} (${bobAssignment.confidence} confidence match).`,
    });
  } else if (bobOverrideAllowed && !bobLeadPc) {
    blockingWarnings.push({
      type: "bob-preassignment-unresolved",
      title: "BOB preassignment needs manual confirmation",
      detail: `Matched ${bobAssignment.sourceSheet}, but the listed owner could not be mapped to the current PC roster.`,
    });
  }
  const supportMinComplexityLevel = Number.isFinite(Number(assignmentRules.supportMinComplexityLevel)) ? Number(assignmentRules.supportMinComplexityLevel) : 3;
  const supportMinQuestionVolume = Number.isFinite(Number(assignmentRules.supportMinQuestionVolume)) ? Number(assignmentRules.supportMinQuestionVolume) : 50;
  const supportOnMultiMarket = assignmentRules.supportOnMultiMarket !== false;
  const supportNeeded =
    complexity.level >= supportMinComplexityLevel ||
    (supportOnMultiMarket && profile.multiMarket) ||
    (profile.questionVolume || 0) > supportMinQuestionVolume;
  const scoredSupport = applyBobAffinity(
    supportPool.filter((pc) => pc.n !== lead?.name).map((pc) => scoreCandidate(pc, profile, complexity, "support", intakeDate, windowEnd, ptoWindowUsed)).sort((a, b) => b.score - a.score),
    bobPreferredPcNames,
  );
  const bobSupportName = pickBobSupportName(bobAssignment, [lead?.name]);
  const bobSupportPc = bobSupportName ? PC_ROSTER.find((pc) => pc.n === bobSupportName && pc.n !== lead?.name) : null;
  let support = supportNeeded ? scoredSupport[0] : null;
  if (supportNeeded && bobOverrideAllowed && bobSupportPc) {
    support = scoreCandidate(bobSupportPc, profile, complexity, "support", intakeDate, windowEnd, ptoWindowUsed);
    support.preassignedByBob = true;
    support.preassignmentSource = bobAssignment.sourceSheet;
  }
  const scoredAlternates = applyBobAffinity(
    alternativePool
    .filter((pc) => pc.n !== lead?.name && pc.n !== support?.name)
    .map((pc) => scoreCandidate(pc, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed))
    .sort((a, b) => b.score - a.score),
    bobPreferredPcNames,
  );
  return { status: "recommended", recommended: lead, support, supportNeeded, alternatives: scoredAlternates.slice(0, 3), eligibleLevels, requestedTags, marketTags, sourceRoute, assignmentWindow, excludedLogic, ptoWindowUsed, blockingWarnings, bobAssignment };
}

function scoreQaCandidate(qa, profile, complexity, role, windowStart, windowEnd, ptoWindowUsed) {
  const levels = requiredQaLevels(complexity.level);
  const requestedTags = profileSkillTags(profile);
  const matchedSkills = qa.s.filter((skill) => requestedTags.includes(skill));
  const ptoConflicts = ptoWindowUsed ? qa.p.filter((range) => overlapsWindow(range, windowStart, windowEnd)) : [];
  const levelFit = levels.includes(qa.l) ? 25 : 0;
  const skillFit = requestedTags.length ? Math.min(25, matchedSkills.length * 6) : 12;
  const capacityFit = qa.cap == null ? 8 : Math.max(0, Math.round((1 - qa.cap / FULL_CAPACITY_SCORE) * 20));
  const ptoFit = ptoWindowUsed ? (ptoConflicts.length ? 0 : 15) : null;
  const workloadFit = qa.a == null ? 2 : Math.max(0, 5 - qa.a);
  const historyFit = Math.min(10, Math.round(((qa.h?.[role] || 0) / 2)));
  const scoreBreakdown = { levelFit, skillFit, capacityFit, ptoFit, workloadFit, historyFit };
  const rawScore = levelFit + skillFit + capacityFit + (ptoFit ?? 0) + workloadFit + historyFit;
  const maxScore = ptoWindowUsed ? 100 : 85;
  return {
    name: qa.n,
    level: qa.l,
    capsule: qa.c,
    teamLead: qa.d,
    capacityScore: qa.cap,
    activeProjects: qa.a,
    avgComplexity: qa.avg,
    score: Math.max(0, Math.min(100, Math.round((rawScore / maxScore) * 100))),
    scoreBreakdown,
    matchedSkills,
    requestedTags,
    ptoConflicts,
    ptoWindowUsed,
    history: qa.h
  };
}

export function recommendQA(profile, complexity, ruleConfig = null, recommendedPc = null) {
  const assignmentRules = assignmentRuleConfig(ruleConfig);
  const bobAssignment = findBobAssignment(profile);
  const bobPreferredQaNames = collectBobQaNames(bobAssignment);
  const bobOverrideAllowed = Boolean(bobAssignment && bobAssignment.confidence !== "low");
  const sourceRoute = sourceAssignmentRoute(profile, ruleConfig);
  const eligibleLevels = requiredQaLevels(complexity.level);
  const intakeDate = parseDate(profile.intakeDate);
  const dueDate = parseDate(profile.dueDate);
  const internalPtoWindowEnd = intakeDate && !dueDate ? addDays(intakeDate, 21) : null;
  const effectiveWindowEnd = dueDate || internalPtoWindowEnd;
  const ptoWindowUsed = Boolean(intakeDate && effectiveWindowEnd && effectiveWindowEnd >= intakeDate);
  const windowEnd = ptoWindowUsed ? effectiveWindowEnd : null;
  const assignmentWindow = {
    start: intakeDate ? dateOnly(intakeDate) : "Intake date not available",
    end: ptoWindowUsed ? dateOnly(effectiveWindowEnd) : dueDate ? dateOnly(dueDate) : "Assignment window end not available",
    ptoWindowUsed,
    internalPtoWindowUsed: Boolean(internalPtoWindowEnd),
  };
  const requestedTags = profileSkillTags(profile);
  const blockingWarnings = [];
  const marketTags = requestedMarketTags(requestedTags);
  
  // Exclude PC and support PC from QA eligibility
  const pcExcludeNames = new Set();
  if (recommendedPc?.recommended?.name) pcExcludeNames.add(recommendedPc.recommended.name);
  if (recommendedPc?.support?.name) pcExcludeNames.add(recommendedPc.support.name);
  
  let levelAlignedPool = QA_ROSTER.filter((qa) => eligibleLevels.includes(qa.l) && !pcExcludeNames.has(qa.n));
  let eligiblePool = levelAlignedPool;
  let supportPool = levelAlignedPool;
  let alternativePool = levelAlignedPool;
  if (!eligiblePool.length) {
    blockingWarnings.push({
      type: "no-level-aligned-qa",
      title: "No level-aligned QA Reviewer found",
      detail: `No QA Reviewer matched the expected QA levels (${complexity.level <= 2 ? "III, IV" : complexity.level <= 4 ? "IV, V" : "V"}). Showing the best available roster fit instead.`,
    });
    eligiblePool = QA_ROSTER.filter((qa) => !pcExcludeNames.has(qa.n));
    supportPool = QA_ROSTER.filter((qa) => !pcExcludeNames.has(qa.n));
    alternativePool = QA_ROSTER.filter((qa) => !pcExcludeNames.has(qa.n));
  }
  if (sourceRoute?.capsule) {
    const capsulePool = eligiblePool.filter((qa) => qa.c === sourceRoute.capsule);
    if (capsulePool.length) {
      eligiblePool = capsulePool;
      supportPool = capsulePool;
      alternativePool = capsulePool;
    }
  }
  if (marketTags.length) {
    const marketLeadPool = eligiblePool.filter((qa) => qa.s.some((skill) => marketTags.includes(skill)));
    const marketSupportPool = supportPool.filter((qa) => qa.s.some((skill) => marketTags.includes(skill)));
    const marketAlternativePool = alternativePool.filter((qa) => qa.s.some((skill) => marketTags.includes(skill)));
    if (marketLeadPool.length) {
      eligiblePool = marketLeadPool;
    }
    if (marketSupportPool.length) supportPool = marketSupportPool;
    if (marketAlternativePool.length) alternativePool = marketAlternativePool;
  }
  const scoredLeads = applyBobAffinity(
    eligiblePool.map((qa) => scoreQaCandidate(qa, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed)).sort((a, b) => b.score - a.score),
    bobPreferredQaNames,
  );
  const bobQaLeadName = pickBobQaPrimaryName(bobAssignment);
  const bobQaLead = bobQaLeadName ? QA_ROSTER.find((qa) => qa.n === bobQaLeadName) : null;
  let lead = scoredLeads.find((qa) => qa.matchedSkills.length || requestedTags.length === 0) || scoredLeads[0];
  if (bobOverrideAllowed && bobQaLead && !pcExcludeNames.has(bobQaLead.n)) {
    lead = scoreQaCandidate(bobQaLead, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed);
    lead.preassignedByBob = true;
    lead.preassignmentSource = bobAssignment.sourceSheet;
    blockingWarnings.push({
      type: "bob-qa-preassignment-match",
      title: "Book of Business QA reviewer matched",
      detail: `Using BOB QA reviewer ${bobQaLead.n} from ${bobAssignment.sourceSheet} (${bobAssignment.confidence} confidence match).`,
    });
  }
  const supportMinComplexityLevel = Number.isFinite(Number(assignmentRules.supportMinComplexityLevel)) ? Number(assignmentRules.supportMinComplexityLevel) : 3;
  const supportMinQuestionVolume = Number.isFinite(Number(assignmentRules.supportMinQuestionVolume)) ? Number(assignmentRules.supportMinQuestionVolume) : 50;
  const supportOnMultiMarket = assignmentRules.supportOnMultiMarket !== false;
  const supportNeeded =
    complexity.level >= supportMinComplexityLevel ||
    (supportOnMultiMarket && profile.multiMarket) ||
    (profile.questionVolume || 0) > supportMinQuestionVolume;
  const scoredSupport = applyBobAffinity(
    supportPool
      .filter((qa) => qa.n !== lead?.name)
      .filter((qa) => qa.l <= (lead?.level || qa.l))
      .map((qa) => scoreQaCandidate(qa, profile, complexity, "support", intakeDate, windowEnd, ptoWindowUsed))
      .sort((a, b) => b.score - a.score),
    bobPreferredQaNames,
  );
  const bobQaSupportName = pickBobQaSupportName(bobAssignment, [lead?.name]);
  const bobQaSupport = bobQaSupportName ? QA_ROSTER.find((qa) => qa.n === bobQaSupportName && qa.n !== lead?.name) : null;
  let support = supportNeeded ? scoredSupport[0] : null;
  if (supportNeeded && bobOverrideAllowed && bobQaSupport && bobQaSupport.l <= (lead?.level || bobQaSupport.l)) {
    support = scoreQaCandidate(bobQaSupport, profile, complexity, "support", intakeDate, windowEnd, ptoWindowUsed);
    support.preassignedByBob = true;
    support.preassignmentSource = bobAssignment.sourceSheet;
  }
  const scoredAlternates = applyBobAffinity(
    alternativePool
    .filter((qa) => qa.n !== lead?.name && qa.n !== support?.name)
    .map((qa) => scoreQaCandidate(qa, profile, complexity, "lead", intakeDate, windowEnd, ptoWindowUsed))
    .sort((a, b) => b.score - a.score),
    bobPreferredQaNames,
  );
  return { status: "recommended", recommended: lead, support, supportNeeded, alternatives: scoredAlternates.slice(0, 3), eligibleLevels, requestedTags, marketTags, sourceRoute, assignmentWindow, ptoWindowUsed, blockingWarnings, bobAssignment };
}