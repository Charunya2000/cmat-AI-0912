/**
 * AgentDesk.jsx
 * Kaiser Permanente · CMAT Agent for RFP Processing
 *
 * Modern glassmorphic UI with auto-greet flow.
 * Clicking an agent in the sidebar automatically opens a session
 * with a greeting message + quick prompt chips.
 */

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { runIntakeTask } from "./intake/runIntakeTask.js";
import { runQaTask } from "./qa/runQaTask.js";
import { runScoringTask } from "./scoring/runScoringTask.js";
import {
  DEFAULT_INTAKE_RULE_CONFIG,
  INTAKE_RULE_CONFIG_STORAGE_KEY,
  normalizeIntakeRuleConfig,
  readStoredIntakeRuleConfig,
  serializeIntakeRuleConfig,
} from "./intake/ruleConfig.js";
import { parseFilesWithBackend, answerCustomQaQuestion, addWordComments, loadQaSessions, saveQaSession, deleteQaSession, compareQaReviews } from "./intake/llmClient.js";
import { hasCompoundFileHeader } from "./intake/fileParser.js";
import { runQaReview } from "./qa/qaEngine.js";
import { QuestionGapModal } from "./scoring/QuestionGapModal.jsx";
import { WeakQuestionsModal } from "./scoring/WeakQuestionModal.jsx";
import * as XLSX from "xlsx";
import React from 'react';

// ─────────────────────────────────────────────
// AGENT CONFIG
// ─────────────────────────────────────────────
const AGENT_CONFIG = {
  intake: {
    key: "intake",
    name: "Intake & Assignment Agent",
    shortName: "Intake & Assignment",
    subtitle: "RFP triage and Proposal Consultant assignment",
    desc: "Summarize & routing",
    icon: "📋",
    gradient: "linear-gradient(135deg, #003B71 0%, #006BA6 50%, #1E63A8 100%)",
    color: "#006BA6",
    colorSoft: "#E6F1FB",
    colorRing: "#006BA633",
    uploadTitle: "Drop RFP files here",
    uploadHint: "PDF · Word · Excel · Broker portal exports",
    placeholder: "Upload an RFP or ask the agent…",
    greeting: {
      headline: "Hi — I'm your Intake & Assignment Agent.",
      body: "I help you decide who should own each new RFP. Upload an RFP to get started — I'll read it, score its complexity, recommend the best-fit Proposal Consultant, and flag risks before work begins.",
      headlineWithFile: "Got it — I've got the RFP.",
      bodyWithFile: "is loaded. Pick a quick action below, or ask me anything about the RFP.",
      capabilitiesLabel: "Once an RFP is uploaded, I can:",
      capabilities: [
        { icon: "👤", label: "Match the right Proposal Consultant", desc: "Skills, workload, PTO, history" },
        { icon: "📊", label: "Score complexity", desc: "1–5 scale with reasoning" },
        { icon: "⚠️", label: "Surface risks early", desc: "Deadlines, custom requirements, gaps" },
      ],
    },
    suggestions: [
      { icon: "👤", text: "Recommend a Proposal Consultant for this RFP" },
      { icon: "📊", text: "Score complexity (1-5)" },
      { icon: "⚠️", text: "Flag risks and red flags" },
      { icon: "📝", text: "Summarize the content" },
    ],
  },
  qa: {
    key: "qa",
    name: "QA Review Agent",
    shortName: "QA Review",
    subtitle: "Quality, compliance, style & consistency",
    desc: "Quality & compliance",
    icon: "✓",
    gradient: "linear-gradient(135deg, #059669 0%, #10B981 100%)",
    color: "#059669",
    colorSoft: "#D1FAE5",
    colorRing: "#05966933",
    uploadTitle: "Drop draft proposals here for review",
    uploadHint: "PDF · Word · Excel",
    placeholder: "Upload a draft or ask the agent…",
    greeting: {
      headline: "Hi — I'm your QA Review Agent.",
      body: "I review draft proposals for terminology, brand voice, formatting, consistency, and compliance issues. Upload a draft to get started — I'll catch the mechanical stuff so your reviewers can focus on substance.",
      headlineWithFile: "Got it — I've got the draft.",
      bodyWithFile: "is loaded. Pick a quick action below, or ask me anything about the draft.",
      capabilitiesLabel: "Once a draft is uploaded, I can:",
      capabilities: [
        { icon: "📖", label: "Brand voice", desc: "Kaiser terminology & style enforcement" },
        { icon: "🔀", label: "Consistency", desc: "Cross-section term & numeric checks" },
        { icon: "🛡️", label: "Compliance", desc: "Legal/regulatory language flags" },
      ],
    },
    suggestions: [
      { icon: "🔍", text: "Run full QA review" },
      { icon: "📖", text: "Run style guide quality check" },
      { icon: "🛡️", text: "Flag compliance & legal issues" },
      { icon: "📝", text: "Summarize the content" },
    ],
  },
  score: {
    key: "score",
    name: "RFP Scoring Agent",
    shortName: "RFP Scoring",
    subtitle: "Rubric evaluation & win-probability scoring",
    desc: "Rubric evaluation",
    icon: "📊",
    gradient: "linear-gradient(135deg, #7C3AED 0%, #A78BFA 100%)",
    color: "#7C3AED",
    colorSoft: "#EDE9FE",
    colorRing: "#7C3AED33",
    uploadTitle: "Drop final draft proposals here for scoring",
    uploadHint: "PDF · Word · Excel",
    placeholder: "Upload a draft for scoring…",
    greeting: {
      headline: "Hi — I'm your RFP Scoring Agent.",
      body: "I score draft proposals against RFP requirements and win/loss patterns. Upload a final draft to get started — I'll flag weak responses, surface disqualification risks, and tell you exactly where to spend the time you have left before submission.",
      headlineWithFile: "Got it — I've got the draft.",
      bodyWithFile: "is loaded. Pick a quick action below, or ask me anything about scoring.",
      capabilitiesLabel: "Once a draft is uploaded, I can:",
      capabilities: [
        { icon: "🎯", label: "Quality scoring", desc: "Per-requirement evaluation" },
        { icon: "📈", label: "Win patterns", desc: "Compare against past winners" },
        { icon: "🚨", label: "Risk surfacing", desc: "Critical gaps & weak responses" },
      ],
    },
    suggestions: [
      { icon: "📊", text: "Score this proposal" },
      { icon: "🚨", text: "Find critical gaps" },
      { icon: "📋", text: "What follow-up questions can I ask?" },
    ],
  },
};

const AGENT_KEYS = ["intake", "qa", "score"];

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
let _sessionCounter = 0;
const makeSessionId = () => `S${++_sessionCounter}_${Date.now()}`;
const timeLabel = () =>
  new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const titleFromFiles = (files = [], { preferNonRubric = false } = {}) => {
  if (!files.length) return null;
  const titleFile = preferNonRubric ? (files.find((file) => !looksLikeRubric(file)) || files[0]) : files[0];
  const base = titleFile.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  const suffix = files.length > 1 ? ` +${files.length - 1}` : "";
  return `${base}${suffix}`.slice(0, 48);
};
const fileKey = (file) => `${file.name}:${file.size}:${file.lastModified}`;
const looksLikeRubric = (file) => {
  const name = (file?.name || "").toLowerCase();
  return /(rubric|scoring[-_ ]?(sheet|matrix|criteria|guide)|evaluation[-_ ]?(criteria|matrix|sheet)|weights?[-_ ]?sheet)/i.test(name);
};
const uniqueSessionTitle = (title, sessions = [], excludeId = null) => {
  if (!title) return title;
  const sameBaseCount = sessions.filter((s) => {
    if (s.id === excludeId) return false;
    const existing = (s.title || "").replace(/\s+#\d+$/, "");
    return existing === title;
  }).length;
  return sameBaseCount ? `${title} #${sameBaseCount + 1}` : title;
};

const fmtSize = (b) => {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
};

const fileExtIcon = (name) => {
  const ext = name.split(".").pop().toLowerCase();
  if (ext === "pdf") return "📄";
  if (["doc", "docx"].includes(ext)) return "📝";
  if (["xls", "xlsx"].includes(ext)) return "📊";
  return "📎";
};

const DIRECTOR_NAMES = ["Melody Dennis", "Keva Peairs"];
const sanitizeDirectorNames = (text = "") => text;

const extractPersonNames = (text = "") => {
  const blocked = new Set([
    "Proposal Consultant",
    "Recommended Proposal",
    "Comparison Summary",
    "Practical Takeaway",
    "Missing Due",
    "Content Complexity",
    "Question Volume",
    "Opportunity Type",
    "Melody Dennis",
    "Keva Peairs",
    "Director Melody",
    "Director Keva",
  ]);
  return [...new Set(
    [...text.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g)]
      .map((m) => m[1].trim())
      .filter((name) => !blocked.has(name) && !DIRECTOR_NAMES.includes(name) && !/^(Level|Score|Capacity|PTO|RFP|RFR)\b/.test(name))
  )].slice(0, 4);
};

const normalizePrompt = (value = "") => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const SUGGESTED_PROMPT_TARGET = 5;
const SCORE_PROVIDER_STORAGE_KEY = "cmat.score-model-provider";
const INTAKE_RULE_MARKETS = ["California", "Colorado", "Hawaii", "Mid-Atlantic", "Northwest", "Washington"];
const addPrompt = (prompts, prompt) => {
  if (prompt && !prompts.some((existing) => normalizePrompt(existing) === normalizePrompt(prompt))) prompts.push(prompt);
};
const editablePromptDraft = (prompt = "") => {
  if (!/\[[^\]]+\]/.test(prompt)) return null;
  return `${prompt.replace(/\s*\[[^\]]+\]/g, " ").replace(/\s+/g, " ").trimEnd()} `;
};

const decodeBase64Json = (payload = "") => {
  const binary = atob(payload);
  if (typeof TextDecoder !== "undefined") {
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  return JSON.parse(binary);
};

const cloneRuleConfig = (config) => JSON.parse(JSON.stringify(normalizeIntakeRuleConfig(config || DEFAULT_INTAKE_RULE_CONFIG)));

const parseRuleNumber = (value = "") => {
  const match = String(value || "").match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
};

const parseWeightValue = (raw = "") => {
  const match = String(raw || "").match(/(\d+(?:\.\d+)?)(\s*%?)/);
  if (!match) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) return null;
  return match[2].includes("%") || numeric > 1 ? numeric / 100 : numeric;
};

const formatIntakeRuleSnapshot = (config) => {
  const cfg = normalizeIntakeRuleConfig(config || DEFAULT_INTAKE_RULE_CONFIG);
  return [
    "Current intake rules:",
    `- Complexity weights: content ${cfg.complexity.weights.content.toFixed(2)}, volume ${cfg.complexity.weights.volume.toFixed(2)}, opportunity ${cfg.complexity.weights.opportunity.toFixed(2)}, additional ${cfg.complexity.weights.additional.toFixed(2)}`,
    `- Volume thresholds: L1 <= ${cfg.complexity.volumeThresholds[0]}, L2 <= ${cfg.complexity.volumeThresholds[1]}, L3 <= ${cfg.complexity.volumeThresholds[2]}, L4 <= ${cfg.complexity.volumeThresholds[3]}`,
    `- Risk: compliance hits >= ${cfg.risk.complianceHitsMedium}, senior review min complexity ${cfg.risk.seniorReviewMinLevel}`,
    `- Assignment: support min complexity ${cfg.assignment.supportMinComplexityLevel}, support min response items ${cfg.assignment.supportMinQuestionVolume}, multi-market support ${cfg.assignment.supportOnMultiMarket ? "on" : "off"}`,
  ].join("\n");
};

const tryApplyIntakeRuleEditFromChat = (text, currentConfig) => {
  const message = String(text || "").trim();
  if (!message) return { handled: false };

  const normalizedCurrent = normalizeIntakeRuleConfig(currentConfig || DEFAULT_INTAKE_RULE_CONFIG);
  const lower = message.toLowerCase();

  const looksLikeRuleIntent =
    /^\/rules\b/.test(lower)
    || (
      /(rule|rules|threshold|weight|capsule|multi\s*-?\s*market|support|compliance|senior review|assignment)/.test(lower)
      && /(set|change|update|adjust|increase|decrease|raise|lower|make|turn|enable|disable|reset|default|override|show|list)/.test(lower)
    );

  if (!looksLikeRuleIntent) return { handled: false };

  const wantsStatus =
    /(^\/rules\s+(show|list|status|current)\b)/.test(lower)
    || /\b(show|list)\b.*\b(rule|rules)\b/.test(lower)
    || /\bcurrent\b.*\b(rule|rules|thresholds|weights)\b/.test(lower);

  if (wantsStatus) {
    return {
      handled: true,
      applied: false,
      reply: formatIntakeRuleSnapshot(normalizedCurrent),
    };
  }

  const wantsReset =
    /^\/rules\s+reset\b/.test(lower)
    || /\b(reset|revert|restore)\b.*\b(rule|rules)\b/.test(lower)
    || /\bdefault\b.*\b(rule|rules|thresholds|weights)\b/.test(lower);

  if (wantsReset) {
    return {
      handled: true,
      applied: true,
      nextConfig: normalizeIntakeRuleConfig(DEFAULT_INTAKE_RULE_CONFIG),
      changeLines: ["- Reset all intake rules to defaults."],
      reply: "Applied. Intake rules are reset to defaults.",
    };
  }

  const next = cloneRuleConfig(normalizedCurrent);
  const changeLines = [];
  const addChange = (label, beforeValue, afterValue) => {
    if (beforeValue === afterValue) return;
    changeLines.push(`- ${label}: ${beforeValue} -> ${afterValue}`);
  };

  const captureNumber = (patterns = []) => {
    for (const pattern of patterns) {
      const match = lower.match(pattern);
      if (match) {
        const parsed = parseRuleNumber(match[1]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };

  const supportMinQuestionExplicit = captureNumber([
    /support(?:\s+min)?\s+(?:question|response)\s*(?:items?|volume)?(?:\s+threshold)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /support(?:\s+threshold)?\s*(?:to|=|as)\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (supportMinQuestionExplicit !== null) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = Math.round(supportMinQuestionExplicit);
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  } else if (/support/.test(lower) && /(response|question)/.test(lower) && /(stricter|higher|increase|raise)/.test(lower)) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = before + 10;
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  } else if (/support/.test(lower) && /(response|question)/.test(lower) && /(looser|lower|decrease|reduce)/.test(lower)) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = before - 10;
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  }

  const supportMinComplexity = captureNumber([
    /support(?:\s+min)?\s+complexity(?:\s+level)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /min(?:imum)?\s+complexity(?:\s+level)?\s+for\s+support\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (supportMinComplexity !== null) {
    const before = next.assignment.supportMinComplexityLevel;
    next.assignment.supportMinComplexityLevel = Math.round(supportMinComplexity);
    addChange("Support min complexity", before, next.assignment.supportMinComplexityLevel);
  }

  const complianceHits = captureNumber([
    /compliance(?:\s+heavy)?(?:\s+trigger)?\s+hits\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /compliance(?:\s+risk)?\s+threshold\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (complianceHits !== null) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = Math.round(complianceHits);
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  } else if (/compliance/.test(lower) && /sensitivity/.test(lower) && /(reduce|lower|less)/.test(lower)) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = before + 2;
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  } else if (/compliance/.test(lower) && /sensitivity/.test(lower) && /(increase|higher|more)/.test(lower)) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = before - 2;
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  }

  const seniorReviewMin = captureNumber([
    /senior\s+review(?:\s+min)?(?:\s+complexity|\s+level)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /senior\s+review\s+threshold\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (seniorReviewMin !== null) {
    const before = next.risk.seniorReviewMinLevel;
    next.risk.seniorReviewMinLevel = Math.round(seniorReviewMin);
    addChange("Senior review min complexity", before, next.risk.seniorReviewMinLevel);
  }

  if (/multi\s*-?\s*market/.test(lower)) {
    const before = next.assignment.supportOnMultiMarket;
    if (/(disable|off|false|without|do\s+not|don't)/.test(lower)) {
      next.assignment.supportOnMultiMarket = false;
    } else if (/(enable|on|true|require|with)/.test(lower)) {
      next.assignment.supportOnMultiMarket = true;
    }
    addChange("Multi-market support requirement", before ? "on" : "off", next.assignment.supportOnMultiMarket ? "on" : "off");
  }

  const weightFields = {
    content: "Content weight",
    volume: "Volume weight",
    opportunity: "Opportunity weight",
    additional: "Additional factors weight",
  };
  Object.entries(weightFields).forEach(([key, label]) => {
    const regex = new RegExp(`${key}\\s*(?:weight)?\\s*(?:to|=|as)?\\s*(-?\\d+(?:\\.\\d+)?\\s*%?)`, "i");
    const match = message.match(regex);
    if (!match) return;
    const parsed = parseWeightValue(match[1]);
    if (parsed === null) return;
    const before = next.complexity.weights[key];
    next.complexity.weights[key] = parsed;
    addChange(label, before.toFixed(2), parsed.toFixed(2));
  });

  Array.from(message.matchAll(/level\s*([1-4])\s*(?:upper\s*bound|max|threshold)\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/gi)).forEach((match) => {
    const level = Math.max(1, Math.min(4, Number(match[1]))) - 1;
    const parsed = parseRuleNumber(match[2]);
    if (parsed === null) return;
    const before = next.complexity.volumeThresholds[level];
    next.complexity.volumeThresholds[level] = Math.round(parsed);
    addChange(`Level ${level + 1} upper bound`, before, next.complexity.volumeThresholds[level]);
  });

  INTAKE_RULE_MARKETS.forEach((market) => {
    const regex = new RegExp(`${market.toLowerCase().replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}[^\\n,.]{0,30}(capsule\\s*ii|capsule\\s*i|auto|default|\\bii\\b|\\bi\\b|\\b2\\b)`, "i");
    const match = lower.match(regex);
    if (!match) return;
    const token = match[1];
    let nextValue = "auto";
    if (/capsule\s*ii|\bii\b|\b2\b/.test(token)) nextValue = "Capsule II";
    else if (/capsule\s*i|\bi\b/.test(token)) nextValue = "Capsule I";
    const before = next.assignment.marketCapsuleOverrides[market];
    next.assignment.marketCapsuleOverrides[market] = nextValue;
    addChange(`${market} capsule override`, before, nextValue);
  });

  const normalizedNext = normalizeIntakeRuleConfig(next);
  const didChange = JSON.stringify(normalizedNext) !== JSON.stringify(normalizedCurrent);
  if (!didChange) {
    return {
      handled: true,
      applied: false,
      reply: [
        "I could not map that request to a supported intake rule update.",
        "Try examples:",
        "- `Set support min response items to 75`",
        "- `Increase volume weight to 40% and lower content weight to 30%`",
        "- `Set California to Capsule II`",
        "- `/rules show`",
      ].join("\n"),
    };
  }

  return {
    handled: true,
    applied: true,
    nextConfig: normalizedNext,
    changeLines,
    reply: [
      "Parsed intake rule updates:",
      ...(changeLines.length ? changeLines : ["- Updated rule configuration."]),
    ].join("\n"),
  };
};

const extractCriterionGapsFromMarkdown = (text = "") => {
  const match = text.match(/<!-- criterion-gaps-data: ([\s\S]*?) -->/);
  if (!match) return null;
  try {
    // First, try parsing as raw JSON (new behavior)
    try {
      return JSON.parse(match[1]);
    } catch (parseErr) {
      // Fall back to base64 decoding (legacy support)
      return decodeBase64Json(match[1]);
    }
  } catch (e) {
    console.warn("Failed to parse criterion gaps data:", e);
    return null;
  }
};

const extractScoringDeepDiveFromMarkdown = (text = "") => {
  const match = text.match(/<!-- scoring-deep-dive-data: ([\s\S]*?) -->/);
  if (!match) return null;
  try {
    // First, try parsing as raw JSON (new behavior)
    try {
      return JSON.parse(match[1]);
    } catch (parseErr) {
      // Fall back to base64 decoding (legacy support)
      return decodeBase64Json(match[1]);
    }
  } catch (e) {
    console.warn("Failed to parse scoring deep-dive data:", e);
    return null;
  }
};

const stripCriterionGapsDataComment = (text = "") => {
  return text.replace(/<!--\s*criterion-gaps-data:\s*[\s\S]*?\s*-->\n?/g, "");
};

const stripScoringDeepDiveDataComment = (text = "") => {
  return text.replace(/<!--\s*scoring-deep-dive-data:\s*[\s\S]*?\s*-->\n?/g, "");
};

const compactText = (text = "", max = 210) => {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const ScoringDeepDivePanel = ({ data, onQuestionClick }) => {
  if (!data) return null;
  const items = Array.isArray(data.items) ? data.items : [];
  const adjustments = Array.isArray(data.questionAdjustments) ? data.questionAdjustments : [];

  return (
    <details className="score-dive-panel">
      <summary className="score-dive-summary">
        <span className="score-dive-summary-icon">⌁</span>
        <span className="score-dive-summary-copy">
          <span className="score-dive-eyebrow">Dive deeper</span>
          <span className="score-dive-title">{data.title || "Point calculation and response adjustments"}</span>
          <span className="score-dive-subtitle">{data.summary}</span>
        </span>
        <span className="score-dive-score">{data.scoreLabel}</span>
      </summary>

      <div className="score-dive-body">
        <div className="score-dive-callouts">
          <div className="score-dive-callout">
            <span className="score-dive-callout-label">Formula</span>
            <span>{data.formulaNote}</span>
          </div>
          <div className="score-dive-callout muted">
            <span className="score-dive-callout-label">Denominator</span>
            <span>{data.denominatorNote}</span>
          </div>
        </div>

        <div className="score-dive-grid">
          {items.map((item, index) => {
            const tone = item.excluded ? "excluded" : item.pct >= 80 ? "strong" : item.pct >= 50 ? "partial" : "weak";
            return (
              <article key={`${item.label}-${index}`} className={`score-dive-card ${tone}`}>
                <div className="score-dive-card-head">
                  <div>
                    <div className="score-dive-card-title">{item.label}</div>
                    <div className="score-dive-card-meta">
                      Weight {item.weight} pts · {item.formula}
                    </div>
                  </div>
                  <span className="score-dive-card-score">{item.earned}</span>
                </div>

                <div className="score-dive-considered">
                  <span className="score-dive-mini-label">Model rationale</span>
                  {compactText(item.modelRationale || item.considered)}
                  {!!item.reasoningSource && <div className="score-dive-source">{item.reasoningSource}</div>}
                </div>

                {!!item.evidenceQuotes?.length && (
                  <div className="score-dive-evidence">
                    <span className="score-dive-mini-label">Evidence quoted by model</span>
                    <ul>
                      {item.evidenceQuotes.slice(0, 2).map((quote, quoteIndex) => <li key={quoteIndex}>“{compactText(quote, 140)}”</li>)}
                    </ul>
                  </div>
                )}

                {!!item.gaps?.length && (
                  <div className="score-dive-columns">
                    <div>
                      <span className="score-dive-mini-label">Gaps</span>
                      <ul>
                        {item.gaps.slice(0, 3).map((gap, gapIndex) => <li key={gapIndex}>{compactText(gap, 120)}</li>)}
                      </ul>
                    </div>
                    <div>
                      <span className="score-dive-mini-label">Adjustments</span>
                      <ul>
                        {(item.actions?.length ? item.actions : ["Strengthen with specific evidence and client-tailored detail."])
                          .slice(0, 3)
                          .map((action, actionIndex) => <li key={actionIndex}>{compactText(action, 120)}</li>)}
                      </ul>
                    </div>
                  </div>
                )}

              </article>
            );
          })}
        </div>

        {!!adjustments.length && (
          <div className="score-dive-adjustments">
            <div className="score-dive-section-title">Highest-impact question adjustments</div>
            {adjustments.slice(0, 5).map((question, index) => (
              <button
                key={index}
                type="button"
                className="score-dive-adjustment"
                onClick={() => onQuestionClick?.(question, { criterionLabel: "Question adjustment", currentScore: 0, weight: 0 })}
              >
                <span>{compactText(question.text || `Question ${index + 1}`, 140)}</span>
                <span>Review fix →</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <style>{`
        .score-dive-panel {
          margin: 14px 0 10px;
          border: 1px solid #D8E3F0;
          border-radius: 16px;
          background: linear-gradient(135deg, #F8FBFF 0%, #FFFFFF 70%);
          box-shadow: 0 8px 24px rgba(15, 30, 55, 0.06);
          overflow: hidden;
        }
        .score-dive-summary {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr) auto;
          gap: 12px;
          align-items: center;
          padding: 14px 16px;
          cursor: pointer;
          list-style: none;
        }
        .score-dive-summary::-webkit-details-marker { display: none; }
        .score-dive-summary-icon {
          width: 34px;
          height: 34px;
          border-radius: 12px;
          display: flex;
          align-items: center;
          justify-content: center;
          color: white;
          background: linear-gradient(135deg, #003B71 0%, #006BA6 100%);
          font-weight: 800;
        }
        .score-dive-summary-copy {
          display: flex;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
        }
        .score-dive-eyebrow {
          font-size: 10px;
          font-weight: 800;
          color: #006BA6;
          letter-spacing: .7px;
          text-transform: uppercase;
        }
        .score-dive-title {
          font-size: 14px;
          font-weight: 800;
          color: #0F1E37;
        }
        .score-dive-subtitle {
          font-size: 12px;
          color: #64748B;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .score-dive-score {
          font-size: 13px;
          font-weight: 800;
          color: #003B71;
          padding: 6px 10px;
          border-radius: 999px;
          background: #E6F1FB;
          white-space: nowrap;
        }
        .score-dive-body {
          border-top: 1px solid #E2E8F0;
          padding: 14px;
        }
        .score-dive-callouts {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          margin-bottom: 12px;
        }
        .score-dive-callout {
          display: flex;
          flex-direction: column;
          gap: 4px;
          padding: 10px 12px;
          border-radius: 12px;
          background: #EFF6FF;
          color: #334155;
          font-size: 12.5px;
          line-height: 1.45;
        }
        .score-dive-callout.muted { background: #F8FAFC; }
        .score-dive-callout-label,
        .score-dive-mini-label,
        .score-dive-section-title {
          font-size: 10px;
          font-weight: 800;
          color: #64748B;
          letter-spacing: .5px;
          text-transform: uppercase;
        }
        .score-dive-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
          gap: 12px;
        }
        .score-dive-card {
          border: 1px solid #E2E8F0;
          border-left: 4px solid #64748B;
          border-radius: 14px;
          background: white;
          padding: 13px;
        }
        .score-dive-card.strong { border-left-color: #059669; }
        .score-dive-card.partial { border-left-color: #F59E0B; }
        .score-dive-card.weak { border-left-color: #DC2626; }
        .score-dive-card.excluded { border-left-color: #64748B; background: #FAFBFC; }
        .score-dive-card-head {
          display: flex;
          justify-content: space-between;
          gap: 12px;
          margin-bottom: 10px;
        }
        .score-dive-card-title {
          font-size: 13px;
          font-weight: 800;
          color: #0F1E37;
        }
        .score-dive-card-meta {
          font-size: 11.5px;
          color: #64748B;
          margin-top: 2px;
        }
        .score-dive-card-score {
          align-self: flex-start;
          font-size: 12px;
          font-weight: 800;
          color: #0F1E37;
          padding: 4px 8px;
          border-radius: 8px;
          background: #F1F5F9;
          white-space: nowrap;
        }
        .score-dive-considered {
          font-size: 12.5px;
          color: #334155;
          line-height: 1.5;
          margin-bottom: 10px;
        }
        .score-dive-considered .score-dive-mini-label {
          display: block;
          margin-bottom: 3px;
        }
        .score-dive-source {
          margin-top: 6px;
          color: #64748B;
          font-size: 11px;
          font-weight: 700;
        }
        .score-dive-evidence,
        .score-dive-rule {
          border-radius: 10px;
          padding: 8px 10px;
          margin: 8px 0 10px;
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-evidence {
          background: #F8FAFC;
          border: 1px solid #E2E8F0;
          color: #334155;
        }
        .score-dive-rule {
          background: #FFF7ED;
          border: 1px solid #FDBA74;
          color: #7C2D12;
        }
        .score-dive-evidence ul {
          margin: 5px 0 0 16px;
          color: inherit;
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-columns {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }
        .score-dive-columns ul {
          margin: 5px 0 0 16px;
          color: #475569;
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-adjustment {
          border: 1px solid rgba(0, 107, 166, .22);
          background: #F0F7FF;
          color: #003B71;
          border-radius: 999px;
          padding: 7px 10px;
          font-size: 11.5px;
          font-weight: 800;
          cursor: pointer;
          font-family: inherit;
        }
        .score-dive-adjustment:hover {
          background: #E6F1FB;
          border-color: #006BA6;
        }
        .score-dive-adjustments {
          margin-top: 14px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .score-dive-adjustment {
          border-radius: 10px;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          text-align: left;
        }
        @media (max-width: 760px) {
          .score-dive-summary { grid-template-columns: auto minmax(0, 1fr); }
          .score-dive-score { grid-column: 2; justify-self: flex-start; }
          .score-dive-callouts,
          .score-dive-columns { grid-template-columns: 1fr; }
        }
      `}</style>
    </details>
  );
};

const CriterionGapsRenderer = ({ gaps = [], onQuestionClick, onOpenWeakQuestionsModal }) => {
  if (!gaps || gaps.length === 0) return null;

  return (
    <div className="criterion-gaps-renderer">
      {gaps.map((criterion, idx) => (
        <div key={idx} className="criterion-gap-card">
          <div className="criterion-gap-header">
            <div className="criterion-gap-score-badge">
              {criterion.currentScore >= 80 ? "✅" : criterion.currentScore >= 50 ? "⚠️" : "❌"}
              <span className="criterion-gap-score-text">{criterion.currentScore}%</span>
            </div>
            <h3 className="criterion-gap-label">{criterion.criterionLabel}</h3>
            <span className="criterion-gap-weight">{Math.round((criterion.currentScore / 100) * criterion.weight)}/{criterion.weight} pts</span>
          </div>

          <p className="criterion-gap-summary">{criterion.summary}</p>

          {criterion.weakQuestions && criterion.weakQuestions.length > 0 && (
            <div className="criterion-gap-questions">
              <button
                className="criterion-gap-view-questions-btn"
                onClick={() => onOpenWeakQuestionsModal?.(criterion, criterion.weakQuestions)}
                title="View all weak questions for this criterion"
              >
                <span className="criterion-gap-questions-icon">❓</span>
                <span className="criterion-gap-questions-text">
                  View weak questions ({criterion.weakQuestions.length})
                </span>
                <span className="criterion-gap-questions-arrow">→</span>
              </button>
            </div>
          )}
        </div>
      ))}

      <style>{`
        .criterion-gaps-renderer {
          display: flex;
          flex-direction: column;
          gap: 12px;
          margin-top: 8px;
        }

        .criterion-gap-card {
          background: #F8FAFC;
          border: 1px solid #E2E8F0;
          border-radius: 10px;
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }

        .criterion-gap-header {
          display: flex;
          align-items: flex-start;
          gap: 12px;
          flex-wrap: wrap;
        }

        .criterion-gap-score-badge {
          display: flex;
          align-items: center;
          gap: 4px;
          font-weight: 700;
          font-size: 13px;
          color: #0F1E37;
          min-width: 50px;
        }

        .criterion-gap-score-text {
          font-size: 11px;
          font-weight: 600;
          color: #64748B;
        }

        .criterion-gap-label {
          flex: 1;
          min-width: 260px;
          margin: 0;
          font-size: 13px;
          font-weight: 700;
          color: #0F1E37;
          line-height: 1.35;
          overflow-wrap: anywhere;
        }

        .criterion-gap-weight {
          font-size: 11px;
          font-weight: 600;
          color: #64748B;
          white-space: nowrap;
          margin-left: auto;
        }

        .criterion-gap-summary {
          margin: 0;
          font-size: 12.5px;
          color: #475569;
          line-height: 1.5;
        }

        .criterion-gap-questions {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }

        .criterion-gap-view-questions-btn {
          display: flex;
          align-items: center;
          justify-content: flex-start;
          gap: 10px;
          padding: 10px 12px;
          background: rgba(0, 107, 166, 0.08);
          border: 1px solid rgba(0, 107, 166, 0.2);
          border-radius: 8px;
          cursor: pointer;
          font-size: 13px;
          font-weight: 600;
          color: #006BA6;
          transition: all 0.15s;
          text-align: left;
          font-family: inherit;
        }

        .criterion-gap-view-questions-btn:hover {
          background: rgba(0, 107, 166, 0.15);
          border-color: rgba(0, 107, 166, 0.3);
          box-shadow: 0 2px 6px rgba(0, 107, 166, 0.1);
        }

        .criterion-gap-questions-icon {
          font-size: 14px;
          flex-shrink: 0;
        }

        .criterion-gap-questions-text {
          flex: 1;
        }

        .criterion-gap-questions-arrow {
          flex-shrink: 0;
          font-weight: 600;
          color: #006BA6;
        }
      `}</style>
    </div>
  );
};

const alreadyCovered = (prompt, history = []) => {
  const p = normalizePrompt(prompt);
  const userTurns = history.filter((m) => m.role === "user").map((m) => normalizePrompt(m.content));
  if (userTurns.some((turn) => turn === p || turn.includes(p) || p.includes(turn))) return true;
  const promptNames = extractPersonNames(prompt);
  return promptNames.length > 0 && userTurns.some((turn) => promptNames.every((name) => turn.includes(normalizePrompt(name))));
};

const parseSuggestedPrompts = (text = "") => {
  const marker = "**Suggested next prompts**";
  if (!text.includes(marker)) return [];
  return text
    .slice(text.indexOf(marker) + marker.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
};

const outputAwarePrompts = (agentKey, text = "", history = []) => {
  const lower = text.toLowerCase();
  const names = extractPersonNames(text);
  const prompts = [];

  if (agentKey === "intake") {
    if (names.length >= 2 && (lower.includes(" vs ") || lower.includes("compare") || lower.includes("comparison"))) addPrompt(prompts, `Compare ${names[0]} and ${names[1]} in simpler terms`);
    if (names.length >= 1 && lower.includes("recommended")) addPrompt(prompts, `Why was ${names[0]} selected?`);
    if (names.length >= 1 && lower.includes("recommended")) addPrompt(prompts, `What risks should I check before assigning ${names[0]}?`);
    if (lower.includes("support rationale") && names.length >= 2) addPrompt(prompts, `Why is ${names[1]} needed as support?`);
    if (lower.includes("plain-english rationale") || lower.includes("what factors went into this")) addPrompt(prompts, "Explain the assignment rationale in simpler terms");
    if (lower.includes("pto") || lower.includes("missing date") || lower.includes("availability")) addPrompt(prompts, "Explain the PTO and availability impact");
    if (lower.includes("market") || lower.includes("multi-market")) addPrompt(prompts, "What changes if the market is California only?");
    if (lower.includes("complexity level") || lower.includes("level 3") || lower.includes("level 4") || lower.includes("level 5")) addPrompt(prompts, "Explain the complexity level in simple terms");
    if (lower.includes("response item") || lower.includes("question mark")) addPrompt(prompts, "Explain response-item count");
    if (lower.includes("risk") || lower.includes("compliance") || lower.includes("rate")) addPrompt(prompts, "What should I validate before final assignment?");
    if (lower.includes("excluded")) addPrompt(prompts, "Show excluded scoring inputs");
    addPrompt(prompts, "Score complexity (1-5)");
    addPrompt(prompts, "Flag risks and red flags");
    addPrompt(prompts, "Summarize the content");
    addPrompt(prompts, "Recommend a Proposal Consultant for this RFP");
  } else if (agentKey === "qa") {
    if (lower.includes("high")) addPrompt(prompts, "What should I fix first?");
    if (lower.includes("brand") || lower.includes("terminology") || lower.includes("style guide")) addPrompt(prompts, "Draft suggested wording fixes");
    if (lower.includes("compliance") || lower.includes("legal")) addPrompt(prompts, "Explain the compliance risks");
    if (lower.includes("readiness")) addPrompt(prompts, "How do I improve readiness score?");
    if (lower.includes("placeholder") || lower.includes("unfinished")) addPrompt(prompts, "Show only readiness blockers");
    addPrompt(prompts, "Run full QA review");
    addPrompt(prompts, "Run style guide quality check");
    addPrompt(prompts, "Flag compliance & legal issues");
    addPrompt(prompts, "Summarize the content");
  } else {
    addPrompt(prompts, "Score this proposal");
    addPrompt(prompts, "Find critical gaps");
    addPrompt(prompts, "What follow-up questions can I ask?");
    addPrompt(prompts, "Summarize the content");
  }

  return prompts;
};

const ensureSuggestedPrompts = (agentKey, text = "", history = []) => {
  const cleanText = sanitizeDirectorNames(text);
  const hasStructuredPrompts = cleanText.includes("**Suggested next prompts**");
  const body = hasStructuredPrompts ? cleanText.slice(0, cleanText.indexOf("**Suggested next prompts**")).trimEnd() : cleanText;
  if (
    /Please upload an RFP, RFI, or RFR file/i.test(body) ||
    /trained only to answer KP CMAT RFP related enquiries/i.test(body)
  ) {
    return body;
  }
  const contextualPrompts = outputAwarePrompts(agentKey, body, history);
  const sourcePrompts = hasStructuredPrompts
    ? [...parseSuggestedPrompts(cleanText), ...contextualPrompts]
    : contextualPrompts;
  const uniquePrompts = [];
  sourcePrompts.map(sanitizeDirectorNames).forEach((prompt) => addPrompt(uniquePrompts, prompt));
  const filteredPrompts = uniquePrompts.filter((prompt) => !alreadyCovered(prompt, history));
  const prompts = isClassificationDetailPrompt(body)
    ? [
        ...filteredPrompts.filter((prompt) => !/proceed with available information/i.test(prompt)),
        ...filteredPrompts.filter((prompt) => /proceed with available information/i.test(prompt)).slice(0, 1),
      ]
    : [
        ...filteredPrompts,
        ...uniquePrompts.filter((prompt) => !filteredPrompts.some((existing) => normalizePrompt(existing) === normalizePrompt(prompt))),
      ].slice(0, SUGGESTED_PROMPT_TARGET);
  if (!prompts.length) return body;
  return `${body}\n\n**Suggested next prompts**\n${prompts.map((p) => `- ${p}`).join("\n")}`;
};

const isClassificationDetailPrompt = (text = "") =>
  text.includes("I need a little more classification detail") && text.includes("Missing or weak fields:");

const hasOpenClassificationPrompt = (messages = []) => {
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  return !!lastAssistant && isClassificationDetailPrompt(lastAssistant.content);
};

const normalizeScoreProvider = (value = "") => (String(value || "").toLowerCase() === "anthropic" ? "anthropic" : "gpt");
const PASSWORD_ERROR_PATTERN = /\bPASSWORD_(?:REQUIRED|INVALID)\b|\bpassword\s+(?:required|invalid|protected)\b/i;
const isPasswordProtectedError = (detail = "") => PASSWORD_ERROR_PATTERN.test(String(detail || ""));
const POSSIBLY_PROTECTED_FILE_PATTERN = /(protected|encrypted|password)/i;
const PASSWORD_RELEVANT_EXT_PATTERN = /\.(?:pdf|docx?|pptx|xlsx?|xlsm)$/i;
const fileListSignature = (files = []) => (files || []).map((f) => `${f?.name || ""}:${f?.size || 0}`).join("|");
const hasLikelyProtectedFilename = (files = []) =>
  (files || []).some((file) => {
    const name = String(file?.name || "");
    return PASSWORD_RELEVANT_EXT_PATTERN.test(name) && POSSIBLY_PROTECTED_FILE_PATTERN.test(name);
  });
const hasLikelyProtectedContainer = async (files = []) => {
  for (const file of files || []) {
    const name = String(file?.name || "").toLowerCase();
    if (!/\.(xlsx|xlsm)$/.test(name) || !file?.arrayBuffer) continue;
    try {
      const buffer = await file.arrayBuffer();
      if (hasCompoundFileHeader(buffer)) return true;
    } catch {
      // Ignore local file-read failures and continue normal flow.
    }
  }
  return false;
};
const THINKING_STEPS_BY_AGENT = {
  intake: [
    "Reading uploaded files",
    "Extracting profile fields",
    "Matching consultant fit",
    "Drafting recommendation",
  ],
  qa: [
    "Reading selected question",
    "Checking style and clarity",
    "Applying QA rules",
    "Preparing suggestions",
  ],
  score: [
    "Inspecting workbook structure",
    "Extracting Q/A pairs",
    "Scoring rubric dimensions",
    "Drafting scoring summary",
  ],
};
const sanitizeErrorDetail = (detail = "") =>
  String(detail || "")
    .replace(/((?:api[-_ ]?key|token|secret|password)\s*[:=]\s*)([^,\n]+)/gi, "$1[redacted]")
    .slice(0, 300);

const readStoredScoreProvider = () => {
  if (typeof window === "undefined") return "gpt";
  try {
    return normalizeScoreProvider(window.localStorage.getItem(SCORE_PROVIDER_STORAGE_KEY) || "gpt");
  } catch {
    return "gpt";
  }
};

// ─────────────────────────────────────────────
// MOCK API
// ─────────────────────────────────────────────
async function callAgentAPI(agentKey, history, uploadedFiles, options = {}) {
  // Approved frontend + working backend integration.
  // Intake, QA, and scoring all use their task orchestrators.
  if (agentKey === "intake") {
    return runIntakeTask({
      messages: history,
      files: uploadedFiles,
      llmEnabled: true,
      modelProvider: "gpt",
      ruleConfig: options.intakeRuleConfig || null,
      filePassword: options.filePassword || "",
      onToken: options.onToken || null,
    });
  }
  if (agentKey === "qa") {
    return runQaTask({
      messages: history,
      files: uploadedFiles,
      llmEnabled: true,
      modelProvider: "gpt",
      filePassword: options.filePassword || "",
      onToken: options.onToken || null,
    });
  }
  if (agentKey === "score") {
    const scoringProvider = options.scoreModelProvider || "gpt";
    return runScoringTask({
      messages: history,
      files: uploadedFiles,
      llmEnabled: true,
      modelProvider: scoringProvider,
      sessionId: options.scoreSessionId || "",
      questionExtractionMode: "llm",
      filePassword: options.filePassword || "",
      onToken: options.onToken || null,
      onProgress: options.onProgress || null,
    });
  }

  return "Demo response placeholder.";
}

const cleanThinkingSnippet = (value = "") =>
  String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^[\-•·\s]+/, "")
    .trim()
    .slice(0, 140);

// ─────────────────────────────────────────────
// GLOBAL STYLES
// ─────────────────────────────────────────────
const GLOBAL_CSS = `
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap');

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

:root {
  --bg-gradient: linear-gradient(135deg, #F0F7FF 0%, #E8F0FE 50%, #F5F0FF 100%);
  --surface: #FFFFFF;
  --surface-glass: rgba(255, 255, 255, 0.7);
  --surface-glass-strong: rgba(255, 255, 255, 0.92);
  --border: rgba(15, 30, 55, 0.08);
  --border-strong: rgba(15, 30, 55, 0.12);
  --text: #0F1E37;
  --text-secondary: #475569;
  --text-muted: #94A3B8;
  /* Kaiser brand blues — aligned with the topbar gradient */
  --kp-blue:        #006BA6;
  --kp-blue-dark:   #003B71;
  --kp-blue-deeper: #002D55;
  --kp-blue-light:  #E6F1FB;
  --kp-blue-soft:   #DCEBF8;
  --kp-gradient:    linear-gradient(135deg, #003B71 0%, #006BA6 50%, #1E63A8 100%);
  --kp-gradient-soft: linear-gradient(135deg, #006BA6 0%, #3A8DDE 100%);
  --shadow-sm: 0 1px 2px rgba(15, 30, 55, 0.04);
  --shadow-md: 0 4px 12px rgba(15, 30, 55, 0.06), 0 1px 3px rgba(15, 30, 55, 0.04);
  --shadow-lg: 0 12px 32px rgba(15, 30, 55, 0.08), 0 4px 12px rgba(15, 30, 55, 0.04);
  --shadow-kp: 0 8px 24px rgba(0, 107, 166, 0.18);
  --shadow-glow: 0 0 0 4px rgba(0, 107, 166, 0.10);
  --radius-sm: 10px;
  --radius: 14px;
  --radius-lg: 20px;
  --radius-xl: 28px;
}

html, body, #root { height: 100%; overflow: hidden; }
body {
  font-family: 'Inter', -apple-system, system-ui, sans-serif;
  background: var(--bg-gradient);
  background-attachment: fixed;
  color: var(--text);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* Decorative blurred orbs in background */
body::before, body::after {
  content: '';
  position: fixed;
  width: 600px;
  height: 600px;
  border-radius: 50%;
  filter: blur(120px);
  opacity: 0.35;
  z-index: 0;
  pointer-events: none;
}
body::before {
  background: radial-gradient(circle, #006BA6 0%, transparent 70%);
  top: -200px;
  left: -200px;
}
body::after {
  background: radial-gradient(circle, #7C3AED 0%, transparent 70%);
  bottom: -200px;
  right: -200px;
}

/* ── TOPBAR ──────────────────────────────────── */
.kp-topbar {
  position: relative;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 32px;
  height: 76px;
  background: linear-gradient(90deg, #003B71 0%, #006BA6 50%, #1E63A8 100%);
  border-bottom: 1px solid rgba(255,255,255,0.08);
  flex-shrink: 0;
  box-shadow: 0 4px 20px rgba(0, 59, 113, 0.18);
}

.kp-brand {
  display: flex;
  align-items: center;
  gap: 18px;
  min-width: 0;
}
.kp-logo-wrap {
  width: 56px; height: 52px;
  display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.kp-brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.1;
  min-width: 0;
}

/* Small Kaiser line (top, eyebrow) */
.kp-brand-eyebrow {
  font-weight: 500;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.78);
  letter-spacing: 0;
  text-transform: uppercase;
  white-space: nowrap;
  margin-left: -1px;
  padding-left: 0;
}

/* Main product wordmark line */
.kp-brand-wordmark {
  font-weight: 700;
  font-size: 24px;
  color: #FFFFFF;
  letter-spacing: -0.3px;
  margin-top: 3px;
  white-space: nowrap;
}
.kp-brand-wordmark-sub {
  font-weight: 400;
  font-size: 14px;
  opacity: 0.82;
  letter-spacing: 0;
  margin-left: 2px;
}

.kp-topbar-right {
  display: flex;
  align-items: center;
  gap: 14px;
}

/* Topbar status pill — light-on-blue variant */
.kp-topbar .kp-status-pill {
  background: rgba(255, 255, 255, 0.12);
  border: 1px solid rgba(255, 255, 255, 0.18);
  color: #C7F2DE;
  white-space: nowrap;
  backdrop-filter: blur(8px);
}
.kp-topbar .kp-status-pill .kp-status-dot {
  box-shadow: 0 0 0 4px rgba(16, 185, 129, 0.25);
}

/* Generic status pill used outside topbar */
.kp-status-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  background: rgba(16, 185, 129, 0.1);
  border: 1px solid rgba(16, 185, 129, 0.2);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 12px;
  color: #047857;
  font-weight: 500;
  white-space: nowrap;
}
.kp-status-dot {
  width: 7px; height: 7px;
  border-radius: 50%;
  background: #10B981;
  box-shadow: 0 0 0 4px rgba(16, 185, 129, 0.15);
  animation: kp-pulse 2s infinite;
}
@keyframes kp-pulse {
  0%, 100% { box-shadow: 0 0 0 4px rgba(16, 185, 129, 0.15); }
  50% { box-shadow: 0 0 0 8px rgba(16, 185, 129, 0.05); }
}
.kp-avatar {
  width: 40px; height: 40px;
  border-radius: 50%;
  background: linear-gradient(135deg, #FFFFFF 0%, #E6F1FB 100%);
  display: flex; align-items: center; justify-content: center;
  color: #003B71;
  font-weight: 700;
  font-size: 14px;
  cursor: pointer;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
  border: 1.5px solid rgba(255, 255, 255, 0.3);
  transition: transform 0.2s, box-shadow 0.2s;
}
.kp-avatar:hover {
  transform: scale(1.05);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.25);
}

/* ── LAYOUT ──────────────────────────────────── */
.kp-body {
  position: relative;
  z-index: 1;
  display: flex;
  flex: 1;
  overflow: hidden;
  height: calc(100vh - 76px);
  padding: 16px;
  gap: 16px;
}

/* ── SIDEBAR ─────────────────────────────────── */
.kp-sidebar {
  width: 308px;
  flex-shrink: 0;
  background: var(--surface-glass-strong);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: var(--shadow-lg);
}
.kp-sidebar-header {
  padding: 18px 18px 12px;
  flex-shrink: 0;
}
.kp-sidebar-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 1.5px;
  color: var(--text-muted);
  text-transform: uppercase;
  margin-bottom: 12px;
}
.kp-sidebar-scroll {
  flex: 1;
  overflow: hidden;
  padding: 0 14px 14px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.kp-sidebar-scroll::-webkit-scrollbar { width: 5px; }
.kp-sidebar-scroll::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 4px; }
.kp-sidebar-top,
.kp-sidebar-files {
  flex-shrink: 0;
}
.kp-sidebar-divider {
  height: 1px;
  background: var(--border);
  margin: 12px 4px;
}

/* Agent card */
.kp-agent-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px;
  margin-bottom: 8px;
  background: white;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
  transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
  user-select: none;
  overflow: hidden;
}
.kp-agent-card::before {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(135deg, rgba(255,255,255,0.5) 0%, transparent 100%);
  opacity: 0;
  transition: opacity 0.2s;
  pointer-events: none;
}
.kp-agent-card:hover {
  transform: translateY(-1px);
  box-shadow: var(--shadow-md);
  border-color: var(--border-strong);
}
.kp-agent-card:hover::before { opacity: 1; }
.kp-agent-card.active {
  background: linear-gradient(135deg, rgba(0, 107, 166, 0.05) 0%, rgba(0, 59, 113, 0.04) 100%);
  border-color: var(--kp-blue);
  box-shadow: var(--shadow-md), 0 0 0 3px rgba(0, 107, 166, 0.10);
}
.kp-agent-icon-bubble {
  width: 44px; height: 44px;
  border-radius: 12px;
  display: flex; align-items: center; justify-content: center;
  color: white;
  font-size: 19px;
  font-weight: 600;
  flex-shrink: 0;
  box-shadow: 0 4px 10px rgba(0,0,0,0.08);
}
.kp-agent-info { flex: 1; min-width: 0; }
.kp-agent-name {
  font-weight: 600;
  font-size: 13.5px;
  color: var(--text);
  margin-bottom: 2px;
  letter-spacing: -0.1px;
}
.kp-agent-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.kp-agent-active-dot {
  width: 8px; height: 8px;
  border-radius: 50%;
  background: #10B981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.2);
  flex-shrink: 0;
}

/* Sessions */
.kp-new-chat-btn {
  width: calc(100% - 8px);
  margin: 10px 4px 2px;
  padding: 10px 12px;
  border: 1px solid var(--kp-blue);
  border-radius: var(--radius-sm);
  background: rgba(0, 107, 166, 0.08);
  color: var(--kp-blue);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}
.kp-new-chat-btn:hover { background: rgba(0, 107, 166, 0.14); }
.kp-sessions-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.kp-sessions-section {
  padding: 0 4px 2px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
}
.kp-sessions-section::-webkit-scrollbar { width: 5px; }
.kp-sessions-section::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 4px; }
.kp-session-search {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: #fff;
  padding: 8px 11px;
  font-size: 12px;
  color: var(--text);
  margin-bottom: 8px;
}
.kp-session-search:focus {
  outline: none;
  border-color: var(--kp-blue);
  box-shadow: 0 0 0 4px rgba(0, 107, 166, 0.10);
}
.kp-session-section-title {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 1.2px;
  text-transform: uppercase;
  color: var(--text-muted);
  margin: 8px 2px 6px;
}
.kp-session-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin-bottom: 4px;
  background: white;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: all 0.18s;
  font-size: 12.5px;
}
.kp-session-item:hover { background: rgba(255,255,255,0.6); border-color: var(--border); }
.kp-session-item.active {
  background: white;
  border-color: var(--kp-blue);
  box-shadow: 0 0 0 3px rgba(0, 107, 166, 0.10);
}
.kp-session-dot {
  width: 6px; height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.kp-session-text {
  flex: 1;
  min-width: 0;
}
.kp-session-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text);
  font-weight: 500;
}
.kp-session-agent-label {
  margin-top: 2px;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 1.2px;
  text-transform: uppercase;
  color: var(--text-muted);
  opacity: 0.45;
  white-space: nowrap;
  flex-shrink: 0;
}
.kp-session-inline-edit {
  width: 100%;
  border: 1px solid #93C5FD;
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 12px;
  color: var(--text);
}
.kp-session-inline-edit:focus {
  outline: none;
  border-color: var(--kp-blue);
  box-shadow: 0 0 0 2px rgba(0, 107, 166, 0.15);
}
.kp-session-actions {
  display: none;
  align-items: center;
  gap: 4px;
}
.kp-session-item:hover .kp-session-actions { display: flex; }
.kp-session-action-btn {
  width: 22px;
  height: 22px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  border-radius: 6px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
}
.kp-session-action-btn:hover {
  background: rgba(15, 30, 55, 0.08);
  color: var(--text);
}
.kp-session-action-btn.pin-active {
  color: #D97706;
}
.kp-session-del {
  width: 22px; height: 22px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--text-muted);
  border-radius: 6px;
  display: none;
  align-items: center;
  justify-content: center;
  font-size: 14px;
}
.kp-session-item:hover .kp-session-del { display: flex; }
.kp-session-del:hover { background: rgba(239, 68, 68, 0.1); color: #DC2626; }

.kp-empty-sessions {
  font-size: 12px;
  color: var(--text-muted);
  padding: 8px 12px;
  font-style: italic;
}

/* Upload zone */
.kp-upload-zone {
  border: 1.5px dashed var(--border-strong);
  border-radius: var(--radius);
  padding: 18px;
  text-align: center;
  cursor: pointer;
  transition: all 0.2s;
  background: rgba(255,255,255,0.5);
  margin-bottom: 10px;
}
.kp-upload-zone:hover, .kp-upload-zone.dragover {
  border-color: var(--kp-blue);
  background: var(--kp-blue-light);
  transform: scale(1.01);
}
.kp-upload-icon { font-size: 24px; margin-bottom: 6px; opacity: 0.7; }
.kp-upload-title { font-size: 12px; font-weight: 600; color: var(--text); margin-bottom: 2px; }
.kp-upload-hint { font-size: 10.5px; color: var(--text-muted); }
.kp-upload-input { display: none; }

/* File list */
.kp-file-item {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 10px;
  background: white;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin-bottom: 6px;
  font-size: 11.5px;
  animation: kp-slide-in 0.3s ease;
}
@keyframes kp-slide-in {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
.kp-file-icon { font-size: 16px; }
.kp-file-info { flex: 1; min-width: 0; }
.kp-file-name { font-weight: 500; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kp-file-size { color: var(--text-muted); font-size: 10px; margin-top: 1px; }
.kp-file-remove {
  width: 22px; height: 22px;
  border: none; background: transparent;
  cursor: pointer; color: var(--text-muted);
  border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  font-size: 13px;
  transition: all 0.15s;
}
.kp-file-remove:hover { background: rgba(239, 68, 68, 0.1); color: #DC2626; }
.kp-no-files { font-size: 11px; color: var(--text-muted); padding: 4px 10px; font-style: italic; }
.kp-rec-context {
  margin: 0 0 10px;
  color: var(--text-muted);
  font-size: 13.5px;
  line-height: 1.5;
  font-style: italic;
  letter-spacing: -0.01em;
}
.kp-dropdown-block {
  border: 1px solid #dbe3f3;
  border-radius: 10px;
  margin: 8px 0;
  background: linear-gradient(180deg, #f8fbff 0%, #ffffff 100%);
  overflow: hidden;
}
.kp-dropdown-summary {
  cursor: pointer;
  list-style: none;
  padding: 10px 12px;
  font-weight: 700;
  color: #0f3a82;
  font-size: 13px;
}
.kp-dropdown-summary::-webkit-details-marker { display: none; }
.kp-dropdown-summary::before {
  content: "▸";
  display: inline-block;
  margin-right: 8px;
  transition: transform 0.18s ease;
}
.kp-dropdown-block[open] .kp-dropdown-summary::before {
  transform: rotate(90deg);
}
.kp-dropdown-content {
  padding: 2px 12px 10px;
  border-top: 1px solid #e8eef8;
  font-size: 13px;
}

/* ── CHAT MAIN ───────────────────────────────── */
.kp-chat {
  flex: 1;
  display: flex;
  flex-direction: column;
  background: var(--surface-glass-strong);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-lg);
}

/* Chat header */
.kp-chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 28px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  background: var(--surface-glass);
}
.kp-chat-agent { display: flex; align-items: center; gap: 14px; }
.kp-chat-agent-icon {
  width: 44px; height: 44px;
  border-radius: 12px;
  display: flex; align-items: center; justify-content: center;
  color: white;
  font-size: 19px;
  box-shadow: 0 4px 10px rgba(0,0,0,0.08);
}
.kp-chat-agent-name { font-weight: 600; font-size: 16px; letter-spacing: -0.2px; }
.kp-chat-agent-sub { font-size: 12.5px; color: var(--text-secondary); margin-top: 2px; }
.kp-chat-header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.kp-rules-btn {
  border: 1px solid rgba(0, 107, 166, 0.35);
  background: rgba(0, 107, 166, 0.08);
  color: #0f1e37;
  border-radius: 10px;
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.kp-rules-btn:hover {
  background: rgba(0, 107, 166, 0.15);
}
.kp-rules-btn-badge {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  border-radius: 999px;
  padding: 2px 6px;
  background: #f59e0b;
  color: white;
}

.kp-rules-overlay {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.5);
  backdrop-filter: blur(4px);
  z-index: 9600;
  display: flex;
  align-items: center;
  justify-content: center;
}

.kp-rules-modal {
  width: min(860px, 95vw);
  max-height: 90vh;
  overflow: hidden;
  background: #fff;
  border-radius: 16px;
  border: 1px solid rgba(15, 30, 55, 0.14);
  box-shadow: 0 30px 90px rgba(15, 23, 42, 0.35);
  display: flex;
  flex-direction: column;
}

.kp-rules-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 16px 20px;
  background: linear-gradient(135deg, #003b71, #006ba6);
  color: white;
}

.kp-rules-title {
  font-size: 16px;
  font-weight: 800;
}

.kp-rules-sub {
  font-size: 12px;
  opacity: 0.85;
  margin-top: 2px;
}

.kp-rules-close {
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(255, 255, 255, 0.15);
  color: white;
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.kp-rules-body {
  overflow-y: auto;
  padding: 16px 20px;
  display: grid;
  grid-template-columns: 1fr;
  gap: 12px;
}

.kp-rules-section {
  border: 1px solid #dbe3ef;
  border-radius: 12px;
  background: #f8fbff;
  padding: 12px;
}

.kp-rules-section-title {
  font-size: 12px;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.7px;
  color: #334155;
  margin-bottom: 10px;
}

.kp-rules-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}

.kp-rules-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.kp-rules-field label {
  font-size: 11px;
  font-weight: 700;
  color: #475569;
}

.kp-rules-field input,
.kp-rules-field select {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 7px 9px;
  font-size: 12px;
  color: #0f1e37;
  background: white;
}

.kp-rules-checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: #334155;
  margin-top: 4px;
}

.kp-rules-footer {
  border-top: 1px solid #e2e8f0;
  padding: 12px 20px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.kp-rules-help {
  font-size: 11px;
  color: #64748b;
}

.kp-rules-actions {
  display: flex;
  gap: 8px;
}

.kp-rules-btn-secondary,
.kp-rules-btn-danger,
.kp-rules-btn-primary {
  border-radius: 9px;
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.kp-rules-btn-secondary {
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #334155;
}

.kp-rules-btn-danger {
  border: 1px solid #fecaca;
  background: #fef2f2;
  color: #b91c1c;
}

.kp-rules-btn-primary {
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: linear-gradient(135deg, #0d4f8b 0%, #005f97 100%);
  color: white;
}
/* Messages */
.kp-messages {
  flex: 1;
  overflow-y: auto;
  padding: 28px 32px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  scroll-behavior: smooth;
}
.kp-messages::-webkit-scrollbar { width: 6px; }
.kp-messages::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 4px; }
.kp-messages::-webkit-scrollbar-thumb:hover { background: var(--text-muted); }
.kp-mode-coachmark {
  padding: 18px 22px;
  border-radius: 14px;
  border: 1px solid rgba(6, 107, 166, 0.24);
  background: linear-gradient(135deg, rgba(255,255,255,0.9) 0%, rgba(235,244,255,0.9) 100%);
  box-shadow: 0 10px 28px rgba(6, 107, 166, 0.14);
  text-align: left;
  animation: kp-mode-fade-in 0.55s cubic-bezier(0.16, 1, 0.3, 1);
  backdrop-filter: blur(8px);
}
.kp-mode-coachmark-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.3);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  backdrop-filter: blur(4px);
  animation: kp-overlay-fade-in 0.3s ease-out;
}
.kp-mode-coachmark-expanded {
  padding: 36px 40px;
  border-radius: 18px;
  border: 1px solid rgba(6, 107, 166, 0.24);
  background: linear-gradient(135deg, rgba(255,255,255,0.95) 0%, rgba(235,244,255,0.95) 100%);
  box-shadow: 0 20px 60px rgba(6, 107, 166, 0.25);
  text-align: center;
  width: 90%;
  max-width: 420px;
  animation: kp-coachmark-expand 0.4s cubic-bezier(0.16, 1, 0.3, 1);
  backdrop-filter: blur(12px);
  cursor: pointer;
}
.kp-mode-coachmark-expanded .kp-mode-coachmark-title {
  font-size: 20px;
  font-weight: 700;
}
.kp-mode-coachmark-expanded .kp-mode-coachmark-text {
  margin-top: 12px;
  font-size: 14px;
  color: var(--text-secondary);
  line-height: 1.6;
}
.kp-mode-coachmark-expanded .kp-mode-coachmark-chip {
  justify-content: center;
  margin: 20px auto 0;
}
@keyframes kp-overlay-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes kp-coachmark-expand {
  from { opacity: 0; transform: scale(0.85) translateY(-20px); }
  to { opacity: 1; transform: scale(1) translateY(0); }
}
.kp-mode-coachmark-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--kp-blue-dark);
  letter-spacing: -0.2px;
}
.kp-mode-coachmark-text {
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--text-secondary);
  line-height: 1.55;
}
.kp-mode-coachmark-chip {
  margin: 10px 0 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(6, 107, 166, 0.1);
  color: var(--kp-blue-dark);
  font-size: 11px;
  font-weight: 600;
}
.kp-mode-coachmark-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--kp-blue);
  box-shadow: 0 0 0 4px rgba(6, 107, 166, 0.15);
}
@keyframes kp-mode-fade-in {
  from { opacity: 0; transform: translateY(8px) scale(0.99); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

/* Greeting card (first message — special) */
.kp-greeting {
  animation: kp-fade-up 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes kp-fade-up {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
.kp-greeting-card {
  background: white;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 28px;
  box-shadow: var(--shadow-md);
  position: relative;
  overflow: hidden;
}
.kp-greeting-card::before {
  content: '';
  position: absolute;
  top: -50%; left: -10%;
  width: 60%; height: 200%;
  background: linear-gradient(135deg, rgba(0, 107, 166, 0.05) 0%, transparent 70%);
  pointer-events: none;
}
.kp-greeting-headline {
  font-size: 22px;
  font-weight: 700;
  color: var(--kp-blue-dark);
  margin-bottom: 10px;
  letter-spacing: -0.3px;
  position: relative;
}
.kp-greeting-body {
  font-size: 14.5px;
  color: var(--text-secondary);
  line-height: 1.65;
  max-width: 820px;
  position: relative;
}

.kp-capability-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-top: 24px;
  position: relative;
}
.kp-capability {
  background: linear-gradient(135deg, rgba(255,255,255,0.8) 0%, rgba(248,250,253,0.8) 100%);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px;
  transition: all 0.2s;
}
.kp-capability:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
  border-color: var(--border-strong);
}
.kp-capability-icon { font-size: 22px; margin-bottom: 8px; }
.kp-capability-label { font-size: 13px; font-weight: 600; color: var(--text); margin-bottom: 3px; }
.kp-capability-desc { font-size: 11.5px; color: var(--text-muted); line-height: 1.5; }

.kp-quick-prompts-section {
  margin-top: 24px;
  position: relative;
}
.kp-sticky-quick-actions {
  position: sticky;
  top: 0;
  z-index: 8;
  padding: 10px 28px;
  border-bottom: 1px solid var(--border);
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(14px);
  box-shadow: 0 8px 20px rgba(15, 30, 55, 0.04);
}
.kp-sticky-quick-actions .kp-quick-prompts-label {
  margin-bottom: 8px;
}
.kp-quick-prompts-label {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 1.2px;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 10px;
}
.kp-quick-prompts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.kp-quick-prompt {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  background: white;
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  font-family: inherit;
  transition: all 0.18s cubic-bezier(0.4, 0, 0.2, 1);
  box-shadow: var(--shadow-sm);
}
.kp-quick-prompt:hover {
  background: var(--kp-gradient);
  color: white;
  border-color: var(--kp-blue);
  transform: translateY(-1px);
  box-shadow: var(--shadow-kp);
}
.kp-quick-prompt-icon { font-size: 14px; }

/* Disabled chip state — file required */
.kp-quick-prompt.disabled,
.kp-quick-prompt:disabled {
  background: #F8FAFC;
  border-color: rgba(15, 30, 55, 0.06);
  color: #94A3B8;
  cursor: not-allowed;
  opacity: 0.65;
  box-shadow: none;
}
.kp-quick-prompt.disabled:hover,
.kp-quick-prompt:disabled:hover {
  background: #F8FAFC;
  color: #94A3B8;
  border-color: rgba(15, 30, 55, 0.06);
  transform: none;
  box-shadow: none;
}
.kp-quick-prompt.disabled .kp-quick-prompt-icon {
  opacity: 0.5;
}
.kp-suggested-prompts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.kp-suggested-prompt-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  background: var(--kp-blue-light);
  border: 1px solid rgba(0, 107, 166, 0.16);
  border-radius: 999px;
  color: var(--kp-blue-dark);
  font-size: 12.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: all 0.18s ease;
}
.kp-suggested-prompt-btn:hover {
  background: var(--kp-gradient);
  color: white;
  transform: translateY(-1px);
  box-shadow: var(--shadow-sm);
}

/* Gating badge next to "Quick actions" label */
.kp-gating-badge {
  display: inline-block;
  background: #FEF3C7;
  color: #92400E;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 9.5px;
  letter-spacing: 0.5px;
  text-transform: uppercase;
  font-weight: 700;
  margin-left: 8px;
  vertical-align: middle;
}
.kp-classification-card {
  background: linear-gradient(135deg, #FFFBEB 0%, #FFFFFF 72%);
  border: 1px solid rgba(245, 158, 11, 0.34);
  border-left: 4px solid #F59E0B;
  border-radius: var(--radius);
  padding: 16px;
}
.kp-classification-header {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 14px;
}
.kp-classification-icon {
  width: 28px; height: 28px;
  border-radius: 50%;
  background: #FEF3C7;
  color: #92400E;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 15px;
}
.kp-classification-title {
  font-weight: 750;
  color: #7C4A03;
  line-height: 1.35;
}
.kp-classification-note {
  margin-top: 3px;
  color: var(--text-secondary);
  font-size: 12.5px;
  line-height: 1.45;
}
.kp-classification-columns {
  display: grid;
  grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.2fr);
  gap: 12px;
  margin: 12px 0 14px;
}
.kp-classification-section {
  background: rgba(255,255,255,0.72);
  border: 1px solid rgba(15, 30, 55, 0.08);
  border-radius: var(--radius-sm);
  padding: 12px;
}
.kp-classification-section.missing {
  background: rgba(254, 243, 199, 0.42);
}
.kp-classification-section-title {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 1px;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 8px;
}
.kp-classification-field {
  display: flex;
  gap: 8px;
  font-size: 12.5px;
  margin: 5px 0;
  line-height: 1.4;
}
.kp-classification-field-label {
  font-weight: 650;
  color: var(--text);
}
.kp-classification-field-value {
  color: var(--text-secondary);
}
.kp-suggested-prompt-btn.proceed {
  background: white;
  border-color: rgba(245, 158, 11, 0.45);
  color: #92400E;
}
.kp-suggested-prompt-btn.proceed:hover {
  background: #FEF3C7;
  color: #7C4A03;
  box-shadow: var(--shadow-sm);
}
.kp-suggested-prompt-btn:disabled {
  background: #F8FAFC;
  border-color: rgba(15, 30, 55, 0.06);
  color: #94A3B8;
  cursor: not-allowed;
  transform: none;
  box-shadow: none;
}

/* File pill — shown in greeting after upload */
.kp-file-pill {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-top: 18px;
  padding: 10px 14px;
  background: linear-gradient(135deg, rgba(0, 107, 166, 0.08) 0%, rgba(0, 59, 113, 0.06) 100%);
  border: 1px solid rgba(0, 107, 166, 0.2);
  border-radius: 12px;
  position: relative;
}
.kp-file-pill-icon { font-size: 18px; }
.kp-file-pill-info { min-width: 0; }
.kp-file-pill-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--kp-blue-dark);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 320px;
}
.kp-file-pill-meta {
  font-size: 10.5px;
  color: var(--text-secondary);
  margin-top: 1px;
}
.kp-file-pill-remove {
  width: 22px; height: 22px;
  margin-left: 4px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 16px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}
.kp-file-pill-remove:hover {
  background: rgba(239, 68, 68, 0.1);
  color: #DC2626;
}

/* Bolded body text — for highlighting the upload requirement */
.kp-greeting-body strong {
  color: var(--kp-blue-dark);
  font-weight: 600;
}

/* Message bubble */
.kp-msg {
  display: flex;
  gap: 12px;
  max-width: 78%;
  animation: kp-fade-up 0.3s ease;
}
.kp-msg.user {
  align-self: flex-end;
  flex-direction: row-reverse;
}
.kp-msg-avatar {
  width: 34px; height: 34px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: 14px;
  flex-shrink: 0;
  align-self: flex-end;
  box-shadow: var(--shadow-sm);
}
.kp-msg-avatar.user {
  background: var(--kp-gradient);
  color: white;
  font-weight: 600;
  font-size: 12px;
}
.kp-msg-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.kp-bubble {
  padding: 14px 18px;
  font-size: 14px;
  line-height: 1.6;
  border-radius: var(--radius);
  word-wrap: break-word;
}
.kp-msg.user .kp-bubble {
  background: var(--kp-gradient);
  color: white;
  border-bottom-right-radius: 4px;
  box-shadow: 0 4px 14px rgba(0, 107, 166, 0.28);
}
.kp-msg.assistant .kp-bubble {
  background: white;
  color: var(--text);
  border: 1px solid var(--border);
  border-bottom-left-radius: 4px;
  box-shadow: var(--shadow-sm);
}
.kp-bubble strong { font-weight: 700; color: var(--text); }
.kp-msg.user .kp-bubble strong { color: white; }
.kp-bubble p + p { margin-top: 8px; }
.kp-table-wrap {
  overflow-x: auto;
  margin: 8px 0 10px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: #fff;
}
.kp-md-table {
  width: 100%;
  border-collapse: collapse;
  min-width: 760px;
  font-size: 12.5px;
  line-height: 1.35;
}
.kp-md-table th {
  background: #F8FAFC;
  color: var(--text);
  font-weight: 700;
  text-align: left;
  border-bottom: 1px solid var(--border);
  padding: 9px 10px;
  white-space: nowrap;
}
.kp-md-table td {
  border-bottom: 1px solid #EEF2F7;
  padding: 9px 10px;
  vertical-align: top;
  line-height: 1.45;
}
.kp-md-table tbody tr:nth-child(even) td { background: #FAFCFF; }
.kp-md-table tr:last-child td { border-bottom: 0; }
.kp-md-table td:first-child {
  font-weight: 700;
  white-space: nowrap;
}
.kp-coverage-cell {
  display: block;
  min-width: 120px;
}
.kp-coverage-bar {
  position: relative;
  height: 9px;
  overflow: hidden;
  border-radius: 999px;
  background: #E5E7EB;
  box-shadow: inset 0 0 0 1px rgba(15, 30, 55, 0.08);
}
.kp-coverage-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: #6B7280;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.18) inset;
}
.kp-coverage-cell.strong .kp-coverage-fill,
.kp-coverage-cell.mostly .kp-coverage-fill { background: #22C55E; }
.kp-coverage-cell.partial .kp-coverage-fill { background: #FACC15; }
.kp-coverage-cell.risk .kp-coverage-fill { background: #F97316; }
.kp-coverage-cell.weak .kp-coverage-fill { background: #DC2626; }
.kp-msg-time {
  font-size: 10.5px;
  color: var(--text-muted);
  padding: 0 6px;
}
.kp-msg.user .kp-msg-time { text-align: right; }

/* Typing indicator */
.kp-typing {
  display: flex;
  gap: 5px;
  padding: 6px 4px;
}
.kp-typing span {
  width: 7px; height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  animation: kp-bounce 1.3s infinite ease-in-out;
}
.kp-typing span:nth-child(2) { animation-delay: 0.15s; }
.kp-typing span:nth-child(3) { animation-delay: 0.3s; }
@keyframes kp-bounce {
  0%, 80%, 100% { transform: scale(0.6); opacity: 0.4; }
  40% { transform: scale(1); opacity: 1; }
}
.kp-thinking {
  border: 1px solid #E2E8F0;
  background: linear-gradient(180deg, #F8FBFF 0%, #FFFFFF 100%);
  border-radius: 12px;
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.kp-thinking.compact {
  padding: 8px 10px;
  gap: 6px;
}
.kp-thinking-live {
  font-size: 12.5px;
  font-weight: 700;
  color: #0F3A82;
}
.kp-thinking.compact .kp-thinking-live {
  font-size: 12px;
}
.kp-thinking-steps {
  display: grid;
  gap: 5px;
}
.kp-thinking-step {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: #475569;
}
.kp-thinking-step-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #0EA5E9;
  box-shadow: 0 0 0 2px rgba(14, 165, 233, 0.18);
  flex-shrink: 0;
}
.kp-thinking-snippets {
  border-top: 1px dashed #CBD5E1;
  margin-top: 2px;
  padding-top: 6px;
  display: grid;
  gap: 4px;
}
.kp-thinking-snippet {
  font-size: 11.5px;
  color: #334155;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  line-height: 1.45;
}
.kp-thinking-snippet-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: #0284C7;
  margin-top: 6px;
  flex-shrink: 0;
}

/* Input bar */
.kp-input-area {
  padding: 16px 24px 20px;
  border-top: 2px solid var(--kp-blue);
  background: linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(248,250,253,0.95) 100%);
  flex-shrink: 0;
  max-height: 200px;
  opacity: 1;
  overflow: hidden;
  transition: max-height 0.35s cubic-bezier(0.4,0,0.2,1),
              opacity 0.25s ease,
              padding 0.35s cubic-bezier(0.4,0,0.2,1),
              border-width 0.25s ease;
  box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.06);
}
.kp-input-area.hidden-for-reader {
  max-height: 0;
  opacity: 0;
  padding-top: 0;
  padding-bottom: 0;
  border-top-width: 0;
  pointer-events: none;
}
.kp-input-wrap {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  padding: 10px 12px;
  background: white;
  border: 1.5px solid var(--border);
  border-radius: var(--radius);
  transition: all 0.18s;
  box-shadow: 0 2px 8px rgba(0, 107, 166, 0.08);
}
.kp-input-wrap:focus-within {
  border-color: var(--kp-blue);
  box-shadow: 0 4px 16px rgba(0, 107, 166, 0.15), 0 0 0 3px rgba(6, 107, 166, 0.1);
}
.kp-textarea {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: var(--text);
  font-size: 14px;
  font-family: 'Inter', sans-serif;
  line-height: 1.5;
  resize: none;
  max-height: 140px;
  padding: 6px 4px;
  scrollbar-width: thin;
}
.kp-textarea::placeholder { color: var(--text-muted); }
.kp-input-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.kp-attach-btn {
  width: 36px; height: 36px;
  border-radius: 10px;
  background: transparent;
  border: 1px solid var(--border);
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  font-size: 15px;
  color: var(--text-muted);
  transition: all 0.18s;
}
.kp-attach-btn:hover { background: var(--kp-blue-light); color: var(--kp-blue); border-color: var(--kp-blue); }
.kp-send-btn {
  width: 38px; height: 38px;
  border-radius: 10px;
  border: none;
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  font-size: 15px;
  color: white;
  background: var(--kp-gradient);
  box-shadow: var(--shadow-kp);
  transition: all 0.18s;
  flex-shrink: 0;
}
.kp-send-btn:hover { transform: translateY(-1px); box-shadow: 0 10px 24px rgba(0, 107, 166, 0.32); }
.kp-send-btn:disabled { opacity: 0.4; cursor: not-allowed; transform: none; box-shadow: none; }
.kp-input-hint {
  text-align: center;
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 8px;
}

/* ── QA READER PANE ──────────────────────────── */
.qa-reader {
  display: flex;
  flex: 1;
  overflow: hidden;
  min-height: 0;
}
.qa-reader-loading {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  font-size: 14px;
  gap: 12px;
}
.qa-reader-divider {
  width: 8px;
  background: var(--border-strong);
  flex-shrink: 0;
  cursor: col-resize;
  position: relative;
}
.qa-reader-divider::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: 3px;
  height: 36px;
  border-radius: 999px;
  background: #CBD5E1;
  transform: translate(-50%, -50%);
}
.qa-reader-divider:hover::after { background: var(--kp-blue); }
.qa-reader.resizing {
  cursor: col-resize;
  user-select: none;
}
/* Left — document scroll area */
.qa-doc-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 28px 24px;
  background: #EEF2F7;
}
.qa-doc-scroll::-webkit-scrollbar { width: 6px; }
.qa-doc-scroll::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 4px; }
/* Simulated paper / page */
.qa-doc-paper {
  max-width: 700px;
  margin: 0 auto;
  background: white;
  border-radius: 6px;
  box-shadow: 0 4px 28px rgba(0,0,0,0.12), 0 1px 4px rgba(0,0,0,0.07);
  overflow: hidden;
}
.qa-doc-header {
  padding: 22px 28px 16px;
  background: linear-gradient(135deg, #003B71 0%, #006BA6 100%);
  color: white;
}
.qa-doc-title { font-size: 14px; font-weight: 700; letter-spacing: -0.2px; }
.qa-doc-meta { font-size: 11.5px; opacity: 0.72; margin-top: 4px; }
.qa-doc-empty {
  padding: 48px 28px;
  color: var(--text-secondary);
  font-size: 13.5px;
  line-height: 1.7;
  text-align: center;
}
.qa-doc-item {
  padding: 18px 28px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  transition: background 0.15s;
  display: flex;
  gap: 14px;
  align-items: flex-start;
}
.qa-doc-item:hover { background: #F7FAFD; }
.qa-doc-item.active { background: #EBF4FF; border-left: 3px solid var(--kp-blue); padding-left: 25px; }
.qa-doc-item:last-child { border-bottom: none; }
.qa-doc-item-num {
  font-size: 10.5px;
  font-weight: 800;
  color: var(--kp-blue);
  letter-spacing: 0.4px;
  min-width: 28px;
  padding-top: 3px;
  flex-shrink: 0;
}
.qa-doc-item-body { flex: 1; min-width: 0; }
.qa-doc-q-label, .qa-doc-a-label {
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 1.2px;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 5px;
}
.qa-doc-a-label { margin-top: 14px; }
.qa-doc-q-text {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.55;
}
.qa-doc-a-text {
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.65;
}
.qa-doc-a-empty {
  font-size: 12px;
  color: var(--text-muted);
  font-style: italic;
  margin-top: 10px;
}
/* Right — comments column */
.qa-comments-scroll {
  width: 360px;
  flex-shrink: 0;
  overflow: hidden;
  background: #FAFAFA;
  display: flex;
  flex-direction: column;
  min-width: 300px;
  max-width: 760px;
}
.qa-review-content {
  flex: 1;
  overflow-y: auto;
  padding: 16px 14px 10px;
  scrollbar-width: auto;
  scrollbar-color: #94A3B8 #EEF2F7;
  background: #F8FAFC;
  border-left: 1px solid #D4DDE8;
  display: block;
  min-height: 0;
}
.qa-review-content::-webkit-scrollbar { width: 10px; }
.qa-review-content::-webkit-scrollbar-track { background: #EEF2F7; }
.qa-review-content::-webkit-scrollbar-thumb { background: #94A3B8; border-radius: 6px; border: 2px solid #EEF2F7; }
.qa-review-content::-webkit-scrollbar-thumb:hover { background: #64748B; }
.qa-comments-header {
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}
.qa-comments-title-section {
  flex: 1;
  min-width: 0;
}
.qa-comments-title { font-size: 13px; font-weight: 700; color: var(--text); }
.qa-comments-hint { font-size: 11px; color: var(--text-muted); margin-top: 3px; line-height: 1.4; }
.qa-export-btn {
  flex-shrink: 0;
  background: linear-gradient(135deg, #0B5FA8 0%, #1D4ED8 100%);
  border: 1px solid #1E40AF;
  color: white;
  padding: 6px 11px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 4px;
  transition: all 0.2s;
  box-shadow: 0 2px 6px rgba(11, 95, 168, 0.2);
}
.qa-export-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(11, 95, 168, 0.3);
}
.qa-export-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  transform: none;
}
.qa-onboarding-banner {
  background: linear-gradient(135deg, rgba(99, 102, 241, 0.1) 0%, rgba(139, 92, 246, 0.1) 100%);
  border: 1px solid rgba(99, 102, 241, 0.3);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 12px;
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.5;
  animation: kp-fade-up 0.4s ease;
}
.qa-onboarding-close {
  float: right;
  background: none;
  border: none;
  cursor: pointer;
  color: var(--text-muted);
  font-size: 14px;
  padding: 0;
  margin-left: 6px;
  transition: color 0.2s;
}
.qa-onboarding-close:hover {
  color: var(--text);
}
.qa-comment-empty {
  font-size: 13px;
  color: var(--text-muted);
  text-align: center;
  padding: 40px 8px;
  font-style: italic;
  line-height: 1.6;
}
.qa-comment-card {
  background: white;
  border: 1px solid var(--border);
  border-left: 3px solid #6B7280;
  border-radius: var(--radius-sm);
  padding: 12px 14px;
  margin-bottom: 10px;
  box-shadow: var(--shadow-sm);
  animation: kp-fade-up 0.25s ease;
}
.qa-comment-card-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.qa-severity-badge {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.5px;
  padding: 2px 8px;
  border-radius: 99px;
  text-transform: uppercase;
}
.qa-comment-category {
  font-size: 10.5px;
  color: var(--text-muted);
  font-weight: 500;
}
.qa-comment-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.4;
  margin-bottom: 5px;
}
.qa-comment-detail {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.55;
}
.qa-comment-evidence {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.qa-comment-evidence-item {
  font-size: 11px;
  color: var(--text-muted);
  font-style: italic;
  margin: 3px 0;
  padding: 3px 8px;
  background: #F8FAFC;
  border-radius: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.llm-review-card {
  padding: 0;
  border: none;
  box-shadow: none;
  margin-bottom: 0;
}
.llm-review-body {
  padding: 0;
  background: transparent;
}
/* Style-guide finding accordion cards */
.sg-finding {
  border: 1px solid var(--border);
  border-left: 3px solid var(--kp-blue);
  border-radius: 6px;
  margin-bottom: 5px;
  background: white;
  overflow: hidden;
}
.sg-finding.open {
  box-shadow: 0 1px 6px rgba(0,0,0,0.06);
}
.sg-finding-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  cursor: pointer;
  border: none;
  background: none;
  width: 100%;
  text-align: left;
  font-family: inherit;
}
.sg-finding-header:hover {
  background: #F8FAFC;
}
.sg-finding-num {
  font-size: 9.5px;
  font-weight: 800;
  color: white;
  background: var(--kp-blue);
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.sg-finding-label {
  flex: 1;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.3;
  min-width: 0;
}
.sg-finding-chevron {
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}
.sg-finding-body {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.6;
  padding: 2px 10px 10px 36px;
}
.sg-finding-body strong { color: var(--text); font-weight: 600; }
.sg-finding-body em { color: #6366F1; font-style: italic; }
.sg-finding-line { margin-bottom: 3px; }
.sg-finding-bullet { margin-bottom: 2px; }
.sg-finding-quote {
  border-left: 2px solid #CBD5E1;
  padding-left: 8px;
  margin: 4px 0;
  font-style: italic;
  color: #6B7280;
  font-size: 11.5px;
}
.sg-summary-chip {
  font-size: 12px;
  line-height: 1.55;
  padding: 9px 12px;
  border-radius: 6px;
  background: linear-gradient(135deg, #EEF2FF 0%, #F8FAFF 100%);
  border: 1px solid #C7D2FE;
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.sg-summary-chip strong { color: var(--text); }
.qa-side-agent {
  flex-shrink: 0;
  border: none;
  border-top: 1px solid #D4DDE8;
  padding: 10px 14px 8px;
  background: #F8FAFC;
  border-radius: 0;
  display: flex;
  flex-direction: column;
  box-shadow: 0 -6px 12px rgba(15, 23, 42, 0.04);
}
.qa-side-agent-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
  margin-bottom: 1px;
  flex-shrink: 0;
}
.qa-side-agent-hint {
  font-size: 10px;
  color: var(--text-muted);
  line-height: 1.3;
  margin-bottom: 5px;
  flex-shrink: 0;
}
.qa-side-chat-log {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-bottom: 6px;
  min-height: 56px;
  max-height: 200px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: #CBD5E1 transparent;
  padding: 2px 0 2px 0;
}
.qa-side-chat-log::-webkit-scrollbar { width: 4px; }
.qa-side-chat-log::-webkit-scrollbar-track { background: transparent; }
.qa-side-chat-log::-webkit-scrollbar-thumb { background: #CBD5E1; border-radius: 4px; }
.qa-side-chat-log::-webkit-scrollbar-thumb:hover { background: #94A3B8; }
.qa-side-chat-empty {
  font-size: 10.5px;
  color: var(--text-muted);
  text-align: center;
  padding: 8px 6px;
  font-style: italic;
  line-height: 1.4;
}
.qa-side-chat-msg {
  border-radius: 8px;
  padding: 6px 9px;
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
.qa-side-chat-msg.user {
  align-self: flex-end;
  background: var(--kp-blue);
  color: white;
  max-width: 85%;
}
.qa-side-chat-msg.assistant {
  align-self: flex-start;
  background: #EEF2FF;
  color: var(--text);
  max-width: 95%;
}
.qa-followup-prompts {
  margin-bottom: 7px;
}
.qa-followup-label {
  font-size: 10px;
  font-weight: 700;
  color: #475569;
  margin-bottom: 5px;
}
.qa-followup-chip-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.qa-followup-chip {
  border: 1px solid #BFDBFE;
  background: #EFF6FF;
  color: #0C4A6E;
  border-radius: 999px;
  padding: 4px 8px;
  font-size: 10px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
}
.qa-followup-chip:hover {
  background: #DBEAFE;
  border-color: #93C5FD;
}
.qa-side-input-row {
  display: flex;
  gap: 5px;
  flex-shrink: 0;
  border-top: 1px solid #E2E8F0;
  padding-top: 8px;
}
.qa-side-input {
  flex: 1;
  min-width: 0;
  border: 1px solid #CBD5E1;
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 11.5px;
  font-family: inherit;
  resize: none;
  max-height: 60px;
  overflow-y: auto;
  background: #FFFFFF;
}
.qa-side-input:focus {
  outline: none;
  border-color: var(--kp-blue);
}
.qa-side-send {
  border: none;
  border-radius: 8px;
  background: var(--kp-blue);
  color: white;
  font-weight: 700;
  font-size: 11px;
  padding: 0 10px;
  cursor: pointer;
}
.qa-side-send:disabled {
  opacity: 0.45;
  cursor: default;
}
.qa-rewrite-preview {
  margin: 6px 0;
  border: 1px solid #BFDBFE;
  background: #EFF6FF;
  border-radius: 8px;
  padding: 8px;
  flex-shrink: 0;
}
.qa-rewrite-preview-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--kp-blue-dark);
  margin-bottom: 4px;
}
.qa-rewrite-preview-body {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text);
  white-space: pre-wrap;
  background: white;
  border: 1px solid #DBEAFE;
  border-radius: 6px;
  padding: 6px 8px;
  max-height: 120px;
  overflow-y: auto;
}
.qa-rewrite-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.qa-rewrite-btn {
  border: 1px solid var(--border);
  background: white;
  color: var(--text-secondary);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
}
.qa-rewrite-btn.apply {
  border-color: var(--kp-blue);
  background: var(--kp-blue);
  color: white;
}
.qa-auto-compare {
  margin: 10px 0 6px;
  border: 1px solid #BFD4EA;
  border-radius: 8px;
  background: #F8FBFF;
  padding: 8px;
}
.qa-auto-compare-title {
  font-size: 11px;
  font-weight: 800;
  color: #0B5FA8;
  margin-bottom: 6px;
}
.qa-auto-compare-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.qa-zoom-btn {
  border: 1px solid #BFD4EA;
  background: white;
  color: #0B5FA8;
  border-radius: 999px;
  padding: 4px 9px;
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
}
.qa-zoom-btn:hover { background: #0B5FA8; color: white; }
.qa-zoom-overlay,
.compare-overlay {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.52);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  z-index: 1400;
  animation: kp-fade-up 0.22s ease;
}
.qa-zoom-modal,
.compare-modal {
  width: min(100%, 980px);
  max-height: min(86vh, 920px);
  overflow: hidden;
  border-radius: 20px;
  background: linear-gradient(180deg, #ffffff 0%, #f8fbff 100%);
  border: 1px solid rgba(191, 212, 234, 0.9);
  box-shadow: 0 24px 80px rgba(2, 6, 23, 0.28);
  display: flex;
  flex-direction: column;
}
.qa-zoom-modal-header,
.compare-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px 16px;
  color: white;
  background: linear-gradient(135deg, #003B71 0%, #006BA6 60%, #1D4ED8 100%);
}
.qa-zoom-modal-title,
.compare-header-title {
  font-size: 18px;
  font-weight: 800;
  letter-spacing: -0.01em;
}
.qa-zoom-modal-subtitle,
.compare-header-sub {
  font-size: 12px;
  opacity: 0.85;
  margin-top: 4px;
}
.qa-zoom-close,
.compare-close-btn {
  border: 1px solid rgba(255,255,255,0.28);
  background: rgba(255,255,255,0.14);
  color: white;
  border-radius: 999px;
  padding: 8px 12px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}
.qa-zoom-close:hover,
.compare-close-btn:hover { background: rgba(255,255,255,0.28); }
.qa-zoom-body {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  min-height: 320px;
}
.qa-zoom-col {
  padding: 18px;
  border-right: 1px solid #D8E3F0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.qa-zoom-col:last-child { border-right: none; }
.qa-zoom-col-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.qa-zoom-col-label {
  font-size: 12px;
  font-weight: 800;
  color: #0F1E37;
  letter-spacing: .5px;
  text-transform: uppercase;
}
.qa-zoom-col-badge {
  font-size: 10px;
  font-weight: 700;
  border-radius: 999px;
  padding: 3px 8px;
}
.qa-zoom-col-badge.original { background: #E2E8F0; color: #334155; }
.qa-zoom-col-badge.suggested { background: #BBF7D0; color: #166534; }
.qa-zoom-col-text {
  flex: 1;
  white-space: pre-wrap;
  font-size: 12.5px;
  line-height: 1.6;
  color: #334155;
  background: white;
  border: 1px solid #D7E4F2;
  border-radius: 12px;
  padding: 12px;
  overflow-y: auto;
}
.qa-zoom-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 16px 18px 18px;
  border-top: 1px solid #D8E3F0;
  background: #F8FBFF;
}
.qa-zoom-footer-hint {
  flex: 1 1 260px;
  font-size: 12px;
  color: #64748B;
}
.qa-zoom-action-btn {
  border-radius: 10px;
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 700;
  border: 1px solid transparent;
  cursor: pointer;
}
.qa-zoom-action-btn.primary {
  background: linear-gradient(135deg, #0B5FA8 0%, #1D4ED8 100%);
  color: white;
}
.qa-zoom-action-btn.primary:hover { box-shadow: 0 4px 14px rgba(0,107,166,0.3); transform: translateY(-1px); }
.qa-zoom-action-btn.secondary {
  background: white;
  color: #0B5FA8;
  border-color: #BFD4EA;
}
.qa-zoom-action-btn.secondary:hover { border-color: var(--kp-blue); color: var(--kp-blue); }
.qa-zoom-action-btn.ghost {
  background: transparent;
  color: #64748B;
  border-color: #D7E4F2;
}
.qa-zoom-action-btn.ghost:hover { color: var(--text); }
/* ── Pre-QA history popup ──────────────────────── */
.preqa-trigger-btn {
  font-size: 9.5px; font-weight: 800; letter-spacing: 0.02em;
  padding: 2px 9px; border-radius: 10px;
  background: linear-gradient(135deg, #7C3AED, #5B21B6);
  color: white; border: none; cursor: pointer;
  white-space: nowrap; flex-shrink: 0; transition: opacity 0.15s;
}
.preqa-trigger-btn:hover { opacity: 0.85; }
.preqa-overlay {
  position: fixed; inset: 0;
  background: rgba(10, 25, 50, 0.52);
  backdrop-filter: blur(5px);
  z-index: 9100;
  display: flex; align-items: center; justify-content: center;
  animation: qa-overlay-in 0.18s ease;
}
.preqa-modal {
  background: white; border-radius: 16px;
  box-shadow: 0 28px 80px rgba(10,25,50,0.32), 0 4px 16px rgba(10,25,50,0.1);
  width: min(760px, 94vw); max-height: 88vh;
  display: flex; flex-direction: column; overflow: hidden;
  animation: qa-modal-in 0.22s cubic-bezier(0.16,1,0.3,1);
}
.preqa-modal-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 24px; flex-shrink: 0;
  background: linear-gradient(135deg, #4C1D95, #7C3AED);
  color: white;
}
.preqa-modal-title { font-size: 14px; font-weight: 800; }
.preqa-modal-meta  { font-size: 10.5px; opacity: 0.75; margin-top: 2px; }
.preqa-close-btn {
  background: rgba(255,255,255,0.15); border: 1px solid rgba(255,255,255,0.25);
  color: white; border-radius: 8px; padding: 5px 12px;
  font-size: 12px; font-weight: 700; cursor: pointer;
}
.preqa-close-btn:hover { background: rgba(255,255,255,0.25); }
.preqa-body {
  flex: 1; overflow-y: auto; padding: 20px 24px;
  display: flex; flex-direction: column; gap: 16px;
}
.preqa-section { border: 1px solid #E2E8F0; border-radius: 10px; overflow: hidden; }
.preqa-section-label {
  font-size: 10px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase;
  padding: 6px 14px; background: #F1F5F9; color: #475569; border-bottom: 1px solid #E2E8F0;
}
.preqa-section-value {
  padding: 10px 14px; font-size: 12.5px; line-height: 1.6; color: #1E293B;
  white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow-y: auto;
}
.preqa-section-empty { padding: 10px 14px; font-size: 12px; color: #94A3B8; font-style: italic; }
.preqa-no-data { text-align: center; color: #94A3B8; padding: 40px; font-size: 13px; }
/* ── Compare popup ─────────────────────────────── */
.compare-trigger-btn {
  font-size: 9.5px; font-weight: 800; letter-spacing: 0.02em;
  padding: 2px 9px; border-radius: 10px;
  background: linear-gradient(135deg, #0F766E, #0D9488);
  color: white; border: none; cursor: pointer;
  white-space: nowrap; flex-shrink: 0; transition: opacity 0.15s;
}
.compare-trigger-btn:hover { opacity: 0.85; }
.compare-trigger-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.compare-overlay {
  position: fixed; inset: 0;
  background: rgba(10,25,50,0.55); backdrop-filter: blur(6px);
  z-index: 9150; display: flex; align-items: center; justify-content: center;
  animation: qa-overlay-in 0.18s ease;
}
.compare-modal {
  background: white; border-radius: 16px;
  box-shadow: 0 28px 80px rgba(10,25,50,0.32);
  width: min(800px, 95vw); max-height: 90vh;
  display: flex; flex-direction: column; overflow: hidden;
  animation: qa-modal-in 0.22s cubic-bezier(0.16,1,0.3,1);
}
.compare-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 24px; flex-shrink: 0;
  background: linear-gradient(135deg, #134E4A, #0F766E);
  color: white;
}
.compare-header-title { font-size: 14px; font-weight: 800; }
.compare-header-sub   { font-size: 10.5px; opacity: 0.72; margin-top: 2px; }
.compare-close-btn {
  background: rgba(255,255,255,0.15); border: 1px solid rgba(255,255,255,0.25);
  color: white; border-radius: 8px; padding: 5px 12px;
  font-size: 12px; font-weight: 700; cursor: pointer;
}
.compare-close-btn:hover { background: rgba(255,255,255,0.25); }
.compare-body { flex: 1; min-height: 0; overflow-y: auto; padding: 20px 24px; display: flex; flex-direction: column; gap: 16px; }
.compare-summary-box {
  background: linear-gradient(135deg, #F0FDF4, #DCFCE7);
  border: 1px solid #86EFAC; border-radius: 10px; padding: 14px 16px;
  font-size: 12.5px; color: #14532D; line-height: 1.6;
}
.compare-pct-row {
  display: grid; grid-template-columns: 1fr 1fr; gap: 12px;
}
.compare-pct-card {
  border-radius: 10px; padding: 14px 16px; text-align: center;
}
.compare-pct-card.addressed   { background: #F0FDF4; border: 1px solid #86EFAC; }
.compare-pct-card.unaddressed { background: #FFF7ED; border: 1px solid #FDB976; }
.compare-pct-num {
  font-size: 32px; font-weight: 900; line-height: 1;
}
.compare-pct-card.addressed   .compare-pct-num { color: #15803D; }
.compare-pct-card.unaddressed .compare-pct-num { color: #C2410C; }
.compare-pct-label { font-size: 11px; font-weight: 600; margin-top: 4px; color: #475569; }
.compare-list-section { border: 1px solid #E2E8F0; border-radius: 10px; overflow: hidden; }
.compare-list-header {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 14px; font-size: 10px; font-weight: 800;
  letter-spacing: 0.06em; text-transform: uppercase; border-bottom: 1px solid #E2E8F0;
}
.compare-list-header.addressed   { background: #F0FDF4; color: #15803D; }
.compare-list-header.unaddressed { background: #FFF7ED; color: #C2410C; }
.compare-list-header.new         { background: #EFF6FF; color: #1D4ED8; }
.compare-list-badge {
  margin-left: auto; font-size: 10px; font-weight: 900;
  padding: 1px 7px; border-radius: 99px; color: white;
}
.compare-list-header.addressed   .compare-list-badge { background: #15803D; }
.compare-list-header.unaddressed .compare-list-badge { background: #C2410C; }
.compare-list-header.new         .compare-list-badge { background: #1D4ED8; }
.compare-list-items { padding: 10px 14px; display: flex; flex-direction: column; gap: 7px; }
.compare-list-item {
  display: flex; align-items: flex-start; gap: 8px;
  font-size: 12px; line-height: 1.55; color: #1E293B;
}
.compare-list-dot { flex-shrink: 0; width: 6px; height: 6px; border-radius: 50%; margin-top: 5px; }
.compare-list-header.addressed   ~ .compare-list-items .compare-list-dot { background: #15803D; }
.compare-list-header.unaddressed ~ .compare-list-items .compare-list-dot { background: #C2410C; }
.compare-list-header.new         ~ .compare-list-items .compare-list-dot { background: #1D4ED8; }
.compare-loading { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 48px 24px; color: #64748B; }
.compare-spinner {
  width: 32px; height: 32px; border: 3px solid #E2E8F0;
  border-top-color: #0F766E; border-radius: 50%;
  animation: qa-spinner 0.8s linear infinite;
}
.compare-error { padding: 24px; color: #DC2626; font-size: 13px; text-align: center; }
/* ── Upload Pre-QA confirmation dialog ─────────── */
.upqa-overlay {
  position: fixed; inset: 0;
  background: rgba(10,25,50,0.55); backdrop-filter: blur(6px);
  z-index: 9200; display: flex; align-items: center; justify-content: center;
  animation: qa-overlay-in 0.18s ease;
}
.upqa-modal {
  background: white; border-radius: 16px;
  box-shadow: 0 28px 80px rgba(10,25,50,0.32);
  width: min(520px, 92vw); overflow: hidden;
  animation: qa-modal-in 0.22s cubic-bezier(0.16,1,0.3,1);
}
.upqa-header {
  padding: 18px 24px 14px;
  background: linear-gradient(135deg, #1E3A5F, #2563EB);
  color: white;
}
.upqa-header-title { font-size: 14px; font-weight: 800; }
.upqa-header-file  { font-size: 11px; opacity: 0.7; margin-top: 3px; word-break: break-all; }
.upqa-body { padding: 20px 24px; }
.upqa-question { font-size: 13px; font-weight: 600; color: #1E293B; margin-bottom: 16px; }
.upqa-btn-row { display: flex; gap: 10px; justify-content: flex-end; margin-top: 8px; }
.upqa-btn {
  padding: 8px 20px; border-radius: 9px; font-size: 12.5px; font-weight: 700;
  cursor: pointer; border: none; transition: opacity 0.15s;
}
.upqa-btn:hover { opacity: 0.85; }
.upqa-btn.yes { background: linear-gradient(135deg, #059669, #047857); color: white; }
.upqa-btn.no  { background: linear-gradient(135deg, #2563EB, #1D4ED8); color: white; }
.upqa-btn.cancel { background: #F1F5F9; color: #475569; }
.upqa-divider { border: none; border-top: 1px solid #E2E8F0; margin: 16px 0; }
.upqa-ref-label { font-size: 11.5px; font-weight: 700; color: #475569; margin-bottom: 10px; letter-spacing: 0.04em; text-transform: uppercase; }
.upqa-file-list { display: flex; flex-direction: column; gap: 6px; max-height: 240px; overflow-y: auto; }
.upqa-file-option {
  display: flex; align-items: center; gap: 10px; padding: 9px 12px;
  border: 1.5px solid #E2E8F0; border-radius: 9px; cursor: pointer;
  background: #F8FAFC; transition: border-color 0.15s, background 0.15s;
}
.upqa-file-option:hover  { border-color: #2563EB; background: #EFF6FF; }
.upqa-file-option.active { border-color: #2563EB; background: #DBEAFE; }
.upqa-file-icon  { font-size: 18px; flex-shrink: 0; }
.upqa-file-main  { flex: 1; min-width: 0; }
.upqa-file-name  { font-size: 12px; font-weight: 600; color: #1E293B; word-break: break-all; }
.upqa-file-match { font-size: 10.5px; color: #64748B; margin-top: 1px; }
.upqa-file-delete {
  margin-left: auto; padding: 6px 10px; border-radius: 8px; border: none;
  background: #FEE2E2; color: #B91C1C; font-size: 11px; font-weight: 700; cursor: pointer;
}
.upqa-file-delete:hover { background: #FECACA; }
.upqa-no-refs    { font-size: 12px; color: #94A3B8; text-align: center; padding: 20px; }
.upqa-select-btn {
  margin-top: 14px; width: 100%; padding: 9px; border-radius: 9px;
  background: linear-gradient(135deg, #7C3AED, #5B21B6); color: white;
  font-size: 12.5px; font-weight: 700; border: none; cursor: pointer;
}
.upqa-select-btn:disabled { opacity: 0.4; cursor: not-allowed; }
/* ─────────────────────────────────────────────── */
.qa-auto-compare-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
}
.qa-auto-compare-col {
  border: 1px solid #D7E4F2;
  border-radius: 6px;
  background: #FFFFFF;
  padding: 6px 7px;
}
.qa-auto-compare-label {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.6px;
  text-transform: uppercase;
  color: #475569;
  margin-bottom: 4px;
}
.qa-auto-compare-text {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  white-space: pre-wrap;
  max-height: 120px;
  overflow-y: auto;
}
.qa-auto-compare-actions {
  display: flex;
  gap: 6px;
  margin-top: 7px;
}
.qa-doc-split {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: #E2E8F0;
}
.qa-pane-tabs {
  display: flex;
  flex-shrink: 0;
  border-bottom: 2px solid #CBD5E1;
  background: #F8FAFC;
}
.qa-pane-tab {
  flex: 1;
  padding: 9px 12px;
  border: 1px solid transparent;
  background: #F8FAFC;
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-bottom: 2px solid transparent;
  margin-bottom: -2px;
  transition: color 0.15s, border-color 0.15s;
  position: relative;
}
.qa-pane-tab:hover { color: var(--text); }
.qa-pane-tab.active {
  color: var(--kp-blue);
  background: #FFFFFF;
  border-color: #CBD5E1;
  border-bottom-color: var(--kp-blue);
  animation: kp-tab-highlight 0.6s ease-out;
}
@keyframes kp-tab-highlight {
  0% {
    border-bottom-color: transparent;
    box-shadow: inset 0 -2px 0 rgba(0, 106, 170, 0);
  }
  50% {
    box-shadow: inset 0 -2px 8px rgba(0, 106, 170, 0.3);
  }
  100% {
    border-bottom-color: var(--kp-blue);
    box-shadow: inset 0 -2px 0 rgba(0, 106, 170, 0);
  }
}
.qa-pane-tab-count {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 10px;
  background: #DCE5EF;
  color: #334155;
}
.qa-pane-tab.active .qa-pane-tab-count {
  background: #BFDBFE;
  color: var(--kp-blue);
}
.qa-nav-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
}
.qa-nav-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 14px;
  background: white;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  gap: 8px;
}
.qa-nav-section-block {
  margin: 8px 10px 0;
  border: 1px solid #B6C4D4;
  border-radius: 8px;
  background: #FFFFFF;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
  overflow: hidden;
  flex-shrink: 0;
}
.qa-nav-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  background: white;
}
.qa-nav-filter-label {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: .8px;
  text-transform: uppercase;
  color: #475569;
  white-space: nowrap;
}
.qa-nav-section-block + .qa-nav-section-block {
  margin-top: 8px;
}
.qa-nav-section-label {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.9px;
  text-transform: uppercase;
  color: #475569;
  padding: 6px 10px;
  background: #EEF2F7;
  border-bottom: 1px solid #CBD5E1;
}
.qa-nav-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.5px;
  text-transform: uppercase;
}
.qa-nav-title.urgent { color: #DC2626; }
.qa-nav-title.calm { color: #16A34A; }
.qa-nav-counter {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}
.qa-status-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 8px 10px;
  background: white;
}
.qa-question-map-row {
  display: block;
  padding: 10px;
  background: white;
}
.qa-question-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  max-height: 132px;
  overflow-y: auto;
  align-content: flex-start;
    justify-content: center;
}
.qa-question-strip::-webkit-scrollbar { width: 4px; }
.qa-question-strip::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 3px; }
.qa-qmap-scroll-btn {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  border: 1px solid #B6C4D4;
  background: #EEF2F7;
  color: #334155;
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  flex-shrink: 0;
}
.qa-qmap-scroll-btn:hover:not(:disabled) {
  background: #DBEAFE;
  color: #0B5FA8;
  border-color: #93C5FD;
}
.qa-qmap-scroll-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.qa-qmap-counter {
  padding: 0 10px 10px;
  font-size: 10px;
  font-weight: 700;
  color: #64748B;
  text-align: center;
}
.qa-status-filter {
  border: 1px solid #B6C4D4;
  background: #EEF2F7;
  color: #334155;
  border-radius: 999px;
  padding: 4px 8px;
  font-size: 10.5px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
}
.qa-status-filter.active {
  border-color: var(--kp-blue);
  background: #DBEAFE;
  color: #0B3E6F;
  box-shadow: inset 0 0 0 1px rgba(0, 106, 170, 0.18);
}
.qa-question-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 10px;
  background: #FFFFFF;
  max-height: 140px;
  overflow-y: auto;
}
.qa-question-grid::-webkit-scrollbar { width: 4px; }
.qa-question-grid::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 3px; }
.qa-grid-box {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
  border: 1px solid #C5D1DE;
  transition: transform 0.1s, border-color 0.15s, box-shadow 0.15s;
  user-select: none;
  appearance: none;
}
.qa-grid-box:hover {
  transform: scale(1.12);
  box-shadow: 0 2px 8px rgba(0,0,0,0.13);
}
.qa-grid-box.active {
  border-color: #0369A1;
  box-shadow: 0 0 0 2px rgba(3,105,161,0.28);
}
.qa-grid-box.status-todo {
  background: #E2E8F0;
  color: #334155;
}
.qa-grid-box.status-flagged {
  background: #FECACA;
  color: #B91C1C;
  border-color: #FCA5A5;
}
.qa-grid-box.status-completed {
  background: #BBF7D0;
  color: #166534;
  border-color: #86EFAC;
}
.qa-nav-mode-link {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  white-space: nowrap;
  color: var(--kp-blue);
  font-family: inherit;
  transition: background 0.12s, border-color 0.12s;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.qa-nav-mode-link:hover { background: #EBF4FF; }
.qa-nav-mode-link.active {
  background: var(--kp-blue);
  color: white;
  border-color: var(--kp-blue);
  text-decoration: none;
}
.qa-nav-btns {
  display: flex;
  gap: 3px;
  flex-shrink: 0;
}
.qa-nav-btn {
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: white;
  cursor: pointer;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  transition: background 0.12s, color 0.12s;
}
.qa-nav-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.qa-nav-btn:not(:disabled):hover {
  background: var(--kp-blue);
  color: white;
  border-color: var(--kp-blue);
}
.qa-nav-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
  margin: 8px 10px 10px;
  border: 1px solid #B6C4D4;
  border-radius: 8px;
  background: #F1F5F9;
}
.qa-nav-body::-webkit-scrollbar { width: 5px; }
.qa-nav-body::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 4px; }
.qa-nav-empty {
  padding: 32px 0;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
  font-style: italic;
}
.qa-nav-card {
  background: white;
  border-radius: 6px;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
  overflow: hidden;
  cursor: pointer;
  border: 1px solid #C2D0DF;
  transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
  margin-bottom: 10px;
}
.qa-nav-card:hover {
  border-color: #7DA2C9;
  box-shadow: 0 3px 10px rgba(15, 23, 42, 0.13);
}
.qa-nav-card.active,
.qa-nav-card.open {
  border-color: #0369A1;
  box-shadow: 0 5px 14px rgba(3, 105, 161, 0.2);
  background: #F8FBFF;
}
.qa-nav-card-top {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
}
.qa-nav-title-wrap {
  min-width: 0;
  flex: 1;
}
.qa-nav-q-preview {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qa-nav-chevron {
  font-size: 12px;
  color: var(--text-muted);
  margin-left: 6px;
  flex-shrink: 0;
  transition: transform 0.15s;
}
.qa-nav-card.open .qa-nav-chevron {
  transform: rotate(90deg);
  color: var(--kp-blue);
}
.qa-nav-qnum {
  font-size: 10px;
  font-weight: 800;
  color: var(--kp-blue);
  letter-spacing: 0.4px;
  flex-shrink: 0;
}
.qa-nav-tick {
  margin-left: auto;
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 10px;
  font-weight: 800;
  border: 1px solid transparent;
  flex-shrink: 0;
}
.qa-status-todo { background: #E2E8F0; color: #334155; border-color: #CBD5E1; }
.qa-status-flagged { background: #FECACA; color: #B91C1C; border-color: #FCA5A5; }
.qa-status-completed { background: #BBF7D0; color: #166534; border-color: #86EFAC; }
.qa-nav-q-label,
.qa-nav-a-label {
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 1px;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 4px;
}
.qa-nav-q-text {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--text);
}
.qa-nav-a-label { margin: 10px 0 4px; }
.qa-nav-a-text {
  font-size: 12.5px;
  color: var(--text-secondary);
  line-height: 1.6;
  white-space: pre-wrap;
}
.qa-inline-highlight {
  background: #FEF08A;
  color: #1F2937;
  border-radius: 2px;
  padding: 0 1px;
  box-shadow: 0 0 0 1px rgba(234, 179, 8, 0.22);
}
.qa-nav-a-empty {
  font-size: 12px;
  color: var(--text-muted);
  font-style: italic;
  margin-top: 8px;
}
.preqa-trigger-btn,
.compare-trigger-btn {
  border-radius: 999px;
  padding: 4px 9px;
  font-size: 10px;
  font-weight: 800;
  border: 1px solid #BFD4EA;
  background: white;
  color: #0B5FA8;
  cursor: pointer;
}
.preqa-trigger-btn:hover,
.compare-trigger-btn:hover:not(:disabled) {
  background: #EFF6FF;
  border-color: #93C5FD;
}
.compare-trigger-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.qa-review-summary-btn {
  flex-shrink: 0; margin-left: 8px;
  padding: 3px 10px; font-size: 11px; font-weight: 700;
  background: linear-gradient(135deg, #1D4ED8 0%, #7C3AED 100%);
  color: white; border: none; border-radius: 6px; cursor: pointer;
  white-space: nowrap; letter-spacing: 0.02em;
  box-shadow: 0 1px 4px rgba(124,58,237,0.18);
  transition: opacity 0.15s, box-shadow 0.15s;
}
.qa-review-summary-btn:hover { opacity: 0.88; box-shadow: 0 2px 8px rgba(124,58,237,0.28); }
.rsum-overlay {
  position: fixed; inset: 0; background: rgba(15,23,42,0.55);
  z-index: 3100; display: flex; align-items: center; justify-content: center;
}
.rsum-modal {
  background: #fff; border-radius: 16px; width: 92vw; max-width: 1100px;
  max-height: 88vh; display: flex; flex-direction: column;
  box-shadow: 0 24px 64px rgba(0,0,0,0.22); overflow: hidden;
}
.rsum-header {
  display: flex; align-items: flex-start; justify-content: space-between;
  padding: 18px 24px 14px; border-bottom: 1px solid #E2E8F0;
  background: linear-gradient(135deg, #EFF6FF 0%, #F5F3FF 100%);
}
.rsum-header-title { font-size: 15px; font-weight: 800; color: #1E293B; }
.rsum-header-meta { font-size: 11px; color: #64748B; margin-top: 3px; }
.rsum-header-actions { display: flex; gap: 8px; align-items: center; }
.rsum-export-btn {
  padding: 5px 14px; font-size: 12px; font-weight: 700;
  background: #059669; color: white; border: none; border-radius: 6px;
  cursor: pointer; transition: opacity 0.15s;
}
.rsum-export-btn:hover { opacity: 0.85; }
.rsum-close-btn {
  padding: 5px 12px; font-size: 12px; font-weight: 600;
  background: #F1F5F9; color: #334155; border: 1px solid #CBD5E1;
  border-radius: 6px; cursor: pointer;
}
.rsum-body { overflow-y: auto; padding: 20px 24px; flex: 1; }
.rsum-progress { text-align: center; padding: 40px 0; color: #64748B; font-size: 13px; }
.rsum-spinner {
  width: 28px; height: 28px; border: 3px solid #E2E8F0;
  border-top-color: #7C3AED; border-radius: 50%;
  animation: spin 0.8s linear infinite; margin: 0 auto 12px;
}
.rsum-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.rsum-table th {
  background: #F8FAFC; color: #475569; font-weight: 700; font-size: 11px;
  text-transform: uppercase; letter-spacing: 0.05em;
  padding: 10px 12px; border-bottom: 2px solid #E2E8F0; text-align: left;
}
.rsum-table td { padding: 10px 12px; border-bottom: 1px solid #F1F5F9; vertical-align: top; color: #1E293B; }
.rsum-table tr:last-child td { border-bottom: none; }
.rsum-table tr:hover td { background: #FAFBFF; }
.rsum-q-num { font-weight: 700; color: #7C3AED; font-size: 11px; margin-bottom: 2px; }
.rsum-q-text { color: #334155; line-height: 1.45; }
.rsum-answer { color: #0F766E; font-style: italic; line-height: 1.4; }
.rsum-pct-row { display: flex; gap: 6px; margin-bottom: 6px; flex-wrap: wrap; }
.rsum-pct-chip {
  padding: 2px 8px; border-radius: 12px; font-size: 10px; font-weight: 700;
}
.rsum-pct-chip.green { background: #DCFCE7; color: #15803D; }
.rsum-pct-chip.red { background: #FEE2E2; color: #DC2626; }
.rsum-points { list-style: none; margin: 0; padding: 0; }
.rsum-points li { display: flex; gap: 6px; margin-bottom: 3px; font-size: 11px; line-height: 1.4; }
.rsum-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; margin-top: 4px; }
.qa-nav-section {
  padding: 10px 16px 14px;
  border-top: 1px solid #CBD5E1;
  background: #FFFFFF;
}
.qa-nav-user-fields {
  margin-top: 12px;
  padding: 10px;
  border: 1px solid #C7D2E0;
  background: #F8FAFC;
  border-radius: 8px;
}
.qa-nav-input {
  width: 100%;
  border: 1px solid #B6C4D4;
  border-radius: 6px;
  background: #FFFFFF;
  color: var(--text);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.45;
  padding: 7px 9px;
  resize: vertical;
  min-height: 52px;
}
.qa-nav-input:focus {
  outline: none;
  border-color: #0369A1;
  box-shadow: 0 0 0 2px rgba(3, 105, 161, 0.16);
}
.qa-nav-answer-input {
  margin-bottom: 8px;
}
.qa-status-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding: 0 16px 12px;
}
.qa-status-action {
  border: 1px solid #B6C4D4;
  border-radius: 999px;
  background: white;
  color: #334155;
  font-size: 10.5px;
  font-weight: 700;
  font-family: inherit;
  padding: 4px 8px;
  cursor: pointer;
}
.qa-status-action:hover { border-color: var(--kp-blue); color: var(--kp-blue); }
.qa-status-action.active.qa-status-todo { border-color: #94A3B8; background: #F1F5F9; }
.qa-status-action.active.qa-status-flagged { border-color: #FCA5A5; background: #FEF2F2; color: #DC2626; }
.qa-status-action.active.qa-status-completed { border-color: #86EFAC; background: #F0FDF4; color: #16A34A; }
.compare-body {
  padding: 18px;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  background: linear-gradient(180deg, #FBFDFF 0%, #F8FAFC 100%);
}
.compare-summary-box {
  border: 1px solid #D7E4F2;
  background: white;
  color: #334155;
  border-radius: 14px;
  padding: 14px 16px;
  font-size: 13px;
  line-height: 1.6;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.05);
}
.compare-loading {
  min-height: 180px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: #475569;
}
.compare-spinner {
  width: 34px;
  height: 34px;
  border-radius: 999px;
  border: 3px solid #D7E4F2;
  border-top-color: #0B5FA8;
  animation: kp-spin 0.9s linear infinite;
}
@keyframes kp-spin { to { transform: rotate(360deg); } }
.compare-error {
  border: 1px solid #FECACA;
  background: #FEF2F2;
  color: #B91C1C;
  border-radius: 12px;
  padding: 12px 14px;
  font-size: 13px;
}
.upqa-overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 25, 50, 0.55);
  backdrop-filter: blur(6px);
  z-index: 9200;
  display: flex;
  align-items: center;
  justify-content: center;
  animation: kp-fade-up 0.18s ease;
}
.upqa-modal {
  background: white;
  border-radius: 16px;
  box-shadow: 0 28px 80px rgba(10, 25, 50, 0.32);
  width: min(520px, 92vw);
  overflow: hidden;
}
.upqa-header {
  padding: 18px 24px 14px;
  background: linear-gradient(135deg, #1E3A5F, #2563EB);
  color: white;
}
.upqa-header-title { font-size: 14px; font-weight: 800; }
.upqa-header-file  { font-size: 11px; opacity: 0.78; margin-top: 3px; line-height: 1.5; }
.upqa-body { padding: 20px 24px; }
.upqa-question { font-size: 13px; font-weight: 600; color: #1E293B; margin-bottom: 16px; line-height: 1.55; }
.upqa-btn-row { display: flex; gap: 10px; justify-content: flex-end; margin-top: 8px; }
.upqa-btn {
  padding: 8px 20px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  border: none;
  transition: opacity 0.15s;
}
.upqa-btn:hover { opacity: 0.85; }
.upqa-btn.yes { background: linear-gradient(135deg, #059669, #047857); color: white; }
.upqa-btn.no { background: linear-gradient(135deg, #2563EB, #1D4ED8); color: white; }
.upqa-btn.cancel { background: #F1F5F9; color: #475569; }
.upqa-divider { border: none; border-top: 1px solid #E2E8F0; margin: 16px 0; }
.upqa-ref-label { font-size: 11.5px; font-weight: 700; color: #475569; margin-bottom: 10px; letter-spacing: 0.04em; text-transform: uppercase; }
.upqa-file-list { display: flex; flex-direction: column; gap: 6px; max-height: 240px; overflow-y: auto; }
.upqa-file-option {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: 1.5px solid #E2E8F0;
  border-radius: 9px;
  cursor: pointer;
  background: #F8FAFC;
  transition: border-color 0.15s, background 0.15s;
}
.upqa-file-option:hover { border-color: #2563EB; background: #EFF6FF; }
.upqa-file-option.active { border-color: #2563EB; background: #DBEAFE; }
.upqa-file-icon { font-size: 11px; font-weight: 800; color: #2563EB; flex-shrink: 0; text-transform: uppercase; letter-spacing: .06em; }
.upqa-file-name { font-size: 12px; font-weight: 600; color: #1E293B; word-break: break-all; }
.upqa-file-match { font-size: 10.5px; color: #64748B; margin-top: 1px; }
.upqa-no-refs { font-size: 12px; color: #94A3B8; text-align: center; padding: 20px; }
.upqa-select-btn {
  margin-top: 14px;
  width: 100%;
  padding: 9px;
  border-radius: 9px;
  background: linear-gradient(135deg, #7C3AED, #5B21B6);
  color: white;
  font-size: 12.5px;
  font-weight: 700;
  border: none;
  cursor: pointer;
}
.upqa-select-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.compare-pct-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.compare-pct-card {
  border-radius: 16px;
  padding: 16px;
  border: 1px solid #D7E4F2;
  background: white;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
}
.compare-pct-card.addressed { background: linear-gradient(135deg, #F0FDF4 0%, #FFFFFF 100%); }
.compare-pct-card.unaddressed { background: linear-gradient(135deg, #FFF7ED 0%, #FFFFFF 100%); }
.compare-pct-num {
  font-size: 28px;
  font-weight: 800;
  color: #0F1E37;
}
.compare-pct-label {
  margin-top: 4px;
  font-size: 12px;
  color: #64748B;
}
.compare-list-section {
  border-radius: 16px;
  background: white;
  border: 1px solid #D7E4F2;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.04);
  overflow: hidden;
}
.compare-list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  font-size: 12px;
  font-weight: 800;
  color: #0F1E37;
  background: #F8FBFF;
  border-bottom: 1px solid #E2E8F0;
}
.compare-list-badge {
  border-radius: 999px;
  background: #DBEAFE;
  color: #0B5FA8;
  padding: 3px 8px;
  font-size: 10px;
  font-weight: 800;
}
.compare-list-items {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
}
.compare-list-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 13px;
  color: #334155;
  line-height: 1.55;
}
.compare-list-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  margin-top: 6px;
  flex-shrink: 0;
}
/* Reader tab toggle in header */
.qa-reader-tab-btns {
  display: flex;
  gap: 6px;
  background: linear-gradient(135deg, rgba(6, 107, 166, 0.08) 0%, rgba(99, 102, 241, 0.08) 100%);
  border: 1.5px solid rgba(6, 107, 166, 0.25);
  border-radius: 12px;
  padding: 6px 8px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
}
.qa-reader-tab {
  padding: 6px 16px;
  border-radius: 8px;
  border: 1.5px solid transparent;
  background: transparent;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  color: var(--text-secondary);
  font-family: inherit;
  transition: all 0.18s cubic-bezier(0.4, 0, 0.2, 1);
  white-space: nowrap;
  position: relative;
}
.qa-reader-tab:hover {
  color: var(--kp-blue);
  background: rgba(6, 107, 166, 0.06);
}
.qa-reader-tab.active {
  background: white;
  color: var(--kp-blue-dark);
  border-color: var(--kp-blue);
  box-shadow: 0 4px 12px rgba(6, 107, 166, 0.2);
  font-weight: 700;
}
.qa-reader-tab.active::before {
  content: '';
  position: absolute;
  top: -2px;
  left: 50%;
  transform: translateX(-50%);
  width: 20px;
  height: 3px;
  background: var(--kp-blue);
  border-radius: 999px;
}
.qa-reader-tab-hint {
  font-size: 10px;
  color: var(--text-muted);
  opacity: 0.45;
  margin-top: 6px;
  text-align: center;
  letter-spacing: 0.3px;
  animation: kp-vanish 4.5s ease-out forwards;
  pointer-events: none;
  font-weight: 500;
}
@keyframes kp-vanish {
  0% {
    opacity: 0.45;
  }
  70% {
    opacity: 0.35;
  }
  100% {
    opacity: 0;
  }
}
`;

function GlobalStyles() {
  return <style dangerouslySetInnerHTML={{ __html: GLOBAL_CSS }} />;
}

// ─────────────────────────────────────────────
// QA READER — helpers & components
// ─────────────────────────────────────────────
const SEVERITY_COLOR = { High: "#DC2626", Medium: "#D97706", Low: "#059669" };
const SEVERITY_BG   = { High: "#FEF2F2", Medium: "#FFFBEB", Low: "#F0FDF4" };

// Matches any "* Response:" label — e.g. "MA Response:", "** Response:", "GA Response:", "Response:"
// Strips leading stars/spaces from the label for display.
const RESPONSE_LINE_RE = /^(\*+\s*)?(.*?response)\s*:\s*(.*)/i;

function normalizeInlineLetteredList(text = "") {
  const source = String(text || "").replace(/\r\n/g, "\n");
  const markers = source.match(/\b[a-z]\)\s+/gi) || [];
  if (markers.length < 2) return source.trim();
  const splitByMarkers = source.replace(/\s+([a-z])\)\s+/gi, "\n$1) ");
  // If the last lettered item is immediately followed by a narrative sentence,
  // move that narrative to the next line to preserve list readability.
  return splitByMarkers
    .replace(
      /(^|\n)([a-z]\)\s+[^.\n]{8,140}?)(\s+)([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+(?:is|are|was|were|uses|use|supports|provides|offers|will|can)\b)/gm,
      "$1$2\n$4"
    )
    .replace(/(^|\n)\s*([a-z]\))\s+/gi, "$1$2 ")
    .trim();
}

function normalizeParsedQaItems(items = []) {
  return items.map((item) => ({
    ...item,
    question: String(item.question || "").trim(),
    responses: (item.responses || []).map((response) => ({
      ...response,
      value: normalizeInlineLetteredList(response.value || ""),
    })),
    comments: normalizeInlineLetteredList(item.comments || ""),
  }));
}

function extractQaItems(rawText = "") {
  const lines = rawText.split("\n");
  const items = [];

  // ── Strategy 1: structured block format from Python backend
  //   Q1: <question>
  //   MA Response: <value>   ← zero or more response lines, any label ending in "response"
  //   GA Response: <value>
  //   ** Response: <value>
  //   Comments: <value>
  if (lines.some((l) => /^Q\d+:/i.test(l.trim()))) {
    let current = null;
    let activeResponseIndex = -1;
    let readingComments = false;
    for (const line of lines) {
      const t = line.trim();
      if (t === "---") {
        if (current) { items.push(current); current = null; }
        activeResponseIndex = -1;
        readingComments = false;
        continue;
      }
      if (!t || t.startsWith("##")) continue;

      const qMatch = t.match(/^Q(\d+):\s*(.*)/i);
      const cMatch = t.match(/^Comments:\s*(.*)/i);
      const rMatch = t.match(RESPONSE_LINE_RE);

      if (qMatch) {
        if (current) items.push(current);
        current = { id: Number(qMatch[1]), question: qMatch[2].trim(), responses: [], comments: "" };
        activeResponseIndex = -1;
        readingComments = false;
      } else if (cMatch && current) {
        current.comments = cMatch[1].trim();
        activeResponseIndex = -1;
        readingComments = true;
      } else if (rMatch && current) {
        // rMatch[2] is the label part (e.g. "MA Response"), rMatch[3] is the value
        const label = rMatch[2].trim();
        const value = rMatch[3].trim();
        current.responses.push({ label, value });
        activeResponseIndex = current.responses.length - 1;
        readingComments = false;
      } else if (current) {
        if (readingComments) {
          current.comments = current.comments ? `${current.comments}\n${t}` : t;
        } else if (activeResponseIndex >= 0) {
          const prev = current.responses[activeResponseIndex].value || "";
          current.responses[activeResponseIndex].value = prev ? `${prev}\n${t}` : t;
        }
      }
    }
    if (current) items.push(current);
    if (items.length) return normalizeParsedQaItems(items);
  }

  // ── Strategy 2: legacy pipe-delimited rows
  if (lines.some((l) => l.includes(" | "))) {
    let headerCols = null;
    let qIdx = -1, rIdxs = [], cIdx = -1;
    let itemId = 0;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("##")) { headerCols = null; qIdx = -1; rIdxs = []; cIdx = -1; continue; }
      const cols = t.split("|").map((c) => c.trim());
      if (!headerCols) {
        headerCols = cols.map((c) => c.replace(/\*/g, "").trim());
        qIdx = headerCols.findIndex((h) => /^question$/i.test(h));
        rIdxs = headerCols
          .map((h, i) => (/response/i.test(h) ? { i, label: h } : null))
          .filter(Boolean);
        cIdx = headerCols.findIndex((h) => /^comments?$/i.test(h));
        continue;
      }
      const q = qIdx >= 0 ? (cols[qIdx] || "") : "";
      const responses = rIdxs.map(({ i, label }) => ({ label, value: cols[i] || "" }));
      const c = cIdx >= 0 ? (cols[cIdx] || "") : "";
      if (q || responses.some((r) => r.value)) {
        items.push({ id: ++itemId, question: q, responses, comments: c });
      }
    }
    if (items.length) return normalizeParsedQaItems(items);
  }

  // ── Strategy 3: plain text numbered questions (single response block)
  let current = null;
  let fallbackId = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const isQ = /^(\d+[.):]|\bQ\s*\d*\s*[.):])/.test(t) && (t.endsWith("?") || t.length > 30);
    if (isQ) {
      if (current) items.push(current);
      current = {
        id: ++fallbackId,
        question: t.replace(/^(\d+[.):]|\bQ\s*\d*\s*[.):]\s*)/i, "").trim(),
        responses: [],
        comments: "",
      };
    } else if (current && t.length > 5) {
      if (current.responses.length === 0) current.responses.push({ label: "Response", value: "" });
      current.responses[0].value += (current.responses[0].value ? " " : "") + t;
    }
  }
  if (current) items.push(current);
  return normalizeParsedQaItems(items);
}

function normalizeQaItems(items = []) {
  return items.map((item, index) => ({
    ...item,
    sourceId: item.id,
    id: `qa-${index + 1}`,
    displayNumber: index + 1,
  }));
}

function isLessAttention(item) {
  const responseText = (item.responses || []).map((r) => r.value || "").join(" ").trim();
  if (!responseText) return false;
  const lines = responseText.split(/\n/).filter(Boolean);
  const words = responseText.split(/\s+/).filter(Boolean).length;
  return lines.length === 1 && words <= 15;
}

const QA_STATUS = {
  TODO: "todo",
  FLAGGED: "flagged",
  COMPLETED: "completed",
};

const QA_STATUS_LABELS = {
  [QA_STATUS.TODO]: "Not reviewed",
  [QA_STATUS.FLAGGED]: "Flagged",
  [QA_STATUS.COMPLETED]: "Completed",
};

function qaItemStatus(statusById, itemId) {
  return statusById[itemId] || QA_STATUS.TODO;
}

function inferQaStatusFromReview(answer = "", item, issues = []) {
  const lower = answer.toLowerCase();
  if (/needs edits|needs sme|needs input|not ready|risk|flag|missing|incomplete|does not answer|unsupported claim/.test(lower)) {
    return QA_STATUS.COMPLETED;
  }
  if (relevantQaIssues(item, issues).some((issue) => issue.severity === "High" || issue.severity === "Medium")) {
    return QA_STATUS.COMPLETED;
  }
  return QA_STATUS.COMPLETED;
}

function formatQaResponsesForReview(item) {
  const responses = item?.responses || [];
  if (!responses.length) return "No response provided.";
  return responses
    .map((response, index) => {
      const label = response.label || `Response ${index + 1}`;
      const value = response.value?.trim() || "No response provided.";
      return `${label}: ${value}`;
    })
    .join("\n\n");
}

function qaNearbyContext(items, activeId) {
  const index = items.findIndex((item) => item.id === activeId);
  if (index < 0) return [];
  return [items[index - 2], items[index - 1], items[index + 1], items[index + 2]]
    .filter(Boolean)
    .map((item) => ({
      id: item.displayNumber || item.id,
      question: item.question,
      responseLabels: (item.responses || []).map((response) => response.label).filter(Boolean),
    }));
}

function relevantQaIssues(item, issues = []) {
  const haystack = `${item?.question || ""}\n${formatQaResponsesForReview(item)}\n${item?.comments || ""}`.toLowerCase();
  return issues
    .filter((issue) => {
      const evidence = issue.evidence || [];
      return evidence.some((text) => text && haystack.includes(String(text).toLowerCase().slice(0, 80)));
    })
    .slice(0, 5);
}

function buildQaItemReviewRequest({ item, items, issues }) {
  let question = item.question | "";
  let response = item.responses || [];
  const itemContext = {
    selectedItem: {
      id: item.displayNumber || item.id,
      question: item.question || "",
      responses: item.responses[0].value || [],
      comments: item.comments || "",
    },
    nearbyItems: qaNearbyContext(items, item.id),
    matchingRuleFindings: relevantQaIssues(item, issues),
  };

  const instruction = [
    "Review the selected Kaiser Permanente CMAT RFP Q&A item as a question-scoped style-guide reviewer.",
    "Use only the selected question, response variants, comments, nearby context, and existing rule-based QA findings.",
    "Focus only on style-guide mechanics in the response/comment text: grammar, punctuation/spacing, approved terminology, and voice/tone consistency.",
    "Evaluate style, tone, and formatting only on the response/comment text that may become the final answer; do not flag RFP question wording or source-document formatting.",
    "The parser may normalize Word/Excel list formatting; do not report missing bullets, list formatting, or line-break issues unless the response/comment text itself clearly contains a malformed list.",
    "Do not flag spacing between a list and a following paragraph when the response is readable; only flag clear in-sentence spacing defects (for example, double spaces after punctuation).",
    "Do not give content strategy advice (for example, clarity, customer-focus, or completeness coaching) unless an explicit style-guide rule in the supplied findings requires it.",
    "Use nearby context only to understand continuity and avoid contradictions; do not review unrelated questions.",
    "Return a concise markdown review with these exact sections:",
    "1. **Style Guide Summary** - one sentence focused on style-guide readiness.",
    "2. **Style Findings** - grammar, punctuation/spacing, terminology, and voice/tone issues only.",
    "3. **Suggested revision** - provide a polished rewrite only if the current response needs improvement; otherwise say no rewrite needed.",
    "Suggested revision text must be plain text without markdown bold/italic markers.",
    "4. **Final action** - one of: Ready for QA, Needs edits.",
    "Do not invent facts, benefits, URLs, compliance positions, or operational details that are not present in the supplied context.",
  ].join("\n");

  return {
    question: itemContext.selectedItem.question,
    qaReview: itemContext.selectedItem.responses,
    rawText: "",
  };
}

function primaryQaResponseIndex(item) {
  const responses = item?.responses || [];
  const populated = responses.findIndex((response) => String(response.value || "").trim());
  return populated >= 0 ? populated : 0;
}

function isRewriteRequest(text = "") {
  return /\b(rewrite|revise|edit|change|make|shorten|tighten|simplify|clarify|polish|improve|more concise|active voice)\b/i.test(text);
}

function buildQaScopedChatRequest({ item, items, issues, userText, chatHistory = [], rewrite = false }) {
  const responseIndex = primaryQaResponseIndex(item);
  const itemContext = {
    selectedItem: {
      id: item.displayNumber || item.id,
      question: item.question || "",
      responses: item.responses || [],
      comments: item.comments || "",
      responseBeingEdited: item.responses?.[responseIndex] || null,
    },
    nearbyItems: qaNearbyContext(items, item.id),
    matchingRuleFindings: relevantQaIssues(item, issues),
    chatHistory: chatHistory.slice(-6),
  };
  const instruction = rewrite
    ? [
      "You are a question-scoped KP CMAT style-guide editing agent.",
      "Rewrite only the selected response for the selected question.",
      "Apply only style-guide mechanics: grammar, punctuation/spacing, approved terminology, and active voice where appropriate.",
      "Preserve all factual meaning from the supplied response. Do not add facts, benefits, URLs, compliance positions, or operational details.",
      "Return plain text only. Do not use markdown bold/italic markers.",
      "Return only the rewritten response text. Do not include markdown headings, commentary, bullets, or explanations.",
      `User request: ${userText}`,
    ].join("\n")
    : [
      "You are a question-scoped KP CMAT QA assistant.",
      "Answer only about the selected question and selected response. Use nearby context only for continuity.",
      "Stay within style-guide mechanics (grammar, punctuation/spacing, terminology, and voice/tone); do not provide content strategy advice unless explicitly asked.",
      "If the user asks for a rewrite, explain that you can draft one and it should be previewed before applying.",
      `User request: ${userText}`,
    ].join("\n");
  return {
    question: instruction,
    qaReview: itemContext,
    rawText: JSON.stringify(itemContext, null, 2),
    responseIndex,
  };
}

function escapeRegexToken(text = "") {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text, terms = []) {
  const source = String(text || "");
  const cleanedTerms = [...new Set((terms || []).map((term) => String(term || "").trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 12);
  if (!source || cleanedTerms.length === 0) return source;
  const pattern = new RegExp(`(${cleanedTerms.map(escapeRegexToken).join("|")})`, "ig");
  const parts = source.split(pattern);
  if (parts.length <= 1) return source;
  return parts.map((part, index) => {
    if (!part) return null;
    const isMatch = cleanedTerms.some((term) => part.toLowerCase() === term.toLowerCase());
    return isMatch
      ? <mark key={index} className="qa-inline-highlight">{part}</mark>
      : <span key={index}>{part}</span>;
  });
}

function QaNavPane({
  urgent,
  items,
  activeId,
  reviewedIds,
  statusById,
  userEditsById,
  highlightTermsById,
  autoRecommendationById,
  onSelect,
  onSetStatus,
  onEditFinalAnswer,
  onEditUserComment,
  onUseRecommendedText,
  onUseOriginalText,
  hasPreQaForFile,
  onShowPreQa,
  onCompare,
  comparingId,
  onReviewSummary,
}) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [gridOffset, setGridOffset] = useState(0);
  const [zoomItemId, setZoomItemId] = useState(null);
  const GRID_PAGE = 25;
  const cardRefs = useRef({});
  const gridRefs = useRef({});

  const itemIdsKey = items.map((item) => item.id).join(",");
  useEffect(() => {
    setStatusFilter("all");
    setGridOffset(0);
  }, [itemIdsKey]);

  // Reset grid page when filter changes
  useEffect(() => {
    setGridOffset(0);
  }, [statusFilter]);

  // Keep grid window in sync with active selection within the current filtered view
  useEffect(() => {
    if (!activeId) return;
    const filtered = statusFilter === "all"
      ? items
      : items.filter((item) => qaItemStatus(statusById, item.id) === statusFilter);
    const idx = filtered.findIndex((item) => item.id === activeId);
    if (idx < 0) return;
    setGridOffset((prev) => {
      if (idx >= prev && idx < prev + GRID_PAGE) return prev;
      return Math.floor(idx / GRID_PAGE) * GRID_PAGE;
    });
  }, [activeId, itemIdsKey, statusFilter]);

  const counts = {
    all: items.length,
    [QA_STATUS.TODO]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.TODO).length,
    [QA_STATUS.FLAGGED]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.FLAGGED).length,
    [QA_STATUS.COMPLETED]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.COMPLETED).length,
  };
  const displayItems = statusFilter === "all"
    ? items
    : items.filter((item) => qaItemStatus(statusById, item.id) === statusFilter);
  const total = displayItems.length;
  const activeIndex = displayItems.findIndex((item) => item.id === activeId);
  const go = (offset) => {
    if (!displayItems.length) return;
    const currentIndex = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = Math.max(0, Math.min(displayItems.length - 1, currentIndex + offset));
    onSelect(displayItems[nextIndex].id);
  };

  useEffect(() => {
    if (!activeId) return;
    const activeCard = cardRefs.current[activeId];
    const activeGridBox = gridRefs.current[activeId];
    window.requestAnimationFrame(() => {
      activeCard?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      activeGridBox?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    });
  }, [activeId, statusFilter, itemIdsKey]);

  const selectFromGrid = (id) => {
    if (!displayItems.some((item) => item.id === id)) {
      setStatusFilter("all");
    }
    onSelect(id);
  };

  const activeItem = displayItems.find((item) => item.id === activeId) || null;
  const zoomRec = zoomItemId ? autoRecommendationById[zoomItemId] : null;
  const zoomQItem = zoomItemId ? items.find((i) => i.id === zoomItemId) : null;

  return (
    <>
      {zoomRec && zoomQItem && (
        <div className="qa-zoom-overlay" onClick={() => setZoomItemId(null)}>
          <div className="qa-zoom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="qa-zoom-modal-header">
              <div>
                <div className="qa-zoom-modal-title">AI Recommendation — Q{zoomQItem.displayNumber || zoomQItem.id}</div>
                <div className="qa-zoom-modal-subtitle">Side-by-side comparison · Original vs. AI Suggested</div>
              </div>
              <button className="qa-zoom-close" onClick={() => setZoomItemId(null)} title="Close">✕</button>
            </div>
            <div className="qa-zoom-body">
              <div className="qa-zoom-col">
                <div className="qa-zoom-col-header">
                  <span className="qa-zoom-col-label">Original</span>
                  <span className="qa-zoom-col-badge original">Current text</span>
                </div>
                <div className="qa-zoom-col-text">{zoomRec.original || "No original response text."}</div>
              </div>
              <div className="qa-zoom-col">
                <div className="qa-zoom-col-header">
                  <span className="qa-zoom-col-label">Suggested</span>
                  <span className="qa-zoom-col-badge suggested">AI revised</span>
                </div>
                <div className="qa-zoom-col-text">{zoomRec.suggested}</div>
              </div>
            </div>
            <div className="qa-zoom-footer">
              <span className="qa-zoom-footer-hint">Choose which version to use as the final answer for this question.</span>
              <button
                className="qa-zoom-action-btn primary"
                onClick={() => { onUseRecommendedText(zoomItemId); setZoomItemId(null); }}
              >
                Use suggested text
              </button>
              <button
                className="qa-zoom-action-btn secondary"
                onClick={() => { onUseOriginalText(zoomItemId); setZoomItemId(null); }}
              >
                Keep original
              </button>
              <button
                className="qa-zoom-action-btn ghost"
                onClick={() => setZoomItemId(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="qa-nav-pane">
        <div className="qa-nav-header">
          <span className={`qa-nav-title ${urgent ? "urgent" : "calm"}`}>
            {urgent ? "Immediate" : "Less Attention"}
          </span>
          <span className="qa-nav-counter">{total} shown / {items.length}</span>
          <div className="qa-nav-btns">
            <button className="qa-nav-btn" title="Previous" onClick={() => go(-1)} disabled={total === 0 || activeIndex <= 0}>{"<"}</button>
            <button className="qa-nav-btn" title="Next" onClick={() => go(1)} disabled={total === 0 || activeIndex < 0 || activeIndex >= total - 1}>{">"}</button>
          </div>
        </div>

        {/* Status filter — inline with label */}
        <div className="qa-nav-section-block">
          <div className="qa-nav-filter-row">
            <span className="qa-nav-filter-label">Status</span>
            <div className="qa-status-filters">
              {[
                ["all", "All"],
                [QA_STATUS.TODO, QA_STATUS_LABELS[QA_STATUS.TODO]],
                [QA_STATUS.FLAGGED, QA_STATUS_LABELS[QA_STATUS.FLAGGED]],
                [QA_STATUS.COMPLETED, QA_STATUS_LABELS[QA_STATUS.COMPLETED]],
              ].map(([key, label]) => (
                <button
                  key={key}
                  className={`qa-status-filter${statusFilter === key ? " active" : ""}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label} {counts[key]}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Question map — 10 at a time, scrollable with arrows */}
        <div className="qa-nav-section-block">
          <div className="qa-nav-section-label">Question map</div>
          <div className="qa-question-map-row">
            <button
              className="qa-qmap-scroll-btn"
              title="Previous 10"
              onClick={() => setGridOffset(Math.max(0, gridOffset - GRID_PAGE))}
              disabled={gridOffset === 0}
            >‹</button>
            <div className="qa-question-strip">
              {displayItems.slice(gridOffset, gridOffset + GRID_PAGE).map((item) => {
                const st = qaItemStatus(statusById, item.id);
                return (
                  <button
                    key={item.id}
                    className={`qa-grid-box status-${st}${activeId === item.id ? " active" : ""}`}
                    title={`Q${item.displayNumber || item.id} — ${QA_STATUS_LABELS[st]}`}
                    onClick={() => selectFromGrid(item.id)}
                    ref={(node) => { if (node) gridRefs.current[item.id] = node; }}
                  >
                    {item.displayNumber || item.id}
                  </button>
                );
              })}
            </div>
            <button
              className="qa-qmap-scroll-btn"
              title="Next 10"
              onClick={() => setGridOffset(Math.min(Math.max(0, displayItems.length - GRID_PAGE), gridOffset + GRID_PAGE))}
              disabled={gridOffset + GRID_PAGE >= displayItems.length}
            >›</button>
          </div>
          {displayItems.length > 0 && (
            <div className="qa-qmap-counter">
              {gridOffset + 1}–{Math.min(gridOffset + GRID_PAGE, displayItems.length)} of {displayItems.length}
            </div>
          )}
        </div>

        {/* Reader body — single selected question */}
        <div className="qa-nav-body">
          {total === 0 ? (
            <div className="qa-nav-empty">No questions match this status filter.</div>
          ) : !activeItem ? (
            <div className="qa-nav-empty">Select a question from the map above to review.</div>
          ) : (() => {
            const item = activeItem;
            const status = qaItemStatus(statusById, item.id);
            const userEdits = userEditsById[item.id] || {};
            const highlightTerms = highlightTermsById[item.id] || [];
            return (
              <div className="qa-nav-card active open">
                <div className="qa-nav-section">
                  <div className="qa-nav-q-label" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span>Question · Q{item.displayNumber || item.id}</span>
                    <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                      {hasPreQaForFile && (
                        <button className="preqa-trigger-btn" onClick={() => onShowPreQa && onShowPreQa(item.id)}>
                          PRE-QA
                        </button>
                      )}
                      {hasPreQaForFile && (
                        <button
                          className="compare-trigger-btn"
                          disabled={comparingId === item.id}
                          onClick={() => onCompare && onCompare(item.id)}
                        >
                          {comparingId === item.id ? "…" : "COMPARE"}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="qa-nav-q-text">{renderHighlightedText(item.question, highlightTerms)}</div>
                  {item.responses && item.responses.length > 0 ? (
                    item.responses.map((response, index) => (
                      <div key={index}>
                        <div className="qa-nav-a-label">{response.label}</div>
                        {response.value
                          ? <div className="qa-nav-a-text">{renderHighlightedText(response.value, highlightTerms)}</div>
                          : <div className="qa-nav-a-empty">No response provided</div>}
                      </div>
                    ))
                  ) : (
                    <div className="qa-nav-a-empty">No response provided</div>
                  )}
                  {item.comments && (
                    <>
                      <div className="qa-nav-a-label" style={{ color: "#D97706" }}>Source comments</div>
                      <div className="qa-nav-a-text" style={{ color: "#92400E", background: "#FFFBEB", padding: "5px 8px", borderRadius: 5 }}>{renderHighlightedText(item.comments, highlightTerms)}</div>
                    </>
                  )}
                  <div className="qa-nav-user-fields">
                    <div className="qa-nav-a-label">Final answer (for export)</div>
                    <textarea
                      className="qa-nav-input qa-nav-answer-input"
                      value={userEdits.finalAnswer || ""}
                      placeholder="Add the final answer you want in the export."
                      onChange={(event) => onEditFinalAnswer(item.id, event.target.value)}
                    />
                    <div className="qa-nav-a-label">User comment (for export)</div>
                    <textarea
                      className="qa-nav-input"
                      value={userEdits.userComment || ""}
                      placeholder="Add your reviewer note for this question."
                      onChange={(event) => onEditUserComment(item.id, event.target.value)}
                    />
                  </div>
                  {autoRecommendationById[item.id] && (
                    <div className="qa-auto-compare">
                      <div className="qa-auto-compare-title-row">
                        <div className="qa-auto-compare-title">AI Recommendation</div>
                        <button className="qa-zoom-btn" onClick={() => setZoomItemId(item.id)} title="Open full comparison view">
                          ⤢ Zoom
                        </button>
                      </div>
                      <div className="qa-auto-compare-grid">
                        <div className="qa-auto-compare-col">
                          <div className="qa-auto-compare-label">Original</div>
                          <div className="qa-auto-compare-text">{autoRecommendationById[item.id].original || "No original response text."}</div>
                        </div>
                        <div className="qa-auto-compare-col">
                          <div className="qa-auto-compare-label">Suggested</div>
                          <div className="qa-auto-compare-text">{autoRecommendationById[item.id].suggested}</div>
                        </div>
                      </div>
                      <div className="qa-auto-compare-actions">
                        <button className="qa-rewrite-btn apply" onClick={() => onUseRecommendedText(item.id)}>Use recommended text</button>
                        <button className="qa-rewrite-btn" onClick={() => onUseOriginalText(item.id)}>Use original text</button>
                      </div>
                      <div className="qa-comments-hint" style={{ marginTop: 6 }}>
                        Current final answer uses: <strong>{String(userEdits.finalAnswer || "").trim() === String(autoRecommendationById[item.id].original || "").trim() ? "Original" : "Suggested"}</strong>
                      </div>
                    </div>
                  )}
                </div>
                <div className="qa-status-actions">
                  {[
                    [QA_STATUS.TODO, "Not reviewed"],
                    [QA_STATUS.FLAGGED, "Flag"],
                    [QA_STATUS.COMPLETED, "Complete"],
                  ].map(([nextStatus, label]) => (
                    <button
                      key={nextStatus}
                      className={`qa-status-action qa-status-${nextStatus}${status === nextStatus ? " active" : ""}`}
                      onClick={() => onSetStatus(item.id, nextStatus)}
                      title={`Mark Q${item.displayNumber || item.id} as ${QA_STATUS_LABELS[nextStatus]}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </>
  );
}

function renderLlmMarkdown(text) {
  if (!text) return null;

  const renderInline = (str) => {
    const parts = [];
    const re = /(\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*)/g;
    let last = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > last) parts.push(str.slice(last, match.index));
      if (match[2]) parts.push(<strong key={match.index}><em>{match[2]}</em></strong>);
      else if (match[3]) parts.push(<strong key={match.index}>{match[3]}</strong>);
      else if (match[4]) parts.push(<em key={match.index}>{match[4]}</em>);
      last = match.index + match[0].length;
    }
    if (last < str.length) parts.push(str.slice(last));
    return parts;
  };

  return text.split(/\n{2,}/).map((block, blockIndex) => {
    const trimmed = block.trim();
    if (!trimmed) return null;

    const headerMatch = trimmed.match(/^\*\*([^*]+?)\*\*\s*:?\s*$/);
    if (headerMatch) {
      return <div key={blockIndex} className="llm-section-header">{headerMatch[1]}</div>;
    }

    const headerBodyMatch = trimmed.match(/^\*\*([^*]+?)\*\*\s*:\s*([\s\S]+)/);
    if (headerBodyMatch) {
      const label = headerBodyMatch[1];
      const body = headerBodyMatch[2].trim();
      const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
      const isList = lines.every((line) => line.startsWith("-"));
      return (
        <div key={blockIndex} className="llm-block">
          <div className="llm-section-header">{label}</div>
          {isList ? (
            <ul className="llm-list">
              {lines.map((line, lineIndex) => <li key={lineIndex}>{renderInline(line.replace(/^-\s*/, ""))}</li>)}
            </ul>
          ) : (
            lines.map((line, lineIndex) => {
              if (line.startsWith("- ")) return <div key={lineIndex} className="llm-list-item">- {renderInline(line.slice(2))}</div>;
              return <p key={lineIndex} className="llm-para">{renderInline(line)}</p>;
            })
          )}
        </div>
      );
    }

    const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.every((line) => line.startsWith("- "))) {
      return (
        <ul key={blockIndex} className="llm-list">
          {lines.map((line, lineIndex) => <li key={lineIndex}>{renderInline(line.slice(2))}</li>)}
        </ul>
      );
    }
    if (lines.some((line) => line.startsWith("- "))) {
      return (
        <div key={blockIndex} className="llm-block">
          {lines.map((line, lineIndex) =>
            line.startsWith("- ")
              ? <div key={lineIndex} className="llm-list-item">- {renderInline(line.slice(2))}</div>
              : <p key={lineIndex} className="llm-para">{renderInline(line)}</p>
          )}
        </div>
      );
    }
    return <p key={blockIndex} className="llm-para">{renderInline(trimmed)}</p>;
  });
}

function cleanSuggestedRevisionText(text = "") {
  let cleaned = String(text || "");
  cleaned = cleaned.replace(/^\s*#+\s*/gm, "");
  cleaned = cleaned.replace(/^\s*(?:\*\*)?\s*(revised response|suggested revision|rewrite)\s*:\s*(?:\*\*)?\s*$/gim, "");
  cleaned = cleaned.replace(/^\s*[-*]\s+/gm, "- ");
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "$1");
  cleaned = cleaned.replace(/\*([^*\n]+)\*/g, "$1");
  cleaned = cleaned.replace(/`([^`]+)`/g, "$1");
  cleaned = cleaned.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return normalizeInlineLetteredList(cleaned);
}

function extractSuggestedRevision(text = "") {
  const source = String(text || "");
  if (!source.trim()) return "";
  const lines = source.split(/\r?\n/);
  let capturing = false;
  const captured = [];
  for (const raw of lines) {
    const line = String(raw || "");
    const trimmed = line.trim();
    if (!capturing) {
      const isSuggestionHeader = /^[\#\*\d\.\)\s]*(suggested revision|recommended patch|rewrite)[\*\:\s\-]*$/i.test(trimmed);
      if (isSuggestionHeader) {
        capturing = true;
      }
      continue;
    }
    if (/^[\#\*\d\.\)\s]*(final action|style findings|completeness|compliance|risk|next step|summary)[\*\:\s\-]*/i.test(trimmed)) {
      break;
    }
    if (!trimmed) {
      if (captured.length) captured.push("");
      continue;
    }
    captured.push(trimmed);
  }
  return cleanSuggestedRevisionText(captured.join("\n"));
}

const FINDING_TAG_CLASS = {
  terminology: "style", style: "style", "style guide": "style",
  tone: "tone", voice: "tone", "voice and tone": "tone",
  formatting: "format", punctuation: "format", "punctuation/spacing": "format",
  clarity: "content", "content quality": "content", "customer-specific": "content",
  compliance: "compliance", "compliance / risk": "compliance", legal: "compliance",
  completeness: "completeness",
};

function tagClassFor(label) {
  const lower = label.toLowerCase();
  for (const [key, cls] of Object.entries(FINDING_TAG_CLASS)) {
    if (lower.includes(key)) return cls;
  }
  return "style";
}

function renderLlmFindings(text, options = {}) {
  if (!text) return null;
  const { onFindingHoverStart, onFindingHoverEnd } = options;
  const normalizedText = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/([^\n])\s+(\d+[\.\)]\s+\*\*[^*]+\*\*)/g, "$1\n$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const renderInline = (str) => {
    const parts = [];
    const re = /(\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*)/g;
    let last = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > last) parts.push(str.slice(last, match.index));
      if (match[2]) parts.push(<strong key={match.index}><em>{match[2]}</em></strong>);
      else if (match[3]) parts.push(<strong key={match.index}>{match[3]}</strong>);
      else if (match[4]) parts.push(<em key={match.index}>{match[4]}</em>);
      last = match.index + match[0].length;
    }
    if (last < str.length) parts.push(str.slice(last));
    return parts;
  };

  const stripStars = (s) => s.replace(/\*+/g, "").trim();

  const inlineNumberedSections = [...normalizedText.matchAll(/(?:^|\n)\s*(\d+)[\.\)]\s+\*\*([^*]+)\*\*\s*([\s\S]*?)(?=(?:\n\s*\d+[\.\)]\s+\*\*|$))/g)];
  const sections = inlineNumberedSections.length
    ? inlineNumberedSections.map((match) => `### ${match[1]}. **${match[2]}**\n${match[3].trim()}`)
    : normalizedText.split(/(?=^###?\s|\n###?\s)/m).map((s) => s.trim()).filter(Boolean);
  const findings = [];
  let summaryText = null;

  for (const section of sections) {
    // Match: ### 1. **Label** body  or  ### 1. Label body
    const headerMatch = section.match(/^###?\s*(\d+)[\.\)]\s*([\s\S]*)/);
    if (headerMatch) {
      const rest = headerMatch[2].trim();
      // Extract label from first line
      const firstLineEnd = rest.indexOf("\n");
      const firstLine = firstLineEnd > -1 ? rest.slice(0, firstLineEnd) : rest;
      const body = firstLineEnd > -1 ? rest.slice(firstLineEnd + 1).trim() : "";
      findings.push({
        num: parseInt(headerMatch[1]),
        label: stripStars(firstLine).replace(/:$/, ""),
        body: body,
      });
      continue;
    }
    // Match: ### **Label**: body (no number)
    const labelMatch = section.match(/^###?\s*([\s\S]*)/);
    if (labelMatch && !labelMatch[1].includes("###")) {
      const rest = labelMatch[1].trim();
      const firstLineEnd = rest.indexOf("\n");
      const firstLine = firstLineEnd > -1 ? rest.slice(0, firstLineEnd) : rest;
      const body = firstLineEnd > -1 ? rest.slice(firstLineEnd + 1).trim() : "";
      const label = stripStars(firstLine).replace(/:$/, "");
      if (/summary|overall/i.test(label) && findings.length === 0) {
        summaryText = body || label;
      } else {
        findings.push({ num: findings.length + 1, label, body });
      }
      continue;
    }
    if (findings.length === 0 && section.length < 500) {
      summaryText = stripStars(section.replace(/^###?\s*/, ""));
    }
  }

  if (findings.length === 0) {
    return renderLlmMarkdown(normalizedText);
  }

  // Separate summary from actual findings.
  let summary = null;
  const realFindings = [];
  for (const f of findings) {
    const lowerLabel = f.label.toLowerCase();
    if (/summary|overall/i.test(lowerLabel) && realFindings.length === 0) {
      summary = f;
    } else {
      realFindings.push(f);
    }
  }

  return (
    <>
      {(summary || summaryText) && (
        <div className="sg-summary-chip">
          {renderInline(summary ? (summary.body || summary.label) : summaryText)}
        </div>
      )}
      {realFindings.map((f, idx) => {
        const normalizedBody = normalizeInlineLetteredList(String(f.body || ""))
          .replace(/\s+-\s+\*\*/g, "\n- **");
        const bodyLines = normalizedBody.split("\n").map((l) => l.trim()).filter(Boolean);
        const colorIdx = idx % 5;
        return (
          <FindingAccordion
            key={idx}
            num={idx + 1}
            label={f.label}
            colorIdx={colorIdx}
            defaultOpen={idx === 0}
            finding={f}
            onFindingHoverStart={onFindingHoverStart}
            onFindingHoverEnd={onFindingHoverEnd}
          >
            {bodyLines.map((line, li) => {
              const cleaned = line.replace(/^[-•]\s*/, "");
              if (line.startsWith("- ") || line.startsWith("• ")) {
                return <div key={li} className="sg-finding-bullet">• {renderInline(cleaned)}</div>;
              }
              if (/^[a-z]\)\s+/i.test(line)) {
                return <div key={li} className="sg-finding-bullet">• {renderInline(line)}</div>;
              }
              if (line.startsWith("> ")) {
                return <div key={li} className="sg-finding-quote">{renderInline(line.slice(2))}</div>;
              }
              return <div key={li} className="sg-finding-line">{renderInline(line)}</div>;
            })}
          </FindingAccordion>
        );
      })}
    </>
  );
}

const FINDING_COLORS = [
  { bg: "#EEF2FF", border: "#C7D2FE", text: "#4338CA" },
  { bg: "#FEF3C7", border: "#FDE68A", text: "#92400E" },
  { bg: "#F0F9FF", border: "#BAE6FD", text: "#0369A1" },
  { bg: "#FEF2F2", border: "#FECACA", text: "#B91C1C" },
  { bg: "#F0FDF4", border: "#BBF7D0", text: "#166534" },
];

function FindingAccordion({
  num,
  label,
  colorIdx,
  defaultOpen,
  finding,
  onFindingHoverStart,
  onFindingHoverEnd,
  children,
}) {
  const [open, setOpen] = useState(defaultOpen || false);
  const color = FINDING_COLORS[colorIdx % FINDING_COLORS.length];
  return (
    <div
      className={`sg-finding${open ? " open" : ""}`}
      style={{ borderLeftColor: color.text }}
      onMouseEnter={() => onFindingHoverStart?.(finding)}
      onMouseLeave={() => onFindingHoverEnd?.()}
    >
      <button className="sg-finding-header" onClick={() => setOpen(!open)} type="button">
        <div className="sg-finding-num" style={{ background: color.text }}>{num}</div>
        <div className="sg-finding-label">{label}</div>
        <span className="sg-finding-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="sg-finding-body">{children}</div>}
    </div>
  );
}

function QaDocView({ items, activeId, onSelect }) {
  return (
    <div className="qa-doc-scroll">
      <div className="qa-doc-paper">
        <div className="qa-doc-header">
          <div className="qa-doc-title">RFP Document — Questions &amp; Responses</div>
          <div className="qa-doc-meta">{items.length} item{items.length !== 1 ? "s" : ""} parsed</div>
        </div>
        {items.length === 0 && (
          <div className="qa-doc-empty">
            No question-response pairs detected.<br />
            Upload an Excel or Word file with structured columns (Question / Response).
          </div>
        )}
        {items.map((item) => (
          <div
            key={item.id}
            className={`qa-doc-item${activeId === item.id ? " active" : ""}`}
            onClick={() => onSelect(item.id)}
          >
            <div className="qa-doc-item-num">Q{item.displayNumber || item.id}</div>
            <div className="qa-doc-item-body">
              <div className="qa-doc-q-label">Question</div>
              <div className="qa-doc-q-text">{item.question}</div>
              {item.responses && item.responses.length > 0 ? (
                item.responses.map((r, ri) => (
                  <div key={ri}>
                    <div className="qa-doc-a-label" style={{ marginTop: ri === 0 ? 12 : 10 }}>{r.label}</div>
                    {r.value
                      ? <div className="qa-doc-a-text">{r.value}</div>
                      : <div className="qa-doc-a-empty">No response provided</div>}
                  </div>
                ))
              ) : (
                <div className="qa-doc-a-empty">No response provided</div>
              )}
              {item.comments && (
                <>
                  <div className="qa-doc-a-label" style={{ marginTop: 12, color: "#D97706" }}>Comments</div>
                  <div className="qa-doc-a-text" style={{ color: "#92400E", background: "#FFFBEB", padding: "6px 8px", borderRadius: 6, marginTop: 4 }}>{item.comments}</div>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function QaCommentsView({
  items,
  issues,
  itemComments,
  userEditsById,
  autoRecommendationById,
  activeId,
  width,
  chatById,
  chatKey,
  chatDraft,
  chatLoading,
  rewritePreview,
  onChatDraft,
  onSendScopedChat,
  onApplyRewrite,
  onCancelRewrite,
  onUseRecommendedText,
  onUseOriginalText,
  onReviewFindingHover,
  onReviewFindingLeave,
  exportToExcel,
  exportToWordWithComments,
  wordExportLoading,
  showOnboarding,
  onDismissOnboarding,
}) {
  const activeItem = items.find((i) => i.id === activeId) || null;
  const llmComment = activeId != null ? itemComments[activeId] : null;
  const activeEdits = activeId != null ? (userEditsById[activeId] || {}) : {};
  const autoRecommendation = activeId != null ? autoRecommendationById[activeId] : null;
  const chatMessages = chatById[chatKey] || [];
  const addUniquePrompt = (list, value) => {
    if (!value || list.includes(value)) return;
    list.push(value);
  };
  const buildReviewFollowUps = (reviewText = "", item = null) => {
    const prompts = [];
    const qNum = item?.displayNumber || item?.id || "this question";
    const lower = String(reviewText || "").toLowerCase();
    addUniquePrompt(prompts, `Rewrite Q${qNum} in concise active voice with KP terminology.`);
    if (/style|voice|tone|terminology|readability|concise|punctuation|format/.test(lower)) {
      addUniquePrompt(prompts, `List the top 3 style issues in Q${qNum} and show the exact fix.`);
    }
    return prompts.slice(0, 4);
  };
  const buildIssueFollowUps = (sourceIssues = []) => {
    const prompts = [];
    addUniquePrompt(prompts, "Summarize the top 3 edits needed before this document is ready.");
    const categoryText = sourceIssues.map((issue) => String(issue.category || "")).join(" ").toLowerCase();
    if (/style|tone|voice|terminology|format/.test(categoryText)) {
      addUniquePrompt(prompts, "Give me a style-only fix list I can apply quickly.");
    }
    if (/compliance|risk|legal/.test(categoryText)) {
      addUniquePrompt(prompts, "List compliance/risk findings and safer replacement language.");
    }
    if (/complete|completeness|content/.test(categoryText)) {
      addUniquePrompt(prompts, "Which answers are incomplete and what should be added?");
    }
    return prompts.slice(0, 4);
  };

  // When an item is selected, show its LLM review.
  // When none selected, fall back to generic rule-based issues.
  if (activeItem) {
    const reviewPrompts = buildReviewFollowUps(llmComment, activeItem);
    return (
      <div className="qa-comments-scroll" style={{ width }}>
        <div className="qa-review-content">
          <div className="qa-comments-header">
            <div className="qa-comments-title-section">
              <div className="qa-comments-title">AI Review — Q{activeItem.displayNumber || activeItem.id}</div>
              <div className="qa-comments-hint">Style-guide first. Scoped to the selected question. Hover a finding to highlight exact matching phrases only.</div>
            </div>
            <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>

              <button className="qa-export-btn" onClick={exportToWordWithComments} disabled={items.length === 0 || wordExportLoading} title="Add user comments to original Word document">
                {wordExportLoading ? "Exporting…" : "💬 Export"}
              </button>
            </div>
          </div>
          {llmComment == null || llmComment === "loading" ? (
            <div className="qa-comment-empty">
              <div className="kp-typing"><span /><span /><span /></div>
              <span>Reviewing with AI…</span>
            </div>
          ) : (
            <div className="llm-review-card">
              {renderLlmFindings(llmComment, {
                onFindingHoverStart: onReviewFindingHover,
                onFindingHoverEnd: onReviewFindingLeave,
              })}
            </div>
          )}
          <div className="qa-side-agent">
            <div className="qa-side-agent-title">Follow-up chat</div>
            <div className="qa-side-agent-hint">
              Continue directly from this review. Rewrites still preview before applying.
            </div>
            {reviewPrompts.length > 0 && (
              <div className="qa-followup-prompts">
                <div className="qa-followup-label">Suggested prompts</div>
                <div className="qa-followup-chip-row">
                  {reviewPrompts.map((prompt, index) => (
                    <button
                      key={index}
                      className="qa-followup-chip"
                      onClick={() => onSendScopedChat(chatKey, prompt)}
                      disabled={chatLoading}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {rewritePreview && (
              <div className="qa-rewrite-preview">
                <div className="qa-rewrite-preview-title">Preview rewrite for {rewritePreview.label}</div>
                <div className="qa-rewrite-preview-body">{rewritePreview.text}</div>
                <div className="qa-rewrite-actions">
                  <button className="qa-rewrite-btn apply" onClick={() => onApplyRewrite(activeItem.id)}>Apply to selected response</button>
                  <button className="qa-rewrite-btn" onClick={() => onCancelRewrite(activeItem.id)}>Discard</button>
                </div>
              </div>
            )}
            <div className="qa-side-chat-log">
              {chatMessages.length === 0 && (
                <div className="qa-side-chat-empty">
                  Try: "Make this more concise" or "Does this follow the style guide?"
                </div>
              )}
              {chatMessages.map((message, index) => (
                <div key={index} className={`qa-side-chat-msg ${message.role}`}>
                  {message.content}
                </div>
              ))}
              {chatLoading && <div className="qa-side-chat-msg assistant">Thinking…</div>}
            </div>
            <div className="qa-side-input-row">
              <textarea
                className="qa-side-input"
                value={chatDraft}
                placeholder="Ask about this question or request a rewrite…"
                rows={1}
                onChange={(event) => onChatDraft(chatKey, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    onSendScopedChat(chatKey);
                  }
                }}
              />
              <button
                className="qa-side-send"
                disabled={!String(chatDraft || "").trim() || chatLoading}
                onClick={() => onSendScopedChat(chatKey)}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // No item selected — show generic rule-based issues panel
  const displayIssues = issues;
  const issuePrompts = buildIssueFollowUps(displayIssues);
  return (
    <div className="qa-comments-scroll" style={{ width }}>
      <div className="qa-review-content">
        <div className="qa-comments-header">
          <div className="qa-comments-title-section">
            <div className="qa-comments-title">AI Review — All Findings</div>
            <div className="qa-comments-hint">Select a question on the left for item-level review.</div>
          </div>
          <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
            <button className="qa-export-btn" onClick={exportToWordWithComments} disabled={items.length === 0 || wordExportLoading} title="Add user comments to original Word document">
              {wordExportLoading ? "Exporting…" : "💬 Export"}
            </button>
          </div>
        </div>
        {showOnboarding && (
          <div className="qa-onboarding-banner">
            <button className="qa-onboarding-close" onClick={onDismissOnboarding}>✕</button>
            💡 <strong>Pro tip:</strong> Use <strong>Chat</strong> to ask general questions about the document, or <strong>Document Reader</strong> to review each question with AI assistance.
          </div>
        )}
        {displayIssues.length === 0 && (
          <div className="qa-comment-empty">
            Run a QA review in the Chat tab to see findings here.
          </div>
        )}
        {displayIssues.map((issue, i) => (
          <div
            key={i}
            className="qa-comment-card"
            style={{ borderLeftColor: SEVERITY_COLOR[issue.severity] || "#6B7280" }}
          >
            <div className="qa-comment-card-header">
              <span
                className="qa-severity-badge"
                style={{
                  background: SEVERITY_BG[issue.severity] || "#F3F4F6",
                  color: SEVERITY_COLOR[issue.severity] || "#6B7280",
                }}
              >
                {issue.severity}
              </span>
              <span className="qa-comment-category">{issue.category}</span>
            </div>
            <div className="qa-comment-title">{issue.title}</div>
            <div className="qa-comment-detail">{issue.detail}</div>
            {issue.evidence?.length > 0 && (
              <div className="qa-comment-evidence">
                {issue.evidence.slice(0, 2).map((e, ei) => (
                  <div key={ei} className="qa-comment-evidence-item">"{e}"</div>
                ))}
              </div>
            )}
          </div>
        ))}
        <div className="qa-side-agent">
          <div className="qa-side-agent-title">Follow-up chat</div>
          <div className="qa-side-agent-hint">
            Ask anything about the uploaded document or its style-guide compliance.
          </div>
          {issuePrompts.length > 0 && (
            <div className="qa-followup-prompts">
              <div className="qa-followup-label">Suggested prompts</div>
              <div className="qa-followup-chip-row">
                {issuePrompts.map((prompt, index) => (
                  <button
                    key={index}
                    className="qa-followup-chip"
                    onClick={() => onSendScopedChat(chatKey, prompt)}
                    disabled={chatLoading}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="qa-side-chat-log">
            {chatMessages.length === 0 && (
              <div className="qa-side-chat-empty">
                Try: "Summarize the key issues" or "What are the style-guide violations?"
              </div>
            )}
            {chatMessages.map((message, index) => (
              <div key={index} className={`qa-side-chat-msg ${message.role}`}>
                {message.content}
              </div>
            ))}
            {chatLoading && <div className="qa-side-chat-msg assistant">Thinking…</div>}
          </div>
          <div className="qa-side-input-row">
            <textarea
              className="qa-side-input"
              value={chatDraft}
              placeholder="Ask about this document…"
              rows={1}
              onChange={(event) => onChatDraft(chatKey, event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  onSendScopedChat(chatKey);
                }
              }}
            />
            <button
              className="qa-side-send"
              disabled={!String(chatDraft || "").trim() || chatLoading}
              onClick={() => onSendScopedChat(chatKey)}
            >
              Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function QaReaderPane({ uploadedFiles }) {
  const [items, setItems] = useState([]);
  const [issues, setIssues] = useState([]);
  const [itemComments, setItemComments] = useState({});  // { [itemId]: string }
  const [reviewedIds, setReviewedIds] = useState(new Set());
  const [statusById, setStatusById] = useState({});
  const [userEditsById, setUserEditsById] = useState({});
  const [findingHighlightTermsById, setFindingHighlightTermsById] = useState({});
  const [autoRecommendationById, setAutoRecommendationById] = useState({});
  const [activeId, setActiveId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState("immediate");
  const [reviewPaneWidth, setReviewPaneWidth] = useState(360);
  const [isResizingReviewPane, setIsResizingReviewPane] = useState(false);
  const [scopedChatById, setScopedChatById] = useState({});
  const [scopedDraftById, setScopedDraftById] = useState({});
  const [scopedLoadingById, setScopedLoadingById] = useState({});
  const [rewritePreviewById, setRewritePreviewById] = useState({});
  const [showOnboarding, setShowOnboarding] = useState(true);
  const [trackChangesModal, setTrackChangesModal] = useState(null); // null | "loading" | { rows, answer }

  const [previousSessionByFile, setPreviousSessionByFile] = useState({});
  const [isCurrentFilePreQa, setIsCurrentFilePreQa] = useState(false);
  const [preQaPopupId, setPreQaPopupId] = useState(null);
  const [comparePopupId, setComparePopupId] = useState(null);
  const [compareResult, setCompareResult] = useState(null);   // null | "loading" | { addressed, not_addressed, ... } | { error }
  // Blocks auto-save while parse is in progress so cleared local state doesn't overwrite saved backend data
  const isRestoringRef = useRef(false);

  const exportRows = items.map((item) => {
    const edits = userEditsById[item.id] || {};
    return {
      questionNumber: item.displayNumber || item.id,
      question: item.question || "",
      finalAnswer: String(edits.finalAnswer || "").trim(),
      userComment: String(edits.userComment || "").trim(),
      aiReviewRawText: String(itemComments[item.id] || "").trim(),
    };
  });

  const exportToExcel = () => {
    if (!items.length) return;
    const withFinalAnswer = exportRows.filter((row) => row.finalAnswer).length;
    const withUserComment = exportRows.filter((row) => row.userComment).length;
    const touchedRows = exportRows.filter((row) => row.finalAnswer || row.userComment).length;
    const untouchedRows = exportRows.length - touchedRows;
    const confirmText = [
      "Review & Confirm Export",
      "",
      `Total questions: ${exportRows.length}`,
      `With final answer: ${withFinalAnswer}`,
      `With user comment: ${withUserComment}`,
      `Without updates: ${untouchedRows}`,
      "",
      "The export will include only: Question #, Question, Final Answer, and User Comment.",
      "Proceed with export?",
    ].join("\n");
    if (!window.confirm(confirmText)) return;
    try {
      const { utils, write } = XLSX;
      const ws_data = exportRows.map((row) => ({
        "Question #": row.questionNumber,
        Question: row.question,
        "Final Answer": row.finalAnswer,
        "User Comment": row.userComment,
      }));
      const ws = utils.json_to_sheet(ws_data);
      const wb = utils.book_new();
      utils.book_append_sheet(wb, ws, "User Updates");
      write(wb, { bookType: "xlsx", type: "array", filename: "qa-user-updates.xlsx" });
    } catch (e) {
      console.error("Export failed:", e);
      alert("Could not export Excel file");
    }
  };

  const [wordExportLoading, setWordExportLoading] = useState(false);

  const exportToWordWithComments = async () => {
    const docxFile = uploadedFiles?.find((f) => f.name.toLowerCase().endsWith(".docx"));
    if (!docxFile) {
      alert("No Word (.docx) file found in the uploaded files.");
      return;
    }
    const hasAnyData = items.some((item) => {
      const edits = userEditsById[item.id] || {};
      return edits.finalAnswer || edits.userComment || itemComments[item.id];
    });
    if (!hasAnyData) {
      alert("No final answers or comments found. Review at least one question first.");
      return;
    }
    const withFinalAnswer = items.filter((item) => (userEditsById[item.id] || {}).finalAnswer).length;
    const withComments = items.filter((item) => {
      const edits = userEditsById[item.id] || {};
      return edits.userComment || itemComments[item.id];
    }).length;
    const confirmText = [
      "Export Word Document",
      "",
      `File: ${docxFile.name}`,
      `Questions with final answer (response replaced): ${withFinalAnswer}`,
      `Questions with comments: ${withComments}`,
      "",
      "Final answers will replace response text in the document (highlighted in yellow + bold).",
      "User comments and AI review will be inserted as Word revision comments.",
      "Proceed?",
    ].join("\n");
    if (!window.confirm(confirmText)) return;
    setWordExportLoading(true);
    try {
      const comments = items
        .filter((item) => {
          const edits = userEditsById[item.id] || {};
          return edits.finalAnswer || edits.userComment || itemComments[item.id];
        })
        .map((item) => {
          const edits = userEditsById[item.id] || {};
          const aiReview = itemComments[item.id] || "";
          const parts = [];
          if (aiReview) parts.push(`AI Review:\n${aiReview}`);
          if (edits.userComment) parts.push(`User Comment:\n${edits.userComment}`);
          return {
            questionText: item.question,
            userComment: parts.join("\n\n---\n\n"),
            finalAnswer: edits.finalAnswer || "",
            originalResponses: (item.responses || []).map((r) => r.value || "").filter(Boolean),
          };
        });
      const blob = await addWordComments({ file: docxFile, comments });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = docxFile.name.replace(/\.docx$/i, "-reviewed.docx");
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error("Word export failed:", e);
      alert("Could not export Word file with comments. Check that the parser server is running.");
    } finally {
      setWordExportLoading(false);
    }
  };

  // Load existing session data from backend file when a new file is uploaded
  useEffect(() => {
    if (!uploadedFiles?.length) {
      setIsCurrentFilePreQa(false);
      return;
    }
    const fname = uploadedFiles[0]?.name;
    if (!fname) return;
    loadQaSessions().then((stored) => {
      const entry = stored[fname];
      if (!entry) { setIsCurrentFilePreQa(false); return; }
      // This file was saved as a Pre-QA source — hide PRE-QA/COMPARE buttons
      if (entry.__preQaTag) {
        setIsCurrentFilePreQa(true);
        return;
      }
      setIsCurrentFilePreQa(false);
      // Only load pre-QA reference when the user explicitly chose a reference file
      if (entry.__preQaRef && entry.__preQaRefData) {
        setPreviousSessionByFile(prev => ({ ...prev, [fname]: entry.__preQaRefData }));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploadedFiles?.[0]?.name]);

  useEffect(() => {
    if (!uploadedFiles?.length) {
      setItems([]);
      setIssues([]);
      setItemComments({});
      setReviewedIds(new Set());
      setStatusById({});
      setUserEditsById({});
      setFindingHighlightTermsById({});
      setAutoRecommendationById({});
      setActiveId(null);
      setScopedChatById({});
      setScopedDraftById({});
      setScopedLoadingById({});
      setRewritePreviewById({});
      return;
    }
    isRestoringRef.current = true; // Block auto-save until restore is done
    setLoading(true);
    setError(null);
    setItemComments({});
    setReviewedIds(new Set());
    setStatusById({});
    setUserEditsById({});
    setFindingHighlightTermsById({});
    setAutoRecommendationById({});
    setActiveId(null);
    setScopedChatById({});
    setScopedDraftById({});
    setScopedLoadingById({});
    setRewritePreviewById({});
    setActiveTab("immediate");
    const fname = uploadedFiles[0]?.name;
    parseFilesWithBackend({ files: uploadedFiles })
      .then(({ rawText = "", fileNames = [] }) => {
        const extracted = normalizeQaItems(extractQaItems(rawText));
        setItems(extracted);
        const review = runQaReview({ rawText, fileNames, parsedFiles: [] });
        setIssues(review.issues);
        setLoading(false);
        // Restore previously saved responses so re-uploading doesn't lose AI/user work
        if (fname) {
          loadQaSessions().then((stored) => {
            const entry = stored[fname];
            const restoredEdits = {};
            const restoredRecs = {};
            const restoredComments = {};
            const restoredStatus = {};
            if (entry) {
              extracted.forEach((item) => {
                const saved = entry[item.id];
                if (!saved) return;
                if (saved.finalAnswer || saved.userComment) {
                  restoredEdits[item.id] = { finalAnswer: saved.finalAnswer || "", userComment: saved.userComment || "" };
                }
                if (saved.aiRecommendationOriginal || saved.aiRecommendationSuggested) {
                  restoredRecs[item.id] = { original: saved.aiRecommendationOriginal || "", suggested: saved.aiRecommendationSuggested || "" };
                }
                if (saved.aiReviewRawText) {
                  restoredComments[item.id] = saved.aiReviewRawText;
                }
                if (saved.finalAnswer || saved.aiReviewRawText || saved.aiRecommendationOriginal) {
                  restoredStatus[item.id] = QA_STATUS.COMPLETED;
                }
              });
            }
            // Unblock auto-save BEFORE setting state so the triggered save captures restored values
            isRestoringRef.current = false;
            if (Object.keys(restoredEdits).length) setUserEditsById(restoredEdits);
            if (Object.keys(restoredRecs).length) setAutoRecommendationById(restoredRecs);
            if (Object.keys(restoredComments).length) setItemComments(restoredComments);
            if (Object.keys(restoredStatus).length) setStatusById(restoredStatus);
          }).catch(() => { isRestoringRef.current = false; });
        } else {
          isRestoringRef.current = false;
        }
      })
      .catch((err) => {
        console.warn("[QA Reader] Backend parse failed:", err);
        setError("Could not reach the parser backend. Make sure the server is running.");
        isRestoringRef.current = false;
        setLoading(false);
      });
  }, [uploadedFiles]);

  // Auto-save session state to backend JSON file on any relevant change
  useEffect(() => {
    if (isRestoringRef.current) return; // Skip while parse/restore is in flight
    if (!uploadedFiles?.length || !items.length) return;
    const fname = uploadedFiles[0]?.name;
    if (!fname) return;
    const sessionData = {};
    items.forEach((item) => {
      const edits = userEditsById[item.id] || {};
      const rec = autoRecommendationById[item.id] || {};
      sessionData[item.id] = {
        questionNumber: item.displayNumber || item.id,
        question: item.question || "",
        responses: (item.responses || []).map(r => ({ label: r.label || "", value: r.value || "" })),
        finalAnswer: edits.finalAnswer || "",
        userComment: edits.userComment || "",
        aiRecommendationOriginal: rec.original || "",
        aiRecommendationSuggested: rec.suggested || "",
        aiReviewRawText: itemComments[item.id] || "",
      };
    });
    saveQaSession({ filename: fname, sessionData });
  }, [uploadedFiles, items, userEditsById, autoRecommendationById, itemComments, statusById]);

  const immediateItems = useMemo(() => items.filter((item) => !isLessAttention(item)), [items]);
  const lessItems = useMemo(() => items.filter((item) => isLessAttention(item)), [items]);

  const currentFilename = uploadedFiles?.[0]?.name || null;
  const hasPreQaForFile = !isCurrentFilePreQa && !!(currentFilename && previousSessionByFile[currentFilename]);

  const normalizeQText = (t) =>
    String(t || "").toLowerCase().replace(/^[\d]+[\.\)\:]?\s*/, "").replace(/\s+/g, " ").trim();

  const preQaPopupData = (() => {
    if (!preQaPopupId || !currentFilename) return null;
    const stored = previousSessionByFile[currentFilename];
    if (!stored) return null;
    const currentItem = items.find(i => i.id === preQaPopupId);
    const currentNorm = normalizeQText(currentItem?.question);
    if (!currentNorm) return stored[preQaPopupId] || null;
    // Find the stored entry whose question text best matches the current question
    let bestEntry = null;
    let bestScore = 0;
    for (const entry of Object.values(stored)) {
      const entryNorm = normalizeQText(entry.question);
      if (!entryNorm) continue;
      // Score: ratio of matching words
      const aWords = new Set(currentNorm.split(" ").filter(w => w.length > 2));
      const bWords = entryNorm.split(" ").filter(w => w.length > 2);
      const matches = bWords.filter(w => aWords.has(w)).length;
      const score = matches / Math.max(aWords.size, bWords.length, 1);
      if (score > bestScore) { bestScore = score; bestEntry = entry; }
    }
    // Require at least 40% word overlap to consider it a match
    return bestScore >= 0.4 ? bestEntry : null;
  })();

  const handleCompare = (itemId) => {
    const item = items.find(i => i.id === itemId);
    if (!item) return;
    const currentReview = itemComments[itemId] || "";
    // Find matching pre-QA entry by question text
    const stored = currentFilename ? previousSessionByFile[currentFilename] : null;
    let preEntry = null;
    if (stored) {
      const currentNorm = normalizeQText(item.question);
      let best = 0;
      for (const entry of Object.values(stored)) {
        if (entry.__preQaTag !== undefined) continue;
        const norm = normalizeQText(entry.question);
        const aW = new Set(currentNorm.split(" ").filter(w => w.length > 2));
        const bW = norm.split(" ").filter(w => w.length > 2);
        const sc = bW.filter(w => aW.has(w)).length / Math.max(aW.size, bW.length, 1);
        if (sc > best) { best = sc; preEntry = entry; }
      }
      if (best < 0.4) preEntry = null;
    }
    const preQaReview = preEntry?.aiReviewRawText || "";
    setComparePopupId(itemId);
    setCompareResult("loading");
    compareQaReviews({ question: item.question, preQaReview, currentReview })
      .then(result => setCompareResult(result))
      .catch(err => setCompareResult({ error: err.message }));
  };

  // ── Review Summary ──────────────────────────────────────────────────────────
  const [reviewSummaryOpen, setReviewSummaryOpen] = useState(false);
  const [reviewSummaryData, setReviewSummaryData] = useState(null);
  const [reviewSummaryLoading, setReviewSummaryLoading] = useState(false);
  const [reviewSummaryProgress, setReviewSummaryProgress] = useState({ done: 0, total: 0 });

  const findPreQaEntry = (preQaStore, questionText) => {
    if (!preQaStore) return null;
    const norm = (t) => String(t || "").toLowerCase().replace(/^[\d]+[\.\)\:]?\s*/, "").replace(/\s+/g, " ").trim();
    const qNorm = norm(questionText);
    let best = null; let bestSc = 0;
    for (const entry of Object.values(preQaStore)) {
      if (!entry.question) continue;
      const eNorm = norm(entry.question);
      const aW = new Set(qNorm.split(" ").filter(w => w.length > 2));
      const bW = eNorm.split(" ").filter(w => w.length > 2);
      const sc = bW.filter(w => aW.has(w)).length / Math.max(aW.size, bW.length, 1);
      if (sc > bestSc) { bestSc = sc; best = entry; }
    }
    return bestSc >= 0.4 ? best : null;
  };

  const handleReviewSummary = async () => {
    if (!currentFilename || !hasPreQaForFile) return;
    setReviewSummaryOpen(true);
    setReviewSummaryLoading(true);

    const stored = await loadQaSessions();
    const entry = stored[currentFilename] || {};
    const existing = (entry.__reviewSummary || {}).items || {};
    const preQaFile = entry.__preQaRef || Object.keys(stored).find(k => stored[k]?.__preQaTag) || "";
    const preQaStore = previousSessionByFile[currentFilename] || null;

    const completedItems = items.filter(item => statusById[item.id] === QA_STATUS.COMPLETED);
    const toProcess = completedItems.filter(item => !existing[item.id]?.llmSummary);
    setReviewSummaryProgress({ done: 0, total: toProcess.length });

    const updatedItems = { ...existing };
    let done = 0;
    for (const item of completedItems) {
      if (existing[item.id]?.llmSummary) {
        // reuse cached summary
        updatedItems[item.id] = existing[item.id];
        continue;
      }
      const edits = userEditsById[item.id] || {};
      const currentReview = itemComments[item.id] || "";
      const preEntry = findPreQaEntry(preQaStore, item.question);
      const preQaReview = preEntry?.aiReviewRawText || "";
      let llmSummary = null;
      try {
        llmSummary = await compareQaReviews({ question: item.question, preQaReview, currentReview });
      } catch { /* leave null */ }
      updatedItems[item.id] = {
        question: item.question,
        questionNumber: item.displayNumber || item.id,
        finalAnswer: edits.finalAnswer || "",
        preQaReview,
        currentReview,
        llmSummary,
      };
      done++;
      setReviewSummaryProgress({ done, total: toProcess.length });
    }

    const summaryData = {
      preQaFile,
      postQaFile: currentFilename,
      generatedAt: new Date().toISOString(),
      items: updatedItems,
    };
    await saveQaSession({ filename: currentFilename, sessionData: { ...entry, __reviewSummary: summaryData } });
    setReviewSummaryData(summaryData);
    setReviewSummaryLoading(false);
  };

  const exportReviewSummaryHtml = () => {
    if (!reviewSummaryData) return;
    const rows = Object.values(reviewSummaryData.items).map((it, idx) => {
      const s = it.llmSummary;
      let summaryHtml = "<em>Not available</em>";
      if (s && !s.error) {
        const addrPct = typeof s.addressed_pct === "number" ? `${s.addressed_pct}%` : "";
        const notPct = typeof s.not_addressed_pct === "number" ? `${s.not_addressed_pct}%` : "";
        const addressed = Array.isArray(s.addressed) ? s.addressed : [];
        const notAddressed = Array.isArray(s.not_addressed) ? s.not_addressed : [];
        const newSug = Array.isArray(s.new_suggestions) ? s.new_suggestions : [];
        summaryHtml = `
          ${addrPct ? `<span class="chip green">Addressed ${addrPct}</span>` : ""}
          ${notPct ? `<span class="chip red">Gap ${notPct}</span>` : ""}
          ${addressed.length ? `<p class="lbl">✔ Addressed</p><ul>${addressed.map(t => `<li>${t}</li>`).join("")}</ul>` : ""}
          ${notAddressed.length ? `<p class="lbl">✘ Gaps</p><ul>${notAddressed.map(t => `<li>${t}</li>`).join("")}</ul>` : ""}
          ${newSug.length ? `<p class="lbl">💡 New Suggestions</p><ul>${newSug.map(t => `<li>${t}</li>`).join("")}</ul>` : ""}
        `;
      }
      return `<tr>
        <td class="num">${it.questionNumber ?? idx + 1}</td>
        <td>${it.question || ""}</td>
        <td class="answer">${it.finalAnswer || "<em>—</em>"}</td>
        <td>${summaryHtml}</td>
      </tr>`;
    }).join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Compare Review Summary — ${reviewSummaryData.postQaFile}</title>
<style>
  body{font-family:'Segoe UI',system-ui,sans-serif;margin:0;padding:32px;background:#F8FAFC;color:#1E293B}
  h1{font-size:20px;font-weight:800;color:#1D4ED8;margin:0 0 4px}
  .meta{font-size:12px;color:#64748B;margin-bottom:24px}
  table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)}
  th{background:#EFF6FF;color:#1D4ED8;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:12px 14px;text-align:left;border-bottom:2px solid #DBEAFE}
  td{padding:12px 14px;vertical-align:top;border-bottom:1px solid #F1F5F9;font-size:13px;line-height:1.5}
  tr:last-child td{border-bottom:none}
  tr:hover td{background:#FAFBFF}
  .num{font-weight:800;color:#7C3AED;text-align:center;width:40px}
  .answer{color:#0F766E;font-style:italic}
  .chip{display:inline-block;padding:2px 10px;border-radius:12px;font-size:11px;font-weight:700;margin-right:6px;margin-bottom:6px}
  .chip.green{background:#DCFCE7;color:#15803D}
  .chip.red{background:#FEE2E2;color:#DC2626}
  .lbl{font-weight:700;font-size:11px;color:#475569;margin:8px 0 3px}
  ul{margin:0;padding-left:18px}
  li{font-size:12px;margin-bottom:2px}
</style>
</head>
<body>
<h1>Compare · Review Summary</h1>
<div class="meta">
  Pre-QA: <strong>${reviewSummaryData.preQaFile || "—"}</strong> &nbsp;|&nbsp;
  Post-QA: <strong>${reviewSummaryData.postQaFile}</strong> &nbsp;|&nbsp;
  Generated: <strong>${new Date(reviewSummaryData.generatedAt).toLocaleString()}</strong>
</div>
<table>
<thead><tr><th>#</th><th>Question</th><th>Final Answer</th><th>LLM Comparison Summary</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</body></html>`;

    const blob = new Blob([html], { type: "text/html" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `review-summary-${currentFilename?.replace(/\.[^.]+$/, "") || "export"}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  // ── End Review Summary ──────────────────────────────────────────────────────


  useEffect(() => {
    if (!isResizingReviewPane) return;
    const onMove = (event) => {
      const next = Math.max(300, Math.min(760, window.innerWidth - event.clientX - 18));
      setReviewPaneWidth(next);
    };
    const onUp = () => setIsResizingReviewPane(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isResizingReviewPane]);

  if (loading) {
    return (
      <div className="qa-reader-loading">
        <div className="kp-typing"><span /><span /><span /></div>
        <span>Parsing document via backend…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="qa-reader-loading">
        <span style={{ fontSize: 28 }}>⚠️</span>
        <span style={{ color: "#DC2626", textAlign: "center", maxWidth: 360, lineHeight: 1.5 }}>{error}</span>
      </div>
    );
  }

  const handleSelectItem = (id) => {
    setActiveId(id);
    setFindingHighlightTermsById({});
    if (!id || itemComments[id]) return;
    const item = items.find((i) => i.id === id);
    if (!item) return;
    const reviewRequest = buildQaItemReviewRequest({ item, items, issues });
    setItemComments((prev) => ({ ...prev, [id]: "loading" }));
    answerCustomQaQuestion(reviewRequest)
      .then((answer) => {
        setItemComments((prev) => ({ ...prev, [id]: answer }));
        setReviewedIds((prev) => new Set([...prev, id]));
        setStatusById((prev) => ({ ...prev, [id]: inferQaStatusFromReview(answer, item, issues) }));
        const suggested = extractSuggestedRevision(answer);
        if (suggested) {
          const responseIndex = primaryQaResponseIndex(item);
          const original = item.responses?.[responseIndex]?.value || "";
          setAutoRecommendationById((prev) => ({
            ...prev,
            [id]: { original, suggested, responseIndex },
          }));
          setUserEditsById((prev) => {
            const existing = String(prev[id]?.finalAnswer || "").trim();
            if (existing) return prev;
            return {
              ...prev,
              [id]: {
                ...(prev[id] || {}),
                finalAnswer: suggested,
              },
            };
          });
        }
      })
      .catch((err) => setItemComments((prev) => ({ ...prev, [id]: `Could not load review: ${err.message}` })));
  };

  const handleSetStatus = (id, status) => {
    setStatusById((prev) => ({ ...prev, [id]: status }));
  };

  const findingHighlightTerms = (finding, item) => {
    if (!finding || !item) return [];
    // Avoid template literals — use plain concatenation to prevent encoding issues
    const source = (finding.label || "") + "\n" + (finding.body || "");
    const haystack = [
      item.question || "",
      ...(item.responses || []).map((r) => r.value || ""),
      item.comments || "",
    ].join(" ");
    const haystackLower = haystack.toLowerCase();
    const seen = new Set();
    const terms = [];

    const pushIfMatch = (value, requireMultiWord) => {
      const next = String(value || "").replace(/\s+/g, " ").trim();
      if (!next || next.length < 2) return;
      if (requireMultiWord && !next.includes(" ")) return;
      if (seen.has(next.toLowerCase())) return;
      if (!haystackLower.includes(next.toLowerCase())) return;
      seen.add(next.toLowerCase());
      terms.push(next);
    };

    // Pass 1: quoted snippets — accepts any length, including single-word violations
    // like "healthcare", "e-mail", "EHR" that the LLM wraps in quotes.
    // Matches straight quotes " ‘ and curly quotes ""‘’
    const quoteRe = /[""‘’"’]([^""‘’"’]{2,120})[""‘’"’]/g;
    for (const m of source.matchAll(quoteRe)) {
      pushIfMatch(m[1]);
    }

    // Pass 2: uppercase acronyms mentioned bare in the finding (EHR, KP, RFP …)
    for (const token of (source.match(/\b[A-Z]{2,6}\b/g) || [])) {
      pushIfMatch(token);
    }

    // Pass 3: "replace X with" / "avoid/incorrect/wrong X" verb patterns
    for (const m of source.matchAll(/\breplace\s+[‘"]?([A-Za-z][\w\s’-]{1,40}?)[‘"]?\s+with\b/gi)) {
      pushIfMatch(m[1]);
    }
    for (const m of source.matchAll(/\b(?:avoid|incorrect|wrong|change|not)\s+[‘"]?([A-Za-z][\w’-]{3,40})[‘"]?/gi)) {
      pushIfMatch(m[1]);
    }

    // Pass 4: multi-word n-gram fallback — runs whenever fewer than 4 terms found,
    // so it supplements quotes rather than only running when quotes yield nothing.
    if (terms.length < 4) {
      const stop = new Set([
        "the", "and", "with", "that", "this", "from", "have", "needs", "should", "could", "would",
        "response", "question", "style", "finding", "findings", "clarity", "complete", "completeness",
        "compliance", "risk", "wording", "customer", "focus", "tone", "formatting", "terminology",
        "replace", "consider", "more", "less", "none", "noted", "used", "uses", "using", "also",
      ]);
      String(finding.body || "")
        .split("\n")
        .map((line) => line.replace(/^[-*•]\s*/, "").trim())
        .filter(Boolean)
        .forEach((line) => {
          const normalized = line.replace(/^[A-Za-z &\/-]+:\s*/, "");
          const words = normalized
            .split(/[^A-Za-z0-9’\/-]+/)
            .map((w) => w.trim())
            .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
          for (let i = 0; i < words.length; i++) {
            const bi = i + 1 < words.length ? words[i] + " " + words[i + 1] : "";
            const tri = i + 2 < words.length ? words[i] + " " + words[i + 1] + " " + words[i + 2] : "";
            if (bi.length >= 8) pushIfMatch(bi, true);
            if (tri.length >= 12) pushIfMatch(tri, true);
          }
        });
    }

    return terms.slice(0, 12);
  };

  const handleReviewFindingHover = (finding) => {
    if (!activeId) return;
    const item = items.find((candidate) => candidate.id === activeId);
    if (!item) return;
    const terms = findingHighlightTerms(finding, item);
    // Always update state — even empty terms clears stale highlights from a previous hover
    setFindingHighlightTermsById((prev) => ({ ...prev, [activeId]: terms }));
  };

  const handleReviewFindingLeave = () => {
    if (!activeId) return;
    setFindingHighlightTermsById((prev) => {
      const next = { ...prev };
      delete next[activeId];
      return next;
    });
  };

  const handleEditFinalAnswer = (id, value) => {
    setUserEditsById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        finalAnswer: value,
      },
    }));
  };

  const handleUseRecommendedText = (id) => {
    const recommendation = autoRecommendationById[id];
    if (!recommendation) return;
    setUserEditsById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        finalAnswer: cleanSuggestedRevisionText(recommendation.suggested),
      },
    }));
  };

  const handleUseOriginalText = (id) => {
    const recommendation = autoRecommendationById[id];
    if (!recommendation) return;
    setUserEditsById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        finalAnswer: recommendation.original,
      },
    }));
  };

  const handleEditUserComment = (id, value) => {
    setUserEditsById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        userComment: value,
      },
    }));
  };

  const GENERIC_CHAT_KEY = "__doc__";
  const chatKey = activeId || GENERIC_CHAT_KEY;

  const handleScopedDraft = (id, value) => {
    setScopedDraftById((prev) => ({ ...prev, [id]: value }));
  };

  const handleSendScopedChat = (id, overrideText = null) => {
    const userText = String(overrideText != null ? overrideText : (scopedDraftById[id] || "")).trim();
    if (!userText || scopedLoadingById[id]) return;
    const item = id !== GENERIC_CHAT_KEY ? items.find((i) => i.id === id) : null;
    const priorMessages = scopedChatById[id] || [];
    const nextMessages = [...priorMessages, { role: "user", content: userText }];
    const rewrite = item ? isRewriteRequest(userText) : false;
    const request = item
      ? buildQaScopedChatRequest({ item, items, issues, userText, chatHistory: priorMessages, rewrite })
      : { instruction: `You are a QA style-guide reviewer for Kaiser Permanente proposals. Answer the user's question about the uploaded document. Be concise and cite KP style-guide rules where applicable.\n\nUser question: ${userText}`, context: items.slice(0, 8).map((i) => `Q${i.displayNumber || i.id}: ${i.question}\nA: ${(i.responses || []).map((r) => r.value || "").join(" / ")}`).join("\n\n") };
    setScopedChatById((prev) => ({ ...prev, [id]: nextMessages }));
    setScopedDraftById((prev) => ({ ...prev, [id]: "" }));
    setScopedLoadingById((prev) => ({ ...prev, [id]: true }));
    answerCustomQaQuestion(request)
      .then((answer) => {
        const cleanAnswer = String(answer || "").trim();
        setScopedChatById((prev) => ({
          ...prev,
          [id]: [...(prev[id] || nextMessages), {
            role: "assistant",
            content: rewrite ? "I drafted a rewrite preview. Review it below, then choose Apply if you want it placed into the selected response." : cleanAnswer,
          }],
        }));
        if (rewrite) {
          const response = item.responses?.[request.responseIndex] || { label: "Response" };
          setRewritePreviewById((prev) => ({
            ...prev,
            [id]: {
              text: cleanAnswer,
              responseIndex: request.responseIndex,
              label: response.label || `Response ${request.responseIndex + 1}`,
            },
          }));
        }
      })
      .catch((err) => {
        setScopedChatById((prev) => ({
          ...prev,
          [id]: [...(prev[id] || nextMessages), { role: "assistant", content: `Could not answer: ${err.message}` }],
        }));
      })
      .finally(() => {
        setScopedLoadingById((prev) => ({ ...prev, [id]: false }));
      });
  };

  const handleApplyRewrite = (id) => {
    const preview = rewritePreviewById[id];
    if (!preview) return;
    setItems((prev) => prev.map((item) => {
      if (item.id !== id) return item;
      const responses = item.responses?.length ? item.responses : [{ label: "Response", value: "" }];
      const index = Math.max(0, Math.min(preview.responseIndex, responses.length - 1));
      return {
        ...item,
        responses: responses.map((response, responseIndex) => (
          responseIndex === index ? { ...response, value: preview.text } : response
        )),
      };
    }));
    setRewritePreviewById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setUserEditsById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        finalAnswer: preview.text,
      },
    }));
    setScopedChatById((prev) => ({
      ...prev,
      [id]: [...(prev[id] || []), { role: "assistant", content: "Applied the preview to the selected response on the left." }],
    }));
  };

  const handleCancelRewrite = (id) => {
    setRewritePreviewById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleOpenTrackChanges = async () => {
    const fname = uploadedFiles?.[0]?.name;
    if (!fname) return;
    setTrackChangesModal("loading");
    try {
      const stored = await loadQaSessions();
      const session = stored[fname] || {};

      // Collect qa-* items that have at least one recommendation field
      const itemEntries = Object.entries(session).filter(
        ([key, val]) => key.startsWith("qa-") && val && typeof val === "object" &&
          (val.aiRecommendationOriginal || val.aiRecommendationSuggested)
      );

      if (!itemEntries.length) {
        setTrackChangesModal({
          rows: [], answer: null,
          error: "No AI recommendations found for this document. Open questions and generate AI reviews first.",
        });
        return;
      }

      // Process each item in parallel
      const sessionUpdates = {};
      const rows = await Promise.all(itemEntries.map(async ([key, item]) => {
        const orig = (item.aiRecommendationOriginal || "").trim();
        const sugg = (item.aiRecommendationSuggested || "").trim();
        const qNum = item.questionNumber ?? key;
        const question = (item.question || "").trim();

        let summary;
        if (item.aiTrackChanges) {
          summary = item.aiTrackChanges;
        } else if (!orig || !sugg) {
          summary = "Either original or updated is blank";
        } else if (orig === sugg) {
          summary = "No changes";
        } else {
          try {
            const answer = await answerCustomQaQuestion({
              question: [
                "You are reviewing edits to a Kaiser Permanente RFP response.",
                "Provide a concise 1–2 sentence summary of what changed between the original and updated response.",
                "Focus on meaningful content differences: additions, removals, rewordings, or tone shifts.",
                "Return ONLY the summary sentence(s). No headings, bullets, or extra text.",
              ].join("\n"),
              qaReview: "",
              rawText: JSON.stringify({ question, original: orig, updated: sugg }),
            });
            summary = String(answer || "").trim() || "No changes";
          } catch {
            summary = "Summary unavailable";
          }
          sessionUpdates[key] = { ...item, aiTrackChanges: summary };
        }

        return { qNum, question, orig, sugg, summary };
      }));

      // Persist newly computed summaries
      if (Object.keys(sessionUpdates).length) {
        await saveQaSession({ filename: fname, sessionData: sessionUpdates });
      }

      // Sort and build markdown table
      const sorted = rows.slice().sort((a, b) => {
        const n = (v) => parseInt(String(v).replace(/\D/g, ""), 10) || 0;
        return n(a.qNum) - n(b.qNum);
      });

      const clip = (text, len = 120) =>
        String(text || "—").replace(/\r?\n+/g, " ").replace(/\|/g, "∣").slice(0, len);

      const header = "| # | Question | Original Response | Updated Response | Summary of Changes |\n|---|---|---|---|---|";
      const tableRows = sorted.map((r) =>
        `| ${r.qNum} | ${clip(r.question, 80)} | ${clip(r.orig)} | ${clip(r.sugg)} | ${clip(r.summary, 200)} |`
      ).join("\n");

      setTrackChangesModal({ rows: sorted, answer: `${header}\n${tableRows}`, error: null });
    } catch (err) {
      setTrackChangesModal({ rows: [], answer: null, error: `Failed to generate comparison: ${err.message}` });
    }
  };

  return (
    <div className={`qa-reader${isResizingReviewPane ? " resizing" : ""}`}>
      <div className="qa-doc-split">
        <div className="qa-pane-tabs">
          <button
            className={`qa-pane-tab${activeTab === "immediate" ? " active" : ""}`}
            onClick={() => setActiveTab("immediate")}
          >
            Immediate Attention
            <span className="qa-pane-tab-count">{immediateItems.length}</span>
          </button>
          <button
            className={`qa-pane-tab${activeTab === "less" ? " active" : ""}`}
            onClick={() => setActiveTab("less")}
          >
            Less Attention
            <span className="qa-pane-tab-count">{lessItems.length}</span>
          </button>
          <button
            className="qa-pane-tab"
            style={{ marginLeft: "auto", color: "#7C3AED", fontWeight: 600, whiteSpace: "nowrap" }}
            onClick={handleOpenTrackChanges}
            disabled={trackChangesModal === "loading" || items.length === 0}
            title="Compare original vs updated AI recommendations"
          >
            {trackChangesModal === "loading" ? "⏳ Analyzing…" : "📋 Track Changes"}
          </button>
        </div>

        {/* Track Changes Modal */}
        {trackChangesModal && trackChangesModal !== "loading" && (
          <div
            style={{
              position: "fixed", inset: 0, zIndex: 1000,
              background: "rgba(0,0,0,0.45)",
              display: "flex", alignItems: "center", justifyContent: "center",
            }}
            onClick={() => setTrackChangesModal(null)}
          >
            <div
              style={{
                background: "var(--surface, #fff)", borderRadius: 12,
                width: "min(90vw, 860px)", maxHeight: "80vh",
                display: "flex", flexDirection: "column",
                boxShadow: "0 20px 60px rgba(0,0,0,0.25)",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div style={{
                display: "flex", alignItems: "center", gap: 10, padding: "14px 20px",
                borderBottom: "1px solid var(--border, #e5e7eb)",
                background: "linear-gradient(135deg, #7C3AED11, #3B82F611)",
                borderRadius: "12px 12px 0 0", flexShrink: 0,
              }}>
                <span style={{ fontSize: 18 }}>📋</span>
                <span style={{ fontWeight: 700, fontSize: 14, color: "var(--text, #111)" }}>Track Changes — Original vs Updated Responses</span>
                <button
                  onClick={() => setTrackChangesModal(null)}
                  style={{
                    marginLeft: "auto", background: "none", border: "none",
                    fontSize: 18, cursor: "pointer", color: "var(--text-muted, #6B7280)",
                    lineHeight: 1, padding: "2px 6px", borderRadius: 4,
                  }}
                  title="Close"
                >✕</button>
              </div>

              {/* Modal Body — scrollable */}
              <div style={{ overflowY: "auto", padding: "16px 20px", flex: 1 }}>
                {trackChangesModal.error ? (
                  <div style={{ color: "#B91C1C", fontSize: 13, padding: "12px 0" }}>
                    {trackChangesModal.error}
                  </div>
                ) : trackChangesModal.answer ? (
                  <div style={{ fontSize: 13, lineHeight: 1.6 }}>
                    {/* Render the markdown table from the LLM */}
                    {(() => {
                      const lines = trackChangesModal.answer.split("\n");
                      const tableStart = lines.findIndex((l) => isTableRow(l));
                      if (tableStart === -1) return <pre style={{ whiteSpace: "pre-wrap" }}>{trackChangesModal.answer}</pre>;
                      const tableLines = [];
                      for (let i = tableStart; i < lines.length && isTableRow(lines[i]); i++) tableLines.push(lines[i]);
                      return <MarkdownTable lines={tableLines} />;
                    })()}
                    {trackChangesModal.rows.length >= 20 && (
                      <div style={{ marginTop: 10, fontSize: 12, color: "#6B7280", fontStyle: "italic" }}>
                        Showing first 20 questions. Scroll to review all.
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        )}
        {activeTab === "immediate" ? (
          <QaNavPane
            urgent
            items={immediateItems}
            activeId={activeId}
            reviewedIds={reviewedIds}
            statusById={statusById}
            userEditsById={userEditsById}
            highlightTermsById={findingHighlightTermsById}
            autoRecommendationById={autoRecommendationById}
            onSelect={handleSelectItem}
            onSetStatus={handleSetStatus}
            onEditFinalAnswer={handleEditFinalAnswer}
            onEditUserComment={handleEditUserComment}
            onUseRecommendedText={handleUseRecommendedText}
            onUseOriginalText={handleUseOriginalText}
            hasPreQaForFile={hasPreQaForFile}
            onShowPreQa={setPreQaPopupId}
            onCompare={handleCompare}
            comparingId={compareResult === "loading" ? comparePopupId : null}
            onReviewSummary={handleReviewSummary}
          />
        ) : (
          <QaNavPane
            items={lessItems}
            activeId={activeId}
            reviewedIds={reviewedIds}
            statusById={statusById}
            userEditsById={userEditsById}
            highlightTermsById={findingHighlightTermsById}
            autoRecommendationById={autoRecommendationById}
            onSelect={handleSelectItem}
            onSetStatus={handleSetStatus}
            onEditFinalAnswer={handleEditFinalAnswer}
            onEditUserComment={handleEditUserComment}
            onUseRecommendedText={handleUseRecommendedText}
            onUseOriginalText={handleUseOriginalText}
            hasPreQaForFile={hasPreQaForFile}
            onShowPreQa={setPreQaPopupId}
            onCompare={handleCompare}
            comparingId={compareResult === "loading" ? comparePopupId : null}
            onReviewSummary={handleReviewSummary}
          />
        )}
      </div>
      <div
        className="qa-reader-divider"
        title="Drag to resize AI review pane"
        onMouseDown={(event) => {
          event.preventDefault();
          setIsResizingReviewPane(true);
        }}
      />
      <QaCommentsView
        items={items}
        issues={issues}
        itemComments={itemComments}
        userEditsById={userEditsById}
        autoRecommendationById={autoRecommendationById}
        activeId={activeId}
        width={reviewPaneWidth}
        chatById={scopedChatById}
        chatKey={chatKey}
        chatDraft={scopedDraftById[chatKey] || ""}
        chatLoading={Boolean(scopedLoadingById[chatKey])}
        rewritePreview={activeId ? rewritePreviewById[activeId] : null}
        onChatDraft={handleScopedDraft}
        onSendScopedChat={handleSendScopedChat}
        onApplyRewrite={handleApplyRewrite}
        onCancelRewrite={handleCancelRewrite}
        onUseRecommendedText={handleUseRecommendedText}
        onUseOriginalText={handleUseOriginalText}
        onReviewFindingHover={handleReviewFindingHover}
        onReviewFindingLeave={handleReviewFindingLeave}
        exportToExcel={exportToExcel}
        exportToWordWithComments={exportToWordWithComments}
        wordExportLoading={wordExportLoading}
        showOnboarding={showOnboarding}
        onDismissOnboarding={() => setShowOnboarding(false)}
      />
      {/* Compare popup */}
      {comparePopupId && (
        <div className="compare-overlay" onClick={() => { setComparePopupId(null); setCompareResult(null); }}>
          <div className="compare-modal" onClick={e => e.stopPropagation()}>
            <div className="compare-header">
              <div>
                <div className="compare-header-title">Pre-QA vs Current Review — Comparison</div>
                <div className="compare-header-sub">
                  Q{items.find(i => i.id === comparePopupId)?.displayNumber ?? comparePopupId} · {currentFilename}
                </div>
              </div>
              <button className="compare-close-btn" onClick={() => { setComparePopupId(null); setCompareResult(null); }}>Close ✕</button>
            </div>
            <div className="compare-body">
              {compareResult === "loading" && (
                <div className="compare-loading">
                  <div className="compare-spinner" />
                  <span>Comparing reviews with AI…</span>
                </div>
              )}
              {compareResult && compareResult !== "loading" && compareResult.error && (
                <div className="compare-error">Failed to compare: {compareResult.error}</div>
              )}
              {compareResult && compareResult !== "loading" && !compareResult.error && (() => {
                const r = compareResult;
                const addressed = Array.isArray(r.addressed) ? r.addressed : [];
                const notAddressed = Array.isArray(r.not_addressed) ? r.not_addressed : [];
                const newSuggestions = Array.isArray(r.new_suggestions) ? r.new_suggestions : [];
                const addrPct = typeof r.addressed_pct === "number" ? r.addressed_pct : null;
                const notPct = typeof r.not_addressed_pct === "number" ? r.not_addressed_pct : null;
                return (
                  <>
                    {r.overall_summary && (
                      <div className="compare-summary-box">{r.overall_summary}</div>
                    )}
                    {(addrPct !== null || notPct !== null) && (
                      <div className="compare-pct-row">
                        <div className="compare-pct-card addressed">
                          <div className="compare-pct-num">{addrPct ?? "—"}%</div>
                          <div className="compare-pct-label">Addressed from Pre-QA</div>
                        </div>
                        <div className="compare-pct-card unaddressed">
                          <div className="compare-pct-num">{notPct ?? "—"}%</div>
                          <div className="compare-pct-label">Still Not Addressed</div>
                        </div>
                      </div>
                    )}
                    <div className="compare-list-section">
                      <div className="compare-list-header addressed">
                        ✅ Addressed
                        <span className="compare-list-badge">{addressed.length}</span>
                      </div>
                      <div className="compare-list-items">
                        {addressed.length === 0
                          ? <span style={{ color: "#94A3B8", fontSize: 12 }}>None found</span>
                          : addressed.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot" style={{ background: "#15803D" }} />
                              {t}
                            </div>
                          ))}
                      </div>
                    </div>
                    <div className="compare-list-section">
                      <div className="compare-list-header unaddressed">
                        ⚠️ Not Addressed
                        <span className="compare-list-badge">{notAddressed.length}</span>
                      </div>
                      <div className="compare-list-items">
                        {notAddressed.length === 0
                          ? <span style={{ color: "#94A3B8", fontSize: 12 }}>All findings addressed!</span>
                          : notAddressed.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot" style={{ background: "#C2410C" }} />
                              {t}
                            </div>
                          ))}
                      </div>
                    </div>
                    {newSuggestions.length > 0 && (
                      <div className="compare-list-section">
                        <div className="compare-list-header new">
                          💡 New Suggestions in Current Review
                          <span className="compare-list-badge">{newSuggestions.length}</span>
                        </div>
                        <div className="compare-list-items">
                          {newSuggestions.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot" style={{ background: "#1D4ED8" }} />
                              {t}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {r.parse_error && (
                      <div style={{ fontSize: 11, color: "#94A3B8", padding: "8px 0" }}>
                        (Raw LLM output shown — structured parse failed)
                        <pre style={{ fontSize: 11, whiteSpace: "pre-wrap" }}>{r.raw}</pre>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}
      {/* Review Summary popup */}
      {reviewSummaryOpen && (
        <div className="rsum-overlay" onClick={() => setReviewSummaryOpen(false)}>
          <div className="rsum-modal" onClick={e => e.stopPropagation()}>
            <div className="rsum-header">
              <div>
                <div className="rsum-header-title">Compare · Review Summary</div>
                <div className="rsum-header-meta">
                  Pre-QA: <strong>{reviewSummaryData?.preQaFile || "—"}</strong>
                  &nbsp;|&nbsp;Post-QA: <strong>{reviewSummaryData?.postQaFile || currentFilename}</strong>
                  {reviewSummaryData?.generatedAt && (
                    <>&nbsp;|&nbsp;{new Date(reviewSummaryData.generatedAt).toLocaleString()}</>
                  )}
                </div>
              </div>
              <div className="rsum-header-actions">
                {!reviewSummaryLoading && reviewSummaryData && (
                  <button className="rsum-export-btn" onClick={exportReviewSummaryHtml}>
                    ⬇ Export HTML
                  </button>
                )}
                <button className="rsum-close-btn" onClick={() => setReviewSummaryOpen(false)}>Close ✕</button>
              </div>
            </div>
            <div className="rsum-body">
              {reviewSummaryLoading && (
                <div className="rsum-progress">
                  <div className="rsum-spinner" />
                  {reviewSummaryProgress.total > 0
                    ? `Processing ${reviewSummaryProgress.done} / ${reviewSummaryProgress.total} questions with AI…`
                    : "Loading saved summaries…"}
                </div>
              )}
              {!reviewSummaryLoading && reviewSummaryData && (() => {
                const rows = Object.values(reviewSummaryData.items);
                if (!rows.length) return <div style={{ color: "#64748B", padding: "32px 0", textAlign: "center" }}>No completed questions found.</div>;
                return (
                  <table className="rsum-table">
                    <thead>
                      <tr>
                        <th style={{ width: 36 }}>#</th>
                        <th style={{ width: "30%" }}>Question</th>
                        <th style={{ width: "20%" }}>Final Answer</th>
                        <th>LLM Comparison Summary</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((it, idx) => {
                        const s = it.llmSummary;
                        const addressed = s && Array.isArray(s.addressed) ? s.addressed : [];
                        const notAddressed = s && Array.isArray(s.not_addressed) ? s.not_addressed : [];
                        const newSug = s && Array.isArray(s.new_suggestions) ? s.new_suggestions : [];
                        const addrPct = s && typeof s.addressed_pct === "number" ? s.addressed_pct : null;
                        const notPct = s && typeof s.not_addressed_pct === "number" ? s.not_addressed_pct : null;
                        return (
                          <tr key={it.questionNumber ?? idx}>
                            <td style={{ textAlign: "center", fontWeight: 700, color: "#7C3AED", fontSize: 11 }}>
                              {it.questionNumber ?? idx + 1}
                            </td>
                            <td>
                              <div className="rsum-q-num">Q{it.questionNumber ?? idx + 1}</div>
                              <div className="rsum-q-text">{it.question}</div>
                            </td>
                            <td className="rsum-answer">{it.finalAnswer || <em style={{ color: "#94A3B8" }}>—</em>}</td>
                            <td>
                              {!s && <em style={{ color: "#94A3B8", fontSize: 11 }}>Not available</em>}
                              {s?.error && <span style={{ color: "#DC2626", fontSize: 11 }}>{s.error}</span>}
                              {s && !s.error && (
                                <>
                                  <div className="rsum-pct-row">
                                    {addrPct !== null && <span className="rsum-pct-chip green">Addressed {addrPct}%</span>}
                                    {notPct !== null && <span className="rsum-pct-chip red">Gaps {notPct}%</span>}
                                  </div>
                                  {addressed.length > 0 && (
                                    <>
                                      <div style={{ fontSize: 10, fontWeight: 700, color: "#15803D", marginBottom: 2 }}>✔ Addressed</div>
                                      <ul className="rsum-points">
                                        {addressed.map((t, i) => <li key={i}><span className="rsum-dot" style={{ background: "#16A34A" }} />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {notAddressed.length > 0 && (
                                    <>
                                      <div style={{ fontSize: 10, fontWeight: 700, color: "#DC2626", marginTop: 6, marginBottom: 2 }}>✘ Gaps</div>
                                      <ul className="rsum-points">
                                        {notAddressed.map((t, i) => <li key={i}><span className="rsum-dot" style={{ background: "#DC2626" }} />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {newSug.length > 0 && (
                                    <>
                                      <div style={{ fontSize: 10, fontWeight: 700, color: "#1D4ED8", marginTop: 6, marginBottom: 2 }}>💡 New Suggestions</div>
                                      <ul className="rsum-points">
                                        {newSug.map((t, i) => <li key={i}><span className="rsum-dot" style={{ background: "#1D4ED8" }} />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {s.parse_error && (
                                    <pre style={{ fontSize: 10, color: "#94A3B8", whiteSpace: "pre-wrap", marginTop: 4 }}>{s.raw}</pre>
                                  )}
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </div>
        </div>
      )}
      {/* Pre-QA history popup */}
      {preQaPopupId && (
        <div className="preqa-overlay" onClick={() => setPreQaPopupId(null)}>
          <div className="preqa-modal" onClick={e => e.stopPropagation()}>
            <div className="preqa-modal-header">
              <div>
                <div className="preqa-modal-title">
                  Pre-QA History · Q{preQaPopupData?.questionNumber ?? preQaPopupId}
                </div>
                <div className="preqa-modal-meta">{currentFilename}</div>
              </div>
              <button className="preqa-close-btn" onClick={() => setPreQaPopupId(null)}>Close ✕</button>
            </div>
            <div className="preqa-body">
              {!preQaPopupData ? (
                <div className="preqa-no-data">No previous session data found for this question.</div>
              ) : (
                <>
                  <div className="preqa-section">
                    <div className="preqa-section-label">Question</div>
                    {preQaPopupData.question
                      ? <div className="preqa-section-value">{preQaPopupData.question}</div>
                      : <div className="preqa-section-empty">Not recorded</div>}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">Previous Response</div>
                    {(preQaPopupData.responses || []).length > 0
                      ? preQaPopupData.responses.map((r, i) => (
                        <div key={i} className="preqa-section-value" style={{ borderTop: i > 0 ? "1px solid #E2E8F0" : "none" }}>
                          {r.label && <strong style={{ fontSize: 11, color: "#64748B" }}>{r.label}: </strong>}
                          {r.value || <em style={{ color: "#94A3B8" }}>No response</em>}
                        </div>
                      ))
                      : <div className="preqa-section-empty">No response recorded</div>}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Recommendation — Original</div>
                    {preQaPopupData.aiRecommendationOriginal
                      ? <div className="preqa-section-value">{preQaPopupData.aiRecommendationOriginal}</div>
                      : <div className="preqa-section-empty">Not generated</div>}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Recommendation — Suggested</div>
                    {preQaPopupData.aiRecommendationSuggested
                      ? <div className="preqa-section-value">{preQaPopupData.aiRecommendationSuggested}</div>
                      : <div className="preqa-section-empty">Not generated</div>}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">User Comment</div>
                    {preQaPopupData.userComment
                      ? <div className="preqa-section-value">{preQaPopupData.userComment}</div>
                      : <div className="preqa-section-empty">No comment added</div>}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Review (full)</div>
                    {preQaPopupData.aiReviewRawText
                      ? <div className="preqa-section-value">{preQaPopupData.aiReviewRawText}</div>
                      : <div className="preqa-section-empty">No AI review generated</div>}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────
// LOGO — Kaiser Permanente three-figures-on-sunrise mark
// Stylized recreation for prototype use only; replace with
// official KP brand asset before any client-facing presentation.
// ─────────────────────────────────────────────
function KaiserLogo() {
  return (
    <svg
      width="52"
      height="48"
      viewBox="0 0 220 200"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Kaiser Permanente logo"
    >
      {/* Sunrise rays — radiating from bottom-center, behind the figures */}
      <g fill="#FFFFFF">
        {/* Left rays */}
        <polygon points="110,170 8,128 8,144" />
        <polygon points="110,170 16,158 22,170" />
        <polygon points="110,170 42,182 52,188" />
        {/* Right rays */}
        <polygon points="110,170 212,128 212,144" />
        <polygon points="110,170 204,158 198,170" />
        <polygon points="110,170 178,182 168,188" />
      </g>

      {/* Three human figures forming an arch — left, right, then center (tallest) on top */}
      <g fill="#FFFFFF">
        {/* Left figure */}
        <circle cx="52" cy="58" r="17" />
        <path d="M 18 170 Q 18 90 52 80 Q 86 90 86 170 Z" />
        {/* Right figure */}
        <circle cx="168" cy="58" r="17" />
        <path d="M 134 170 Q 134 90 168 80 Q 202 90 202 170 Z" />
        {/* Center (tallest) figure */}
        <circle cx="110" cy="38" r="19" />
        <path d="M 72 170 Q 72 68 110 58 Q 148 68 148 170 Z" />
      </g>

      {/* Inner sun glow — suggests sun emerging at the base of the central figure */}
      <path d="M 78 170 Q 110 144 142 170 Z" fill="#003B71" />
    </svg>
  );
}

// ─────────────────────────────────────────────
// COMPONENTS
// ─────────────────────────────────────────────
function Topbar({ onAvatarClick }) {
  return (
    <header className="kp-topbar">
      <div className="kp-brand">
        <div className="kp-logo-wrap">
          <KaiserLogo />
        </div>
        <div className="kp-brand-text">
          <span className="kp-brand-eyebrow">Kaiser Permanente</span>
          <span className="kp-brand-wordmark">
            CMAT AI Assistant
            <span className="kp-brand-wordmark-sub"> for RFP Processing</span>
          </span>
        </div>
      </div>

      <div className="kp-topbar-right">
        <div className="kp-status-pill">
          <span className="kp-status-dot" />
          All agents online
        </div>
        <div className="kp-avatar" onClick={onAvatarClick} title="User profile">U</div>
      </div>
    </header>
  );
}

function AgentCard({ agentKey, isActive, onClick }) {
  const cfg = AGENT_CONFIG[agentKey];
  return (
    <div className={`kp-agent-card${isActive ? " active" : ""}`} onClick={onClick}>
      <div className="kp-agent-icon-bubble" style={{ background: cfg.gradient }}>
        {cfg.icon}
      </div>
      <div className="kp-agent-info">
        <div className="kp-agent-name">{cfg.shortName}</div>
        <div className="kp-agent-desc">{cfg.desc}</div>
      </div>
      {isActive && <div className="kp-agent-active-dot" />}
    </div>
  );
}

function SessionItem({
  session,
  agentKey,
  isActive,
  onSelect,
  onDelete,
  onRename,
  onTogglePin,
  onMove,
  canMoveUp,
  canMoveDown,
  scopeIds,
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const cfg = AGENT_CONFIG[agentKey];
  const title = session.title || "New conversation";

  const beginEdit = (event) => {
    event.stopPropagation();
    setDraftTitle(title);
    setIsEditing(true);
  };

  const commitEdit = (event) => {
    event?.stopPropagation?.();
    const nextTitle = String(draftTitle || "").trim();
    onRename?.(session.id, nextTitle || "New conversation");
    setIsEditing(false);
  };

  const cancelEdit = (event) => {
    event?.stopPropagation?.();
    setIsEditing(false);
    setDraftTitle("");
  };

  return (
    <div
      className={`kp-session-item${isActive ? " active" : ""}`}
      onClick={() => onSelect(session.id)}
    >
      <div className="kp-session-dot" style={{ background: cfg.color }} />
      <div className="kp-session-text">
        {isEditing ? (
          <input
            className="kp-session-inline-edit"
            value={draftTitle}
            autoFocus
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setDraftTitle(event.target.value)}
            onBlur={commitEdit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitEdit(event);
              if (event.key === "Escape") cancelEdit(event);
            }}
          />
        ) : (
          <div className="kp-session-title">{title}</div>
        )}
        <div className="kp-session-agent-label">{cfg.shortName}</div>
      </div>
      <div className="kp-session-actions">
        <button
          className={`kp-session-action-btn${session.pinned ? " pin-active" : ""}`}
          onClick={(event) => { event.stopPropagation(); onTogglePin?.(session.id); }}
          title={session.pinned ? "Unpin" : "Pin"}
        >
          {session.pinned ? "📌" : "📍"}
        </button>
        <button
          className="kp-session-action-btn"
          onClick={(event) => { event.stopPropagation(); onMove?.(session.id, "up", scopeIds || []); }}
          title="Move up"
          disabled={!canMoveUp}
        >
          ↑
        </button>
        <button
          className="kp-session-action-btn"
          onClick={(event) => { event.stopPropagation(); onMove?.(session.id, "down", scopeIds || []); }}
          title="Move down"
          disabled={!canMoveDown}
        >
          ↓
        </button>
        <button
          className="kp-session-action-btn"
          onClick={beginEdit}
          title="Rename"
        >
          ✎
        </button>
      </div>
      <button
        className="kp-session-del"
        onClick={(e) => { e.stopPropagation(); onDelete(session.id); }}
        title="Delete"
      >
        ×
      </button>
    </div>
  );
}

function FileUploadZone({ agentKey, onFiles }) {
  const inputRef = useRef(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const cfg = AGENT_CONFIG[agentKey];

  const handleDragOver = (e) => { e.preventDefault(); setIsDragOver(true); };
  const handleDragLeave = () => setIsDragOver(false);
  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragOver(false);
    onFiles(e.dataTransfer.files);
  };

  return (
    <div
      className={`kp-upload-zone${isDragOver ? " dragover" : ""}`}
      onClick={() => inputRef.current?.click()}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={inputRef}
        type="file"
        className="kp-upload-input"
        multiple
        accept=".pdf,.doc,.docx,.pptx,.xls,.xlsx,.xlsm,.csv,.txt,.md,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.gif"
        onChange={(e) => {
          onFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <div className="kp-upload-icon">☁️</div>
      <div className="kp-upload-title">{cfg.uploadTitle}</div>
      <div className="kp-upload-hint">{cfg.uploadHint}</div>
    </div>
  );
}

function FileList({ files, onRemove }) {
  if (files.length === 0) return <div className="kp-no-files">No files uploaded yet</div>;
  return (
    <>
      {files.map((f, i) => (
        <div key={f.name + i} className="kp-file-item">
          <div className="kp-file-icon">{fileExtIcon(f.name)}</div>
          <div className="kp-file-info">
            <div className="kp-file-name">{f.name}</div>
            <div className="kp-file-size">{fmtSize(f.size)}</div>
          </div>
          <button className="kp-file-remove" onClick={() => onRemove(i)} title="Remove">×</button>
        </div>
      ))}
    </>
  );
}

function Sidebar({
  currentAgent,
  onSelectAgent,
  onNewSession,
  sessions,
  currentSessionId,
  onSelectSession,
  onDeleteSession,
  onRenameSession,
  onTogglePinSession,
  onMoveSession,
  uploadedFiles,
  onFiles,
  onRemoveFile,
}) {
  const [sessionSearch, setSessionSearch] = useState("");
  const normalizedQuery = String(sessionSearch || "").trim().toLowerCase();
  const filteredSessions = sessions.filter((session) => {
    if (!normalizedQuery) return true;
    const title = String(session.title || "New conversation").toLowerCase();
    return title.includes(normalizedQuery);
  });
  const pinnedSessions = filteredSessions.filter((session) => Boolean(session.pinned));
  const regularSessions = filteredSessions.filter((session) => !session.pinned);

  const renderSessionList = (items) => {
    const ids = items.map((session) => session.id);
    return items.map((session, index) => (
      <SessionItem
        key={session.id}
        session={session}
        agentKey={currentAgent}
        isActive={session.id === currentSessionId}
        onSelect={onSelectSession}
        onDelete={onDeleteSession}
        onRename={onRenameSession}
        onTogglePin={onTogglePinSession}
        onMove={onMoveSession}
        canMoveUp={index > 0}
        canMoveDown={index < items.length - 1}
        scopeIds={ids}
      />
    ));
  };

  return (
    <aside className="kp-sidebar">
      <div className="kp-sidebar-header">
        <div className="kp-sidebar-label">AI Agents</div>
      </div>
      <div className="kp-sidebar-scroll">
        <div className="kp-sidebar-top">
          {AGENT_KEYS.map((key) => (
            <AgentCard
              key={key}
              agentKey={key}
              isActive={currentAgent === key}
              onClick={() => onSelectAgent(key)}
            />
          ))}

          <button className="kp-new-chat-btn" onClick={onNewSession}>
            ＋ New chat
          </button>
        </div>

        <div className="kp-sidebar-files">
          <div className="kp-sidebar-divider" />
          <div className="kp-sidebar-label" style={{ padding: "0 4px", marginBottom: 8 }}>
            Files
          </div>
          <FileUploadZone agentKey={currentAgent} onFiles={onFiles} />
          <FileList files={uploadedFiles} onRemove={onRemoveFile} />
        </div>

        <div className="kp-sessions-panel">
          <div className="kp-sidebar-divider" />
          <div className="kp-sidebar-label" style={{ padding: "0 4px", marginBottom: 8 }}>
            Recent Conversations
          </div>
          <div className="kp-sessions-section">
            <input
              className="kp-session-search"
              value={sessionSearch}
              onChange={(event) => setSessionSearch(event.target.value)}
              placeholder="Search chat titles..."
            />
            {filteredSessions.length > 0 ? (
              <>
                {pinnedSessions.length > 0 && (
                  <>
                    <div className="kp-session-section-title">Pinned</div>
                    {renderSessionList(pinnedSessions)}
                  </>
                )}
                {regularSessions.length > 0 && (
                  <>
                    <div className="kp-session-section-title">Recent</div>
                    {renderSessionList(regularSessions)}
                  </>
                )}
              </>
            ) : (
              <div className="kp-empty-sessions">
                {sessions.length > 0 ? "No conversations match that search." : "No conversations yet"}
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

function ChatHeader({
  agentKey,
  hasFile,
  readerOpen,
  onToggleReader,
  scoreModelProvider,
  onScoreModelChange,
  intakeRuleConfig,
  onOpenIntakeRules,
}) {
  const cfg = AGENT_CONFIG[agentKey];
  const showReaderToggle = agentKey === "qa" && hasFile;
  const showScoringModelSwitch = agentKey === "score";
  const showIntakeRulesButton = agentKey === "intake";
  const hasRuleEdits = JSON.stringify(normalizeIntakeRuleConfig(intakeRuleConfig || {})) !== JSON.stringify(DEFAULT_INTAKE_RULE_CONFIG);
  return (
    <div className="kp-chat-header">
      <div className="kp-chat-agent">
        <div className="kp-chat-agent-icon" style={{ background: cfg.gradient }}>
          {cfg.icon}
        </div>
        <div>
          <div className="kp-chat-agent-name">{cfg.name}</div>
          <div className="kp-chat-agent-sub">{cfg.subtitle}</div>
        </div>
      </div>
      <div className="kp-chat-header-actions">
        {showIntakeRulesButton && (
          <button className="kp-rules-btn" onClick={() => onOpenIntakeRules?.()}>
            Manage rules
            {hasRuleEdits ? <span className="kp-rules-btn-badge">Edited</span> : null}
          </button>
        )}
        {showScoringModelSwitch && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, color: "#64748b", fontWeight: 600 }}>Model</span>
              <select
                value={scoreModelProvider || "gpt"}
                onChange={(e) => onScoreModelChange?.(e.target.value)}
                style={{
                  border: "1px solid rgba(15, 30, 55, 0.16)",
                  borderRadius: 8,
                  background: "#fff",
                  color: "#0f1e37",
                  fontSize: 12,
                  fontWeight: 600,
                  padding: "6px 10px",
                  outline: "none",
                }}
                title="Scoring model provider"
              >
                <option value="gpt">GPT (Azure OpenAI)</option>
                <option value="anthropic">Sonnet (Azure Anthropic)</option>
              </select>
            </div>
          </div>
        )}
        {showReaderToggle && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <div className="qa-reader-tab-btns">
              <button
                className={`qa-reader-tab${!readerOpen ? " active" : ""}`}
                onClick={() => readerOpen && onToggleReader()}
              >
                Chat
              </button>
              <button
                className={`qa-reader-tab${readerOpen ? " active" : ""}`}
                onClick={() => !readerOpen && onToggleReader()}
              >
                Document Reader
              </button>
            </div>
            <div className="qa-reader-tab-hint">Tap to switch modes</div>
          </div>
        )}
        <div className="kp-status-pill">
          <span className="kp-status-dot" />
          Online
        </div>
      </div>
    </div>
  );
}

function IntakeRuleManagerModal({
  open,
  draftConfig,
  onChange,
  onReset,
  onCancel,
  onSave,
}) {
  if (!open) return null;

  const update = (path, value) => {
    const next = JSON.parse(JSON.stringify(draftConfig || DEFAULT_INTAKE_RULE_CONFIG));
    let cursor = next;
    for (let i = 0; i < path.length - 1; i += 1) cursor = cursor[path[i]];
    cursor[path[path.length - 1]] = value;
    onChange?.(normalizeIntakeRuleConfig(next));
  };

  const cfg = normalizeIntakeRuleConfig(draftConfig || DEFAULT_INTAKE_RULE_CONFIG);
  const weights = cfg.complexity.weights;
  const thresholds = cfg.complexity.volumeThresholds;

  return (
    <div className="kp-rules-overlay" role="dialog" aria-modal="true" onClick={onCancel}>
      <div className="kp-rules-modal" onClick={(event) => event.stopPropagation()}>
        <div className="kp-rules-header">
          <div>
            <div className="kp-rules-title">Intake and Assignment Rule Manager</div>
            <div className="kp-rules-sub">Update deterministic rule settings and reassess directly in chat.</div>
          </div>
          <button className="kp-rules-close" onClick={onCancel}>Close</button>
        </div>

        <div className="kp-rules-body">
          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Complexity Weights</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Content weight</label><input type="number" step="0.01" min="0" max="1" value={weights.content} onChange={(e) => update(["complexity", "weights", "content"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Volume weight</label><input type="number" step="0.01" min="0" max="1" value={weights.volume} onChange={(e) => update(["complexity", "weights", "volume"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Opportunity weight</label><input type="number" step="0.01" min="0" max="1" value={weights.opportunity} onChange={(e) => update(["complexity", "weights", "opportunity"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Additional factors weight</label><input type="number" step="0.01" min="0" max="1" value={weights.additional} onChange={(e) => update(["complexity", "weights", "additional"], Number(e.target.value || 0))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Volume Thresholds (Response Items)</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Level 1 upper bound</label><input type="number" min="1" value={thresholds[0]} onChange={(e) => update(["complexity", "volumeThresholds", 0], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 2 upper bound</label><input type="number" min="1" value={thresholds[1]} onChange={(e) => update(["complexity", "volumeThresholds", 1], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 3 upper bound</label><input type="number" min="1" value={thresholds[2]} onChange={(e) => update(["complexity", "volumeThresholds", 2], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 4 upper bound</label><input type="number" min="1" value={thresholds[3]} onChange={(e) => update(["complexity", "volumeThresholds", 3], Number(e.target.value || 1))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Risk Thresholds</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Compliance-heavy trigger hits</label><input type="number" min="1" value={cfg.risk.complianceHitsMedium} onChange={(e) => update(["risk", "complianceHitsMedium"], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Senior review min complexity</label><input type="number" min="1" max="5" value={cfg.risk.seniorReviewMinLevel} onChange={(e) => update(["risk", "seniorReviewMinLevel"], Number(e.target.value || 1))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Assignment Rules</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Support min complexity</label><input type="number" min="1" max="5" value={cfg.assignment.supportMinComplexityLevel} onChange={(e) => update(["assignment", "supportMinComplexityLevel"], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Support min response items</label><input type="number" min="1" value={cfg.assignment.supportMinQuestionVolume} onChange={(e) => update(["assignment", "supportMinQuestionVolume"], Number(e.target.value || 1))} /></div>
            </div>
            <label className="kp-rules-checkbox">
              <input
                type="checkbox"
                checked={cfg.assignment.supportOnMultiMarket}
                onChange={(e) => update(["assignment", "supportOnMultiMarket"], Boolean(e.target.checked))}
              />
              Require support automatically for multi-market requests
            </label>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Market Capsule Overrides</div>
            <div className="kp-rules-grid">
              {INTAKE_RULE_MARKETS.map((market) => (
                <div className="kp-rules-field" key={market}>
                  <label>{market}</label>
                  <select
                    value={cfg.assignment.marketCapsuleOverrides?.[market] || "auto"}
                    onChange={(e) => update(["assignment", "marketCapsuleOverrides", market], e.target.value)}
                  >
                    <option value="auto">Auto (default logic)</option>
                    <option value="Capsule I">Capsule I</option>
                    <option value="Capsule II">Capsule II</option>
                  </select>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="kp-rules-footer">
          <div className="kp-rules-help">Changes apply to future intake reassessments in this browser after you save.</div>
          <div className="kp-rules-actions">
            <button className="kp-rules-btn-danger" onClick={onReset}>Reset to defaults</button>
            <button className="kp-rules-btn-secondary" onClick={onCancel}>Cancel</button>
            <button className="kp-rules-btn-primary" onClick={onSave}>Save rules</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function GreetingMessage({ agentKey, onPromptClick, uploadedFile, onAttach, onRemoveFile }) {
  const cfg = AGENT_CONFIG[agentKey];
  const g = cfg.greeting;
  const hasFile = !!uploadedFile;
  const [isCoachmarkExpanded, setIsCoachmarkExpanded] = useState(true);

  // Auto-collapse the coachmark after 5 seconds when file is first uploaded
  useEffect(() => {
    if (!hasFile || !isCoachmarkExpanded) return;
    const timer = setTimeout(() => setIsCoachmarkExpanded(false), 5000);
    return () => clearTimeout(timer);
  }, [hasFile, isCoachmarkExpanded]);

  // Reset expansion state when file changes
  useEffect(() => {
    if (hasFile) {
      setIsCoachmarkExpanded(true);
    }
  }, [uploadedFile?.name]);

  // Highlight key call-to-action phrase in the no-file body
  const renderBody = () => {
    if (!hasFile) {
      // Bold the phrase that tells the user to upload
      const body = g.body;
      const parts = body.split(/(Upload (?:an RFP|a draft|a final draft) to get started)/);
      return (
        <>
          {parts.map((p, i) =>
            /Upload .* to get started/.test(p) ? <strong key={i}>{p}</strong> : <span key={i}>{p}</span>
          )}
        </>
      );
    }
    return (
      <>
        <strong>{uploadedFile.name}</strong> {g.bodyWithFile}
      </>
    );
  };

  return (
    <div className="kp-greeting">
      {/* Expanded centered coachmark overlay — shown for 5 seconds after file upload */}
      {agentKey === 'qa' && hasFile && isCoachmarkExpanded && (
        <div className="kp-mode-coachmark-overlay" onClick={() => setIsCoachmarkExpanded(false)}>
          <div className="kp-mode-coachmark-expanded">
            <div className="kp-mode-coachmark-title">Switch to document reader for QA review</div>
            <div className="kp-mode-coachmark-text" style={{ marginTop: '12px' }}>
              Use <strong>Document Reader</strong> for question-by-question style checks.
            </div>
            <div className="kp-mode-coachmark-chip" style={{ marginTop: '16px' }}>
              <span className="kp-mode-coachmark-dot" />
              Use the tab at the top-right
            </div>
            <div style={{ fontSize: '11px', marginTop: '12px', color: 'var(--text-secondary)', textAlign: 'center' }}>
              Click to dismiss
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="kp-greeting-card" style={{ flex: 1, minWidth: '300px' }}>
          <div className="kp-greeting-headline">
            {hasFile ? g.headlineWithFile : g.headline}
          </div>
          <div className="kp-greeting-body">{renderBody()}</div>

          {/* File pill — only shown when a file is uploaded */}
          {hasFile && (
            <div className="kp-file-pill">
              <div className="kp-file-pill-icon">{fileExtIcon(uploadedFile.name)}</div>
              <div className="kp-file-pill-info">
                <div className="kp-file-pill-name">{uploadedFile.name}</div>
                <div className="kp-file-pill-meta">{fmtSize(uploadedFile.size)} · Loaded</div>
              </div>
              <button
                className="kp-file-pill-remove"
                onClick={onRemoveFile}
                title="Remove file"
                aria-label="Remove file"
              >
                ×
              </button>
            </div>
          )}

          {/* Capabilities — shown only when no file is uploaded (educational) */}
          {!hasFile && (
            <div className="kp-quick-prompts-section">
              <div className="kp-quick-prompts-label">{g.capabilitiesLabel || "Capabilities"}</div>
              <div className="kp-capability-grid">
                {g.capabilities.map((c) => (
                  <div key={c.label} className="kp-capability">
                    <div className="kp-capability-icon">{c.icon}</div>
                    <div className="kp-capability-label">{c.label}</div>
                    <div className="kp-capability-desc">{c.desc}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

        </div>

        {/* QA Document Reader mode switch — shown only for QA agent with file and when coachmark is collapsed */}
        {agentKey === 'qa' && hasFile && !isCoachmarkExpanded && (
          <div className="kp-mode-coachmark" style={{ flex: '0 0 auto', width: '260px', margin: 0 }}>
            <div className="kp-mode-coachmark-title">Switch to document reader for QA review</div>
            <div className="kp-mode-coachmark-chip" style={{ marginTop: '14px' }}>
              <span className="kp-mode-coachmark-dot" />
              Use the tab at the top-right
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function StickyQuickActions({ agentKey, hasFile, hasValidatedState, onPromptClick }) {
  const cfg = AGENT_CONFIG[agentKey];
  const isEnabled = hasFile && hasValidatedState;
  const disabledTitle = !hasFile
    ? "Upload a file to enable this action"
    : "Provide the missing classification details first";
  return (
    <div className="kp-sticky-quick-actions">
      <div className="kp-quick-prompts-label">
        Quick actions
        {!hasFile && <span className="kp-gating-badge">File needed</span>}
        {hasFile && !hasValidatedState && <span className="kp-gating-badge">Details needed</span>}
      </div>
      <div className="kp-quick-prompts">
        {cfg.suggestions.map((s) => (
          <button
            key={s.text}
            className={`kp-quick-prompt${!isEnabled ? " disabled" : ""}`}
            onClick={() => isEnabled && onPromptClick(s.text)}
            disabled={!isEnabled}
            title={!isEnabled ? disabledTitle : ""}
          >
            <span className="kp-quick-prompt-icon">{s.icon}</span>
            {s.text}
          </button>
        ))}
      </div>
    </div>
  );
}

function FormattedLine({ text }) {
  const parts = text.split(/(\*\*.*?\*\*)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") && p.endsWith("**") ? (
          <strong key={i}>{p.slice(2, -2)}</strong>
        ) : (
          <span key={i}>{p}</span>
        )
      )}
    </>
  );
}

const isTableSeparator = (line = "") => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
const isTableRow = (line = "") => /^\s*\|.*\|\s*$/.test(line);
const parseTableRow = (line = "") => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());

function CoverageBarCell({ text }) {
  const match = String(text || "").match(/(\d+(?:\.\d+)?)\s*%/);
  if (!match) return <FormattedLine text={text || ""} />;
  const pct = Math.max(0, Math.min(100, Number(match[1])));
  const tone = pct >= 85 ? "strong" : pct >= 80 ? "mostly" : pct >= 65 ? "partial" : pct >= 50 ? "risk" : "weak";
  return (
    <div className={`kp-coverage-cell ${tone}`} aria-label={`Coverage ${pct}%`} title={`Coverage ${pct}%`}>
      <div className="kp-coverage-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}>
        <span className="kp-coverage-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function MarkdownTable({ lines }) {
  const headers = parseTableRow(lines[0] || "");
  const rows = lines.slice(2).map(parseTableRow).filter((row) => row.some(Boolean));
  return (
    <div className="kp-table-wrap">
      <table className="kp-md-table">
        <thead>
          <tr>
            {headers.map((header, index) => <th key={index}><FormattedLine text={header} /></th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {headers.map((header, cellIndex) => (
                <td key={cellIndex}>
                  {/coverage/i.test(header)
                    ? <CoverageBarCell text={row[cellIndex] || ""} />
                    : <FormattedLine text={row[cellIndex] || ""} />}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function extractSuggestedPrompts(text = "") {
  const marker = "**Suggested next prompts**";
  const idx = text.indexOf(marker);
  if (idx < 0) return { body: text, prompts: [] };
  const body = text.slice(0, idx).trimEnd();
  const promptText = text.slice(idx + marker.length);
  const prompts = promptText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
  return { body, prompts };
}

function parseClassificationBody(body = "") {
  const missingMatch = body.match(/Missing or weak fields:\n([\s\S]*?)\n\n\*\*Detected so far\*\*/);
  const detectedMatch = body.match(/\*\*Detected so far\*\*\n([\s\S]*?)(?:\n\nPlease provide|$)/);
  const missingFields = (missingMatch?.[1] || "")
    .split("\n")
    .map((line) => line.replace(/^-\s+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean);
  const detectedFields = (detectedMatch?.[1] || "")
    .split("\n")
    .map((line) => line.replace(/^-\s+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean)
    .map((line) => {
      const [label, ...value] = line.split(":");
      return { label: label?.trim(), value: value.join(":").trim() || "Not detected" };
    })
    .filter((field) => field.label);
  return { missingFields, detectedFields };
}

function ClassificationPromptCard({ body, prompts, hasFile, onPromptClick }) {
  const { missingFields, detectedFields } = parseClassificationBody(body);
  const sortedPrompts = [...prompts].sort((a, b) => {
    const aProceed = /proceed with available information/i.test(a);
    const bProceed = /proceed with available information/i.test(b);
    return Number(aProceed) - Number(bProceed);
  });
  return (
    <div className="kp-classification-card">
      <div className="kp-classification-header">
        <div className="kp-classification-icon">!</div>
        <div>
          <div className="kp-classification-title">More classification detail will improve this assignment.</div>
          <div className="kp-classification-note">
            I found enough to continue, but these fields are missing or weak. Update them for a stronger recommendation, or proceed with the available information.
          </div>
        </div>
      </div>
      <div className="kp-classification-columns">
        <div className="kp-classification-section missing">
          <div className="kp-classification-section-title">Missing / weak</div>
          {missingFields.map((field) => (
            <div key={field} className="kp-classification-field">
              <span>⚠️</span>
              <span className="kp-classification-field-label">{field}</span>
            </div>
          ))}
        </div>
        <div className="kp-classification-section">
          <div className="kp-classification-section-title">Detected so far</div>
          {detectedFields.map((field) => (
            <div key={field.label} className="kp-classification-field">
              <span className="kp-classification-field-label">{field.label}:</span>
              <span className="kp-classification-field-value">{field.value}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="kp-quick-prompts-label" style={{ marginTop: 2, marginBottom: 8 }}>
        Suggested next prompts
        {!hasFile && <span className="kp-gating-badge">File needed</span>}
      </div>
      <div className="kp-suggested-prompts">
        {sortedPrompts.map((prompt) => {
          const isProceed = /proceed with available information/i.test(prompt);
          return (
            <button
              key={prompt}
              className={`kp-suggested-prompt-btn${isProceed ? " proceed" : ""}`}
              onClick={() => hasFile && onPromptClick?.(prompt)}
              disabled={!hasFile}
              title={!hasFile ? "Re-upload or select a session file first" : ""}
            >
              {isProceed ? "Continue carefully" : `✦ ${prompt}`}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MessageBubble({ message, onPromptClick, hasFile, onCriterionGapClick, onOpenWeakQuestionsModal }) {
  const isUser = message.role === "user";

  const renderContent = (text) => {
    // Check for embedded criterion gaps data (interactive rubric-centric view)
    const criterionGaps = extractCriterionGapsFromMarkdown(text);
    const scoringDeepDive = extractScoringDeepDiveFromMarkdown(text);
    const cleanText = stripScoringDeepDiveDataComment(stripCriterionGapsDataComment(text));

    const { body, prompts } = extractSuggestedPrompts(cleanText);
    if (isClassificationDetailPrompt(body)) {
      return <ClassificationPromptCard body={body} prompts={prompts} hasFile={hasFile} onPromptClick={onPromptClick} />;
    }

    const lines = body.split("\n");
    const rendered = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const dropdownStartPattern = /^\[\[dropdown:(.+)\]\]$/i;
      const dropdownEndPattern = /^\[\[\/dropdown\]\]$/i;
      const dropdownMatch = line.trim().match(dropdownStartPattern);
      if (dropdownMatch) {
        const title = dropdownMatch[1].trim();
        const dropdownLines = [];
        i += 1;
        while (i < lines.length && !dropdownEndPattern.test(lines[i].trim())) {
          dropdownLines.push(lines[i]);
          i += 1;
        }
        rendered.push(
          <details key={`dd-${i}-${title}`} className="kp-dropdown-block">
            <summary className="kp-dropdown-summary"><FormattedLine text={title} /></summary>
            <div className="kp-dropdown-content">
              {dropdownLines.map((entry, idx) => {
                if (entry.startsWith("• ") || entry.startsWith("- ")) {
                  return (
                    <div key={`dd-line-${idx}`} style={{ display: "flex", gap: 6, alignItems: "flex-start", margin: "2px 0" }}>
                      <span style={{ opacity: 0.5 }}>▸</span>
                      <span><FormattedLine text={entry.slice(2)} /></span>
                    </div>
                  );
                }
                return entry.trim() === ""
                  ? <div key={`dd-space-${idx}`} style={{ height: 6 }} />
                  : <div key={`dd-text-${idx}`}><FormattedLine text={entry} /></div>;
              })}
            </div>
          </details>
        );
        continue;
      }
      if (dropdownEndPattern.test(line.trim())) continue;
      if (isTableRow(line) && isTableSeparator(lines[i + 1])) {
        const tableLines = [line, lines[i + 1]];
        i += 2;
        while (i < lines.length && isTableRow(lines[i])) {
          tableLines.push(lines[i]);
          i += 1;
        }
        i -= 1;
        rendered.push(<MarkdownTable key={`table-${i}`} lines={tableLines} />);
        continue;
      }
      if (line.startsWith("> ")) {
        rendered.push(<div key={i} className="kp-rec-context"><FormattedLine text={line.slice(2)} /></div>);
        continue;
      }
      if (line.startsWith("• ") || line.startsWith("- ")) {
        rendered.push(
          <div key={i} style={{ display: "flex", gap: 6, alignItems: "flex-start", margin: "2px 0" }}>
            <span style={{ opacity: 0.5 }}>▸</span>
            <span><FormattedLine text={line.slice(2)} /></span>
          </div>
        );
        continue;
      }
      if (/Document-level issues/i.test(line)) {
        rendered.push(
          <div
            key={i}
            style={{
              margin: "18px 0 8px",
              padding: "12px 14px",
              border: "1px solid rgba(124, 58, 237, 0.18)",
              borderLeft: "4px solid #7C3AED",
              borderRadius: 12,
              background: "linear-gradient(135deg, rgba(124, 58, 237, 0.08), rgba(0, 107, 166, 0.04))",
              fontSize: 15,
              fontWeight: 800,
            }}
          >
            <FormattedLine text={line} />
          </div>
        );
        continue;
      }
      rendered.push(line.trim() === "" ? <div key={i} style={{ height: 6 }} /> : <div key={i}><FormattedLine text={line} /></div>);
    }

    // Render criterion gaps if available
    const gapsElement = criterionGaps && (
      <CriterionGapsRenderer
        gaps={criterionGaps}
        onQuestionClick={(gap, criterion) => {
          onCriterionGapClick?.(gap, criterion);
        }}
        onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
      />
    );

    return (
      <>
        {rendered}
        <ScoringDeepDivePanel data={scoringDeepDive} onQuestionClick={onCriterionGapClick} />
        {gapsElement}
        {prompts.length > 0 && (
          <div>
            <div className="kp-quick-prompts-label" style={{ marginTop: 14, marginBottom: 8 }}>
              Suggested next prompts
            </div>
            <div className="kp-suggested-prompts">
              {prompts.map((prompt) => (
                <button
                  key={prompt}
                  className="kp-suggested-prompt-btn"
                  onClick={() => hasFile && onPromptClick?.(prompt)}
                  disabled={!hasFile}
                  title={!hasFile ? "Re-upload or select a session file first" : ""}
                >
                  ✦ {prompt}
                </button>
              ))}
            </div>
          </div>
        )}
      </>
    );
  };

  return (
    <div className={`kp-msg ${isUser ? "user" : "assistant"}`}>
      {isUser && <div className="kp-msg-avatar user">U</div>}
      <div className="kp-msg-content">
        <div className="kp-bubble">
          {isUser ? <div style={{ whiteSpace: "pre-wrap" }}>{message.content}</div> : renderContent(message.content)}
        </div>
        <div className="kp-msg-time">{message.time}</div>
      </div>
    </div>
  );
}

function ThinkingStream({ agentKey = "score", compact = false, snippets = [] }) {
  const steps = THINKING_STEPS_BY_AGENT[agentKey] || THINKING_STEPS_BY_AGENT.score;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), 420);
    return () => clearInterval(timer);
  }, []);

  const spinner = ["|", "/", "-", "\\"][tick % 4];
  const visibleCount = Math.max(1, Math.min(steps.length, 1 + Math.floor(tick / 3)));
  const liveText = `${spinner} ${steps[Math.min(steps.length - 1, Math.floor(tick / 3))]}...`;
  const liveSnippets = (Array.isArray(snippets) ? snippets : []).slice(-3);

  return (
    <div className={`kp-thinking${compact ? " compact" : ""}`}>
      <div className="kp-thinking-live">{liveText}</div>
      <div className="kp-thinking-steps">
        {steps.slice(0, visibleCount).map((step, index) => (
          <div key={`${step}-${index}`} className="kp-thinking-step">
            <span className="kp-thinking-step-dot" />
            <span>{step}</span>
          </div>
        ))}
      </div>
      {liveSnippets.length > 0 && (
        <div className="kp-thinking-snippets">
          {liveSnippets.map((snippet, index) => (
            <div key={`${snippet}-${index}`} className="kp-thinking-snippet">
              <span className="kp-thinking-snippet-dot" />
              <span>{snippet}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TypingIndicator({ agentKey = "score", thinkingSnippets = [] }) {
  return (
    <div className="kp-msg assistant">
      <div className="kp-msg-content">
        <div className="kp-bubble">
          <ThinkingStream agentKey={agentKey} snippets={thinkingSnippets} />
        </div>
      </div>
    </div>
  );
}

function MessageList({
  agentKey,
  messages,
  isLoading,
  thinkingSnippets,
  onPromptClick,
  uploadedFile,
  onAttach,
  onRemoveFile,
  hasFile,
  onCriterionGapClick,
  onOpenWeakQuestionsModal,
}) {
  const bottomRef = useRef(null);
  const containerRef = useRef(null);

  // When agent changes, snap scroll to top so the greeting is visible
  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [agentKey]);

  // Scroll only when the answer starts generating. Do not jump after the answer is inserted,
  // so users can read from the beginning of long responses.
  useEffect(() => {
    if (isLoading) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [isLoading]);

  // Always show greeting at top — for both empty and active sessions
  return (
    <div className="kp-messages" ref={containerRef}>
      <GreetingMessage
        agentKey={agentKey}
        onPromptClick={onPromptClick}
        uploadedFile={uploadedFile}
        onAttach={onAttach}
        onRemoveFile={onRemoveFile}
      />
      {messages.filter((m) => !m.hidden).map((m) => (
        <MessageBubble
          key={m.id}
          message={m}
          onPromptClick={onPromptClick}
          hasFile={hasFile}
          onCriterionGapClick={onCriterionGapClick}
          onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
        />
      ))}
      {isLoading && <TypingIndicator agentKey={agentKey} thinkingSnippets={thinkingSnippets} />}
      <div ref={bottomRef} />
    </div>
  );
}

function InputBar({ agentKey, isLoading, onSend, onAttach, promptDraft, hidden }) {
  const cfg = AGENT_CONFIG[agentKey];
  const [text, setText] = useState("");
  const textareaRef = useRef(null);

  const autoResize = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  };

  useEffect(() => {
    if (!promptDraft?.id) return;
    setText(promptDraft.text);
    requestAnimationFrame(() => {
      autoResize();
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const pos = promptDraft.text.length;
      el.setSelectionRange(pos, pos);
    });
  }, [promptDraft]);

  const handleSend = () => {
    const val = text.trim();
    if (!val || isLoading) return;
    onSend(val);
    setText("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const handleKey = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className={`kp-input-area${hidden ? " hidden-for-reader" : ""}`}>
      <div className="kp-input-wrap">
        <textarea
          ref={textareaRef}
          className="kp-textarea"
          rows={1}
          placeholder={cfg.placeholder}
          value={text}
          onChange={(e) => { setText(e.target.value); autoResize(); }}
          onKeyDown={handleKey}
          tabIndex={hidden ? -1 : 0}
        />
        <div className="kp-input-actions">
          <button className="kp-attach-btn" onClick={onAttach} title="Attach file" tabIndex={hidden ? -1 : 0}>📎</button>
          <button
            className="kp-send-btn"
            onClick={handleSend}
            disabled={isLoading || !text.trim()}
            title="Send"
            tabIndex={hidden ? -1 : 0}
          >
            ➤
          </button>
        </div>
      </div>
      <div className="kp-input-hint">Enter to send · Shift+Enter for new line</div>
    </div>
  );
}

function ChatMain({
  agentKey,
  currentSession,
  isLoading,
  isStreaming,
  thinkingSnippets,
  onSendMessage,
  onAttach,
  onPromptClick,
  uploadedFile,
  uploadedFiles,
  onRemoveFile,
  promptDraft,
  qaReaderOpen,
  onToggleReader,
  scoreModelProvider,
  onScoreModelChange,
  intakeRuleConfig,
  onOpenIntakeRules,
  onCriterionGapClick,
  onOpenWeakQuestionsModal,
}) {
  const messages = currentSession?.messages ?? [];
  const hasFile = !!uploadedFile;
  const hasValidatedState = agentKey !== "intake" || !hasOpenClassificationPrompt(messages);

  return (
    <main className="kp-chat">
      <ChatHeader
        agentKey={agentKey}
        hasFile={hasFile}
        readerOpen={qaReaderOpen}
        onToggleReader={onToggleReader}
        scoreModelProvider={scoreModelProvider}
        onScoreModelChange={onScoreModelChange}
        intakeRuleConfig={intakeRuleConfig}
        onOpenIntakeRules={onOpenIntakeRules}
      />
      {!qaReaderOpen && (
        <StickyQuickActions
          agentKey={agentKey}
          hasFile={hasFile}
          hasValidatedState={hasValidatedState}
          onPromptClick={onPromptClick}
        />
      )}
      {qaReaderOpen ? (
        <QaReaderPane uploadedFiles={uploadedFiles} sessionKey={currentSession?.id} />
      ) : (
        <MessageList
          agentKey={agentKey}
          messages={messages}
          isLoading={isLoading && !isStreaming}
          thinkingSnippets={thinkingSnippets}
          onPromptClick={onPromptClick}
          uploadedFile={uploadedFile}
          onAttach={onAttach}
          onRemoveFile={onRemoveFile}
          hasFile={hasFile}
          onCriterionGapClick={onCriterionGapClick}
          onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
        />
      )}
      <InputBar
        agentKey={agentKey}
        isLoading={isLoading || isStreaming}
        onSend={onSendMessage}
        onAttach={onAttach}
        promptDraft={promptDraft}
        hidden={qaReaderOpen}
      />
    </main>
  );
}

// ─────────────────────────────────────────────
// RUBRIC PROMPT MODAL
// ─────────────────────────────────────────────
function RubricPromptModal({ open, onUpload, onUseDefault, onClose }) {
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="rubric-prompt-title"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#fff",
          borderRadius: 14,
          maxWidth: 520,
          width: "100%",
          padding: "28px 28px 24px",
          boxShadow: "0 20px 60px rgba(15, 23, 42, 0.25)",
          border: "1px solid rgba(15, 23, 42, 0.08)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
          <span style={{ fontSize: 22 }}>🎯</span>
          <h2 id="rubric-prompt-title" style={{ margin: 0, fontSize: 18, color: "#0f172a" }}>
            Do you have a scoring rubric?
          </h2>
        </div>
        <p style={{ margin: "8px 0 18px", color: "#475569", fontSize: 14, lineHeight: 1.5 }}>
          If the client provided their own scoring rubric (criteria + weights), upload it now and I'll score
          the response against <em>their</em> criteria. Otherwise I'll use the default QA job-aid metrics.
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button
            type="button"
            onClick={onUpload}
            style={{
              background: "#0f3a82",
              color: "#fff",
              border: "none",
              borderRadius: 8,
              padding: "10px 14px",
              fontSize: 14,
              fontWeight: 600,
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            📎 Upload rubric file&nbsp;&nbsp;<span style={{ opacity: 0.8, fontWeight: 400 }}>(recommended)</span>
          </button>
          <button
            type="button"
            onClick={onUseDefault}
            style={{
              background: "#f1f5f9",
              color: "#0f172a",
              border: "1px solid #cbd5e1",
              borderRadius: 8,
              padding: "10px 14px",
              fontSize: 14,
              fontWeight: 500,
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            📐 Use default metrics&nbsp;&nbsp;<span style={{ opacity: 0.7, fontWeight: 400 }}>(QA job aid)</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "transparent",
              color: "#64748b",
              border: "none",
              padding: "4px 6px",
              fontSize: 13,
              cursor: "pointer",
              alignSelf: "flex-end",
              marginTop: 4,
            }}
          >
            Decide later
          </button>
        </div>
      </div>
    </div>
  );
}

function FilePasswordPromptModal({ open, detail, password, onPasswordChange, onSubmit, onClose, isLoading, agentKey, thinkingSnippets = [] }) {
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="file-password-title"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(2, 6, 23, 0.55)",
        backdropFilter: "blur(2px)",
        display: "grid",
        placeItems: "center",
        zIndex: 1200,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(92vw, 520px)",
          background: "#fff",
          borderRadius: 16,
          border: "1px solid #e2e8f0",
          boxShadow: "0 20px 60px rgba(2, 6, 23, 0.25)",
          padding: 18,
          display: "grid",
          gap: 12,
        }}
      >
        <h2 id="file-password-title" style={{ margin: 0, fontSize: 18, color: "#0f172a" }}>
          This file is password protected
        </h2>
        <p style={{ margin: 0, color: "#334155", fontSize: 14 }}>
          Enter the file password to continue parsing this upload.
        </p>
        {detail ? (
          <div style={{ fontSize: 12, color: "#64748b", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 10, padding: "8px 10px" }}>
            {detail}
          </div>
        ) : null}
        <input
          type="password"
          value={password}
          onChange={(e) => onPasswordChange(e.target.value)}
          placeholder="Enter file password"
          autoFocus
          style={{
            width: "100%",
            borderRadius: 10,
            border: "1px solid #cbd5e1",
            padding: "10px 12px",
            fontSize: 14,
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSubmit();
          }}
        />
        {isLoading ? <ThinkingStream agentKey={agentKey || "score"} compact snippets={thinkingSnippets} /> : null}
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button
            type="button"
            onClick={onClose}
            disabled={isLoading}
            style={{
              background: "#f1f5f9",
              color: "#334155",
              border: "1px solid #cbd5e1",
              borderRadius: 10,
              padding: "8px 12px",
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={isLoading || !password.trim()}
            style={{
              background: "linear-gradient(135deg, #0d4f8b 0%, #005f97 100%)",
              color: "#fff",
              border: "1px solid rgba(255,255,255,0.2)",
              borderRadius: 10,
              padding: "8px 12px",
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {isLoading ? "Processing password..." : "Continue"}
          </button>
        </div>
      </div>
    </div>
  );
}

function PreQaUploadModal({
  open,
  candidates = [],
  selectedRef,
  deletingRef = null,
  onSelectRef,
  onDeleteRef,
  onConfirmPreQa,
  onUseReference,
  onSkip,
  onClose,
}) {
  if (!open) return null;
  return (
    <div className="upqa-overlay" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="upqa-modal" onClick={(e) => e.stopPropagation()}>
        <div className="upqa-header">
          <div className="upqa-header-title">Document Upload - Pre-QA Check</div>
          <div className="upqa-header-file">Link this upload to a prior QA baseline or save it as the new pre-QA reference.</div>
        </div>
        <div className="upqa-body">
          <div className="upqa-question">Is this document a Pre-QA original draft that should be saved as a reference for future reviews?</div>
          <div className="upqa-btn-row">
            <button className="upqa-btn yes" onClick={onConfirmPreQa}>Yes - Save as Pre-QA</button>
            <button className="upqa-btn cancel" onClick={onSkip}>Skip</button>
          </div>

          {candidates.length > 0 && (
            <>
              <hr className="upqa-divider" />
              <div className="upqa-ref-label">Or use a previous Pre-QA file as reference:</div>
              <div className="upqa-file-list">
                {candidates.map(({ filename, score }) => (
                  <div key={filename} className={`upqa-file-option${selectedRef === filename ? " active" : ""}`} onClick={() => onSelectRef(filename)}>
                    <span className="upqa-file-icon">📄</span>
                    <div className="upqa-file-main">
                      <div className="upqa-file-name">{filename}</div>
                      <div className="upqa-file-match">{Math.round(score * 100)}% filename similarity</div>
                    </div>
                    {!!onDeleteRef && (
                      <button
                        className="upqa-file-delete"
                        type="button"
                        disabled={deletingRef === filename}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDeleteRef(filename);
                        }}
                      >
                        {deletingRef === filename ? "Deleting..." : "Delete"}
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <button className="upqa-select-btn" disabled={!selectedRef} onClick={onUseReference}>
                Use Selected File as Pre-QA Reference
              </button>
            </>
          )}

          {candidates.length === 0 && (
            <>
              <hr className="upqa-divider" />
              <div className="upqa-ref-label">No similar reference files were found.</div>
              <div className="upqa-no-refs">You can still save this upload as the new pre-QA baseline or continue without reference history.</div>
            </>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
            <button className="upqa-btn cancel" onClick={onClose}>Cancel</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────
// ROOT
// ─────────────────────────────────────────────
export default function AgentDesk() {
  const [sessions, setSessions] = useState({ intake: [], qa: [], score: [] });
  const [currentAgent, setCurrentAgent] = useState("intake");
  const [currentSessionId, setCurrentSessionId] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isStreamingReply, setIsStreamingReply] = useState(false);
  const [thinkingSnippets, setThinkingSnippets] = useState([]);
  const [promptDraft, setPromptDraft] = useState(null);
  const [qaReaderOpen, setQaReaderOpen] = useState(false);
  const [scoreModelProvider, setScoreModelProvider] = useState(() => readStoredScoreProvider());
  const [intakeRuleConfig, setIntakeRuleConfig] = useState(() => readStoredIntakeRuleConfig());
  const [intakeRuleDraft, setIntakeRuleDraft] = useState(() => readStoredIntakeRuleConfig());
  const [intakeRuleModalOpen, setIntakeRuleModalOpen] = useState(false);
  const [uploadPreQaDialog, setUploadPreQaDialog] = useState(null); // { files, allSessions, candidates }
  const [uploadPreQaSelectedRef, setUploadPreQaSelectedRef] = useState(null); // filename chosen as reference
  const [uploadPreQaDeletingRef, setUploadPreQaDeletingRef] = useState(null);
  const [rubricPrompt, setRubricPrompt] = useState({ open: false, sessionId: null });
  const [gapModalOpen, setGapModalOpen] = useState(false);
  const [selectedGap, setSelectedGap] = useState(null);
  const [selectedCriterion, setSelectedCriterion] = useState(null);
  const [weakQuestionsModalOpen, setWeakQuestionsModalOpen] = useState(false);
  const [selectedCriterionForQuestions, setSelectedCriterionForQuestions] = useState(null);
  const [selectedCriterionQuestions, setSelectedCriterionQuestions] = useState([]);
  const [filePasswordPrompt, setFilePasswordPrompt] = useState({ open: false, detail: "", agentKey: "score" });
  const [filePasswordDraft, setFilePasswordDraft] = useState("");
  const rubricSkippedSessions = useRef(new Set());
  const rubricUploadSessionRef = useRef(null);
  const passwordRetryRef = useRef(null);
  const passwordPromptBypassRef = useRef(new Set());
  const pendingIntakeRuleChangeRef = useRef(null);
  const fileInputRef = useRef(null);
  const rubricFileInputRef = useRef(null);
  const sessionsRef = useRef(sessions);
  const currentAgentRef = useRef(currentAgent);
  const currentSessionIdRef = useRef(currentSessionId);

  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  useEffect(() => { currentAgentRef.current = currentAgent; }, [currentAgent]);
  useEffect(() => { currentSessionIdRef.current = currentSessionId; }, [currentSessionId]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(SCORE_PROVIDER_STORAGE_KEY, normalizeScoreProvider(scoreModelProvider));
    } catch {
      // Ignore storage write issues.
    }
  }, [scoreModelProvider]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(INTAKE_RULE_CONFIG_STORAGE_KEY, serializeIntakeRuleConfig(intakeRuleConfig));
    } catch {
      // Ignore storage write issues.
    }
  }, [intakeRuleConfig]);

  const updateSessionsState = useCallback((updater) => {
    const next = typeof updater === "function" ? updater(sessionsRef.current) : updater;
    sessionsRef.current = next;
    setSessions(next);
    return next;
  }, []);

  const setActiveSessionId = useCallback((sessionId) => {
    currentSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);
  }, []);

  const addAssistantMessage = useCallback((agentKey, sessionId, initialContent = "") => {
    const msgId = `m_${Date.now()}_a_${Math.random().toString(36).slice(2, 8)}`;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) =>
        s.id === sessionId
          ? {
              ...s,
              messages: [
                ...s.messages,
                {
                  id: msgId,
                  role: "assistant",
                  content: String(initialContent || ""),
                  time: timeLabel(),
                },
              ],
            }
          : s
      ),
    }));
    return msgId;
  }, [updateSessionsState]);

  const setAssistantMessageContent = useCallback((agentKey, sessionId, messageId, content) => {
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        return {
          ...s,
          messages: s.messages.map((m) => (m.id === messageId ? { ...m, content: String(content || "") } : m)),
        };
      }),
    }));
  }, [updateSessionsState]);

  const removeMessageById = useCallback((agentKey, sessionId, messageId) => {
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        return { ...s, messages: s.messages.filter((m) => m.id !== messageId) };
      }),
    }));
  }, [updateSessionsState]);

  const appendAssistantReplyStreaming = useCallback(async ({ agentKey, sessionId, content }) => {
    const fullText = String(content || "");
    const msgId = addAssistantMessage(agentKey, sessionId, "");

    if (!fullText) return;

    let cursor = 0;
    const chunkSize = Math.max(8, Math.ceil(fullText.length / 90));

    await new Promise((resolve) => {
      const timer = setInterval(() => {
        cursor = Math.min(fullText.length, cursor + chunkSize);
        const partial = fullText.slice(0, cursor);
        setAssistantMessageContent(agentKey, sessionId, msgId, partial);
        if (cursor >= fullText.length) {
          clearInterval(timer);
          resolve();
        }
      }, 22);
    });
  }, [addAssistantMessage, setAssistantMessageContent]);

  const currentSession = currentSessionId
    ? sessions[currentAgent].find((s) => s.id === currentSessionId) ?? null
    : null;
  const uploadedFiles = currentSession?.files ?? [];

  useEffect(() => {
    if (currentAgent !== "score") return;
    const sessionProvider = normalizeScoreProvider(currentSession?.scoreModelProvider || scoreModelProvider);
    if (sessionProvider !== scoreModelProvider) setScoreModelProvider(sessionProvider);
  }, [currentAgent, currentSession?.id, currentSession?.scoreModelProvider, scoreModelProvider]);

  const handleToggleReader = useCallback(() => {
    setQaReaderOpen((prev) => !prev);
  }, []);

  /** Selecting an agent — automatically opens the most recent session, or null (showing greeting) */
  const handleSelectAgent = useCallback((agentKey) => {
    currentAgentRef.current = agentKey;
    setCurrentAgent(agentKey);
    setQaReaderOpen(false);
    // If there are existing sessions, pick the most recent; otherwise, no session (greeting visible)
    const existing = sessionsRef.current[agentKey] ?? [];
    if (agentKey === "score") {
      const recentSession = existing.length > 0 ? existing[existing.length - 1] : null;
      setScoreModelProvider(normalizeScoreProvider(recentSession?.scoreModelProvider || readStoredScoreProvider()));
    }
    setActiveSessionId(existing.length > 0 ? existing[existing.length - 1].id : null);
  }, [setActiveSessionId]);

  const handleSelectSession = useCallback((sessionId) => {
    if (currentAgentRef.current === "score") {
      const selected = (sessionsRef.current.score ?? []).find((s) => s.id === sessionId);
      setScoreModelProvider(normalizeScoreProvider(selected?.scoreModelProvider || readStoredScoreProvider()));
    }
    setActiveSessionId(sessionId);
  }, [setActiveSessionId]);

  const handleDeleteSession = useCallback((sessionId) => {
    const agentKey = currentAgentRef.current;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].filter((s) => s.id !== sessionId),
    }));
    if (currentSessionIdRef.current === sessionId) setActiveSessionId(null);
  }, [setActiveSessionId, updateSessionsState]);

  const handleRenameSession = useCallback((sessionId, nextTitle) => {
    const agentKey = currentAgentRef.current;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((session) =>
        session.id === sessionId
          ? { ...session, title: String(nextTitle || "").trim().slice(0, 80) || "New conversation" }
          : session
      ),
    }));
  }, [updateSessionsState]);

  const handleTogglePinSession = useCallback((sessionId) => {
    const agentKey = currentAgentRef.current;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((session) =>
        session.id === sessionId ? { ...session, pinned: !session.pinned } : session
      ),
    }));
  }, [updateSessionsState]);

  const handleMoveSession = useCallback((sessionId, direction, scopeIds = []) => {
    const agentKey = currentAgentRef.current;
    if (!Array.isArray(scopeIds) || scopeIds.length < 2) return;
    const visibleIndex = scopeIds.indexOf(sessionId);
    if (visibleIndex < 0) return;
    const targetVisibleIndex = direction === "up" ? visibleIndex - 1 : visibleIndex + 1;
    if (targetVisibleIndex < 0 || targetVisibleIndex >= scopeIds.length) return;
    const targetId = scopeIds[targetVisibleIndex];
    updateSessionsState((prev) => {
      const nextList = [...(prev[agentKey] || [])];
      const sourceIndex = nextList.findIndex((session) => session.id === sessionId);
      const targetIndex = nextList.findIndex((session) => session.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return prev;
      const [sourceSession] = nextList.splice(sourceIndex, 1);
      nextList.splice(targetIndex, 0, sourceSession);
      return { ...prev, [agentKey]: nextList };
    });
  }, [updateSessionsState]);

  const handleNewSession = useCallback(() => {
    const agentKey = currentAgentRef.current;
    const id = makeSessionId();
    const provider = normalizeScoreProvider(scoreModelProvider);
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: [...prev[agentKey], {
        id,
        title: null,
        createdAt: Date.now(),
        messages: [],
        files: [],
        ...(agentKey === "score" ? { scoreModelProvider: provider } : {}),
      }],
    }));
    setActiveSessionId(id);
  }, [scoreModelProvider, setActiveSessionId, updateSessionsState]);

  const handleAvatarClick = useCallback(() => {
    alert("MOCKUP: Open user profile / settings panel");
  }, []);

  const commitFiles = useCallback((fileList, options = {}) => {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return null;
    const agentKey = options.agentKey || currentAgentRef.current;
    const title = titleFromFiles(incoming, { preferNonRubric: agentKey === "score" });
    let sessionId = options.sessionId || currentSessionIdRef.current;
    if (!sessionId) {
      sessionId = makeSessionId();
      setActiveSessionId(sessionId);
    }
    const targetSessionId = sessionId;
    if (currentSessionIdRef.current !== targetSessionId) {
      setActiveSessionId(targetSessionId);
    }
    updateSessionsState((prev) => {
      const existingSessions = prev[agentKey] ?? [];
      const existingSession = existingSessions.find((s) => s.id === targetSessionId);
      const uniqueTitle = uniqueSessionTitle(title, existingSessions, targetSessionId);
      if (!existingSession) {
        return {
          ...prev,
          [agentKey]: [...existingSessions, {
            id: targetSessionId,
            title: uniqueTitle,
            createdAt: Date.now(),
            messages: [],
            files: incoming,
            ...(agentKey === "score" ? {
              scoreModelProvider: normalizeScoreProvider(scoreModelProvider),
            } : {}),
          }],
        };
      }
      return {
        ...prev,
        [agentKey]: existingSessions.map((s) => {
          if (s.id !== targetSessionId) return s;
          const currentFiles = s.files ?? [];
          const existing = new Set(currentFiles.map(fileKey));
          const nextFiles = agentKey === "intake" ? incoming : [...currentFiles, ...incoming.filter((f) => !existing.has(fileKey(f)))];
          const nextTitle = s.title || uniqueSessionTitle(titleFromFiles(nextFiles, { preferNonRubric: agentKey === "score" }), existingSessions, targetSessionId);
          return {
            ...s,
            files: nextFiles,
            title: nextTitle,
            ...(agentKey === "score" ? {
              scoreModelProvider: normalizeScoreProvider(s.scoreModelProvider || scoreModelProvider),
            } : {}),
          };
        }),
      };
    });
    return targetSessionId;
  }, [scoreModelProvider, setActiveSessionId, updateSessionsState]);

  const handleFiles = useCallback((fileList, options = {}) => {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;
    const agentKey = options.agentKey || currentAgentRef.current;

    if (agentKey === "qa" && !options.suppressPreQaDialog) {
      loadQaSessions()
        .then((allSessions) => {
          const fileName = incoming[0]?.name || "";
          const normalize = (value) => String(value || "").toLowerCase().replace(/[_\-\s\.]+/g, " ").replace(/\.(docx?|xlsx?|pdf|txt)$/i, "").trim();
          const fileNameNorm = normalize(fileName);
          const candidates = Object.keys(allSessions || {})
            .filter((key) => key !== fileName)
            .map((key) => {
              const keyNorm = normalize(key);
              const fileWords = fileNameNorm.split(" ").filter(Boolean);
              const keyWords = keyNorm.split(" ").filter(Boolean);
              const shared = fileWords.filter((word) => keyWords.includes(word)).length;
              return { filename: key, score: shared / Math.max(fileWords.length, keyWords.length, 1) };
            })
            .filter((candidate) => candidate.score > 0.2)
            .sort((a, b) => b.score - a.score);
          setUploadPreQaDialog({ files: incoming, allSessions, candidates });
          setUploadPreQaSelectedRef(null);
        })
        .catch(() => {
          setUploadPreQaDialog({ files: incoming, allSessions: {}, candidates: [] });
          setUploadPreQaSelectedRef(null);
        });
      return;
    }

    const targetSessionId = commitFiles(incoming, options);

    // ── Score agent: prompt for rubric if none uploaded ───────────────────────
    if (agentKey === "score" && !options.suppressRubricPrompt && !rubricSkippedSessions.current.has(targetSessionId)) {
      // Re-read session after update to get full file list
      setTimeout(() => {
        const updatedSessions = sessionsRef.current.score ?? [];
        const sess = updatedSessions.find((s) => s.id === targetSessionId);
        const allFiles = sess?.files ?? incoming;
        if (!allFiles.some(looksLikeRubric)) {
          setRubricPrompt({ open: true, sessionId: targetSessionId });
        }
      }, 0);
    }
  }, [commitFiles]);

  const handleRemoveFile = useCallback((index) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        const nextFiles = (s.files ?? []).filter((_, i) => i !== index);
        return { ...s, files: nextFiles, title: nextFiles.length ? titleFromFiles(nextFiles) : s.title };
      }),
    }));
  }, [updateSessionsState]);

  const handleAttach = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleUploadDialogConfirmPreQa = useCallback(async () => {
    if (!uploadPreQaDialog) return;
    const { files, allSessions } = uploadPreQaDialog;
    const fileName = files[0]?.name;
    if (fileName && allSessions) {
      const existingData = allSessions[fileName] || {};
      await saveQaSession({ filename: fileName, sessionData: { ...existingData, __preQaTag: true } });
    }
    setUploadPreQaDialog(null);
    setUploadPreQaSelectedRef(null);
    commitFiles(files);
  }, [uploadPreQaDialog, commitFiles]);

  const handleUploadDialogSelectRef = useCallback(async () => {
    if (!uploadPreQaDialog || !uploadPreQaSelectedRef) return;
    const { files, allSessions } = uploadPreQaDialog;
    const refData = allSessions[uploadPreQaSelectedRef] || {};
    await saveQaSession({
      filename: files[0]?.name,
      sessionData: { __preQaRef: uploadPreQaSelectedRef, __preQaRefData: refData },
    });
    setUploadPreQaDialog(null);
    setUploadPreQaSelectedRef(null);
    commitFiles(files);
  }, [uploadPreQaDialog, uploadPreQaSelectedRef, commitFiles]);

  const handleUploadDialogSkip = useCallback(() => {
    if (!uploadPreQaDialog) return;
    const { files } = uploadPreQaDialog;
    setUploadPreQaDialog(null);
    setUploadPreQaSelectedRef(null);
    commitFiles(files);
  }, [uploadPreQaDialog, commitFiles]);

  const handleUploadDialogDeleteRef = useCallback(async (filename) => {
    if (!uploadPreQaDialog || !filename) return;
    const confirmed = window.confirm(`Delete saved Pre-QA reference "${filename}" from QA session history?`);
    if (!confirmed) return;
    setUploadPreQaDeletingRef(filename);
    try {
      await deleteQaSession(filename);
      setUploadPreQaDialog((prev) => {
        if (!prev) return prev;
        const nextAllSessions = { ...(prev.allSessions || {}) };
        delete nextAllSessions[filename];
        const nextCandidates = (prev.candidates || []).filter((candidate) => candidate.filename !== filename);
        return {
          ...prev,
          allSessions: nextAllSessions,
          candidates: nextCandidates,
        };
      });
      setUploadPreQaSelectedRef((prev) => (prev === filename ? null : prev));
    } catch (err) {
      alert(`Could not delete saved Pre-QA reference. ${err?.message || ""}`.trim());
    } finally {
      setUploadPreQaDeletingRef(null);
    }
  }, [uploadPreQaDialog]);

  const handleSendMessage = useCallback(async (text) => {
    if (isLoading) return;

    let agentKey = currentAgentRef.current;
    let sessionId = currentSessionIdRef.current;

    // Auto-create session on first message
    if (!sessionId) {
      const id = makeSessionId();
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: [...prev[agentKey], {
          id,
          title: null,
          createdAt: Date.now(),
          messages: [],
          files: [],
          ...(agentKey === "score" ? {
            scoreModelProvider: normalizeScoreProvider(scoreModelProvider),
          } : {}),
        }],
      }));
      sessionId = id;
      setActiveSessionId(id);
    }

    const sessionBeforeSend = sessionsRef.current[agentKey].find((s) => s.id === sessionId);
    const filePayload = [...(sessionBeforeSend?.files ?? [])];
    const userMsg = { id: `m_${Date.now()}`, role: "user", content: text, time: timeLabel() };
    const history = sessionBeforeSend ? [...sessionBeforeSend.messages, userMsg] : [userMsg];

    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        const updated = { ...s, messages: [...s.messages, userMsg] };
        if (!s.title && s.messages.filter((m) => m.role === "user").length === 0) {
          updated.title = text.slice(0, 38) + (text.length > 38 ? "…" : "");
        }
        return updated;
      }),
    }));

    if (agentKey === "intake") {
      const normalizedText = String(text || "").trim().toLowerCase();
      const pendingRuleChange = pendingIntakeRuleChangeRef.current;
      const isConfirmRules = /^(\/rules\s+confirm|confirm\s+rules|confirm|apply\s+rules|apply)$/i.test(normalizedText);
      const isCancelRules = /^(\/rules\s+cancel|cancel\s+rules|cancel\s+rule\s+changes|discard\s+rules|cancel)$/i.test(normalizedText);

      if (pendingRuleChange && isConfirmRules) {
        const nextConfig = normalizeIntakeRuleConfig(pendingRuleChange.nextConfig || intakeRuleConfig);
        setIntakeRuleConfig(nextConfig);
        setIntakeRuleDraft(nextConfig);
        pendingIntakeRuleChangeRef.current = null;
        const assistantMsg = {
          id: `m_${Date.now()}_rule_confirmed`,
          role: "assistant",
          content: [
            "Applied intake rule updates:",
            ...(pendingRuleChange.changeLines?.length ? pendingRuleChange.changeLines : ["- Updated rule configuration."]),
            "",
            "These settings are now active for upcoming intake reassessments.",
          ].join("\n"),
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }

      if (pendingRuleChange && isCancelRules) {
        pendingIntakeRuleChangeRef.current = null;
        const assistantMsg = {
          id: `m_${Date.now()}_rule_cancelled`,
          role: "assistant",
          content: "Cancelled pending intake rule changes. No updates were applied.",
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }

      const ruleEditResult = tryApplyIntakeRuleEditFromChat(text, intakeRuleConfig);
      if (ruleEditResult.handled) {
        let content = ruleEditResult.reply;
        if (ruleEditResult.applied && ruleEditResult.nextConfig) {
          pendingIntakeRuleChangeRef.current = {
            sessionId,
            nextConfig: ruleEditResult.nextConfig,
            changeLines: ruleEditResult.changeLines || [],
          };
          content = [
            "Proposed intake rule updates (pending confirmation):",
            ...(ruleEditResult.changeLines?.length ? ruleEditResult.changeLines : ["- Updated rule configuration."]),
            "",
            "Reply `confirm rules` to apply, or `cancel rules` to discard.",
          ].join("\n");
        }
        const assistantMsg = {
          id: `m_${Date.now()}_rule`,
          role: "assistant",
          content,
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }
    }

    const fileSig = fileListSignature(filePayload);
    const likelyProtectedByContainer = await hasLikelyProtectedContainer(filePayload);
    if (
      agentKey === "score" &&
      filePayload.length &&
      !passwordPromptBypassRef.current.has(fileSig) &&
      (hasLikelyProtectedFilename(filePayload) || likelyProtectedByContainer)
    ) {
      passwordRetryRef.current = {
        agentKey,
        sessionId,
        history,
        filePayload,
        scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
      };
      setFilePasswordPrompt({
        open: true,
        detail: "This file name suggests it may be protected. Enter the file password to continue.",
        agentKey,
      });
      return;
    }

    setIsLoading(true);
    setIsStreamingReply(false);
    setThinkingSnippets([]);

    let streamedMessageId = null;
    let streamedText = "";

    const pushThinkingSnippet = (snippet) => {
      const nextSnippet = cleanThinkingSnippet(snippet);
      if (!nextSnippet) return;
      setThinkingSnippets((prev) => {
        const exists = prev.some((item) => item.toLowerCase() === nextSnippet.toLowerCase());
        if (exists) return prev;
        return [...prev.slice(-5), nextSnippet];
      });
    };

    const onToken = (token) => {
      const chunk = String(token || "");
      if (!chunk) return;
      pushThinkingSnippet(chunk);
      if (!streamedMessageId) {
        streamedMessageId = addAssistantMessage(agentKey, sessionId, "");
        setIsLoading(false);
        setIsStreamingReply(true);
      }
      streamedText += chunk;
      setAssistantMessageContent(agentKey, sessionId, streamedMessageId, streamedText);
    };

    try {
      const reply = ensureSuggestedPrompts(
        agentKey,
        await callAgentAPI(agentKey, history, filePayload, {
          llmEnabled: true,
          scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
          scoreSessionId: sessionId,
          intakeRuleConfig,
          onToken,
          onProgress: pushThinkingSnippet,
        }),
        history
      );

      if (streamedMessageId) {
        if (reply !== streamedText) {
          setAssistantMessageContent(agentKey, sessionId, streamedMessageId, reply);
        }
      } else {
        setIsLoading(false);
        setIsStreamingReply(true);
        await appendAssistantReplyStreaming({ agentKey, sessionId, content: reply });
      }
    } catch (err) {
      console.error("[CMAT] API error:", err);
      const rawDetail = String(err?.message || err || "Unknown frontend error");
      const detail = sanitizeErrorDetail(rawDetail);
      if (isPasswordProtectedError(rawDetail) && filePayload.length) {
        passwordRetryRef.current = {
          agentKey,
          sessionId,
          history,
          filePayload,
          scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
        };
        setFilePasswordPrompt({ open: true, detail, agentKey });
        if (streamedMessageId) removeMessageById(agentKey, sessionId, streamedMessageId);
        setIsLoading(false);
        setThinkingSnippets([]);
        return;
      }
      if (streamedMessageId) removeMessageById(agentKey, sessionId, streamedMessageId);
      const errorMsg = {
        id: `m_${Date.now()}_err`,
        role: "assistant",
        content: `**I couldn’t complete that request.**\n\nTechnical detail: ${detail}\n\nPlease try again. If this keeps happening, refresh the page and re-upload the file.`,
        time: timeLabel(),
      };
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: prev[agentKey].map((s) =>
          s.id === sessionId ? { ...s, messages: [...s.messages, errorMsg] } : s
        ),
      }));
    }

    setIsLoading(false);
    setIsStreamingReply(false);
    setThinkingSnippets([]);
  }, [addAssistantMessage, appendAssistantReplyStreaming, intakeRuleConfig, isLoading, removeMessageById, scoreModelProvider, setActiveSessionId, setAssistantMessageContent, setIntakeRuleConfig, setIntakeRuleDraft, updateSessionsState]);

  const handleQaTrackChanges = useCallback(async () => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    const activeSession = sessionId ? sessionsRef.current[agentKey].find((s) => s.id === sessionId) : null;
    const fname = activeSession?.files?.[0]?.name;
    if (!fname) return;

    const userMsg = { id: `m_${Date.now()}_u`, role: "user", content: "📋 Track Changes — original vs updated responses", time: timeLabel() };
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) =>
        s.id === sessionId ? { ...s, messages: [...s.messages, userMsg] } : s
      ),
    }));
    setIsLoading(true);

    try {
      const stored = await loadQaSessions();
      const session = stored[fname] || {};

      // Collect qa-* items that have at least one recommendation field
      const itemEntries = Object.entries(session).filter(
        ([key, val]) => key.startsWith("qa-") && val && typeof val === "object" &&
          (val.aiRecommendationOriginal || val.aiRecommendationSuggested)
      );

      if (!itemEntries.length) {
        const noDataMsg = { id: `m_${Date.now()}_a`, role: "assistant", content: "No AI recommendations found for this document. Open questions and generate AI reviews first.", time: timeLabel() };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, noDataMsg] } : s
          ),
        }));
        setIsLoading(false);
        return;
      }

      // Process each item — skip LLM where result is already cached or trivially determined
      const sessionUpdates = {};
      const rows = await Promise.all(itemEntries.map(async ([key, item]) => {
        const orig = (item.aiRecommendationOriginal || "").trim();
        const sugg = (item.aiRecommendationSuggested || "").trim();
        const qNum = item.questionNumber ?? key;
        const question = (item.question || "").trim();

        let summary;
        if (item.aiTrackChanges) {
          summary = item.aiTrackChanges;
        } else if (!orig || !sugg) {
          summary = "Either original or updated is blank";
        } else if (orig === sugg) {
          summary = "No changes";
        } else {
          try {
            const answer = await answerCustomQaQuestion({
              question: [
                "You are reviewing edits to a Kaiser Permanente RFP response.",
                "Provide a concise 1–2 sentence summary of what changed between the original and updated response.",
                "Focus on meaningful content differences: additions, removals, rewordings, or tone shifts.",
                "Return ONLY the summary sentence(s). No headings, bullets, or extra text.",
              ].join("\n"),
              qaReview: "",
              rawText: JSON.stringify({ question, original: orig, updated: sugg }),
            });
            summary = String(answer || "").trim() || "No changes";
          } catch {
            summary = "Summary unavailable";
          }
          sessionUpdates[key] = { ...item, aiTrackChanges: summary };
        }

        return { qNum, question, orig, sugg, summary };
      }));

      // Persist only newly computed summaries
      if (Object.keys(sessionUpdates).length) {
        await saveQaSession({ filename: fname, sessionData: sessionUpdates });
      }

      // Sort by question number and build markdown table
      const sorted = rows.slice().sort((a, b) => {
        const n = (v) => parseInt(String(v).replace(/\D/g, ""), 10) || 0;
        return n(a.qNum) - n(b.qNum);
      });

      const clip = (text, len = 120) =>
        String(text || "—").replace(/\r?\n+/g, " ").replace(/\|/g, "∣").slice(0, len);

      const header = "| # | Question | Original Response | Updated Response | Summary of Changes |\n|---|---|---|---|---|";
      const tableRows = sorted.map((r) =>
        `| ${r.qNum} | ${clip(r.question, 80)} | ${clip(r.orig)} | ${clip(r.sugg)} | ${clip(r.summary, 200)} |`
      ).join("\n");

      const assistantMsg = { id: `m_${Date.now()}_a`, role: "assistant", content: `${header}\n${tableRows}`, time: timeLabel() };
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: prev[agentKey].map((s) =>
          s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
        ),
      }));
    } catch (err) {
      const errorMsg = { id: `m_${Date.now()}_err`, role: "assistant", content: `Track Changes failed: ${err.message}`, time: timeLabel() };
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: prev[agentKey].map((s) =>
          s.id === sessionId ? { ...s, messages: [...s.messages, errorMsg] } : s
        ),
      }));
    }
    setIsLoading(false);
  }, [updateSessionsState]);

  const handlePromptClick = useCallback((text) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    const activeSession = sessionId ? sessionsRef.current[agentKey].find((s) => s.id === sessionId) : null;
    const activeFiles = activeSession?.files ?? [];
    // Prompt chips always operate on the active session only.
    if (activeFiles.length === 0) return;
    if (agentKey === "intake" && hasOpenClassificationPrompt(activeSession?.messages ?? [])) {
      const isClassificationAction = /^(update|proceed with available information)/i.test(text);
      if (!isClassificationAction) return;
    }
    if (agentKey === "qa" && text === "Track Changes") {
      handleQaTrackChanges();
      return;
    }
    const draft = editablePromptDraft(text);
    if (draft) {
      setPromptDraft({ id: Date.now(), text: draft });
      return;
    }
    handleSendMessage(text);
  }, [handleSendMessage, handleQaTrackChanges]);

  const closeRubricPrompt = useCallback(() => {
    setRubricPrompt({ open: false, sessionId: null });
  }, []);

  const handleRubricUpload = useCallback(() => {
    const sid = rubricPrompt.sessionId;
    rubricUploadSessionRef.current = sid || null;
    closeRubricPrompt();
    rubricFileInputRef.current?.click();
  }, [rubricPrompt.sessionId, closeRubricPrompt]);

  const handleRubricUseDefault = useCallback(() => {
    const sid = rubricPrompt.sessionId;
    closeRubricPrompt();
    if (sid) {
      rubricSkippedSessions.current.add(sid);
      // Inject a hidden directive so runScoringTask.userOptedToSkipRubric() returns true.
      updateSessionsState((prev) => ({
        ...prev,
        score: (prev.score ?? []).map((s) =>
          s.id === sid
            ? { ...s, messages: [...s.messages, { id: `m_${Date.now()}_skip`, role: "user", content: "use default metrics", hidden: true, time: timeLabel() }] }
            : s
        ),
      }));
    }
  }, [rubricPrompt.sessionId, closeRubricPrompt, updateSessionsState]);

  const handleCriterionGapClick = useCallback((gap, criterion) => {
    setSelectedGap(gap);
    setSelectedCriterion(criterion);
    setGapModalOpen(true);
  }, []);

  const handleOpenWeakQuestionsModal = useCallback((criterion, questions) => {
    setSelectedCriterionForQuestions(criterion);
    setSelectedCriterionQuestions(questions || []);
    setWeakQuestionsModalOpen(true);
  }, []);

  const closeFilePasswordPrompt = useCallback(() => {
    setFilePasswordPrompt({ open: false, detail: "", agentKey: "score" });
    setFilePasswordDraft("");
    passwordRetryRef.current = null;
  }, []);

  const handleFilePasswordRetry = useCallback(async () => {
    const pending = passwordRetryRef.current;
    const password = filePasswordDraft.trim();
    if (!pending || !password) return;

    // Close the modal immediately once password submission starts.
    setFilePasswordPrompt({ open: false, detail: "", agentKey: pending.agentKey || "score" });
    setFilePasswordDraft("");

    setIsLoading(true);
    setIsStreamingReply(false);
    setThinkingSnippets([]);
    const fileSig = fileListSignature(pending.filePayload);
    let streamedMessageId = null;
    let streamedText = "";
    const pushThinkingSnippet = (snippet) => {
      const nextSnippet = cleanThinkingSnippet(snippet);
      if (!nextSnippet) return;
      setThinkingSnippets((prev) => {
        const exists = prev.some((item) => item.toLowerCase() === nextSnippet.toLowerCase());
        if (exists) return prev;
        return [...prev.slice(-5), nextSnippet];
      });
    };
    const onToken = (token) => {
      const chunk = String(token || "");
      if (!chunk) return;
      pushThinkingSnippet(chunk);
      if (!streamedMessageId) {
        streamedMessageId = addAssistantMessage(pending.agentKey, pending.sessionId, "");
        setIsLoading(false);
        setIsStreamingReply(true);
      }
      streamedText += chunk;
      setAssistantMessageContent(pending.agentKey, pending.sessionId, streamedMessageId, streamedText);
    };
    try {
      const reply = ensureSuggestedPrompts(
        pending.agentKey,
        await callAgentAPI(pending.agentKey, pending.history, pending.filePayload, {
          llmEnabled: true,
          scoreModelProvider: normalizeScoreProvider(pending.scoreModelProvider || scoreModelProvider),
          scoreSessionId: pending.sessionId,
          intakeRuleConfig,
          filePassword: password,
          onToken,
          onProgress: pushThinkingSnippet,
        }),
        pending.history
      );

      if (streamedMessageId) {
        if (reply !== streamedText) {
          setAssistantMessageContent(pending.agentKey, pending.sessionId, streamedMessageId, reply);
        }
      } else {
        setIsLoading(false);
        setIsStreamingReply(true);
        await appendAssistantReplyStreaming({ agentKey: pending.agentKey, sessionId: pending.sessionId, content: reply });
      }

      passwordPromptBypassRef.current.add(fileSig);
      closeFilePasswordPrompt();
    } catch (err) {
      const rawDetail = String(err?.message || err || "Unknown frontend error");
      const detail = sanitizeErrorDetail(rawDetail);
      if (isPasswordProtectedError(rawDetail)) {
        if (streamedMessageId) removeMessageById(pending.agentKey, pending.sessionId, streamedMessageId);
        setFilePasswordPrompt({ open: true, detail, agentKey: pending.agentKey || "score" });
      } else {
        if (streamedMessageId) removeMessageById(pending.agentKey, pending.sessionId, streamedMessageId);
        closeFilePasswordPrompt();
        const errorMsg = {
          id: `m_${Date.now()}_err`,
          role: "assistant",
          content: `**I couldn’t complete that request.**\n\nTechnical detail: ${detail}\n\nPlease try again. If this keeps happening, refresh the page and re-upload the file.`,
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [pending.agentKey]: prev[pending.agentKey].map((s) =>
            s.id === pending.sessionId ? { ...s, messages: [...s.messages, errorMsg] } : s
          ),
        }));
      }
    }
    setIsLoading(false);
    setIsStreamingReply(false);
    setThinkingSnippets([]);
  }, [addAssistantMessage, appendAssistantReplyStreaming, closeFilePasswordPrompt, filePasswordDraft, intakeRuleConfig, removeMessageById, scoreModelProvider, setAssistantMessageContent, updateSessionsState]);

  const handleScoreModelChange = useCallback((value) => {
    const nextProvider = normalizeScoreProvider(value);
    setScoreModelProvider(nextProvider);
    if (currentAgentRef.current !== "score") return;
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    updateSessionsState((prev) => ({
      ...prev,
      score: (prev.score ?? []).map((s) => (s.id === sessionId ? { ...s, scoreModelProvider: nextProvider } : s)),
    }));
  }, [updateSessionsState]);

  const handleOpenIntakeRules = useCallback(() => {
    setIntakeRuleDraft(normalizeIntakeRuleConfig(intakeRuleConfig));
    setIntakeRuleModalOpen(true);
  }, [intakeRuleConfig]);

  const handleCancelIntakeRules = useCallback(() => {
    setIntakeRuleModalOpen(false);
    setIntakeRuleDraft(normalizeIntakeRuleConfig(intakeRuleConfig));
  }, [intakeRuleConfig]);

  const handleResetIntakeRules = useCallback(() => {
    setIntakeRuleDraft(normalizeIntakeRuleConfig(DEFAULT_INTAKE_RULE_CONFIG));
  }, []);

  const handleSaveIntakeRules = useCallback(() => {
    const normalized = normalizeIntakeRuleConfig(intakeRuleDraft);
    setIntakeRuleConfig(normalized);
    setIntakeRuleDraft(normalized);
    setIntakeRuleModalOpen(false);
  }, [intakeRuleDraft]);

  return (
    <>
      <GlobalStyles />
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: "none" }}
        multiple
        accept=".pdf,.doc,.docx,.pptx,.xls,.xlsx,.xlsm,.csv,.txt,.md,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.gif"
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={rubricFileInputRef}
        type="file"
        style={{ display: "none" }}
        accept=".pdf,.doc,.docx,.pptx,.xls,.xlsx,.xlsm,.csv,.txt,.md,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.gif"
        onChange={(e) => {
          handleFiles(e.target.files, {
            agentKey: "score",
            sessionId: rubricUploadSessionRef.current,
            suppressRubricPrompt: true,
          });
          rubricUploadSessionRef.current = null;
          e.target.value = "";
        }}
      />
      <RubricPromptModal
        open={rubricPrompt.open}
        onUpload={handleRubricUpload}
        onUseDefault={handleRubricUseDefault}
        onClose={closeRubricPrompt}
      />
      <FilePasswordPromptModal
        open={filePasswordPrompt.open}
        detail={filePasswordPrompt.detail}
        password={filePasswordDraft}
        onPasswordChange={setFilePasswordDraft}
        onSubmit={handleFilePasswordRetry}
        onClose={closeFilePasswordPrompt}
        isLoading={isLoading}
        agentKey={filePasswordPrompt.agentKey}
        thinkingSnippets={thinkingSnippets}
      />
      <IntakeRuleManagerModal
        open={intakeRuleModalOpen}
        draftConfig={intakeRuleDraft}
        onChange={setIntakeRuleDraft}
        onReset={handleResetIntakeRules}
        onCancel={handleCancelIntakeRules}
        onSave={handleSaveIntakeRules}
      />
      <PreQaUploadModal
        open={Boolean(uploadPreQaDialog)}
        candidates={uploadPreQaDialog?.candidates || []}
        selectedRef={uploadPreQaSelectedRef}
        deletingRef={uploadPreQaDeletingRef}
        onSelectRef={setUploadPreQaSelectedRef}
        onDeleteRef={handleUploadDialogDeleteRef}
        onConfirmPreQa={handleUploadDialogConfirmPreQa}
        onUseReference={handleUploadDialogSelectRef}
        onSkip={handleUploadDialogSkip}
        onClose={() => {
          setUploadPreQaDialog(null);
          setUploadPreQaSelectedRef(null);
        }}
      />
      {gapModalOpen && (
        <QuestionGapModal
          gap={selectedGap}
          criterion={selectedCriterion}
          onBack={weakQuestionsModalOpen ? () => {
            setGapModalOpen(false);
            setSelectedGap(null);
            setSelectedCriterion(null);
          } : null}
          onClose={() => {
            setGapModalOpen(false);
            setSelectedGap(null);
            setSelectedCriterion(null);
          }}
        />
      )}
      {weakQuestionsModalOpen && (
        <WeakQuestionsModal
          criterion={selectedCriterionForQuestions}
          questions={selectedCriterionQuestions}
          onQuestionClick={handleCriterionGapClick}
          onClose={() => {
            setWeakQuestionsModalOpen(false);
            setSelectedCriterionForQuestions(null);
            setSelectedCriterionQuestions([]);
          }}
        />
      )}
      <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
        <Topbar onAvatarClick={handleAvatarClick} />
        <div className="kp-body">
          <Sidebar
            currentAgent={currentAgent}
            onSelectAgent={handleSelectAgent}
            onNewSession={handleNewSession}
            sessions={sessions[currentAgent]}
            currentSessionId={currentSessionId}
            onSelectSession={handleSelectSession}
            onDeleteSession={handleDeleteSession}
            onRenameSession={handleRenameSession}
            onTogglePinSession={handleTogglePinSession}
            onMoveSession={handleMoveSession}
            uploadedFiles={uploadedFiles}
            onFiles={handleFiles}
            onRemoveFile={handleRemoveFile}
          />
          <ChatMain
            agentKey={currentAgent}
            currentSession={currentSession}
            isLoading={isLoading}
            isStreaming={isStreamingReply}
            thinkingSnippets={thinkingSnippets}
            onSendMessage={handleSendMessage}
            onAttach={handleAttach}
            onPromptClick={handlePromptClick}
            uploadedFile={uploadedFiles[uploadedFiles.length - 1] || null}
            uploadedFiles={uploadedFiles}
            onRemoveFile={() => handleRemoveFile(uploadedFiles.length - 1)}
            promptDraft={promptDraft}
            qaReaderOpen={currentAgent === "qa" && qaReaderOpen}
            onToggleReader={handleToggleReader}
            scoreModelProvider={scoreModelProvider}
            onScoreModelChange={handleScoreModelChange}
            intakeRuleConfig={intakeRuleConfig}
            onOpenIntakeRules={handleOpenIntakeRules}
            onCriterionGapClick={handleCriterionGapClick}
            onOpenWeakQuestionsModal={handleOpenWeakQuestionsModal}
          />
        </div>
      </div>
    </>
  );
}
