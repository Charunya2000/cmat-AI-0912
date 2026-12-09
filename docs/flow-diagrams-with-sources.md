# CMAT AI Assistant Flow Diagrams with Source Files

This document is a visual map of the application. Every diagram uses Mermaid `flowchart` syntax, and each flow box includes the primary source file or source document that owns that step so a new developer can move from workflow to implementation without guessing.

For the narrative explanation, read `docs/intake-assignment-workflow.md`. For a client-ready workflow version, read `docs/FINAL-workflow.md`.

## 1. Full application flow

```mermaid
flowchart TD
    A["User opens CMAT AI Assistant<br/>src/AgentDesk.jsx"] --> B["Select agent<br/>src/AgentDesk.jsx / AGENT_CONFIG"]
    B --> C{"Which agent?<br/>src/AgentDesk.jsx"}
    C -->|Intake| D["Upload RFP/RFI/RFR<br/>src/AgentDesk.jsx / handleFiles"]
    C -->|QA| E["Upload draft proposal<br/>src/AgentDesk.jsx / handleFiles"]
    C -->|Scoring| F["Scoring demo response<br/>src/AgentDesk.jsx / callAgentAPI"]

    D --> G["Ask intake question or quick action<br/>src/AgentDesk.jsx / handleSendMessage"]
    G --> H["Run intake task<br/>src/intake/runIntakeTask.js"]
    H --> I["Parse files and extract profile<br/>src/intake/fileParser.js<br/>src/intake/llmClient.js<br/>parser_server/parse_file.py"]
    I --> J["Validate and normalize profile<br/>parser_server/parse_file.py<br/>src/intake/rulesEngine.js"]
    J --> K["Score complexity and detect risks<br/>src/intake/rulesEngine.js"]
    K --> L["Recommend, block, or ask for more info<br/>src/intake/runIntakeTask.js<br/>src/intake/rulesEngine.js"]
    L --> M["Render answer and prompt chips<br/>src/AgentDesk.jsx"]

    E --> N["Run QA task<br/>src/qa/runQaTask.js"]
    N --> O["Review draft content<br/>src/qa/qaEngine.js"]
    O --> M
```

## 2. Frontend session, upload, and chat flow

```mermaid
flowchart TD
    A["File selected or dropped<br/>src/AgentDesk.jsx / FileUploadZone"] --> B["Convert FileList to array<br/>src/AgentDesk.jsx / handleFiles"]
    B --> C{"Existing session?<br/>src/AgentDesk.jsx / currentSessionIdRef"}
    C -->|No| D["Create new session<br/>src/AgentDesk.jsx / makeSessionId"]
    C -->|Yes| E["Update current session<br/>src/AgentDesk.jsx / updateSessionsState"]
    D --> F["Store files on session<br/>src/AgentDesk.jsx / sessions state"]
    E --> F
    F --> G["Show file pill and Files sidebar<br/>src/AgentDesk.jsx / GreetingMessage / FileList"]

    H["User sends message<br/>src/AgentDesk.jsx / InputBar"] --> I["Append user message<br/>src/AgentDesk.jsx / handleSendMessage"]
    I --> J["Call selected agent API<br/>src/AgentDesk.jsx / callAgentAPI"]
    J --> K{"Agent key<br/>src/AgentDesk.jsx"}
    K -->|intake| L["runIntakeTask<br/>src/intake/runIntakeTask.js"]
    K -->|qa| M["runQaTask<br/>src/qa/runQaTask.js"]
    K -->|score| N["Demo scoring stub<br/>src/AgentDesk.jsx"]
    L --> O["Append assistant message<br/>src/AgentDesk.jsx / updateSessionsState"]
    M --> O
    N --> O
    O --> P["Extract/render suggested prompts<br/>src/AgentDesk.jsx / extractSuggestedPrompts"]
```

## 3. Suggested prompt behavior

```mermaid
flowchart TD
    A["Assistant response returned<br/>src/intake/runIntakeTask.js or src/qa/runQaTask.js"] --> B["Structured prompts appended<br/>nextPrompts functions"]
    B --> C["UI extracts prompt list<br/>src/AgentDesk.jsx / extractSuggestedPrompts"]
    C --> D["Merge/backfill context-aware prompts<br/>src/AgentDesk.jsx / ensureSuggestedPrompts"]
    D --> E{"Prompt contains placeholder?<br/>src/AgentDesk.jsx / editablePromptDraft"}
    E -->|Yes| F["Fill chat composer only<br/>src/AgentDesk.jsx / setPromptDraft"]
    E -->|No| G["Send prompt as message<br/>src/AgentDesk.jsx / handlePromptClick"]
    F --> H["User types actual value<br/>src/AgentDesk.jsx / InputBar"]
    H --> I["User sends edited update<br/>src/intake/runIntakeTask.js / readUserOverridesFromText"]
    G --> J["Run corresponding agent action<br/>src/intake/runIntakeTask.js or src/qa/runQaTask.js"]
```

## 4. Intake file parsing and LLM extraction

```mermaid
flowchart TD
    A["Uploaded files<br/>src/intake/runIntakeTask.js"] --> B["Browser parsing attempt<br/>src/intake/fileParser.js"]
    B --> C{"LLM extraction mode?<br/>src/intake/config.js / VITE_INTAKE_MODE"}
    C -->|llm-extraction| D["Send files to backend<br/>src/intake/llmClient.js / extractWithIngestionApi"]
    C -->|demo-aarp| E["AARP demo parser<br/>src/intake/demoAarpParser.js"]
    C -->|fallback/local| F["Local extraction rules<br/>src/intake/rulesEngine.js / extractWithLocalRules"]

    D --> G["FastAPI /extract-profile<br/>parser_server/parse_file.py"]
    G --> H["Backend file parser dispatch<br/>parser_server/parse_file.py / parse_file"]
    H --> I["PDF parser<br/>parser_server/parse_file.py / pdfplumber"]
    H --> J["Word parser<br/>parser_server/parse_file.py / python-docx"]
    H --> K["Excel parser<br/>parser_server/parse_file.py / openpyxl"]
    H --> L["CSV/TXT parser<br/>parser_server/parse_file.py"]
    I --> M["Combined raw text<br/>parser_server/parse_file.py"]
    J --> M
    K --> M
    L --> M
    M --> N["Azure OpenAI GPT extraction<br/>parser_server/parse_file.py / extract_intake_profile_with_azure"]
    N --> O["Contract validation<br/>parser_server/parse_file.py / validate_intake_extraction_contract"]
    O --> P["Semantic enrichment<br/>parser_server/parse_file.py / enrich_intake_profile"]
    P --> Q["Return profile to frontend<br/>src/intake/llmClient.js"]
    E --> R["Normalized profile<br/>src/intake/rulesEngine.js / normalizeProfile"]
    F --> R
    Q --> R
```

## 5. Backend API and LLM routing

```mermaid
flowchart TD
    A["React frontend<br/>src/intake/llmClient.js"] --> B{"Backend endpoint<br/>parser_server/parse_file.py"}
    B -->|POST /extract-profile| C["Parse files + extract profile<br/>parser_server/parse_file.py / extract_profile"]
    B -->|POST /chat| D["Custom intake answer<br/>parser_server/parse_file.py / answer_intake_question"]
    B -->|POST /qa-chat| E["Custom QA answer<br/>parser_server/parse_file.py / answer_qa_question"]
    B -->|POST /extract| F["Parse files only<br/>parser_server/parse_file.py / extract"]
    B -->|GET /health| G["Health/config status<br/>parser_server/parse_file.py / health"]

    C --> H["Azure OpenAI GPT<br/>Backend env vars only"]
    D --> H
    E --> H
    H --> I["Response returned to browser<br/>src/intake/llmClient.js"]
```

## 6. Backend validation guardrails

```mermaid
flowchart TD
    A["Raw LLM profile<br/>parser_server/parse_file.py"] --> B["Validate root object<br/>validate_intake_extraction_contract"]
    B --> C["Normalize string fields<br/>validate_profile_contract"]
    C --> D["Normalize list fields<br/>validate_profile_contract"]
    D --> E["Normalize integer fields<br/>validate_profile_contract"]
    E --> F{"Markets contain product/funding text?<br/>coerce_profile_markets"}
    F -->|Yes| G["Remove invalid market and move to product<br/>parser_server/parse_file.py"]
    F -->|No| H["Keep recognized markets<br/>parser_server/parse_file.py"]
    G --> I["Apply semantic enrichment<br/>enrich_intake_profile"]
    H --> I
    I --> J{"Renewal with incidental network adequacy?<br/>enrich_intake_profile"}
    J -->|Yes| K["Keep Renewal/RFR and mark network mentioned-only<br/>parser_server/parse_file.py"]
    J -->|No| L["Keep extracted primary work type<br/>parser_server/parse_file.py"]
    K --> M["Return validated profile<br/>FastAPI /extract-profile"]
    L --> M
```

## 7. Frontend profile normalization

```mermaid
flowchart TD
    A["Backend or local profile<br/>src/intake/runIntakeTask.js"] --> B["normalizeProfile<br/>src/intake/rulesEngine.js"]
    B --> C["Canonical markets<br/>normalizeMarkets"]
    B --> D["Canonical request type<br/>canonicalRequestType"]
    B --> E["Canonical opportunity type<br/>canonicalOpportunityType"]
    B --> F["Canonical business line<br/>canonicalBusinessLine"]
    B --> G["Canonical product/funding<br/>canonicalProduct"]
    B --> H{"Network adequacy only mentioned?<br/>isNetworkPrimaryText + renewal check"}
    H -->|Yes| I["Use RFR/Renewal and mentioned-only<br/>src/intake/rulesEngine.js"]
    H -->|No| J["Use primary network workflow if evidenced<br/>src/intake/rulesEngine.js"]
    C --> K["Normalized intake profile<br/>src/intake/rulesEngine.js"]
    D --> K
    E --> K
    F --> K
    G --> K
    I --> K
    J --> K
```

## 8. Missing classification prompt flow

```mermaid
flowchart TD
    A["User asks for recommendation<br/>src/intake/runIntakeTask.js"] --> B["Build normalized profile<br/>src/intake/runIntakeTask.js"]
    B --> C["Check critical fields<br/>missingCriticalClassificationFields"]
    C --> D{"Missing or weak fields?<br/>market, business line, opportunity, request, product"}
    D -->|Yes| E["Return classification card<br/>formatClassificationPrompt"]
    E --> F["Show missing/detected fields<br/>src/AgentDesk.jsx / ClassificationPromptCard"]
    F --> G["Placeholder update chip clicked<br/>src/AgentDesk.jsx / editablePromptDraft"]
    G --> H["Fill composer for user value<br/>src/AgentDesk.jsx / InputBar"]
    H --> I["User sends actual update<br/>src/intake/runIntakeTask.js / readUserOverridesFromText"]
    I --> J["Apply overrides and recalculate<br/>applyUserOverrides"]
    D -->|No| K["Proceed to recommendation<br/>formatRecommendation"]
```

## 9. Complexity scoring flow

```mermaid
flowchart TD
    A["Normalized profile<br/>src/intake/rulesEngine.js"] --> B["scoreComplexity<br/>src/intake/rulesEngine.js"]
    B --> C["Content complexity<br/>raw text signals"]
    B --> D["Volume score<br/>questionVolume / estimatedResponseItems"]
    B --> E["Opportunity score<br/>opportunityType + businessLine"]
    B --> F["Additional factors<br/>markets, urgency, strategic, binder/hardcopy"]
    C --> G["Weighted score<br/>0.4 content"]
    D --> G["0.3 volume"]
    E --> G["0.2 opportunity"]
    F --> G["0.1 additional"]
    G --> H["Rounded Level 1-5<br/>scoreComplexity"]
```

## 10. Risk and special routing flow

```mermaid
flowchart TD
    A["Profile + complexity<br/>src/intake/rulesEngine.js"] --> B["specialHandling<br/>src/intake/rulesEngine.js"]
    B --> C{"Network Adequacy primary?<br/>networkAdequacyScope"}
    C -->|Yes| D["Block normal assignment<br/>Network adequacy workflow"]
    C -->|No| E{"National Accounts renewal?<br/>businessLine + opportunity"}
    E -->|Yes| F["Block free assignment<br/>BOB/preassignment confirmation"]
    E -->|No| G{"Director consult market/complexity?<br/>complexity + markets"}
    G -->|Yes| H["Block for Director/huddle<br/>src/intake/rulesEngine.js"]
    G -->|No| I["Normal assignment path<br/>recommendPC"]
    A --> J["detectRisks<br/>src/intake/rulesEngine.js"]
    J --> K["Missing deadline, multi-market, compliance, rates, senior review<br/>src/intake/rulesEngine.js"]
```

## 11. PC recommendation flow

```mermaid
flowchart TD
    A["Normalized profile + complexity<br/>src/intake/rulesEngine.js"] --> B["recommendPC<br/>src/intake/rulesEngine.js"]
    B --> C["Required PC levels<br/>requiredPcLevels"]
    B --> D["Requested skill/market tags<br/>profileSkillTags"]
    C --> E["Filter PC_ROSTER by level<br/>src/intake/referenceData.js"]
    D --> F["Filter by market alignment<br/>requestedMarketTags"]
    E --> G["Eligible PC pool<br/>recommendPC"]
    F --> G
    G --> H["Score each lead candidate<br/>scoreCandidate role=lead"]
    H --> I["Level fit<br/>scoreCandidate"]
    H --> J["Skill fit<br/>matchedSkills"]
    H --> K["Capacity fit<br/>cap / FULL_CAPACITY_SCORE"]
    H --> L["PTO fit<br/>overlapsWindow + PC p array"]
    H --> M["Workload fit<br/>activeProjects"]
    H --> N["History fit<br/>h.lead"]
    I --> O["Select lead PC<br/>recommendPC"]
    J --> O
    K --> O
    L --> O
    M --> O
    N --> O
    O --> P{"Support needed?<br/>complexity >= 3 OR multi-market OR volume > 50"}
    P -->|Yes| Q["Score support candidates<br/>scoreCandidate role=support"]
    P -->|No| R["Lead only<br/>recommendPC"]
    Q --> S["Return lead, support, alternatives<br/>recommendPC"]
    R --> S
```

## 12. Recommendation card formatting

```mermaid
flowchart TD
    A["Recommendation result<br/>src/intake/rulesEngine.js / recommendPC"] --> B{"Blocked?<br/>rec.status"}
    B -->|Yes| C["Render assignment blocked card<br/>src/intake/runIntakeTask.js / formatRecommendation"]
    B -->|No| D["Render recommended PC card<br/>formatRecommendation"]
    D --> E["Concise reason<br/>conciseSelectionReason"]
    D --> F["Rationale for choosing PC<br/>plainPcRationale"]
    D --> G["Factors considered<br/>recommendationFactorsText"]
    D --> H["Alternate PCs<br/>alternatePcText"]
    D --> I["Dates and exclusions<br/>demoDateDefaultText / excludedLogic"]
    E --> J["Assistant message markdown<br/>src/AgentDesk.jsx / MessageBubble"]
    F --> J
    G --> J
    H --> J
    I --> J
```

## 13. PTO data and evaluation flow

```mermaid
flowchart TD
    A["PTO source workbook<br/>source_files/ID 17 - PTO Calendar Data 2026.xlsx"] --> B["Curated demo PTO array<br/>src/intake/referenceData.js / PC_ROSTER.p"]
    B --> C["Assignment window<br/>profile.intakeDate + profile.dueDate"]
    C --> D["Parse dates<br/>src/intake/rulesEngine.js / parseDate"]
    B --> E["Check overlap<br/>src/intake/rulesEngine.js / overlapsWindow"]
    D --> E
    E --> F{"PTO conflict?<br/>scoreCandidate"}
    F -->|Yes| G["ptoFit = 0<br/>candidate score reduced"]
    F -->|No| H["ptoFit = 15<br/>candidate available"]
    G --> I["Final lead/support ranking<br/>recommendPC"]
    H --> I
```

## 14. Source documents to implementation map

```mermaid
flowchart LR
    A["PC Assignment Guidelines<br/>source_files/ID 28 - PC Assignment Guidelines...docx"] --> B["Special handling, market routing, level expectations<br/>src/intake/rulesEngine.js"]
    C["Intake & Assignment Job Aid<br/>source_files/ID 28 - Intake & Assignment Job Aid...docx"] --> B
    D["Skill Matrix<br/>source_files/ID 27 - CMAT Proposal Consultants - Skill Matrix.xlsx"] --> E["Skill/market tags<br/>src/intake/referenceData.js / s array"]
    F["Skill Level Match<br/>source_files/ID 25 - Skill Level Match...xlsx"] --> G["Lead/support history and avg complexity<br/>src/intake/referenceData.js / h and avg"]
    H["At-A-Glance Capacity<br/>source_files/ID 24 - At-A-Glance Capacity...xlsx"] --> I["Capacity and active projects<br/>src/intake/referenceData.js / cap and a"]
    J["PTO Calendar<br/>source_files/ID 17 - PTO Calendar Data 2026.xlsx"] --> K["PTO arrays<br/>src/intake/referenceData.js / p"]
    L["Complexity Calculator<br/>source_files/ID 4 - Proposal Assignment Complexity Calculator.pdf.docx"] --> M["Complexity scoring<br/>src/intake/rulesEngine.js / scoreComplexity"]
    N["Example RFPs<br/>source_files/Example_docs/*"] --> O["Regression behavior<br/>tests/intake-regression.test.js"]
```

## 15. QA flow

```mermaid
flowchart TD
    A["User uploads draft<br/>src/AgentDesk.jsx"] --> B["runQaTask<br/>src/qa/runQaTask.js"]
    B --> C["Parse uploaded file<br/>src/intake/fileParser.js"]
    C --> D{"Unsupported locally?<br/>src/qa/runQaTask.js / buildQaBundle"}
    D -->|Yes| E["Backend parse fallback<br/>src/intake/llmClient.js / parseFilesWithBackend<br/>parser_server/parse_file.py /extract"]
    D -->|No| F["Use local parsed text<br/>src/qa/runQaTask.js"]
    E --> G["Run QA review<br/>src/qa/qaEngine.js / runQaReview"]
    F --> G
    G --> H["Filter issue mode<br/>src/qa/runQaTask.js / filterQaIssues"]
    H --> I["Format QA review<br/>src/qa/runQaTask.js / formatQaReview"]
    I --> J["Optional custom QA answer<br/>src/intake/llmClient.js / answerCustomQaQuestion<br/>parser_server/parse_file.py /qa-chat"]
```

## 16. Testing and validation flow

```mermaid
flowchart TD
    A["Frontend tests<br/>tests/intake-regression.test.js"] --> B["Market/product separation"]
    A --> C["Missing classification gating"]
    A --> D["Recommendation rationale output"]
    A --> E["Network adequacy guardrail"]
    A --> F["AARP/Jemalle PTO behavior"]
    A --> G["Colorado market alignment"]

    H["Backend tests<br/>parser_server/test_parse_contract.py"] --> I["Extraction contract shape"]
    H --> J["Market/product correction"]
    H --> K["Provider normalization"]
    H --> L["Anthropic adapter payload shape"]
    H --> M["Renewal with incidental network adequacy"]
```

## 17. Single-host Azure deployment flow

```mermaid
flowchart TD
    A["Build frontend<br/>npm.cmd run build"] --> B["Static files in dist/<br/>React/Vite"]
    C["Run backend<br/>parser_server/parse_file.py<br/>FastAPI + Uvicorn"] --> D["Serve API routes<br/>/extract-profile /chat /qa-chat /extract"]
    B --> E["Optionally serve dist from FastAPI<br/>one Azure App Service"]
    D --> E
    E --> F["Browser uses one host<br/>https://app-name.azurewebsites.net"]
    F --> G["Backend-only Azure OpenAI secrets<br/>App Service environment variables"]
    G --> H["Azure OpenAI GPT deployment"]
```
