import { ENABLE_LLM_SUMMARY, SUMMARY_API_URL, SUMMARY_API_KEY } from "./config.js";
import { normalizeMarkets } from "./rulesEngine.js";
export async function summarizeIntake({ profile, complexity, risks }) {
  if (ENABLE_LLM_SUMMARY && SUMMARY_API_URL) {
    try {
      const response = await fetch(SUMMARY_API_URL, { method: "POST", headers: { "Content-Type": "application/json", ...(SUMMARY_API_KEY ? { Authorization: `Bearer ${SUMMARY_API_KEY}` } : {}) }, body: JSON.stringify({ task: "cmat_intake_summary", profile, complexity, risks, instruction: "Summarize only. Do not change scoring or assignment decisions." }) });
      if (response.ok) { const data = await response.json(); return data.summary || data.text || ""; }
    } catch (err) { console.warn("Summary API failed; using Assignment Agent summary", err); }
  }
  const markets = normalizeMarkets(profile.markets);
  const marketDisplay = markets.length ? markets.join(", ") : "Not detected";
  return `**Intake Summary**\n\n- **Client / Group**: ${profile.client}\n- **Broker / Advisor**: ${profile.broker}\n- **Request type**: ${profile.requestType}\n- **Plan year**: ${profile.planYear}\n- **Markets / Regions**: ${marketDisplay}\n- **Business line**: ${profile.businessLine}\n- **Opportunity type**: ${profile.opportunityType}\n- **Product**: ${profile.product || "Not detected"}\n- **Question volume estimate**: ${profile.questionVolume}\n- **Response areas / sheets**: ${profile.responseAreas?.length ? profile.responseAreas.join(", ") : "Not detected"}\n- **Estimated complexity**: Level ${complexity.level}\n- **Extraction source**: ${profile.extractionSource}\n\n**Top risks**\n${risks.slice(0,4).map((r) => `- **${r.severity}** — ${r.title}: ${r.detail}`).join("\n")}`;
}
