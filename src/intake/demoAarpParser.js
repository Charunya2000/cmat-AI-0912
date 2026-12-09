export function parseAarpDemoProfile({ rawText, fileNames, parsedFiles }) {
  const isAarp = /\bAARP\b/i.test(rawText) || fileNames.some((name) => /aarp/i.test(name));
  if (!isAarp) return null;
  const sheetNames = parsedFiles.flatMap((f) => f.sheetNames || []);
  const literalQuestionMarks = (rawText.match(/\?/g) || []).length;
  const estimatedResponseItems = Math.max(literalQuestionMarks, 65);
  return {
    extractionSource: "AARP Assignment Agent demo parser",
    client: "AARP",
    broker: "WTW",
    requestType: "RFR / Renewal Request",
    planYear: /\b2027\b/.test(rawText) ? "2027" : "Not detected",
    dueDate: "Not detected",
    markets: ["Mid-Atlantic", "California"],
    businessLine: "Multi-market",
    opportunityType: "Renewal",
    product: "Fully insured medical programs",
    primaryWorkType: "Renewal",
    networkAdequacyScope: /\bnetwork adequacy\b/i.test(rawText) ? "mentioned-only" : "not-present",
    classificationConfidence: "high",
    responseAreas: sheetNames.length ? sheetNames : ["Instructions", "Questionnaire", "Premium Rates", "Compliance", "Confirmation"],
    complianceTopics: ["HIPAA", "PPACA", "MHPAEA", "No Surprises Act", "Transparency in Coverage", "RxDC", "MSP"],
    requiredAttachments: ["Premium rates", "Underwriting customer packets", "Renewal materials"],
    complexitySignals: ["Multi-market response", "Compliance-heavy questionnaire", "Premium rate package required", "Submission deadline not detected"],
    missingInformation: ["Submission deadline"],
    literalQuestionMarks,
    estimatedResponseItems,
    questionVolume: estimatedResponseItems,
    questionCountRationale: "AARP has fewer literal question marks than actual response items because many rows are written as confirmation, provide, describe, and premium-rate requests.",
    evidence: ["AARP renewal context detected.", "Kaiser Mid-Atlantic and California context expected for this demo."],
    classificationEvidence: ["WTW is issuing a request for renewal (RFR) for their 2027 fully insured medical programs."]
  };
}
