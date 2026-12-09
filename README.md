# Kaiser Permanente · CMAT AI Assistant

This repo contains a React/Vite frontend and Python FastAPI backend for the CMAT AI Assistant demo.

For the full start-to-finish explanation of the workflow, architecture, technology stack, source documents, validation rules, hosting model, and runtime behavior, read:

```text
docs/intake-assignment-workflow.md
```

For a client-ready workflow submission with professional flowcharts and validation references, read:

```text
docs/FINAL-workflow.md
```

For visual flowcharts with source files shown beside each step, read:

```text
docs/flow-diagrams-with-sources.md
```

For a takeover guide that lets another AI agent continue work quickly, read:

```text
docs/ai-agent-handoff.md
```

## Quick start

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

## Backend secrets

Keep Azure OpenAI credentials in backend environment only:

```env
AZURE_OPENAI_ENDPOINT=<azure-openai-endpoint>
AZURE_OPENAI_DEPLOYMENT=<gpt-deployment-name>
AZURE_OPENAI_API_KEY=<secret>
AZURE_OPENAI_API_VERSION=<api-version>
```

Do not put LLM keys in frontend `.env` files.
