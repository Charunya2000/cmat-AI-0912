const DEFAULT_INGESTION_API_URL =
// "http://127.0.0.1:8000/extract-profile";
"https://dev-testroute3-biz-1.nps2.aksnp.azure.kp.org/extract-profile"
const viteEnv = import.meta.env || {};

export const INGESTION_API_URL = viteEnv.VITE_INGESTION_API_URL || DEFAULT_INGESTION_API_URL;
export const INTAKE_MODE = viteEnv.VITE_INTAKE_MODE || (INGESTION_API_URL ? "llm-extraction" : "demo-aarp");
export const INGESTION_API_KEY = viteEnv.VITE_INGESTION_API_KEY || "";
export const SUMMARY_API_URL = viteEnv.VITE_SUMMARY_API_URL || "";
export const SUMMARY_API_KEY = viteEnv.VITE_SUMMARY_API_KEY || "";
export const ENABLE_LLM_SUMMARY = viteEnv.VITE_ENABLE_LLM_SUMMARY === "true";
