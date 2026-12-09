# CMAT AI Assistant Workflow and Technical Design

This document explains how the CMAT AI Assistant processes uploaded RFP/RFI/RFR files, which technologies are used, how the LLM is routed, how the Assignment Agent makes recommendations, and which source documents validate the business rules.

Companion documents:

- Client-ready professional workflow: `docs/FINAL-workflow.md`
- Flowchart-first source map: `docs/flow-diagrams-with-sources.md`
- AI-agent takeover guide: `docs/ai-agent-handoff.md`

## Executive summary

The application is a React/Vite frontend backed by a Python FastAPI service. The frontend handles the user experience, chat sessions, prompt chips, and file selection. The backend parses uploaded files and calls Azure OpenAI GPT for structured extraction and custom Q&A. Proposal Consultant recommendations are produced by the Assignment Agent logic in the frontend, using validated extracted profile data plus explainable scoring and routing guardrails.

The LLM does not directly choose the Proposal Consultant. It extracts and explains information. The Assignment Agent owns complexity scoring, eligibility checks, PTO/capacity evaluation, special routing, and final recommendation formatting.

## Technology stack

| Layer | Technology | Purpose |
|---|---|---|
| Frontend | React | Chat UI, agent tabs, session state, upload UX, recommendation rendering |
| Frontend build | Vite | Local dev server and production static build |
| Frontend parsing | `xlsx` | Local Excel/CSV parsing for browser-supported files |
| Backend API | Python FastAPI | File ingestion endpoints, LLM routing, backend parsing, custom Q&A |
| Backend server | Uvicorn | Runs the FastAPI app locally or in hosted Python environments |
| Backend PDF parsing | `pdfplumber` | Extracts text/tables from PDFs |
| Backend Word parsing | `python-docx` | Extracts paragraphs and table text from Word documents |
| Backend Excel parsing | `openpyxl` | Extracts workbook/sheet text server-side |
| LLM provider | Azure OpenAI GPT | Structured intake extraction and custom chat answers |
| Assignment logic | JavaScript modules under `src/intake/` | Complexity scoring, risk detection, PC recommendation, guardrails |
| Tests | Node test runner + Python unittest | Regression coverage for extraction contracts and recommendation behavior |

## Runtime architecture

```mermaid
flowchart TD
    A[Browser: React/Vite app] --> B[User uploads RFP/RFI/RFR files]
    B --> C[Frontend local parser for supported files]
    C --> D[FastAPI backend /extract-profile]
    D --> E[Backend file parsers: PDF, Word, Excel, CSV, TXT]
    E --> F[Azure OpenAI GPT extracts intake profile]
    F --> G[Backend contract validation and semantic guardrails]
    G --> H[Frontend normalizes profile]
    H --> I[Assignment Agent scores complexity and risks]
    I --> J[Assignment Agent evaluates PC roster, skills, markets, capacity, PTO]
    J --> K[Recommendation card and suggested prompts]
    K --> L[Optional /chat or /qa-chat for custom questions]
```

## Main runtime files

| File | Responsibility |
|---|---|
| `src/AgentDesk.jsx` | Main UI shell, chat sessions, uploads, prompt chips, model-independent user experience |
| `src/intake/fileParser.js` | Frontend file parsing; lazily loads `xlsx` so bundle size stays controlled |
| `src/intake/llmClient.js` | Calls backend `/extract-profile`, `/chat`, `/qa-chat`; normalizes backend extraction response |
| `src/intake/runIntakeTask.js` | Intake orchestration, user overrides, missing-field prompts, recommendation text |
| `src/intake/rulesEngine.js` | Canonicalization, complexity scoring, risks, special routing, PC recommendation |
| `src/intake/referenceData.js` | Demo PC roster, capacity, skill tags, PTO arrays, historical lead/support counts |
| `src/intake/demoAarpParser.js` | AARP demo fallback profile |
| `src/intake/summarizer.js` | Intake summary formatting |
| `src/qa/runQaTask.js` | QA agent workflow and LLM Q&A routing |
| `src/qa/qaEngine.js` | QA review checks and issue scoring |
| `parser_server/parse_file.py` | FastAPI backend, file parsers, Azure OpenAI extraction, backend guardrails |
| `parser_server/test_parse_contract.py` | Backend extraction/normalization regression tests |
| `tests/intake-regression.test.js` | Frontend/intake recommendation regression tests |

## How to read the implementation from start to finish

If you are new to the repo and want to understand the full system as if you wrote it, follow this path:

1. **Start with the UI shell:** open `src/AgentDesk.jsx`.
   - `AGENT_CONFIG` defines the three visible agents and their starter prompts.
   - `handleFiles` creates/updates the active session and stores uploaded files.
   - `handleSendMessage` appends the user message, calls `callAgentAPI`, then appends the assistant response.
   - `callAgentAPI` dispatches to `runIntakeTask`, `runQaTask`, or the scoring demo stub.
   - `ensureSuggestedPrompts`, `outputAwarePrompts`, and `extractSuggestedPrompts` control prompt chips.
   - `editablePromptDraft` makes placeholder prompts fill the text box instead of sending.
2. **Follow the intake orchestrator:** open `src/intake/runIntakeTask.js`.
   - `runIntakeTask` is the main entry point for intake chat requests.
   - It parses uploaded files, builds a profile, applies user overrides, defaults demo dates, scores complexity, detects risks, and recommends a PC.
   - Direct actions such as recommend, score complexity, and show risks are handled locally by the Assignment Agent.
   - Custom questions go to `answerCustomIntakeQuestion` through the backend.
3. **Follow extraction and backend calls:** open `src/intake/llmClient.js`.
   - `extractWithIngestionApi` sends uploaded files to backend `/extract-profile`.
   - `answerCustomIntakeQuestion` sends grounded chat context to backend `/chat`.
   - `normalizeExtractedProfile` protects the frontend from malformed provider output.
4. **Follow the backend:** open `parser_server/parse_file.py`.
   - `parse_file` dispatches to PDF, Word, Excel, CSV, TXT parsers.
   - `/extract-profile` parses files, calls Azure OpenAI GPT, validates the extraction, enriches fields, and returns the profile.
   - `/chat` and `/qa-chat` call Azure OpenAI GPT for grounded natural-language answers.
   - `validate_intake_extraction_contract`, `validate_profile_contract`, and `enrich_intake_profile` enforce backend guardrails.
5. **Follow assignment scoring:** open `src/intake/rulesEngine.js`.
   - `normalizeProfile` canonicalizes markets, request type, opportunity type, product, and network adequacy scope.
   - `scoreComplexity` calculates complexity level.
   - `detectRisks` flags special handling and risk conditions.
   - `recommendPC` filters and scores the PC roster.
6. **Follow source data:** open `src/intake/referenceData.js`.
   - `PC_ROSTER` is the demo representation of PC level, capsule, capacity, active projects, average complexity, skill tags, history, and PTO.
   - PTO is in each PC's `p` array.
7. **Follow tests:** open `tests/intake-regression.test.js` and `parser_server/test_parse_contract.py`.
   - These tests capture the high-risk behavior that should not regress.

## End-to-end request paths

### Recommend a Proposal Consultant

```text
AgentDesk.jsx
  handleSendMessage()
  callAgentAPI("intake")
    -> runIntakeTask()
      -> parseUploadedFiles()
      -> buildProfile()
        -> extractWithIngestionApi()
          -> FastAPI /extract-profile
            -> parse_file()
            -> extract_intake_profile_with_azure()
            -> validate_intake_extraction_contract()
            -> enrich_intake_profile()
      -> normalizeProfile()
      -> applyDemoDateDefaults()
      -> scoreComplexity()
      -> detectRisks()
      -> recommendPC()
      -> formatRecommendation()
```

### Ask a custom intake question

```text
AgentDesk.jsx
  handleSendMessage()
  callAgentAPI("intake")
    -> runIntakeTask()
      -> build profile / score / recommend
      -> answerCustomIntakeQuestion()
        -> FastAPI /chat
          -> answer_intake_question()
          -> Azure OpenAI GPT
```

### Run QA

```text
AgentDesk.jsx
  callAgentAPI("qa")
    -> runQaTask()
      -> parseUploadedFiles()
      -> runQaReview()
      -> formatQaReview()
```

### Ask a custom QA question

```text
AgentDesk.jsx
  callAgentAPI("qa")
    -> runQaTask()
      -> runQaReview()
      -> answerCustomQaQuestion()
        -> FastAPI /qa-chat
          -> answer_qa_question()
          -> Azure OpenAI GPT
```

## Important data shapes

### Extracted intake profile

```js
{
  client: "AARP",
  broker: "WTW",
  requestType: "RFR / Renewal Request",
  planYear: "2027",
  dueDate: "2026-07-08",
  markets: ["Mid-Atlantic", "California"],
  businessLine: "Multi-market",
  opportunityType: "Renewal",
  product: "Fully insured medical",
  primaryWorkType: "Renewal",
  networkAdequacyScope: "mentioned-only",
  estimatedResponseItems: 95,
  questionCountRationale: "..."
}
```

### PC roster entry

```js
{
  n: "Jemalle Hebron",        // name
  l: 4,                       // PC level
  c: "Capsule I",             // capsule
  d: "Melody Dennis",         // director/capsule lead source label; hidden in UI
  cap: 12,                    // capacity score; lower means less loaded
  a: 1,                       // active project count
  avg: 3,                     // average complexity
  s: ["consulting", "..."],   // skill/market/product tags
  h: { lead: 15, support: 4 },// historical lead/support usage
  p: [["2026-06-24", "2026-06-26", "Jemalle - PTO"]]
}
```

### Recommendation result

`recommendPC()` returns:

```js
{
  status: "recommended",
  recommended: { name, level, capsule, score, scoreBreakdown, matchedSkills, ptoConflicts },
  support: { ... } | null,
  alternatives: [{ ... }],
  eligibleLevels: [3, 4],
  requestedTags: ["consulting", "multi-state"],
  marketTags: ["ca-large-strategic", "mid-atlantic"],
  assignmentWindow: { start, end, ptoWindowUsed },
  excludedLogic: []
}
```

## Backend API

The backend is a Python FastAPI app located at:

```text
parser_server/parse_file.py
```

It exposes:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Reports backend health and LLM configuration status |
| `POST /extract` | Parses uploaded files and returns raw extracted text |
| `POST /extract-profile` | Parses uploaded files, calls Azure OpenAI GPT, validates the extracted profile |
| `POST /chat` | Answers custom intake questions using the extracted profile, recommendation context, and document text |
| `POST /qa-chat` | Answers custom QA questions using QA review context and document text |

Local backend command:

```powershell
cd parser_server
python -m uvicorn parse_file:app --host 127.0.0.1 --port 8000
```

## LLM routing and security

All LLM calls are routed through the backend. The browser never calls Azure OpenAI directly and never receives the Azure OpenAI key.

```text
React frontend
  -> FastAPI backend
    -> Azure OpenAI GPT deployment
```

Backend environment variables:

```env
AZURE_OPENAI_ENDPOINT=<azure-openai-endpoint>
AZURE_OPENAI_DEPLOYMENT=<gpt-deployment-name>
AZURE_OPENAI_API_KEY=<secret>
AZURE_OPENAI_API_VERSION=<api-version>
```

Frontend environment variable:

```env
VITE_INGESTION_API_URL=https://<backend-host>/extract-profile
```

The frontend derives `/chat`, `/qa-chat`, and `/extract` from the same backend URL.

## Single-host deployment option

The app can be hosted as one Azure App Service if desired:

1. Build the React app with `npm run build`.
2. Serve the generated `dist/` static files from the FastAPI service.
3. Keep API routes and static frontend under one domain.
4. Store Azure OpenAI credentials only in backend App Service settings.

This avoids needing a separate frontend host and backend host. A separate static frontend host is still possible, but not required.

## Intake and assignment workflow

```mermaid
flowchart TD
    A[Upload source file] --> B[Parse file text]
    B --> C[LLM extracts intake profile]
    C --> D[Backend validates extraction contract]
    D --> E[Frontend canonicalizes markets, products, request type]
    E --> F{Critical fields missing?}
    F -->|Yes| G[Ask user to provide missing info or proceed]
    F -->|No| H[Score complexity]
    G --> H
    H --> I[Detect risks and special routing]
    I --> J{Blocked workflow?}
    J -->|Network Adequacy primary| K[Route to separate workflow]
    J -->|National Accounts Renewal| L[Route to BOB/preassignment confirmation]
    J -->|Director consult required| M[Route to Director/huddle]
    J -->|Normal assignment| N[Build eligible PC pool]
    N --> O[Filter by PC level and market alignment]
    O --> P[Score skills, capacity, workload, PTO, history]
    P --> Q[Select lead PC]
    Q --> R[Select support PC when complexity/multi-market/volume requires it]
    R --> S[Render recommendation card]
```

## Profile extraction fields

The extraction flow builds a profile with fields such as:

- client/group
- broker/advisor
- request type
- plan year
- intake date
- due date
- markets/regions
- business line
- opportunity type
- product/funding type
- primary work type
- network adequacy scope
- response areas/sheets
- compliance topics
- required attachments
- literal question marks
- estimated response items
- question count rationale
- classification evidence

## Critical classification guardrails

The app now treats these as critical for recommendation quality:

- market/location
- business type/line
- opportunity type
- request type
- product/funding type

If these are missing or weak, the Intake & Assignment Agent asks the user to update the missing fields or proceed with available information.

Placeholder prompt chips such as:

```text
Update business line to [actual business type]
```

populate the chat composer instead of sending immediately, so the user can type the actual value.

## Network adequacy guardrail

Network adequacy is only treated as the primary workflow when the document indicates that network adequacy, geo analysis, or census analysis is the assignment scope.

If a renewal/RFR file merely contains a network adequacy question, it remains:

```text
requestType: RFR / Renewal Request
primaryWorkType: Renewal
networkAdequacyScope: mentioned-only
```

This guardrail exists in both backend enrichment and frontend normalization so different LLM outputs cannot accidentally block normal assignment.

## Complexity scoring

Complexity is scored in `src/intake/rulesEngine.js` using:

| Factor | Meaning |
|---|---|
| Content complexity | Signals such as compliance-heavy content, underwriting/rates, SME involvement, custom analysis |
| Volume score | Estimated response-item count, not only literal question marks |
| Opportunity score | Renewal, expansion, new business, public sector, at-risk, etc. |
| Additional factors | Multi-market breadth, urgency, strategic/unique complexity, hardcopy/binder requirements |

The final level is rounded to a 1-5 complexity level.

## Recommendation scoring

The Assignment Agent selects from `PC_ROSTER` in `src/intake/referenceData.js`.

Candidate scoring includes:

| Scoring input | Source |
|---|---|
| PC level fit | Roster level and complexity level mapping |
| Skill/market match | Skill tags in roster mapped to request profile |
| Capacity | `cap` value on PC roster entry, derived from capacity source |
| Active workload | `a` value on PC roster entry |
| Average complexity | `avg` value on PC roster entry |
| PTO conflicts | `p` array on PC roster entry |
| Historical lead/support usage | `h.lead` and `h.support` values |

The app treats lower capacity scores as less loaded. PTO is evaluated from intake date through due date. For demo purposes, if dates are missing, intake date defaults to the current date and due date defaults to three weeks later.

## PTO storage

PTO is stored in `src/intake/referenceData.js` on each Proposal Consultant object in the `p` array:

```js
p: [["2026-06-24", "2026-06-26", "Jemalle - PTO"]]
```

Each PTO row is:

```text
[start date, end date, label]
```

The recommender checks whether any PTO range overlaps the assignment window.

## Recommendation output

The recommendation card includes:

- recommended Proposal Consultant
- one-line reason
- fit score and nearest comparison
- classification inputs used
- support PC if needed
- excluded scoring inputs if any
- dates
- rationale for choosing the selected PC
- factors considered
- alternate PCs with one-line reasons
- suggested next prompts

The recommendation is intended to be stable and explainable. The LLM does not choose the PC directly.

## Suggested prompt behavior

Suggested prompts are generated from the response context. They are designed to guide the user to the next useful action:

- compare top candidates
- explain complexity
- explain PTO/availability impact
- update missing classification fields
- flag risks
- summarize content

Prompt chips with placeholders fill the chat input instead of sending immediately. This prevents accidental messages like `Update business line to [actual business type]`.

## Source documents used for validation

The project includes validation/source documents under `source_files/`.

### Intake and assignment sources

| Source document | Purpose in validation |
|---|---|
| `source_files/ID 28 - PC Assignment Guidelines (updated JAN 2026).docx` | Assignment guidelines, market routing, PC level expectations, Director/huddle rules |
| `source_files/ID 28 - Intake & Assignment Job Aid (Updated January 2026) (1).docx` | Intake process, assignment communication, workflow expectations |
| `source_files/ID 27 - CMAT Proposal Consultants - Skill Matrix.xlsx` | PC skill, market, product, and work-type matching |
| `source_files/ID 25 - Skill Level Match for 2026 CMAT Work 052926.xlsx` | Historical lead/support counts and complexity calibration |
| `source_files/ID 24 - At-A-Glance Capacity 052726.xlsx` | Capacity score and active workload snapshot |
| `source_files/ID 17 - PTO Calendar Data 2026.xlsx` | PTO conflict validation |
| `source_files/ID 4 - Proposal Assignment Complexity Calculator.pdf.docx` | Complexity level scoring reference |
| `source_files/ID 4 - Intake & Assignment Guide Feb 2023.docx` | Legacy/backup intake guidance |
| `source_files/ID 4 - Large-Strategic Process.docx` | Large/strategic workflow context |
| `source_files/CMAT Input Inventory.xlsx` | Source inventory and traceability |

### Example intake files

| Example document | Purpose |
|---|---|
| `source_files/Example_docs/AARP - 2027 RFR - Kaiser.xlsx` | Primary AARP renewal demo and regression file |
| `source_files/Example_docs/Garney_2027_RFP_Questionnaire (1).xlsx` | RFP questionnaire behavior |
| `source_files/Example_docs/Jason Pharmaceuticals, Inc. (Medifast) RFP.xlsx` | Medical marketing/RFP parsing |
| `source_files/Example_docs/Oil Changers Valvoline - Medical Marketing RFP 06032026.xlsx` | Market/product parsing |
| `source_files/Example_docs/Aon_BenX_2026_Medical_RFI-_Responsive_Upload_012225.xlsx` | RFI/workbook parsing |
| `source_files/Example_docs/2026_Kaiser_CIS Trust RFP.docx` | Word-document parsing |
| `source_files/Example_docs/KPCA_2026_Cov_CA_Indiv_Final_submission_extract_043025.docx` | California/source text parsing |

### QA validation sources

| Source document | Purpose |
|---|---|
| `source_files/QA Agent files/ID 7 - QA Step-by-Step and Guidelines.docx` | QA process behavior |
| `source_files/QA Agent files/ID 7 - QA and Proofreading Overview.docx` | QA/proofreading expectations |
| `source_files/QA Agent files/ID 20 - PROC - QA Step-by-Step and Guidelines.docx` | QA process reference |
| `source_files/QA Agent files/ID 20 - KP style guide + citations guide 3-13-26.pdf` | Style/citation reference |
| `source_files/QA Agent files/ID 20 - JA - QA and Proofreading Overview.docx` | QA overview reference |
| `source_files/QA Agent files/ID 29 - AARP - 2027 RFR - Kaiser_QA_DRAFT.xlsx` | QA draft example |
| `source_files/QA Agent files/ID 29 - AARP - 2027 RFR - Kaiser 6.1.26 FINAL.xlsx` | QA final example |
| `source_files/QA Agent files/ID 29 - RSI RFR 2027 - Kaiser Response.docx` | QA response example |
| `source_files/QA Agent files/ID 29 - Republic Services BB QA 052226.docx` | QA reviewed response |
| `source_files/QA Agent files/ID 29 - FEHB_PSHB 2027 Ongoing OPM Initiatives Questionnaire_SS_DRAFT.docx` | FEHB/PSHB draft review |
| `source_files/QA Agent files/ID 29 - FEHB Kaiser Permanente - Volume 1(b) - OPM Initiatives.docx` | FEHB response example |

## Automated validation

The repo includes automated checks for important behavior:

| Test file | Coverage |
|---|---|
| `tests/intake-regression.test.js` | Market/product separation, missing-field prompt gating, recommendation rationale, network adequacy guardrail, AARP/Jemalle PTO behavior, Colorado alignment |
| `parser_server/test_parse_contract.py` | Backend extraction contract validation, market/product correction, provider normalization, Anthropic adapter shape |

Run frontend tests:

```powershell
npm.cmd test
```

Run backend tests:

```powershell
python -m unittest discover -s parser_server -p test_*.py
```

Run frontend build:

```powershell
npm.cmd run build -- --clearScreen false
```

Compile backend:

```powershell
python -m py_compile parser_server\parse_file.py
```

## Local run commands

Frontend:

```powershell
npm.cmd install
npm.cmd run dev
```

Backend:

```powershell
cd parser_server
python -m pip install -r requirements.txt
python -m uvicorn parse_file:app --host 127.0.0.1 --port 8000
```

## Hosting notes

The current backend is Python FastAPI, not Node.js. Node.js is only used for React/Vite development and build tooling. The project can still be hosted as a single web application by serving React `dist/` from the FastAPI app and keeping API routes on the same host.

Recommended secure hosting pattern:

```text
Browser
  -> React static files
  -> FastAPI backend routes
  -> Azure OpenAI GPT
```

Keep all Azure OpenAI credentials in backend environment settings only.

## Current limitations and assumptions

- The PC roster, capacity, skill tags, historical workload, and PTO are represented as curated demo data in `src/intake/referenceData.js`.
- The LLM extraction output is validated and normalized, but the Assignment Agent remains the source of truth for recommendation scoring.
- The default LLM route is GPT through Azure OpenAI. Anthropic adapter support exists in the backend for comparison/testing, but the UI defaults to GPT.
- For demo purposes, missing intake/due dates are shown as an intake date of today and a due date three weeks later.
- Human review is still required for production assignment decisions.
