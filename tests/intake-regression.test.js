import test from "node:test";
import assert from "node:assert/strict";

import { normalizeMarkets, normalizeProfile, recommendPC } from "../src/intake/rulesEngine.js";
import { runIntakeTask } from "../src/intake/runIntakeTask.js";

test("product/funding text is not accepted as a market", () => {
  assert.deepEqual(normalizeMarkets("Fully Insured Medical"), []);
  assert.deepEqual(normalizeMarkets(["California", "Fully Insured Medical"]), ["California"]);
});

test("normalizeProfile moves invalid market text out of Markets/Regions display path", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      markets: "Fully Insured Medical",
      businessLine: "Fully Insured Medical",
      opportunityType: "Renewal",
      product: "Not detected",
      questionVolume: 25,
    },
    {
      rawText: "AARP request for renewal for fully insured medical programs.",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );

  assert.deepEqual(profile.markets, ["Not detected"]);
  assert.equal(profile.product, "Fully insured medical");
  assert.equal(profile.businessLine, "Market-specific / Unknown");
});

test("recommendation asks for missing market before selecting a PC", async () => {
  const file = new File(
    ["Acme RFR renewal for fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /I need a little more classification detail/);
  assert.match(response, /Market \/ location/);
  assert.match(response, /Markets \/ Regions\*\*: Not detected/);
  assert.match(response, /Update market region to \[actual market\]/);
  assert.match(response, /Update business line to \[actual business type\]/);
  assert.match(response, /Proceed with available information/);
  assert.doesNotMatch(response, /Update opportunity type to Renewal/);
  assert.doesNotMatch(response, /Recommended Proposal Consultant:/);
});

test("summary suggestions do not ask for already detected market", async () => {
  const file = new File(
    ["Acme RFR renewal for California large group fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Summarize the content" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Markets \/ Regions\*\*: California/);
  assert.doesNotMatch(response, /Update market region/);
});

test("recommendation includes plain-language rationale and scoring factors", async () => {
  const file = new File(
    ["Acme RFP renewal for California large group fully insured medical programs. Please provide premium rates."],
    "acme-rfp.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Recommended Proposal Consultant:/);
  assert.match(response, /Rationale for choosing/);
  assert.match(response, /What factors went into this/);
  assert.match(response, /Alternate PCs/);
  assert.match(response, /Request fit/);
  assert.match(response, /Availability/);
  assert.doesNotMatch(response, /Plain-English rationale/);
  assert.doesNotMatch(response, /Support rationale/);
  assert.doesNotMatch(response, /Demo date defaults/);
});

test("renewal with network adequacy mention is not routed as network adequacy", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "Network Adequacy",
      primaryWorkType: "Network Adequacy",
      networkAdequacyScope: "mentioned-only",
      markets: ["California", "Mid-Atlantic"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
    },
    {
      rawText: "AARP 2027 RFR renewal questionnaire. Please answer one network adequacy question.",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );

  assert.equal(profile.requestType, "RFR / Renewal Request");
  assert.equal(profile.primaryWorkType, "Renewal");
  assert.equal(profile.networkAdequacyScope, "mentioned-only");
});

test("AARP demo PTO conflict prevents Jemalle lead recommendation", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      markets: ["Mid-Atlantic", "California"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
      estimatedResponseItems: 95,
      intakeDate: "2026-06-17",
      dueDate: "2026-07-08",
    },
    {
      rawText: "AARP 2027 RFR renewal Mid-Atlantic California fully insured medical premium rates Medicare compliance",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );
  const rec = recommendPC(profile, { level: 3 });

  assert.equal(rec.ptoWindowUsed, true);
  assert.notEqual(rec.recommended?.name, "Jemalle Hebron");
  assert.notEqual(rec.support?.name, "Jemalle Hebron");
});

test("explicit proceed can recommend with available information", async () => {
  const file = new File(
    ["Acme RFR renewal for fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Proceed with available information" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Recommended Proposal Consultant:/);
  assert.match(response, /Not detected; .*Renewal/);
});

test("Colorado recommendation excludes non-Colorado Capsule I lead", () => {
  const profile = normalizeProfile(
    {
      client: "Acme",
      requestType: "RFP",
      markets: ["Colorado"],
      businessLine: "Large Group / Strategic",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 25,
    },
    { rawText: "Colorado large group renewal fully insured medical", fileNames: ["acme.txt"], parsedFiles: [] }
  );
  const rec = recommendPC(profile, { level: 3 });

  assert.notEqual(rec.recommended?.name, "Jemalle Hebron");
  assert.equal(rec.recommended?.capsule, "Capsule II");
});
