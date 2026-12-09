# CMAT AI Assistant Client Workflow

## Purpose

The CMAT AI Assistant helps intake teams review RFP/RFI/RFR files, extract assignment details, identify missing classification information, estimate proposal complexity, check routing rules, and recommend a Proposal Consultant with clear rationale.

The LLM reads and explains documents. The Assignment Agent applies controlled CMAT assignment logic for scoring, routing, PTO/capacity checks, and recommendation output.

## Executive workflow

```text
+---------------------------+
| 1. Upload RFP/RFI/RFR     |
| User-provided local files |
+-------------+-------------+
              |
              v
+---------------------------+
| 2. Parse document text    |
| React/Vite + FastAPI      |
| src\intake\fileParser.js |
| parser_server\parse_file.py |
+-------------+-------------+
              |
              v
+---------------------------+
| 3. Extract intake profile |
| Azure OpenAI via backend  |
| parser_server\parse_file.py |
+-------------+-------------+
              |
              v
+---------------------------+
| 4. Validate fields        |
| market, business line,    |
| opportunity, request type,|
| product/funding           |
| src\intake\rulesEngine.js |
+-------------+-------------+
              |
              v
+-------------------------------+
| Enough assignment data?       |
+--------------+----------------+
               |
       +-------+-------+
       |               |
       v               v
+-------------+  +----------------------+
| Ask user for|  | Score complexity     |
| missing data|  | and detect risks     |
+------+------+  +----------+-----------+
       |                    |
       +----------+---------+
                  v
+-------------------------------+
| Apply routing rules           |
| Network adequacy, BOB,        |
| Director/huddle handling      |
+--------------+----------------+
               |
       +-------+-------+
       |               |
       v               v
+-------------+  +----------------------+
| Return      |  | Evaluate PC pool     |
| routing     |  | skills, level, PTO,  |
| guidance    |  | capacity, history    |
+-------------+  +----------+-----------+
                             |
                             v
                 +----------------------+
                 | Return lead PC,      |
                 | support PC if needed,|
                 | alternates, rationale|
                 +----------------------+
```

## Technology architecture

```text
+------------------+        +----------------------+        +-------------------+
| Browser          | -----> | Python FastAPI       | -----> | Azure OpenAI GPT  |
| React + Vite     |        | parser_server API    |        | backend-only keys |
| src\AgentDesk.jsx |       | parse_file.py        |        +-------------------+
+--------+---------+        +----------+-----------+
         |                             |
         v                             v
+------------------+        +----------------------+
| Assignment Agent |        | File parsers         |
| rulesEngine.js   |        | pdfplumber, docx,    |
| runIntakeTask.js |        | openpyxl, CSV/TXT    |
+------------------+        +----------------------+
```

## Security and hosting workflow

```text
+----------------------+      +-----------------------+      +-------------------+
| React frontend       | ---> | FastAPI backend       | ---> | Azure OpenAI GPT  |
| No LLM secrets       |      | Stores env secrets    |      | GPT deployment    |
+----------------------+      +-----------------------+      +-------------------+
```

Security principles:

- Azure OpenAI keys stay on the backend only.
- The browser never calls Azure OpenAI directly.
- Frontend uses only `VITE_INGESTION_API_URL` to reach the backend.
- Local `.env` files, backend secrets, generated outputs, and `source_files\` are excluded by `.gitignore`.

## Files planned for push

```text
.
|-- .env.example
|-- .gitignore
|-- README.md
|-- index.html
|-- package.json
|-- package-lock.json
|-- docs
|   |-- ai-agent-handoff.md
|   |-- FINAL-workflow.md
|   |-- flow-diagrams-with-sources.md
|   |-- intake-assignment-workflow.md
|-- parser_server
|   |-- parse_file.py
|   |-- requirements.txt
|   |-- test_parse_contract.py
|-- public
|   |-- favicon.svg
|   |-- image.png
|-- src
|   |-- AgentDesk.jsx
|   |-- main.jsx
|   |-- intake
|   |   |-- config.js
|   |   |-- demoAarpParser.js
|   |   |-- fileParser.js
|   |   |-- llmClient.js
|   |   |-- referenceData.js
|   |   |-- rulesEngine.js
|   |   |-- runIntakeTask.js
|   |   |-- summarizer.js
|   |-- qa
|   |   |-- qaEngine.js
|   |   |-- runQaTask.js
|-- tests
|   |-- intake-regression.test.js
```

## Files intentionally not pushed

```text
.
|-- node_modules\
|-- dist\
|-- .vite\
|-- .env
|-- .env.*
|-- parser_server\.env
|-- parser_server\.env.*
|-- __pycache__\
|-- .pytest_cache\
|-- .mypy_cache\
|-- .ruff_cache\
|-- .venv\
|-- venv\
|-- env\
|-- coverage\
|-- htmlcov\
|-- source_files\
|-- *.log
|-- *.tmp
|-- *.temp
|-- *.pid
|-- *.sqlite
|-- *.sqlite3
|-- *.db
|-- .DS_Store
|-- Thumbs.db
|-- desktop.ini
|-- .vscode\
|-- .idea\
```

## Validation evidence

| Validation area | Automated check |
|---|---|
| Market/product separation | `tests\intake-regression.test.js` |
| Missing classification prompts | `tests\intake-regression.test.js` |
| Recommendation rationale formatting | `tests\intake-regression.test.js` |
| Network adequacy guardrail | `tests\intake-regression.test.js`, `parser_server\test_parse_contract.py` |
| AARP PTO behavior | `tests\intake-regression.test.js` |
| Colorado market alignment | `tests\intake-regression.test.js` |
| Backend extraction contract | `parser_server\test_parse_contract.py` |

## Client-facing summary

The CMAT AI Assistant combines secure document extraction, validated assignment guardrails, source-backed complexity scoring, PTO/capacity checks, and explainable recommendation output. The branch is prepared without publishing the local `source_files\` validation folder.
