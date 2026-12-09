# AI Agent Handoff Guide

This document is for any AI coding agent taking over this repository.

## Current project state

- Frontend: React + Vite.
- Backend: Python FastAPI in `parser_server\parse_file.py`.
- Default LLM route: Azure OpenAI GPT through backend only.
- UI model switch: removed. Frontend calls GPT by default.
- Recommendation owner: Assignment Agent logic in `src\intake\rulesEngine.js` and `src\intake\runIntakeTask.js`.
- LLM role: extract structured profile data and answer custom grounded questions. Do not let the LLM directly choose the Proposal Consultant.
- `source_files\` is local validation material and is intentionally ignored/not pushed.

## Start here

```text
README.md
  -> docs\intake-assignment-workflow.md
  -> docs\FINAL-workflow.md
  -> docs\flow-diagrams-with-sources.md
  -> src\AgentDesk.jsx
  -> src\intake\runIntakeTask.js
  -> src\intake\rulesEngine.js
  -> src\intake\referenceData.js
  -> parser_server\parse_file.py
```

## Non-negotiable behavior

1. Keep Azure OpenAI secrets backend-only.
2. Do not put API keys in frontend code or frontend `.env` files.
3. Do not commit `.env.local`, `parser_server\.env`, or `source_files\`.
4. Keep direct PC assignment decisions in the Assignment Agent, not the LLM.
5. Preserve missing critical classification prompts before recommendation unless the user explicitly proceeds.
6. Preserve network adequacy guardrail: incidental network adequacy mentions in renewal/RFR files must not block normal assignment.
7. Preserve PTO/capacity explanation in recommendation logic.
8. Preserve source-backed behavior in code/tests, but keep source workbooks/documents local unless explicitly approved.

## File responsibilities

| File | Purpose |
|---|---|
| `src\AgentDesk.jsx` | UI, sessions, uploads, prompt chips, composer behavior |
| `src\intake\runIntakeTask.js` | Intake orchestration, prompts, user overrides, recommendation text |
| `src\intake\rulesEngine.js` | Normalization, complexity, risks, special routing, PC scoring |
| `src\intake\referenceData.js` | Curated demo PC roster, capacity, PTO, history, skill tags |
| `src\intake\llmClient.js` | Backend API requests and frontend-side profile validation |
| `src\intake\fileParser.js` | Browser file parsing and `xlsx` lazy loading |
| `parser_server\parse_file.py` | FastAPI endpoints, backend parsers, Azure OpenAI calls, extraction validation |
| `tests\intake-regression.test.js` | Frontend/intake regression coverage |
| `parser_server\test_parse_contract.py` | Backend extraction contract tests |
| `.gitignore` | Keeps dependencies, builds, secrets, caches, and `source_files\` out of Git |

## Validation commands

Run these after behavior changes:

```powershell
npm.cmd test
python -m unittest discover -s parser_server -p test_*.py
python -m py_compile parser_server\parse_file.py
npm.cmd run build -- --clearScreen false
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

Health check:

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:8000/health"
```

## Do not accidentally commit

`.gitignore` excludes:

- `node_modules\`
- `dist\`
- `.env`, `.env.*`, except `.env.example`
- `parser_server\.env`
- Python caches and virtual environments
- logs/temp/db files
- `source_files\`

Before pushing, confirm no secrets or local validation documents are staged.
