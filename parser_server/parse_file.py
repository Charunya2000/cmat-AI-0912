"""
CMAT File Parser — Python backend utility
Parses PDF, DOCX, XLSX, CSV, and TXT files and returns extracted text.

Usage (standalone):
  python parse_file.py path/to/file.pdf

Usage (as a FastAPI endpoint):
  uvicorn parse_file:app --reload --port 8000
  Then set VITE_INGESTION_API_URL=http://localhost:8000/extract in your .env

Install dependencies:
  pip install pdfplumber python-docx python-pptx openpyxl pillow pytesseract fastapi uvicorn python-multipart
"""

import sys
import io
import os
import json
import urllib.request
import urllib.error
import re
import hashlib
import shutil
import time
from pathlib import Path
from typing import Any, Iterator

from storage import persist_document_artifacts, storage_status

# Frontend may run in a browser, Azure App Service, or VS Code Simple Browser/webview.
ALLOWED_CORS_ORIGIN_REGEX = (
    r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$"
    r"|^https://.*\.azurewebsites\.net$"
    r"|^vscode-webview://.*$"
)

# Lightweight in-memory scoring context cache (per backend process).
# Keeps follow-up scoring prompts small and fast.
SCORING_CONTEXT_CACHE: dict[str, dict[str, Any]] = {}
RUBRIC_RESULT_CACHE: dict[str, dict[str, Any]] = {}
RUBRIC_SCORING_CACHE_VERSION = "rubric-score-v15-temp-point-three-readability-refresh"
SCORING_MODEL_TEMPERATURE = 0.3
SCORING_CONTEXT_TTL_SECONDS = 60 * 60 * 6
RUBRIC_SCORING_MAX_TOKENS = 8192
RUBRIC_SCORING_TIMEOUT_SECONDS = 240
RUBRIC_COMPACT_RETRY_TIMEOUT_SECONDS = 180


class PasswordRequiredError(Exception):
    pass


class PasswordInvalidError(Exception):
    pass

# ── Core parsers ─────────────────────────────────────────────────────────────

def parse_pdf(file_bytes: bytes, password: str | None = None) -> str:
    """Extract text from a PDF using pdfplumber (handles tables + text well)."""
    import pdfplumber
    text_parts = []
    open_kwargs = {"password": password} if password else {}
    with pdfplumber.open(io.BytesIO(file_bytes), **open_kwargs) as pdf:
        for i, page in enumerate(pdf.pages):
            page_text = page.extract_text() or ""
            tables = page.extract_tables()
            table_text = ""
            for table in tables:
                for row in table:
                    cleaned = [str(cell or "").strip() for cell in row]
                    table_text += " | ".join(cleaned) + "\n"
            text_parts.append(f"## Page {i+1}\n{page_text}\n{table_text}".strip())
    return "\n\n".join(text_parts)


def parse_docx(file_bytes: bytes) -> str:
    """
    Extract text from a Word document (.docx).

    Tries two strategies in order:

    1. Tables — reuses the same _find_qa_header_row logic as parse_xlsx.
       If a table contains a cell with exactly 'Question', its rows are emitted
       as labelled Q/Response blocks (multiple Response columns supported).

    2. Paragraphs — detects questions by:
         • Numbered prefix  (1. / 1) / Q1. / Q1:)
         • Explicit label   (Question:)
         • Bold formatting  (entire paragraph is bold)
       Paragraphs that follow a question are accumulated as the response.
       Lines beginning with '*Response:', 'MA Response:', etc. start a new
       named response bucket exactly as in the Excel format.

    Output format matches parse_xlsx:
        ---
        Q1: <question>
        MA Response: <value>
        GA Response: <value>
        ---
        Q2: ...

    Falls back to a plain-text dump if no Q/A structure is detected.
    """
    from docx import Document

    doc = Document(io.BytesIO(file_bytes))
    sections = []

    # ── Paragraph classification helpers ─────────────────────────────────────

    def _is_heading(para) -> bool:
        return para.style.name.lower().startswith("heading")

    def _style_has_numpr(style) -> bool:
        """Walk the style inheritance chain looking for w:numPr.

        'L1-numbered' may inherit its numbering from a parent style such as
        'List Number'; checking only the immediate style element misses this.
        """
        visited: set = set()
        s = style
        while s is not None:
            sid = getattr(s, "style_id", id(s))
            if sid in visited:
                break
            visited.add(sid)
            try:
                if s.element is not None and "w:numPr" in s.element.xml:
                    return True
            except Exception:
                pass
            s = getattr(s, "base_style", None)
        return False

    def _is_answer_para(para) -> bool:
        """Return True for known answer/response style names."""
        style_lower = para.style.name.lower()
        return any(kw in style_lower for kw in ("answer", "response style", "r.io answer"))

    def _get_list_num_fmt(para) -> str:
        """Return the Word numFmt value ('decimal', 'bullet', etc.) for this paragraph.

        Reads from the document's numbering.xml via the numId in the paragraph or
        its style chain.  Returns '' when the format cannot be determined.
        """
        try:
            num_id = ilvl = None
            for xml_src in [para._p.xml] + (
                [para.style.element.xml] if para.style.element is not None else []
            ):
                nm = re.search(r'w:numId\s+w:val="(\d+)"', xml_src)
                if nm and nm.group(1) != "0":
                    num_id = nm.group(1)
                    im = re.search(r'w:ilvl\s+w:val="(\d+)"', xml_src)
                    ilvl = int(im.group(1)) if im else 0
                    break
            if num_id is None:
                return ""
            nb_part = para.part.numbering_part
            if nb_part is None:
                return ""
            nb_xml = nb_part._element.xml
            abs_m = re.search(
                rf'<w:num\b[^>]*w:numId="{num_id}"[^>]*>.*?<w:abstractNumId\s+w:val="(\d+)"',
                nb_xml, re.DOTALL,
            )
            if not abs_m:
                return ""
            abs_id = abs_m.group(1)
            abs_block = re.search(
                rf'<w:abstractNum\b[^>]*w:abstractNumId="{abs_id}"[^>]*>(.*?)</w:abstractNum>',
                nb_xml, re.DOTALL,
            )
            if not abs_block:
                return ""
            lvl_m = re.search(
                rf'<w:lvl\b[^>]*w:ilvl="{ilvl}"[^>]*>(.*?)</w:lvl>',
                abs_block.group(1), re.DOTALL,
            )
            if not lvl_m:
                return ""
            fmt_m = re.search(r'<w:numFmt\s+w:val="([^"]+)"', lvl_m.group(1))
            return fmt_m.group(1).lower() if fmt_m else ""
        except Exception:
            return ""

    def _list_ilvl(para) -> int:
        """Return the list indent level (0 = top-level) or -1 if not determinable."""
        im = re.search(r'w:ilvl\s+w:val="(\d+)"', para._p.xml)
        return int(im.group(1)) if im else -1

    def _is_list_para(para) -> bool:
        """Detect Word auto-numbered QUESTION paragraphs only.

        Checks in order:
          1. Known answer/response style       → False (never a question)
          2. Pure bullet style (no "number")   → False (response sub-item)
          3. Explicit question style names     → True (only if typed number present)
          4. numFmt from numbering XML:
               bullet / none                  → False (response sub-item)
               decimal / lowerLetter / etc.   → True  (numbered question)
          5. Indent level > 0 in para XML     → False (sub-item, not a question)
          6. Generic list/numbered style name keywords
          7. Inline numPr
          8. Inherited numPr via style chain
          9. Hanging indent
        """
        style_lower = para.style.name.lower()
        # Step 1 — known non-question styles
        if _is_answer_para(para):
            return False
        # Step 2 — pure bullet style is never a numbered question list
        if "bullet" in style_lower and "number" not in style_lower:
            return False
        # Step 3 — explicit question style families; require typed number prefix
        if any(kw in style_lower for kw in ("question", "r.io question")):
            text = (para.text or "").strip()
            if re.match(r"^(\d+[.):\s]|Q\d)", text, re.IGNORECASE):
                return True
        # Step 4 — read actual numFmt from numbering.xml
        num_fmt = _get_list_num_fmt(para)
        if num_fmt in ("bullet", "none"):
            return False        # bullet list → response content
        if num_fmt:             # decimal, lowerLetter, upperRoman, etc.
            return True
        # Step 5 — sub-items (ilvl > 0) are response content, not questions
        ilvl = _list_ilvl(para)
        if ilvl > 0:
            return False
        # Step 6 — generic list/numbered style name keywords (excluding bullet)
        if any(kw in style_lower for kw in ("list", "number", "numbered")):
            return True
        # Step 7 — inline numPr override on the paragraph
        if "w:numPr" in para._p.xml:
            return True
        # Step 8 — inherited numPr anywhere in the style chain
        if _style_has_numpr(para.style):
            return True
        # Step 9 — hanging indent set by Word on all auto-numbered list items
        try:
            fi = para.paragraph_format.first_line_indent
            if fi is not None and fi < 0:
                return True
        except Exception:
            pass
        return False

    def _para_to_md(para) -> str:
        """Convert a paragraph to markdown, preserving bold and italic run formatting."""
        parts = []
        for run in para.runs:
            t = run.text
            if not t:
                continue
            if run.bold and run.italic:
                parts.append(f"***{t}***")
            elif run.bold:
                parts.append(f"**{t}**")
            elif run.italic:
                parts.append(f"*{t}*")
            else:
                parts.append(t)
        return "".join(parts).strip()

    def _looks_like_typed_number(text: str) -> bool:
        """Typed prefix: '1.', '1)', '1:', 'Q1.', 'Q1:', 'Question:'."""
        return bool(re.match(r"^\s*(?:\d+[.):](?=\s|$)|Q\d*\s*[.):)](?=\s|$)|\bquestion\s*:)", text, re.IGNORECASE))

    def _looks_like_question_text(text: str) -> bool:
        # Normalize common list prefixes so bullet prompts like
        # "- Describe..." or "a) Provide..." can be detected as questions.
        normalized = re.sub(r"^\s*(?:[-*•]+|\(?[a-z0-9]+\)|[a-z0-9]+[.)])\s+", "", text, flags=re.IGNORECASE)
        if "?" in normalized:
            return True
        if normalized.rstrip().endswith(":"):
            return True
        return bool(re.match(
            r"^\s*(?:please\s+)?(?:provide|describe|explain|summari[sz]e|list|detail|indicate|state|confirm|attest|submit|upload|do\s+you|are\s+you|what|how|why|which|who|when|where)\b",
            normalized,
            re.IGNORECASE,
        ))

    def _response_line_text(para, text: str) -> str:
        if not _is_list_para(para):
            return text
        if re.match(r"^\s*(?:[-*•]|(?:\(?[a-z0-9]+\)|[a-z0-9]+[.)]))\s+", text, re.IGNORECASE):
            return text
        return f"- {text}"

    def _strip_typed_prefix(text: str) -> str:
        text = re.sub(r"^\s*(?:\d+[.):](?=\s|$)|Q\d*\s*[.):)](?=\s|$))\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"^\s*question\s*:\s*", "", text, flags=re.IGNORECASE)
        return text.strip()

    def _strip_list_prefix(text: str) -> str:
        return re.sub(r"^\s*(?:[-*•]+|\(?[a-z0-9]+\)|[a-z0-9]+[.)])\s+", "", text, flags=re.IGNORECASE).strip()

    def _looks_like_embedded_question_line(text: str) -> bool:
        stripped = _strip_list_prefix(text)
        if not stripped:
            return False
        if "?" in stripped or stripped.endswith(":"):
            return True
        return bool(re.match(
            r"^\s*(?:please\s+)?(?:provide|describe|explain|summari[sz]e|list|detail|indicate|state|confirm|attest|submit|upload|do\s+you|are\s+you|what|how|why|which|who|when|where)\b",
            stripped,
            re.IGNORECASE,
        ))

    def _is_bold(para) -> bool:
        runs = [r for r in para.runs if r.text.strip()]
        return bool(runs) and all(r.bold for r in runs)

    # Determine detection mode once upfront across all non-empty paragraphs
    non_empty = [p for p in doc.paragraphs if p.text.strip()]
    has_typed = any(_looks_like_typed_number(p.text.strip()) for p in non_empty)
    has_list  = not has_typed and any(_is_list_para(p) for p in non_empty)

    # ── Strategy 1: Tables ────────────────────────────────────────────────────
    for table in doc.tables:
        # Convert table to same tuple-of-cells format that _find_qa_header_row expects
        all_rows = [tuple(cell.text for cell in row.cells) for row in table.rows]
        result = _find_qa_header_row(all_rows)
        if result is None:
            continue

        q_idx  = result["q_idx"]
        r_cols = result["r_cols"]
        c_idx  = result["c_idx"]
        data_rows = all_rows[result["row_idx"] + 1:]

        all_indices = [q_idx] + [ci for ci, _ in r_cols] + ([c_idx] if c_idx >= 0 else [])
        max_col = max(all_indices) + 1

        lines = []
        item_num = 0
        for row in data_rows:
            cells = [_cell_str(c) for c in row]
            while len(cells) < max_col:
                cells.append("")

            question  = cells[q_idx]
            responses = [(label, cells[ci]) for ci, label in r_cols]
            comments  = cells[c_idx] if c_idx >= 0 else ""
            if _is_repeated_qa_header_row(question, responses, comments):
                continue
            if _is_section_only_qa_row(question, responses, comments):
                continue

            all_vals = [question] + [v for _, v in responses] + [comments]
            if not any(all_vals):
                continue

            item_num += 1
            block = [f"Q{item_num}: {question}" if question else f"Q{item_num}: (no question text)"]
            for label, value in responses:
                block.append(f"{label}: {value}" if value else f"{label}: (no response)")
            if c_idx >= 0:
                block.append(f"Comments: {comments}" if comments else "Comments: (none)")
            lines.append("---\n" + "\n".join(block))

        if lines:
            sections.append("\n".join(lines))

    # ── Strategy 2: Paragraphs ────────────────────────────────────────────────
    # Detection priority:
    #   1. Typed numbers  ("1.", "Q1.")  in para.text
    #   2. Word list-numbering (numPr)   — number is in formatting, not text
    #   3. Bold fallback                 — entire paragraph is bold
    # Heading-styled paragraphs are emitted as section labels and reset the
    # current question so they don't get swallowed into a response.
    qa_items: list[dict] = []   # {section, question, responses}
    current_section: str = ""
    current_q: str | None = None
    response_lines: list[str] = []

    def _flush_item() -> None:
        nonlocal current_q
        if current_q is not None:
            response_text = "\n".join(response_lines).strip()
            qa_items.append({
                "section": current_section,
                "question": current_q,
                "responses": [{"label": "Response", "value": response_text}] if response_text else [],
            })
            current_q = None
            response_lines.clear()

    for para in doc.paragraphs:
        raw_text = para.text.strip()
        if not raw_text:
            continue

        # Some exported docs embed multiple bullet prompts in one paragraph
        # separated by manual line breaks. Process each line to avoid merging
        # new questions into the prior answer.
        lines = [line.strip() for line in re.split(r"\r?\n+", raw_text) if line.strip()]
        if not lines:
            continue

        for line_idx, text in enumerate(lines):
            # Headings are paragraph-level; only consider on first line.
            if line_idx == 0 and _is_heading(para):
                _flush_item()
                current_section = text
                continue

            typed_question = _looks_like_typed_number(text)
            list_candidate = _is_list_para(para) if has_list and line_idx == 0 else False
            list_question = list_candidate and (current_q is None or _looks_like_question_text(text))
            bold_question = _is_bold(para) if line_idx == 0 and not has_typed and not has_list else False

            embedded_question = (
                current_q is not None
                and not typed_question
                and not list_question
                and not bold_question
                and _looks_like_embedded_question_line(text)
            )

            is_q = typed_question or list_question or bold_question or embedded_question

            if is_q:
                _flush_item()
                q_text = _strip_typed_prefix(text) if typed_question else _strip_list_prefix(text)
                current_q = q_text if q_text else text
            elif current_q is not None:
                response_lines.append(_response_line_text(para, text))

    _flush_item()

    if qa_items:
        lines = []
        last_section = None
        for i, item in enumerate(qa_items, 1):
            # Emit section header when it changes
            if item["section"] and item["section"] != last_section:
                lines.append(f"## {item['section']}")
                last_section = item["section"]
            block = [f"Q{i}: {item['question']}" if item["question"] else f"Q{i}: (no question text)"]
            if item["responses"]:
                for r in item["responses"]:
                    block.append(f"{r['label']}: {r['value']}" if r["value"] else f"{r['label']}: (no response)")
            else:
                block.append("Response: (no response)")
            lines.append("---\n" + "\n".join(block))
        sections.append("\n".join(lines))

    # OCR embedded images in DOCX (for scanned screenshots / rubric snapshots).
    image_ocr_lines = []
    seen_hashes: set[str] = set()
    try:
        for rel in doc.part.rels.values():
            if "image" not in str(getattr(rel, "reltype", "")):
                continue
            blob = getattr(getattr(rel, "target_part", None), "blob", None)
            if not blob:
                continue
            digest = hashlib.sha1(blob).hexdigest()
            if digest in seen_hashes:
                continue
            seen_hashes.add(digest)
            ocr_text = ocr_image_bytes(blob)
            if len(ocr_text) >= 20:
                image_ocr_lines.append(f"[OCR image text] {ocr_text}")
    except Exception:
        pass

    if image_ocr_lines:
        sections.append("## OCR Images\n" + "\n".join(image_ocr_lines))

    if sections:
        return "\n\n".join(sections)

    # ── Fallback: plain-text dump ─────────────────────────────────────────────
    parts = []
    for para in doc.paragraphs:
        if para.text.strip():
            parts.append(para.text.strip())
    for table in doc.tables:
        for row in table.rows:
            row_text = " | ".join(cell.text.strip() for cell in row.cells)
            if row_text.strip():
                parts.append(row_text)
    if image_ocr_lines:
        parts.append("## OCR Images\n" + "\n".join(image_ocr_lines))
    return "\n".join(parts)


def _normalize_header(value) -> str:
    """Lowercase, strip stars/whitespace — used for column matching."""
    return re.sub(r"[*\s]+", " ", str(value or "")).strip().lower()


def _find_col(headers: list[str], *patterns) -> int:
    """Return the first column index whose normalised header matches any pattern."""
    for i, h in enumerate(headers):
        for pat in patterns:
            if re.search(pat, h, re.IGNORECASE):
                return i
    return -1


def _cell_str(value) -> str:
    """Return a stripped string for a cell value, empty string if None."""
    return str(value).strip() if value is not None else ""


def _is_repeated_qa_header_row(question: str, responses: list, comments: str) -> bool:
    """Detect repeated table headers that appear inside a Q&A data region."""
    if _normalize_header(question) != "question":
        return False
    response_values = [_normalize_header(value) for _, value in responses]
    return any("response" in value for value in response_values) or _normalize_header(comments) == "comments"


def _is_section_only_qa_row(question: str, responses: list, comments: str) -> bool:
    """Skip short table section labels that occupy the Question column."""
    if any(_cell_str(value) for _, value in responses) or _cell_str(comments):
        return False
    q = _cell_str(question)
    if not q or "?" in q:
        return False
    if re.match(r"^please respond to the following confirmation table\b", q, re.IGNORECASE):
        return True
    words = re.findall(r"[A-Za-z0-9]+", q)
    return 0 < len(words) <= 4


def _find_qa_header_row(all_rows: list) -> dict | None:
    """
    Scan rows until a cell whose value is exactly 'Question' (case-insensitive,
    leading/trailing * and whitespace stripped) is found.

    In that same row collect:
      - q_idx   : column index of the 'Question' cell
      - r_cols  : list of (col_index, header_label) for every column whose header
                  contains the word 'response' anywhere (e.g. 'MA Response',
                  '** Response', 'GA Response')
      - c_idx   : column index of the 'Comments' cell (-1 if absent)

    Returns a dict or None if no 'Question' cell is found in any row.
    """
    for row_idx, row in enumerate(all_rows):
        q_idx = -1
        r_cols = []   # [(col_index, label), ...]
        c_idx = -1

        for col_idx, cell in enumerate(row):
            raw = _cell_str(cell)
            # Strip leading/trailing * and whitespace for exact-match checks
            stripped = re.sub(r"^[*\s]+|[*\s]+$", "", raw)
            lower = stripped.lower()

            if lower == "question":
                q_idx = col_idx
            elif "response" in lower:
                # Capture the original label (cleaned of stars) as the display name
                label = stripped if stripped else "Response"
                r_cols.append((col_idx, label))
            elif lower == "comments":
                c_idx = col_idx

        if q_idx >= 0:
            return {"row_idx": row_idx, "q_idx": q_idx, "r_cols": r_cols, "c_idx": c_idx}

    return None


def parse_xlsx(file_bytes: bytes) -> str:
    """
    Extract text from an Excel workbook.

    Scans every row looking for a cell whose value is exactly 'Question'.
    When found, that row is the header. All columns whose header contains the
    word 'response' (e.g. 'MA Response', '** Response', 'GA Response') are
    collected and each emitted as a separate labelled line per data row.
    'Comments' is also captured if present.

    Output format per row:

        ## SheetName
        ---
        Q1: <question>
        MA Response: <value>
        GA Response: <value>
        Comments: <value>
        ---
        Q2: ...

    Sheets with no exact 'Question' header fall back to a pipe-delimited dump.
    """
    import openpyxl
    wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=True)
    sections = []

    for sheet_name in wb.sheetnames:
        ws = wb[sheet_name]
        all_rows = list(ws.iter_rows(values_only=True))
        if not all_rows:
            continue

        result = _find_qa_header_row(all_rows)

        if result is not None:
            q_idx  = result["q_idx"]
            r_cols = result["r_cols"]   # [(col_idx, label), ...]
            c_idx  = result["c_idx"]
            data_rows = all_rows[result["row_idx"] + 1:]

            # Determine the highest column index we'll ever read
            all_indices = [q_idx] + [ci for ci, _ in r_cols] + ([c_idx] if c_idx >= 0 else [])
            max_col = max(all_indices) + 1

            lines = []
            item_num = 0
            for row in data_rows:
                cells = [_cell_str(c) for c in row]
                # Pad short rows
                while len(cells) < max_col:
                    cells.append("")

                question = cells[q_idx]
                responses = [(label, cells[ci]) for ci, label in r_cols]
                comments  = cells[c_idx] if c_idx >= 0 else ""
                if _is_repeated_qa_header_row(question, responses, comments):
                    continue
                if _is_section_only_qa_row(question, responses, comments):
                    continue

                # Skip fully empty rows
                all_values = [question] + [v for _, v in responses] + [comments]
                if not any(all_values):
                    continue

                item_num += 1
                block = [f"Q{item_num}: {question}" if question else f"Q{item_num}: (no question text)"]
                for label, value in responses:
                    block.append(f"{label}: {value}" if value else f"{label}: (no response)")
                if c_idx >= 0:
                    block.append(f"Comments: {comments}" if comments else "Comments: (none)")
                lines.append("---\n" + "\n".join(block))

            if lines:
                sections.append(f"## {sheet_name}\n" + "\n".join(lines))
            else:
                sections.append(f"## {sheet_name}\n(no data rows found after header)")

        else:
            # ── No exact 'Question' header found — pipe-delimited fallback ──
            rows = []
            for row in all_rows:
                cells = [_cell_str(c) for c in row]
                if any(cells):
                    rows.append(" | ".join(cells))
            if rows:
                sections.append(f"## {sheet_name}\n" + "\n".join(rows))

    return "\n\n".join(sections)


def parse_csv(file_bytes: bytes) -> str:
    """Extract text from CSV."""
    import csv
    text = file_bytes.decode("utf-8", errors="replace")
    reader = csv.reader(text.splitlines())
    rows = [" | ".join(row) for row in reader if any(cell.strip() for cell in row)]
    return "\n".join(rows)


def parse_txt(file_bytes: bytes) -> str:
    return file_bytes.decode("utf-8", errors="replace")


def resolve_tesseract_path() -> str:
    configured = os.environ.get("TESSERACT_CMD", "").strip()
    if configured and Path(configured).exists():
        return configured
    detected = shutil.which("tesseract")
    if detected:
        return detected
    common_windows_path = Path(r"C:\Program Files\Tesseract-OCR\tesseract.exe")
    if common_windows_path.exists():
        return str(common_windows_path)
    return ""


def ocr_image_bytes(file_bytes: bytes) -> str:
    """
    OCR helper for image bytes.
    Gracefully returns empty text when OCR dependencies/runtime are unavailable.
    """
    try:
        from PIL import Image
        import pytesseract
    except Exception:
        return ""
    try:
        tesseract_cmd = resolve_tesseract_path()
        if not tesseract_cmd:
            return ""
        pytesseract.pytesseract.tesseract_cmd = tesseract_cmd
        image = Image.open(io.BytesIO(file_bytes))
        text = pytesseract.image_to_string(image) or ""
        return _normalize_ws(text)
    except Exception:
        return ""


def parse_image(file_bytes: bytes) -> str:
    text = ocr_image_bytes(file_bytes)
    return text or ""


def parse_pptx(file_bytes: bytes) -> str:
    """Extract text from PowerPoint (.pptx), including slide text and tables."""
    from pptx import Presentation

    presentation = Presentation(io.BytesIO(file_bytes))
    slides_text = []
    for index, slide in enumerate(presentation.slides, start=1):
        fragments = []
        for shape in slide.shapes:
            try:
                if getattr(shape, "has_text_frame", False) and shape.has_text_frame and shape.text_frame:
                    text = _normalize_ws(shape.text_frame.text or "")
                    if text:
                        fragments.append(text)
                if getattr(shape, "has_table", False) and shape.has_table:
                    for row in shape.table.rows:
                        cells = [_normalize_ws(cell.text or "") for cell in row.cells]
                        if any(cells):
                            fragments.append(" | ".join(cells))
                if hasattr(shape, "image") and getattr(shape.image, "blob", None):
                    ocr_text = ocr_image_bytes(shape.image.blob)
                    if len(ocr_text) >= 20:
                        fragments.append(f"[OCR image text] {ocr_text}")
            except Exception:
                continue
        if fragments:
            slides_text.append(f"## Slide {index}\n" + "\n".join(fragments))
    return "\n\n".join(slides_text)


def decrypt_office_bytes(file_bytes: bytes, password: str | None = None) -> bytes:
    """Decrypt encrypted Office files (docx/xlsx/xlsm/pptx) when needed."""
    try:
        import msoffcrypto
    except Exception:
        # No decryption dependency available. Let normal parsers try first;
        # truly encrypted files will fail downstream and be mapped correctly.
        return file_bytes

    source = io.BytesIO(file_bytes)
    office = msoffcrypto.OfficeFile(source)

    if not office.is_encrypted():
        return file_bytes

    if not password:
        raise PasswordRequiredError("Password required for encrypted Office file")

    try:
        office.load_key(password=password)
        output = io.BytesIO()
        office.decrypt(output)
        return output.getvalue()
    except Exception as exc:
        raise PasswordInvalidError("Invalid password for encrypted Office file") from exc


def _looks_like_password_error(ext: str, err: Exception) -> bool:
    message = str(err or "").lower()
    if "decryption dependency missing" in message or "msoffcrypto" in message:
        return False
    shared_signals = ["password", "encrypted", "decrypt", "security"]
    if any(signal in message for signal in shared_signals):
        return True
    # Office encrypted files often surface as zip errors in parser libraries.
    if ext in (".xlsx", ".xls", ".xlsm", ".docx", ".doc", ".pptx") and "file is not a zip file" in message:
        return True
    return False


def parse_file(filename: str, file_bytes: bytes, password: str | None = None) -> dict:
    """Dispatch to the right parser based on file extension."""
    ext = Path(filename).suffix.lower()
    try:
        if ext == ".pdf":
            text = parse_pdf(file_bytes, password=password)
        elif ext in (".docx", ".doc"):
            text = parse_docx(decrypt_office_bytes(file_bytes, password=password))
        elif ext == ".pptx":
            text = parse_pptx(decrypt_office_bytes(file_bytes, password=password))
        elif ext in (".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".gif"):
            text = parse_image(file_bytes)
        elif ext in (".xlsx", ".xls", ".xlsm"):
            text = parse_xlsx(decrypt_office_bytes(file_bytes, password=password))
        elif ext == ".csv":
            text = parse_csv(file_bytes)
        elif ext in (".txt", ".md"):
            text = parse_txt(file_bytes)
        else:
            return {"filename": filename, "text": "", "error": f"Unsupported file type: {ext}"}
        return {"filename": filename, "text": text, "error": None}
    except PasswordRequiredError:
        return {
            "filename": filename,
            "text": "",
            "error": "PASSWORD_REQUIRED: File appears to be password protected.",
        }
    except PasswordInvalidError:
        return {
            "filename": filename,
            "text": "",
            "error": "PASSWORD_INVALID: Unable to open file with the provided password.",
        }
    except Exception as e:
        if _looks_like_password_error(ext, e):
            if password:
                return {
                    "filename": filename,
                    "text": "",
                    "error": "PASSWORD_INVALID: Unable to open file with the provided password.",
                }
            return {
                "filename": filename,
                "text": "",
                "error": "PASSWORD_REQUIRED: File appears to be password protected.",
            }
        return {"filename": filename, "text": "", "error": str(e)}


# ── Azure OpenAI extraction ───────────────────────────────────────────────────

def load_env_file() -> None:
    env_path = Path(__file__).with_name(".env")
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def azure_configured() -> bool:
    load_env_file()
    required = [
        "AZURE_OPENAI_ENDPOINT",
        "AZURE_OPENAI_DEPLOYMENT",
        "AZURE_OPENAI_API_KEY",
        "AZURE_OPENAI_API_VERSION",
    ]
    return all(os.environ.get(k) for k in required)


def azure_anthropic_configured() -> bool:
    load_env_file()
    required = [
        "AZURE_ANTHROPIC_ENDPOINT",
        "AZURE_ANTHROPIC_DEPLOYMENT",
        "AZURE_ANTHROPIC_API_KEY",
    ]
    return all(os.environ.get(k) for k in required)


def normalize_provider(provider: str | None = None) -> str:
    selected = (provider or os.environ.get("CMAT_LLM_PROVIDER") or "gpt").strip().lower()
    if selected in ("anthropic", "claude", "sonnet"):
        return "anthropic"
    return "gpt"


def extract_json_object(text: str) -> dict:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise


NOT_DETECTED = "Not detected"

STRING_PROFILE_FIELDS = [
    "client",
    "broker",
    "requestType",
    "planYear",
    "dueDate",
    "businessLine",
    "opportunityType",
    "product",
    "primaryWorkType",
    "networkAdequacyScope",
    "classificationConfidence",
    "questionCountRationale",
]

LIST_PROFILE_FIELDS = [
    "responseAreas",
    "complianceTopics",
    "requiredAttachments",
    "complexitySignals",
    "missingInformation",
    "evidence",
    "classificationEvidence",
]

INT_PROFILE_FIELDS = ["literalQuestionMarks", "estimatedResponseItems"]

PRODUCT_OR_FUNDING_TERMS = [
    "fully insured",
    "self insured",
    "self-insured",
    "self funded",
    "self-funded",
    "level funded",
    "level-funded",
    "medical",
    "dental",
    "vision",
    "pharmacy",
    "rx",
    "hmo",
    "ppo",
    "pos",
    "epo",
    "aso",
    "funding",
    "product",
]

MARKET_REGION_TERMS = [
    "california",
    "northern california",
    "southern california",
    "colorado",
    "georgia",
    "hawaii",
    "washington",
    "oregon",
    "virginia",
    "maryland",
    "district of columbia",
    "dc",
    "mid-atlantic",
    "mid atlantic",
    "northwest",
    "national",
    "multi-state",
    "multistate",
    "regional",
    "service area",
    "service region",
    "county",
    "counties",
]

MARKET_STATE_ABBREVIATIONS = {"CA", "CO", "GA", "HI", "WA", "OR", "VA", "MD", "DC"}


def is_missing_text(value: Any) -> bool:
    if value is None:
        return True
    if not isinstance(value, str):
        return False
    return value.strip().lower() in {"", "not detected", "n/a", "na", "none", "null", "unknown", "not available"}


def stringify_value(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float, bool)):
        return str(value)
    return ""


def coerce_profile_string(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if is_missing_text(value):
        profile[field] = NOT_DETECTED
        return
    if isinstance(value, str):
        profile[field] = value.strip() or NOT_DETECTED
        return
    if isinstance(value, list):
        parts = [stringify_value(item) for item in value]
        parts = [part for part in parts if part]
        profile[field] = "; ".join(parts) if parts else NOT_DETECTED
        warnings.append(f"profile.{field} was returned as a list and was coerced to a string.")
        return
    if isinstance(value, dict):
        profile[field] = NOT_DETECTED
        warnings.append(f"profile.{field} was returned as an object and was reset to Not detected.")
        return
    profile[field] = stringify_value(value) or NOT_DETECTED
    warnings.append(f"profile.{field} was returned as {type(value).__name__} and was coerced to a string.")


def coerce_string_list(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if is_missing_text(value):
        profile[field] = []
        return
    if isinstance(value, str):
        profile[field] = [value.strip()] if value.strip() else []
        warnings.append(f"profile.{field} was returned as a string and was coerced to a list.")
        return
    if not isinstance(value, list):
        profile[field] = []
        warnings.append(f"profile.{field} was returned as {type(value).__name__} and was reset to [].")
        return
    cleaned = []
    for index, item in enumerate(value):
        text = stringify_value(item)
        if text:
            cleaned.append(text)
        elif item is not None:
            warnings.append(f"profile.{field}[{index}] was not a string-like value and was dropped.")
    profile[field] = cleaned


def coerce_profile_int(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if value is None or value == "":
        profile[field] = 0
        return
    try:
        number = int(value)
    except (TypeError, ValueError):
        profile[field] = 0
        warnings.append(f"profile.{field} was returned as {type(value).__name__} and was reset to 0.")
        return
    profile[field] = max(number, 0)


def split_market_string(value: str) -> list[str]:
    if re.search(r"[,;\n]", value):
        return [part.strip() for part in re.split(r"[,;\n]+", value) if part.strip()]
    return [value.strip()] if value.strip() else []


def has_product_or_funding_terms(value: str) -> bool:
    lowered = value.lower()
    return any(term in lowered for term in PRODUCT_OR_FUNDING_TERMS)


def is_plausible_market(value: str) -> bool:
    lowered = value.lower()
    if has_product_or_funding_terms(value):
        return False
    if any(term in lowered for term in MARKET_REGION_TERMS):
        return True
    abbreviations = set(re.findall(r"\b[A-Z]{2}\b", value))
    return bool(abbreviations & MARKET_STATE_ABBREVIATIONS)


def coerce_profile_markets(profile: dict, warnings: list[str]) -> str | None:
    value = profile.get("markets")
    if is_missing_text(value):
        profile["markets"] = []
        return None
    if isinstance(value, str):
        candidates = split_market_string(value)
        warnings.append("profile.markets was returned as a string and was coerced to a list.")
    elif isinstance(value, list):
        candidates = []
        for index, item in enumerate(value):
            if isinstance(item, str):
                candidates.extend(split_market_string(item))
            elif item is not None:
                warnings.append(f"profile.markets[{index}] was not a string and was dropped.")
    else:
        profile["markets"] = []
        warnings.append(f"profile.markets was returned as {type(value).__name__} and was reset to [].")
        return None

    product_candidate = None
    valid_markets = []
    seen = set()
    for candidate in candidates:
        if is_missing_text(candidate):
            continue
        if has_product_or_funding_terms(candidate):
            product_candidate = product_candidate or candidate
            warnings.append(f'profile.markets value "{candidate}" looked like product/funding data and was removed.')
            continue
        if not is_plausible_market(candidate):
            warnings.append(f'profile.markets value "{candidate}" did not look like a geographic/service region and was removed.')
            continue
        key = candidate.lower()
        if key not in seen:
            valid_markets.append(candidate)
            seen.add(key)
    profile["markets"] = valid_markets
    return product_candidate


def validate_profile_contract(profile: dict) -> tuple[dict, list[str]]:
    warnings: list[str] = []
    normalized = dict(profile)

    product_from_market = coerce_profile_markets(normalized, warnings)
    for field in STRING_PROFILE_FIELDS:
        coerce_profile_string(normalized, field, warnings)
    if product_from_market and normalized.get("product") == NOT_DETECTED:
        normalized["product"] = product_from_market
        warnings.append("profile.product was populated from a product/funding value incorrectly returned in profile.markets.")

    for field in LIST_PROFILE_FIELDS:
        coerce_string_list(normalized, field, warnings)
    for field in INT_PROFILE_FIELDS:
        coerce_profile_int(normalized, field, warnings)
    return normalized, warnings


def validate_intake_extraction_contract(extraction: Any) -> tuple[dict, list[str], list[str]]:
    warnings: list[str] = []
    errors: list[str] = []

    if not isinstance(extraction, dict):
        return {}, warnings, [f"Azure extraction JSON root was {type(extraction).__name__}; expected object."]

    if "profile" in extraction:
        profile = extraction.get("profile")
        if not isinstance(profile, dict):
            errors.append(f"Azure extraction profile was {type(profile).__name__}; expected object.")
            profile = {}
    else:
        profile = extraction
        warnings.append("Azure extraction omitted the profile wrapper; treating the root object as profile.")

    normalized, normalization_warnings = validate_profile_contract(profile)
    warnings.extend(normalization_warnings)
    return normalized, warnings, errors


def extract_intake_profile_with_azure(raw_text: str, file_names: list[str]) -> dict:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"

    prompt = f"""
You are helping CMAT intake review uploaded RFP/RFI files.

Extract factual intake fields and semantic classification only. Do not recommend a Proposal Consultant. Do not calculate final assignment.
If a field is missing, use "Not detected" or [].

Market/product separation rules:
- markets must be an array of geographic or Kaiser service regions only, such as California, Northern California, Southern California, Colorado, Georgia, Hawaii, Mid-Atlantic, Northwest, National, or a state/service area.
- Do not put product, plan, funding, or line-of-coverage values in markets.
- Values like "Fully Insured Medical", "Self-Funded", "Medical", "Dental", "Vision", "HMO", "PPO", or "ASO" belong in product only when supported by the source text.
- product must be a single string. businessLine, requestType, and opportunityType must each be a single string.

Important classification rule:
- Do not classify a file as Network Adequacy just because the phrase appears once in a questionnaire.
- Decide whether network adequacy is the primary assignment scope or only a mentioned topic.
- For example, a renewal questionnaire that includes one network adequacy question is still a renewal, with networkAdequacyScope = "mentioned-only".

Question volume rule:
- literalQuestionMarks is the count of actual "?" characters.
- estimatedResponseItems is the work-count: count main questions, subquestions, confirmation requests, "please provide", "please describe", "please confirm", attachment/document requests, premium-rate requests, and table rows that require a response.
- Use estimatedResponseItems to represent response workload. It can be higher than literalQuestionMarks.
- questionCountRationale should briefly explain why the estimated response item count differs from the question mark count.

Return only valid JSON with this shape:
{{
  "profile": {{
    "client": "string",
    "broker": "string",
    "requestType": "RFP|RFI|RFR / Renewal Request|Network Adequacy|Questionnaire / Intake Request|Other",
    "planYear": "string",
    "dueDate": "string",
    "markets": ["string"],
    "businessLine": "string",
    "opportunityType": "Renewal|Renewal with Expansion|New Business / Prospect|Public Sector|At-Risk Account|Other",
    "product": "string",
    "primaryWorkType": "Renewal|RFP|RFI|Questionnaire|Network Adequacy|Other",
    "networkAdequacyScope": "primary-assignment|mentioned-only|not-present",
    "classificationConfidence": "high|medium|low",
    "literalQuestionMarks": 0,
    "estimatedResponseItems": 0,
    "questionCountRationale": "string explaining what was counted as response work",
    "responseAreas": ["string"],
    "complianceTopics": ["string"],
    "requiredAttachments": ["string"],
    "complexitySignals": ["string"],
    "missingInformation": ["string"],
    "evidence": ["short quote or filename reference"],
    "classificationEvidence": ["short quote proving the primary work type"]
  }}
}}

Files: {", ".join(file_names)}

Content:
{raw_text[:120000]}
""".strip()

    payload = {
        "messages": [
            {
                "role": "system",
                "content": (
                    "You extract structured JSON for CMAT intake. Return JSON only. "
                    "Keep markets limited to geographic/service regions; never use product or funding values as markets."
                ),
            },
            {"role": "user", "content": prompt},
        ],
        "temperature": 0,
    }
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={
            "Content-Type": "application/json",
            "api-key": api_key,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        e.read()
        raise RuntimeError(f"Azure OpenAI failed with HTTP status {e.code}.") from e

    try:
        content = body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as e:
        raise RuntimeError("Azure OpenAI returned an unexpected response shape.") from e
    return extract_json_object(content)


def anthropic_messages_url(endpoint: str) -> str:
    base = endpoint.rstrip("/")
    if base.endswith("/messages"):
        return base
    if base.endswith("/v1"):
        return f"{base}/messages"
    return f"{base}/v1/messages"


def anthropic_payload_from_messages(messages: list[dict], temperature: float = 0.2, max_tokens: int = 4096) -> dict:
    system_parts = []
    conversation = []
    for message in messages:
        role = str(message.get("role") or "user")
        content = str(message.get("content") or "")
        if role == "system":
            system_parts.append(content)
        elif role in ("user", "assistant"):
            conversation.append({"role": role, "content": content})
    if not conversation:
        conversation.append({"role": "user", "content": ""})
    payload = {
        "model": os.environ["AZURE_ANTHROPIC_DEPLOYMENT"],
        "messages": conversation,
        "max_tokens": max_tokens,
        "temperature": temperature,
    }
    if system_parts:
        payload["system"] = "\n\n".join(system_parts)
    return payload


def read_anthropic_text(body: dict) -> str:
    content = body.get("content")
    if isinstance(content, list):
        text_parts = [
            str(item.get("text") or "")
            for item in content
            if isinstance(item, dict) and item.get("type") in (None, "text")
        ]
        text = "\n".join(part for part in text_parts if part)
        if text:
            return text
    if isinstance(content, str):
        return content
    raise RuntimeError("Azure Anthropic returned an unexpected response shape.")


def call_azure_anthropic_chat(messages: list[dict], temperature: float = 0.2, max_tokens: int = 4096, timeout_seconds: int = 90) -> str:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_ANTHROPIC_ENDPOINT"]
    api_key = os.environ["AZURE_ANTHROPIC_API_KEY"]
    version = os.environ.get("AZURE_ANTHROPIC_VERSION", "2023-06-01")
    request = urllib.request.Request(
        anthropic_messages_url(endpoint),
        data=json.dumps(anthropic_payload_from_messages(messages, temperature, max_tokens)).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "api-key": api_key,
            "anthropic-version": version,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        e.read()
        raise RuntimeError(f"Azure Anthropic failed with HTTP status {e.code}.") from e
    return read_anthropic_text(body)

scoe
def call_azure_chat(messages: list[dict], temperature: float = 0.2, max_tokens: int = 4096, timeout_seconds: int = 90) -> str:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"
    # Reasoning models (gpt-5, o-series) do not accept temperature — omit it entirely
    payload: dict = {"messages": messages, "max_completion_tokens": int(max_tokens or 4096)}
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "api-key": api_key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        raise RuntimeError(f"Azure OpenAI failed with HTTP status {e.code}: {error_body[:300]}") from e
    try:
        return body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as e:
        raise RuntimeError("Azure OpenAI returned an unexpected response shape.") from e


def _azure_delta_text(payload: dict[str, Any]) -> str:
    choices = payload.get("choices") if isinstance(payload, dict) else None
    if not isinstance(choices, list) or not choices:
        return ""
    delta = choices[0].get("delta") if isinstance(choices[0], dict) else None
    if not isinstance(delta, dict):
        return ""
    content = delta.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text:
                    parts.append(text)
        return "".join(parts)
    return ""


def call_azure_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"
    payload: dict[str, Any] = {
        "messages": messages,
        "max_completion_tokens": int(max_tokens or 4096),
        "stream": True,
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "api-key": api_key},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            for raw_line in response:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data:
                    continue
                if data == "[DONE]":
                    break
                try:
                    payload = json.loads(data)
                except json.JSONDecodeError:
                    continue
                token = _azure_delta_text(payload)
                if token:
                    yield token
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        raise RuntimeError(f"Azure OpenAI stream failed with HTTP status {e.code}: {error_body[:300]}") from e


def call_azure_anthropic_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_ANTHROPIC_ENDPOINT"]
    api_key = os.environ["AZURE_ANTHROPIC_API_KEY"]
    version = os.environ.get("AZURE_ANTHROPIC_VERSION", "2023-06-01")
    payload = anthropic_payload_from_messages(messages, temperature, max_tokens)
    payload["stream"] = True

    request = urllib.request.Request(
        anthropic_messages_url(endpoint),
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "api-key": api_key,
            "anthropic-version": version,
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=int(timeout_seconds or 90)) as response:
            for raw_line in response:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data:
                    continue
                try:
                    event = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "content_block_delta":
                    delta = event.get("delta") or {}
                    token = delta.get("text") if isinstance(delta, dict) else ""
                    if isinstance(token, str) and token:
                        yield token
    except urllib.error.HTTPError as e:
        error_body = ""
        try:
            error_body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        raise RuntimeError(f"Azure Anthropic stream failed with HTTP status {e.code}: {error_body[:300]}") from e


def call_llm_chat_stream(
    messages: list[dict],
    temperature: float = 0.2,
    provider: str | None = None,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> Iterator[str]:
    selected = normalize_provider(provider)
    if selected == "anthropic":
        yield from call_azure_anthropic_chat_stream(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)
        return
    yield from call_azure_chat_stream(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)


def sse_data(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def stream_tokens_as_sse(tokens: Iterator[str]) -> Iterator[str]:
    try:
        for token in tokens:
            if token:
                yield sse_data({"token": token})
        yield sse_data({"done": True})
    except Exception as err:
        yield sse_data({"error": str(err)})
        yield sse_data({"done": True})


def call_llm_chat(
    messages: list[dict],
    temperature: float = 0.2,
    provider: str | None = None,
    max_tokens: int = 4096,
    timeout_seconds: int = 90,
) -> str:
    selected = normalize_provider(provider)
    if selected == "anthropic":
        return call_azure_anthropic_chat(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)
    return call_azure_chat(messages, temperature, max_tokens, timeout_seconds=timeout_seconds)


def is_timeout_error(err: Exception) -> bool:
    message = str(err or "").lower()
    return isinstance(err, TimeoutError) or "timed out" in message or "timeout" in message


def parse_llm_json_with_repair(raw: str, provider: str | None = None, max_tokens: int = 4096) -> dict:
    try:
        return extract_json_object(raw)
    except json.JSONDecodeError as initial_error:
        repair_messages = [
            {
                "role": "system",
                "content": (
                    "You fix malformed JSON. Return only a valid JSON object. "
                    "Do not add markdown fences or extra commentary."
                ),
            },
            {
                "role": "user",
                "content": (
                    "The following output was intended to be JSON but failed to parse. "
                    "Repair it and return only valid JSON.\n"
                    "Keep values concise and preserve the same top-level/object structure.\n\n"
                    f"{raw}"
                ),
            },
        ]
        repaired_raw = call_llm_chat(
            repair_messages,
            temperature=0,
            provider=provider,
            max_tokens=max_tokens,
        )
        try:
            return extract_json_object(repaired_raw)
        except json.JSONDecodeError as repair_error:
            raise ValueError(
                "Model returned invalid JSON and repair attempt failed. "
                f"Initial parse error: {initial_error.msg} at line {initial_error.lineno}, "
                f"column {initial_error.colno}. Repair parse error: {repair_error.msg} at "
                f"line {repair_error.lineno}, column {repair_error.colno}."
            ) from repair_error


def extract_intake_profile_with_anthropic(raw_text: str, file_names: list[str]) -> dict:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    prompt = f"""
You are helping CMAT intake review uploaded RFP/RFI files.

Extract factual intake fields and semantic classification only. Do not recommend a Proposal Consultant. Do not calculate final assignment.
If a field is missing, use "Not detected" or [].

Market/product separation rules:
- markets must be an array of geographic or Kaiser service regions only, such as California, Northern California, Southern California, Colorado, Georgia, Hawaii, Mid-Atlantic, Northwest, National, or a state/service area.
- Do not put product, plan, funding, or line-of-coverage values in markets.
- Values like "Fully Insured Medical", "Self-Funded", "Medical", "Dental", "Vision", "HMO", "PPO", or "ASO" belong in product only when supported by the source text.
- product must be a single string. businessLine, requestType, and opportunityType must each be a single string.

Network adequacy is primary only when it is the assignment scope; otherwise networkAdequacyScope = "mentioned-only".
Do not classify a renewal/RFR questionnaire as Network Adequacy just because one row asks about network adequacy.
If the file is a renewal/RFR and network adequacy appears as a questionnaire topic, keep requestType as RFR / Renewal Request and networkAdequacyScope as mentioned-only.
estimatedResponseItems is response work count, not only literal question marks.

Return only valid JSON with a top-level "profile" object.
Files: {", ".join(file_names)}

Content:
{raw_text[:120000]}
""".strip()

    messages = [
        {"role": "system", "content": "You extract structured JSON for CMAT intake. Return JSON only."},
        {"role": "user", "content": prompt},
    ]
    return extract_json_object(call_llm_chat(messages, temperature=0, provider="anthropic", max_tokens=4096))


def extract_intake_profile_with_provider(raw_text: str, file_names: list[str], provider: str | None = None) -> dict:
    if normalize_provider(provider) == "anthropic":
        return extract_intake_profile_with_anthropic(raw_text, file_names)
    return extract_intake_profile_with_azure(raw_text, file_names)


def enrich_intake_profile(profile: dict, raw_text: str) -> dict:
    """Add semantic guardrails when the LLM omits classification fields."""
    text = raw_text.lower()
    request_type = str(profile.get("requestType") or "")
    opportunity_type = str(profile.get("opportunityType") or "")

    network_present = any(term in text for term in ["network adequacy", "geo analysis", "census analysis"])
    renewal_present = bool(
        re.search(r"\b(request for renewal|rfr|renewal)\b", text, flags=re.IGNORECASE)
        or re.search(r"\b(renewal|rfr)\b", f"{request_type} {opportunity_type}", flags=re.IGNORECASE)
    )
    network_primary_evidence = bool(
        re.search(
            r"(network adequacy|geo analysis|census analysis).{0,80}\b(request|assignment|analysis|file|project|scope|workflow)\b|"
            r"\b(request|assignment|project|scope|work type|workflow)\b.{0,80}(network adequacy|geo analysis|census analysis)",
            raw_text,
            flags=re.IGNORECASE,
        )
    )
    network_primary = network_present and (network_primary_evidence or (not renewal_present and "network adequacy" in request_type.lower()))

    if network_present and not network_primary:
        profile["networkAdequacyScope"] = "mentioned-only"
        if re.search(r"\b(request for renewal|rfr|renewal)\b", text, flags=re.IGNORECASE):
            profile["requestType"] = "RFR / Renewal Request"
            profile["primaryWorkType"] = "Renewal"
            if is_missing_text(profile.get("opportunityType")) or str(profile.get("opportunityType")).lower() == "other":
                profile["opportunityType"] = "Renewal"

    if is_missing_text(profile.get("primaryWorkType")):
        if network_primary:
            profile["primaryWorkType"] = "Network Adequacy"
        elif "renewal" in request_type.lower() or "rfr" in request_type.lower() or "renewal" in opportunity_type.lower():
            profile["primaryWorkType"] = "Renewal"
        elif "rfp" in request_type.lower():
            profile["primaryWorkType"] = "RFP"
        elif "rfi" in request_type.lower():
            profile["primaryWorkType"] = "RFI"
        else:
            profile["primaryWorkType"] = request_type or "Other"

    if is_missing_text(profile.get("networkAdequacyScope")):
        profile["networkAdequacyScope"] = "primary-assignment" if network_primary else "mentioned-only" if network_present else "not-present"

    if is_missing_text(profile.get("classificationConfidence")):
        profile["classificationConfidence"] = "high" if request_type and request_type != "Not detected" else "medium"

    if not profile.get("classificationEvidence"):
        evidence = []
        if "request for renewal" in text or "rfr" in text:
            evidence.append("Document indicates this is a request for renewal / RFR.")
        if network_present and not network_primary:
            evidence.append("Network adequacy appears as document content, not the primary request type.")
        profile["classificationEvidence"] = evidence

    literal_questions = raw_text.count("?")
    profile["literalQuestionMarks"] = literal_questions

    response_patterns = [
        r"\bplease\s+(confirm|provide|describe|explain|complete|share|include|attach|submit)\b",
        r"\bconfirm\s+(if|that|whether)\b",
        r"\bdescribe\s+(how|your|the)\b",
        r"\bprovide\s+(all|any|the|a)\b",
    ]
    pattern_hits = sum(len(re.findall(pattern, raw_text, flags=re.IGNORECASE)) for pattern in response_patterns)
    numbered_rows = len(re.findall(r"(?m)^\s*(\d+[\.)]|[a-z]\.)\s+", raw_text))
    estimated_items = max(literal_questions, pattern_hits, numbered_rows)

    if not profile.get("estimatedResponseItems"):
        profile["estimatedResponseItems"] = estimated_items
    else:
        try:
            extracted_items = int(profile.get("estimatedResponseItems") or 0)
        except (TypeError, ValueError):
            extracted_items = 0
        if estimated_items >= 50 and extracted_items > int(estimated_items * 1.25):
            profile["estimatedResponseItems"] = estimated_items
            profile["questionVolume"] = estimated_items
            profile["questionCountRationale"] = (
                "Adjusted to the parsed document response-item count because the extracted estimate was materially "
                "higher than the visible response prompts."
            )

    if is_missing_text(profile.get("questionCountRationale")):
        if estimated_items > literal_questions:
            profile["questionCountRationale"] = (
                "Estimated response items include question marks plus rows written as requests, confirmations, "
                "provide/describe prompts, attachment requests, and table rows that still require a response."
            )
        else:
            profile["questionCountRationale"] = "Estimated response items are based on the visible question and response prompts found in the document."

    return profile


def answer_intake_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    profile = payload.get("profile") or {}
    complexity = payload.get("complexity") or {}
    risks = payload.get("risks") or []
    recommendation = payload.get("recommendation") or {}
    conversation_history = payload.get("conversationHistory") or []
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")

    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT Intake & Assignment assistant. Answer the user's custom question "
                "using only the provided extracted profile, Assignment Agent complexity, risks, recommendation, "
                "and document text. Do not override or invent assignment decisions. If the user asks who to "
                "assign or how to score, explain that the assignment agent owns that decision and "
                "refer to the provided recommendation/complexity. Do not mention director, manager, or capsule lead "
                "names; keep the explanation focused on Proposal Consultants only. Use the conversation history "
                "to avoid repeating an answer the user already received, and move the discussion forward. Be concise and practical."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "profile": profile,
                    "complexity": complexity,
                    "risks": risks,
                    "recommendation": recommendation,
                    "conversationHistory": conversation_history[-8:],
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_intake_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    profile = payload.get("profile") or {}
    complexity = payload.get("complexity") or {}
    risks = payload.get("risks") or []
    recommendation = payload.get("recommendation") or {}
    conversation_history = payload.get("conversationHistory") or []
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")

    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT Intake & Assignment assistant. Answer the user's custom question "
                "using only the provided extracted profile, Assignment Agent complexity, risks, recommendation, "
                "and document text. Do not override or invent assignment decisions. If the user asks who to "
                "assign or how to score, explain that the assignment agent owns that decision and "
                "refer to the provided recommendation/complexity. Do not mention director, manager, or capsule lead "
                "names; keep the explanation focused on Proposal Consultants only. Use the conversation history "
                "to avoid repeating an answer the user already received, and move the discussion forward. Be concise and practical."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "profile": profile,
                    "complexity": complexity,
                    "risks": risks,
                    "recommendation": recommendation,
                    "conversationHistory": conversation_history[-8:],
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def answer_qa_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    qa_review = payload.get("qaReview") or {}
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT QA Review assistant. Answer custom QA questions using only the provided "
                "QA Review Agent output and document text. Do not claim final approval. Do not invent official "
                "QA scores. If suggesting rewrites, keep Kaiser Permanente proposal style: clear, concise, "
                "customer-focused, active voice when possible, and appropriately qualified. For item-level "
                "Q&A reviews, follow the requested markdown sections, evaluate all provided response variants "
                "and comments, and avoid inventing facts that are not present in the supplied context."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {"question": question, "qaReview": qa_review, "documentText": raw_text},
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_qa_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    qa_review = payload.get("qaReview") or {}
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT QA Review assistant. Answer custom QA questions using only the provided "
                "QA Review Agent output and document text. Do not claim final approval. Do not invent official "
                "QA scores. If suggesting rewrites, keep Kaiser Permanente proposal style: clear, concise, "
                "customer-focused, active voice when possible, and appropriately qualified. For item-level "
                "Q&A reviews, follow the requested markdown sections, evaluate all provided response variants "
                "and comments, and avoid inventing facts that are not present in the supplied context."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {"question": question, "qaReview": qa_review, "documentText": raw_text},
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def extract_qa_items_with_llm(payload: dict) -> dict:
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=50000)
    provider = str(payload.get("provider") or "gpt")
    prompt = f"""You extract top-level Q&A items from CMAT/RFP documents.

Return ONLY valid JSON with this structure:
{{
  "items": [
    {{
      "id": 1,
      "question": "<question text>",
      "response": "<answer/response text>",
      "displayNumber": "1",
      "source": "llm",
      "questionRef": "llm-1",
      "hasResponseLabel": true
    }}
  ]
}}

Rules:
- Keep only top-level questions and their direct responses.
- Preserve the question text as written.
- Merge wrapped response lines into one response string.
- Do not invent questions or answers.
- If the document uses numbered or labeled sections, keep the original order.
- Exclude appendix noise, footers, and navigation text.

DOCUMENT TEXT:
{raw_text}""".strip()
    messages = [
        {"role": "system", "content": "You are a CMAT document parser. Return only valid JSON — no markdown, no explanation outside the JSON object."},
        {"role": "user", "content": prompt},
    ]
    raw = call_llm_chat(messages, temperature=0, provider=provider, max_tokens=4096)
    parsed = parse_llm_json_with_repair(raw, provider=provider, max_tokens=4096)
    items = parsed.get("items") if isinstance(parsed, dict) else []
    normalized = []
    for index, item in enumerate(items or [], start=1):
      if not isinstance(item, dict):
          continue
      question = str(item.get("question") or "").strip()
      response = str(item.get("response") or "").strip()
      if not question and not response:
          continue
      display = str(item.get("displayNumber") or index)
      normalized.append({
          "id": int(item.get("id") or index),
          "question": question,
          "responses": [{"label": "Response", "value": response}],
          "source": str(item.get("source") or "llm"),
          "displayNumber": display,
          "questionRef": str(item.get("questionRef") or f"llm-{display}"),
          "hasResponseLabel": bool(item.get("hasResponseLabel", True)),
      })
    return {"items": normalized, "source": "llm"}


def _compact_text_window(text: str, max_chars: int = 12000) -> str:
    value = str(text or "")
    if len(value) <= max_chars:
        return value
    safe_max = max(2000, int(max_chars or 12000))
    head_len = int(safe_max * 0.6)
    tail_len = safe_max - head_len
    head = value[:head_len]
    tail = value[-tail_len:]
    return f"{head}\n...\n{tail}"


def _scoring_cache_get(session_id: str) -> dict[str, Any]:
    sid = str(session_id or "").strip()
    if not sid:
        return {}
    entry = SCORING_CONTEXT_CACHE.get(sid) or {}
    if not entry:
        return {}
    expires_at = float(entry.get("expiresAt") or 0)
    if expires_at and expires_at < time.time():
        SCORING_CONTEXT_CACHE.pop(sid, None)
        return {}
    return entry


def _scoring_cache_set(session_id: str, context: dict[str, Any]) -> None:
    sid = str(session_id or "").strip()
    if not sid:
        return
    SCORING_CONTEXT_CACHE[sid] = {
        "context": _json_safe_context(context),
        "expiresAt": time.time() + SCORING_CONTEXT_TTL_SECONDS,
    }


def _json_safe_context(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if hasattr(value, "model_dump"):
        return _json_safe_context(value.model_dump(mode="json"))
    if isinstance(value, dict):
        return {str(k): _json_safe_context(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe_context(item) for item in value]
    return str(value)


def _generate_criterion_gaps(criteria: list[dict], response_text: str, rubric_text: str, provider: str = "gpt") -> list[dict]:
    """
    For each criterion with a score < 80%, generate gap analysis:
    - Summary statement of what's missing
    - Top model-recommended actions for that criterion
    - Which Q&A questions address this criterion (inferred from response_text)
    - Per-question: specific suggestions, missing elements, quick-fix checklist
    
    Returns a list of criterion gap objects, ordered by urgency (lowest score first).
    """
    criterion_gaps = []
    weak_criteria = [c for c in criteria if c.get("score") is not None and int(c.get("score", 0)) < 80]
    weak_criteria.sort(key=lambda c: int(c.get("score", 0)))
    
    for criterion in weak_criteria:
        crit_label = criterion.get("label", "")
        crit_id = criterion.get("id", "")
        score = criterion.get("score")
        
        criterion_gap = {
            "criterionId": crit_id,
            "criterionLabel": crit_label,
            "currentScore": score,
            "weight": criterion.get("weight"),
            "summary": criterion.get("rationale", f"Gaps in {crit_label}: {'; '.join(criterion.get('gaps', []))}"),
            "topActions": [],
            "weakQuestions": [],
        }
        
        compact_response = _compact_text_window(response_text, max_chars=15000)
        compact_rubric = _compact_text_window(rubric_text, max_chars=4000)
        
        prompt = f"""You are a CMAT RFP Scoring expert. Given a rubric criterion and the KP response, identify:
1. A concise summary of the highest-impact weakness keeping this criterion from a higher score.
2. The top 1-4 actions the proposal team should take to improve this criterion.
3. Which specific Q&A questions in the response address this criterion.
4. Include only questions that are actually present in the response/RFP text and materially tied to this criterion.
5. Return a natural count: fewer is better when only a few questions apply; do not pad to a fixed number. Maximum 8.
6. For each question, what is missing and how to improve.

CRITERION: {crit_label}
CRITERION DESCRIPTION: {criterion.get('rationale', '')}
GAPS IDENTIFIED: {'; '.join(criterion.get('gaps', []))}
RUBRIC FILE EXCERPT: {compact_rubric}

KP RESPONSE EXCERPT:
{compact_response}

Return ONLY a valid JSON object with this structure (no markdown, no explanation):
{{
  "summary": "<1-2 sentence criterion-level gap summary>",
  "topActions": ["<highest-impact action 1>", "<action 2>"],
  "questions": [
    {{
      "text": "<exact Q&A question text from response, or 'General response' if no specific Q found>",
      "whyLow": "<1-2 sentence explanation of why this scored low>",
      "missingElements": ["<specific element 1>", "<element 2>"],
      "suggestions": ["<concrete suggestion 1>", "<suggestion 2>"],
      "rewriteExample": "<1-3 sentences showing how this section could be rewritten to strengthen the criterion>"
    }}
  ]
}}""".strip()
        
        messages = [
            {"role": "system", "content": "You are a CMAT QA expert. Return only valid JSON — no markdown, no explanation outside the JSON object."},
            {"role": "user", "content": prompt},
        ]
        
        try:
            raw = call_llm_chat(messages, temperature=SCORING_MODEL_TEMPERATURE, provider=provider, max_tokens=3072)
            result = parse_llm_json_with_repair(raw, provider=provider, max_tokens=3072)
            criterion_gap["summary"] = str(result.get("summary", "")).strip() or criterion_gap["summary"]
            criterion_gap["topActions"] = [str(a).strip() for a in (result.get("topActions") or []) if str(a).strip()][:4]
            questions = result.get("questions", []) or []
            for q in questions[:8]:
                criterion_gap["weakQuestions"].append({
                    "text": str(q.get("text", "")).strip() or "General response",
                    "whyLow": str(q.get("whyLow", "")).strip(),
                    "missingElements": [str(e).strip() for e in (q.get("missingElements") or []) if e],
                    "suggestions": [str(s).strip() for s in (q.get("suggestions") or []) if s],
                    "rewriteExample": str(q.get("rewriteExample", "")).strip(),
                })
        except Exception as e:
            criterion_gap["topActions"] = [str(g).strip() for g in (criterion.get("gaps") or []) if str(g).strip()][:4]

        criterion_gaps.append(criterion_gap)
    
    return criterion_gaps


def answer_scoring_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    scoring_review = _json_safe_context(payload.get("scoringReview") or {})
    session_id = str(payload.get("sessionId") or "").strip()
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    context_summary = str(payload.get("contextSummary") or "")
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=12000)
    cache_entry = _scoring_cache_get(session_id)
    cached_context = _json_safe_context(cache_entry.get("context") if cache_entry else {})
    cached_excerpt = str(cached_context.get("documentExcerpt") or "")
    if not raw_text and cached_excerpt:
        raw_text = _compact_text_window(cached_excerpt, max_chars=12000)
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT RFP Scoring assistant for Kaiser Permanente. Answer custom scoring questions "
                "using only the provided Scoring Agent output and document text. Do not claim final approval. "
                "Do not invent scores or facts not present in the supplied context. "
                "When suggesting improvements, keep Kaiser Permanente proposal style: clear, specific, "
                "customer-focused, active voice when possible, and appropriately qualified. "
                "Reference the five default scoring dimensions (Completeness, Specificity, Relevance, "
                "Persuasiveness, Compliance) when relevant. Prefer conversation history and compact context "
                "over large document re-reads; ask for specific sections only if necessary."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "sessionId": session_id,
                    "scoringReview": scoring_review,
                    "contextSummary": context_summary,
                    "conversationHistory": conversation_history[-8:],
                    "cachedScoringContext": cached_context,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_scoring_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    scoring_review = _json_safe_context(payload.get("scoringReview") or {})
    session_id = str(payload.get("sessionId") or "").strip()
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    context_summary = str(payload.get("contextSummary") or "")
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=12000)
    cache_entry = _scoring_cache_get(session_id)
    cached_context = _json_safe_context(cache_entry.get("context") if cache_entry else {})
    cached_excerpt = str(cached_context.get("documentExcerpt") or "")
    if not raw_text and cached_excerpt:
        raw_text = _compact_text_window(cached_excerpt, max_chars=12000)
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT RFP Scoring assistant for Kaiser Permanente. Answer custom scoring questions "
                "using only the provided Scoring Agent output and document text. Do not claim final approval. "
                "Do not invent scores or facts not present in the supplied context. "
                "When suggesting improvements, keep Kaiser Permanente proposal style: clear, specific, "
                "customer-focused, active voice when possible, and appropriately qualified. "
                "Reference the five default scoring dimensions (Completeness, Specificity, Relevance, "
                "Persuasiveness, Compliance) when relevant. Prefer conversation history and compact context "
                "over large document re-reads; ask for specific sections only if necessary."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "sessionId": session_id,
                    "scoringReview": scoring_review,
                    "contextSummary": context_summary,
                    "conversationHistory": conversation_history[-8:],
                    "cachedScoringContext": cached_context,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def score_dimensions_with_llm(raw_text: str, file_names: list[str], provider: str = "gpt") -> dict:
    """
    Score all 5 default scoring dimensions holistically in a single LLM call.
    Returns { dimensions: [...], scoredBy: "llm" }.
    Falls back gracefully — caller should catch exceptions.
    """
    compact_response = _compact_text_window(raw_text, max_chars=18000)
    prompt = f"""You are an expert CMAT QA reviewer scoring a Kaiser Permanente RFP response draft.

Score the response on exactly 5 dimensions using the CMAT default scoring framework.
For each dimension provide internalScore (0–100), weightedScore (internalScore/100 × weight, rounded), a 2–3 sentence rationale citing specific evidence, and a list of gaps (empty list if none).

FINANCIAL RULE: Any question about cost, fees, pricing, rates, stop-loss, pharmacy costs, financial stability, or AM Best ratings — EXCLUDE from your assessment entirely. These are handled by Sales/UW.

DIMENSIONS:
1. id="completeness", label="Completeness", weight=20
   Did the response answer every part of the question? Compare question parts to response coverage; flag missing sub-parts.

2. id="specificity", label="Specificity", weight=20
   Concrete details vs. generic boilerplate. Detect named entities, numbers, dates, percentages; penalize vague phrases.

3. id="relevance", label="Relevance", weight=20
   Tailored to this buyer (industry, location, size). Look for client-specific mentions; penalize generic copy reused from other RFPs.

4. id="persuasiveness", label="Persuasiveness", weight=20
   Makes a case for the vendor, not just facts. Look for benefit-oriented language and clear impact statements.

5. id="compliance", label="Compliance", weight=20
   Format/readiness requirements met. Check placeholders, internal notes, unresolved blockers, and obvious formatting/completeness problems.

Return ONLY valid JSON — no markdown fences, no explanation outside the JSON:
{{
  "dimensions": [
    {{
      "id": "completeness",
      "label": "Completeness",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "specificity",
      "label": "Specificity",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "relevance",
      "label": "Relevance",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "persuasiveness",
      "label": "Persuasiveness",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "compliance",
      "label": "Compliance",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }}
  ],
  "scoredBy": "llm"
}}

Files: {", ".join(file_names)}

Response document:
{compact_response}""".strip()

    messages = [
        {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP proposal responses. Return only valid JSON — no markdown, no explanation outside the JSON object."},
        {"role": "user", "content": prompt},
    ]
    raw = call_llm_chat(messages, temperature=SCORING_MODEL_TEMPERATURE, provider=provider, max_tokens=3072)
    return parse_llm_json_with_repair(raw, provider=provider, max_tokens=3072)


def _normalize_ws(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _slugify_label(label: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(label or "").lower()).strip("-")
    return slug or "criterion"


def _parse_rubric_criteria(rubric_text: str) -> list[dict[str, Any]]:
    """
    Deterministically parse criterion + weight pairs from rubric text.
    We intentionally require enough structure to avoid hallucinated rubric criteria.
    """
    lines = [_normalize_ws(line) for line in str(rubric_text or "").splitlines()]
    parsed: list[dict[str, Any]] = []
    seen: set[str] = set()
    patterns = [
        re.compile(r"^(?:(?:q\s*)?\d{1,3}[\)\.\-:]?\s*)?(?P<label>[A-Za-z][A-Za-z0-9&(),/\'\".\-\s�]{4,}?)\s*(?:[:\-]\s*|\s+)(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", re.I),
        re.compile(r"^(?:(?:q\s*)?\d{1,3}[\)\.\-:]?\s*)?(?P<label>[A-Za-z][A-Za-z0-9&(),/\'\".\-\s�]{4,}?)\s*\((?P<weight>\d{1,3})\)\s*$", re.I),
    ]

    for line in lines:
        if len(line) < 6:
            continue
        if re.match(r"^(response|comments?)\s*:", line, re.I):
            continue
        lowered = line.lower()
        if "criteria" in lowered and "weight" in lowered:
            continue
        if lowered in {"total 100", "total: 100"}:
            continue
        for pattern in patterns:
            match = pattern.match(line)
            if not match:
                continue
            label = _normalize_ws(match.group("label"))
            weight = int(match.group("weight"))
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})
            break
        else:
            # Heuristic fallback for noisy OCR/Unicode lines:
            # "Q2: Provider Network ... 25"
            line_wo_prefix = re.sub(r"^(?:q\s*)?\d{1,3}[\)\.\-:]?\s*", "", line, flags=re.I)
            tail = re.search(r"(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", line_wo_prefix, re.I)
            if not tail:
                continue
            weight = int(tail.group("weight"))
            label = _normalize_ws(line_wo_prefix[:tail.start()]).strip(" -:;,.")
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # Delimited table-row fallback (common in DOCX/PDF extraction):
    # e.g. "1 | Cost and Fee Structure | 20"
    if len(parsed) < 4:
        for line in lines:
            if "|" not in line and "\t" not in line:
                continue
            parts = [p.strip(" -:;,.") for p in re.split(r"[|\t]+", line) if _normalize_ws(p)]
            if len(parts) < 2:
                continue
            low_join = " ".join(parts).lower()
            if ("criteria" in low_join and "weight" in low_join) or low_join.startswith("item "):
                continue
            weight_part = parts[-1]
            if not re.fullmatch(r"\d{1,3}", weight_part):
                continue
            weight = int(weight_part)
            if weight <= 0 or weight > 100:
                continue
            label_parts = parts[:-1]
            if label_parts and re.fullmatch(r"\d{1,2}", label_parts[0]):
                label_parts = label_parts[1:]
            label = _normalize_ws(" ".join(label_parts))
            if not label:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # OCR fallback: some rubrics come as a single merged line like
    # "1. Criterion ... 20 2. Criterion ... 25 ... Total 100".
    if len(parsed) < 4:
        flat = _normalize_ws(rubric_text)
        segment_pattern = re.compile(
            r"(?:(?<=\s)|^)(\d{1,2})[\.\),]\s*(.+?)(?=\s+\d{1,2}[\.\),]\s+|\s+total\s+100\b|$)",
            re.I,
        )
        for match in segment_pattern.finditer(flat):
            segment = _normalize_ws(match.group(2))
            if not segment:
                continue
            tail = re.search(r"(?P<label>.+?)\s+(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", segment, re.I)
            if not tail:
                continue
            label = _normalize_ws(tail.group("label")).strip(" -:;,.")
            weight = int(tail.group("weight"))
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # Conservative quality gate: require at least two explicit criteria, but allow
    # smaller valid rubrics instead of forcing default scoring.
    if len(parsed) < 2:
        return []
    return parsed


def _token_set(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", str(text or "").lower()))


def _match_criterion(candidate: dict[str, Any], targets: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not targets:
        return None
    cand_id = _slugify_label(str(candidate.get("id") or candidate.get("label") or ""))
    for item in targets:
        if item["id"] == cand_id:
            return item
    cand_tokens = _token_set(str(candidate.get("label") or ""))
    if not cand_tokens:
        return None
    scored = []
    for item in targets:
        overlap = len(cand_tokens & _token_set(item["label"]))
        scored.append((overlap, item))
    scored.sort(key=lambda t: t[0], reverse=True)
    return scored[0][1] if scored and scored[0][0] >= 2 else None


def _clean_rubric_document_issues(result: dict[str, Any]) -> None:
    """Remove high-noise rubric issue classifications before penalties/UI display."""
    issues = result.get("documentIssues")
    if not isinstance(issues, dict):
        result["documentIssues"] = {}
        return

    refused = []
    for item in issues.get("refusedGuarantees") or []:
        quote = str((item or {}).get("quote") or "")
        q = quote.lower()
        scope_only = bool(re.search(r"\b(not applicable|n/?a|not included|excluded)\b", q))
        explicit_refusal = bool(re.search(r"\b(do not|does not|cannot|can't|unable to|will not|won't|no)\b.{0,60}\b(guarantee|commit|warrant|promise|performance guarantee)\b", q))
        if scope_only and not explicit_refusal:
            continue
        refused.append(item)
    issues["refusedGuarantees"] = refused

    jurisdiction_only = {
        "california", "maryland", "washington", "district of columbia", "d.c.", "dc",
        "virginia", "oregon", "colorado", "georgia", "hawaii",
    }
    wrong_mentions = []
    for item in issues.get("wrongClientMentions") or []:
        wrong_client = str((item or {}).get("wrongClient") or "").strip().lower()
        quote = str((item or {}).get("quote") or "").lower()
        is_example = bool(re.search(r"\b(for example|e\.g\.|such as|if the contract|state of)\b", quote))
        if wrong_client in jurisdiction_only and is_example:
            continue
        wrong_mentions.append(item)
    issues["wrongClientMentions"] = wrong_mentions


def score_with_rubric_llm(response_text: str, rubric_text: str, file_names: list[str], rubric_file_name: str = "", provider: str = "gpt", session_id: str = "") -> dict:
    """
    Score a KP response against a client-provided rubric in a single LLM call.
    Also extracts document-level analysis: wrong-client mentions, refused guarantees,
    deferrals to attachments, generic language.
    """
    cache_key = hashlib.sha256(
        json.dumps(
            {
                "response": hashlib.sha256(str(response_text or "").encode("utf-8")).hexdigest(),
                "rubric": hashlib.sha256(str(rubric_text or "").encode("utf-8")).hexdigest(),
                "rubricFileName": rubric_file_name or "",
                "provider": normalize_provider(provider),
                "sessionId": session_id or "global",
                "version": RUBRIC_SCORING_CACHE_VERSION,
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    if cache_key in RUBRIC_RESULT_CACHE:
        return json.loads(json.dumps(RUBRIC_RESULT_CACHE[cache_key]))

    locked_criteria = _parse_rubric_criteria(rubric_text)
    if not locked_criteria:
        raise ValueError("Could not reliably parse rubric criteria/weights from uploaded rubric. Please upload a text-readable rubric (DOCX/PDF/XLSX) with explicit criterion + weight rows.")

    compact_response = _compact_text_window(response_text, max_chars=90000)
    compact_rubric = _compact_text_window(rubric_text, max_chars=16000)
    prompt = f"""You are an expert CMAT QA reviewer. Score a Kaiser Permanente RFP response against the client's official evaluation rubric, AND surface document-level issues that would hurt the score.

RUBRIC FILE: {rubric_file_name or "provided rubric"}

CLIENT RUBRIC (source excerpt):
{compact_rubric}

LOCKED RUBRIC CRITERIA (use EXACTLY these labels + weights; do NOT add/remove/rename criteria):
{json.dumps(locked_criteria, ensure_ascii=False)}

INSTRUCTIONS:

1. Use ONLY the LOCKED RUBRIC CRITERIA list as the scoring criteria.

2. For each criterion:
   a. If INTERVIEWS or POST-SUBMISSION — mark postSubmission=true, score=null because it cannot be scored from the written response.
   b. For COST, FEES, PRICING, FINANCIAL STABILITY, or RATINGS — DO score 0–100 based only on document evidence available in the response. Also mark financial=true so Sales/UW knows to validate assumptions, rates, guarantees, ratings, and final exhibits.
   c. For all other criteria: score 0–100 based on how well KP's response addresses this criterion.

3. For EVERY criterion (including financial ones), populate:
- "topStrength": one concise sentence (max 18 words) naming the strongest positive evidence for this criterion
- "topGap": one concise sentence (max 18 words) naming the highest-impact gap for this criterion
   - "strengths": 1–3 specific strengths
   - "weaknesses": 1–3 specific weaknesses
   - "missingData": specific expected data points that are missing
   - "evidenceQuotes": 1–2 short quotes (max 25 words each) from response
   - "gaps": short bullet list (max 4) of what to fix

4. Provider/network/access reasoning must be model-led and complete:
   - Read the full response context before scoring network/access/quality criteria.
   - Do not accept broad claims like "strong network" or "service area coverage" at face value if the document contains location tables, ZIP/county details, mileage/PCP counts, or service-area qualifiers that create a gap.
   - Use the locations, access metrics, service-area language, and reasonable geographic/common-knowledge reasoning available to you to identify local access disadvantages, out-of-area issues, or missing mitigation.
   - If the response mentions a location but does not directly acknowledge access limitations, mitigation, transition-of-care, telehealth, urgent/emergency, pharmacy/mail-order, navigation, or out-of-area support, reflect that in score, rationale, weaknesses, missingData, evidenceQuotes, and gaps.

5. Document-level analysis — scan ENTIRE response for:
   - "wrongClientMentions": clear mentions of a different client/employer/entity. Do not flag jurisdiction examples (for example, California, Maryland, Washington, D.C.) unless they imply the wrong client.
   - "refusedGuarantees": explicit refusal to guarantee/commit/warrant/promise. Do not flag plain "Not applicable" scope answers unless they refuse a guarantee or commitment.
   - "deferralsToAttachments": "refer to attachment" without inline summary
   - "genericLanguage": boilerplate not tailored to client

6. weightedScore = round(score / 100 * weight). Use null only for post-submission items that cannot be evaluated from the written response.

Return ONLY valid JSON, no markdown fences:
{{
  "rubricName": "<client name from rubric>",
  "clientName": "<client name to check wrong-mentions>",
  "criteria": [
    {{
      "id": "<must match LOCKED criteria id>",
      "label": "<must match LOCKED criteria label>",
      "weight": <must match LOCKED criteria weight>,
      "score": <0-100 or null>,
      "weightedScore": <int or null>,
      "rationale": "<2-3 sentences with evidence>",
      "topStrength": "<single concise strongest point>",
      "topGap": "<single concise highest-impact gap>",
      "strengths": ["<specific strength>"],
      "weaknesses": ["<specific weakness>"],
      "missingData": ["<specific missing data point>"],
      "evidenceQuotes": ["<short quote>"],
      "gaps": ["<actionable gap>"],
      "financial": <bool>,
      "postSubmission": <bool>
    }}
  ],
  "documentIssues": {{
    "wrongClientMentions": [{{"quote": "<exact quote>", "wrongClient": "<wrongly mentioned client>", "criterion": "<affected criterion or null>"}}],
    "refusedGuarantees": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "deferralsToAttachments": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "genericLanguage": [{{"description": "<what is generic>", "criterion": "<affected criterion>"}}]
  }},
  "scoredBy": "llm-rubric"
}}

KP RESPONSE DOCUMENT:
{compact_response}""".strip()

    messages = [
        {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP responses against client rubrics. Return only valid JSON — no markdown, no explanation outside the JSON object."},
        {"role": "user", "content": prompt},
    ]
    try:
        raw = call_llm_chat(
            messages,
            temperature=SCORING_MODEL_TEMPERATURE,
            provider=provider,
            max_tokens=RUBRIC_SCORING_MAX_TOKENS,
            timeout_seconds=RUBRIC_SCORING_TIMEOUT_SECONDS,
        )
        result = parse_llm_json_with_repair(raw, provider=provider, max_tokens=RUBRIC_SCORING_MAX_TOKENS)
    except Exception as primary_parse_error:
        if not (isinstance(primary_parse_error, ValueError) or is_timeout_error(primary_parse_error)):
            raise
        compact_response = _compact_text_window(response_text, max_chars=45000)
        compact_rubric_retry = _compact_text_window(rubric_text, max_chars=10000)
        compact_prompt = f"""You are an expert CMAT QA reviewer. Score a Kaiser Permanente RFP response against the client's rubric.

RUBRIC FILE: {rubric_file_name or "provided rubric"}
LOCKED RUBRIC CRITERIA (use EXACTLY these labels + weights; do NOT add/remove/rename):
{json.dumps(locked_criteria, ensure_ascii=False)}

Return ONLY valid JSON, no markdown:
{{
  "rubricName": "<client name from rubric>",
  "clientName": "<client name to check wrong-mentions>",
  "criteria": [
    {{
      "id": "<must match LOCKED criteria id>",
      "label": "<must match LOCKED criteria label>",
      "weight": <must match LOCKED criteria weight>,
      "score": <0-100 or null>,
      "weightedScore": <int or null>,
      "rationale": "<1-2 concise sentences with evidence>",
      "topStrength": "<single concise strongest point>",
      "topGap": "<single concise highest-impact gap>",
      "strengths": ["<max 1 item>"],
      "weaknesses": ["<max 1 item>"],
      "missingData": ["<max 1 item>"],
      "evidenceQuotes": ["<max 1 short quote>"],
      "gaps": ["<max 2 items>"],
      "financial": <bool>,
      "postSubmission": <bool>
    }}
  ],
  "documentIssues": {{
    "wrongClientMentions": [{{"quote": "<exact quote>", "wrongClient": "<wrongly mentioned client>", "criterion": "<affected criterion or null>"}}],
    "refusedGuarantees": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "deferralsToAttachments": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "genericLanguage": [{{"description": "<what is generic>", "criterion": "<affected criterion>"}}]
  }},
  "scoredBy": "llm-rubric"
}}

CLIENT RUBRIC (source excerpt):
{compact_rubric_retry}

KP RESPONSE DOCUMENT EXCERPT:
{compact_response}""".strip()
        compact_messages = [
            {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP responses against client rubrics. Return only valid JSON — no markdown, no explanation outside the JSON object."},
            {"role": "user", "content": compact_prompt},
        ]
        compact_raw = call_llm_chat(
            compact_messages,
            temperature=SCORING_MODEL_TEMPERATURE,
            provider=provider,
            max_tokens=6144,
            timeout_seconds=RUBRIC_COMPACT_RETRY_TIMEOUT_SECONDS,
        )
        try:
            result = parse_llm_json_with_repair(compact_raw, provider=provider, max_tokens=6144)
        except ValueError as compact_parse_error:
            raise ValueError(
                f"{primary_parse_error} Compact rubric retry failed: {compact_parse_error}"
            ) from compact_parse_error

    # Canonicalize and strictly align LLM output to the locked rubric criteria.
    incoming_criteria = result.get("criteria", []) or []
    aligned: list[dict[str, Any]] = []
    locked_by_id = {c["id"]: c for c in locked_criteria}
    used_locked_ids: set[str] = set()
    for item in incoming_criteria:
        matched = _match_criterion(item, locked_criteria)
        if not matched or matched["id"] in used_locked_ids:
            continue
        used_locked_ids.add(matched["id"])
        score = item.get("score")
        if score is not None:
            try:
                score = max(0, min(100, int(score)))
            except Exception:
                score = None
        financial = bool(item.get("financial"))
        post_submission = bool(item.get("postSubmission"))
        weighted = None if score is None else round(score / 100 * int(matched["weight"]))
        aligned.append({
            "id": matched["id"],
            "label": matched["label"],
            "weight": int(matched["weight"]),
            "score": score,
            "weightedScore": weighted,
            "rationale": str(item.get("rationale") or ""),
            "topStrength": str(item.get("topStrength") or ""),
            "topGap": str(item.get("topGap") or ""),
            "strengths": item.get("strengths") or [],
            "weaknesses": item.get("weaknesses") or [],
            "missingData": item.get("missingData") or [],
            "evidenceQuotes": item.get("evidenceQuotes") or [],
            "gaps": item.get("gaps") or [],
            "financial": financial,
            "postSubmission": post_submission,
        })

    # Ensure every locked criterion is present so UI always reflects uploaded rubric exactly.
    aligned_ids = {c["id"] for c in aligned}
    for locked in locked_criteria:
        if locked["id"] in aligned_ids:
            continue
        aligned.append({
            "id": locked["id"],
            "label": locked["label"],
            "weight": int(locked["weight"]),
            "score": None,
            "weightedScore": None,
            "rationale": "Criterion was in rubric but could not be reliably scored from the current model output.",
            "topStrength": "",
            "topGap": "Confirm response evidence for this rubric criterion.",
            "strengths": [],
            "weaknesses": ["Unable to score reliably — review criterion manually."],
            "missingData": [],
            "evidenceQuotes": [],
            "gaps": ["Confirm response evidence for this rubric criterion."],
            "financial": False,
            "postSubmission": False,
        })

    result["criteria"] = aligned
    _clean_rubric_document_issues(result)

    # Apply wrong-client penalty: each wrong-client mention drops the affected criterion's score by 10 pts (min 0)
    wrong_mentions = (result.get("documentIssues") or {}).get("wrongClientMentions") or []
    if wrong_mentions:
        affected_criteria = {_slugify_label(m.get("criterion", "")) for m in wrong_mentions if m.get("criterion")}
        for c in result.get("criteria", []):
            if c.get("score") is None:
                continue
            cid = _slugify_label(c.get("label", ""))
            if cid in affected_criteria or not affected_criteria:
                penalty = 10 if cid in affected_criteria else 3
                c["score"] = max(0, int(c["score"]) - penalty)
                c["weightedScore"] = round(c["score"] / 100 * c["weight"])
                c.setdefault("gaps", []).insert(0, f"⚠️ Wrong-client mention detected (-{penalty} pts penalty applied)")

    criteria = result.get("criteria", [])
    total_weight = sum(int(c.get("weight") or 0) for c in criteria)
    excluded_weight = sum(int(c.get("weight") or 0) for c in criteria if c.get("financial") or c.get("postSubmission"))
    scoreable_weight = max(0, total_weight - excluded_weight)
    total = sum(c.get("weightedScore") or 0 for c in criteria if c.get("weightedScore") is not None)
    scoreable_percent = round((total / scoreable_weight) * 100) if scoreable_weight else 0
    grade = "A" if scoreable_percent >= 90 else "B" if scoreable_percent >= 80 else "C" if scoreable_percent >= 70 else "D" if scoreable_percent >= 60 else "F"
    result["overall"] = total
    result["scoreableWeight"] = scoreable_weight
    result["excludedWeight"] = excluded_weight
    result["totalWeight"] = total_weight
    result["scoreablePercent"] = scoreable_percent
    result["grade"] = grade
    
    # Generate criterion-to-question gaps for rubric-centric view (used by Find Critical Gaps feature)
    try:
        criterion_gaps = _generate_criterion_gaps(criteria, response_text, rubric_text, provider=provider)
        result["criterionGaps"] = criterion_gaps
    except Exception as e:
        result["criterionGaps"] = []
    
    RUBRIC_RESULT_CACHE[cache_key] = json.loads(json.dumps(result))
    return result
# Matches the interface expected by src/intake/llmClient.js

try:
    from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request
    from fastapi.responses import StreamingResponse
    from pydantic import BaseModel, ConfigDict, Field
    from fastapi.middleware.cors import CORSMiddleware

    app = FastAPI(title="CMAT File Parser")

    class FlexiblePayload(BaseModel):
        model_config = ConfigDict(extra="allow")


    class ProfileModel(BaseModel):
        model_config = ConfigDict(extra="allow")

        client: str = NOT_DETECTED
        broker: str = NOT_DETECTED
        requestType: str = NOT_DETECTED
        planYear: str = NOT_DETECTED
        dueDate: str = NOT_DETECTED
        markets: list[str] = Field(default_factory=list)
        businessLine: str = NOT_DETECTED
        opportunityType: str = NOT_DETECTED
        product: str = NOT_DETECTED
        primaryWorkType: str = NOT_DETECTED
        networkAdequacyScope: str = NOT_DETECTED
        classificationConfidence: str = NOT_DETECTED
        literalQuestionMarks: int = 0
        estimatedResponseItems: int = 0
        questionCountRationale: str = NOT_DETECTED
        responseAreas: list[str] = Field(default_factory=list)
        complianceTopics: list[str] = Field(default_factory=list)
        requiredAttachments: list[str] = Field(default_factory=list)
        complexitySignals: list[str] = Field(default_factory=list)
        missingInformation: list[str] = Field(default_factory=list)
        evidence: list[str] = Field(default_factory=list)
        classificationEvidence: list[str] = Field(default_factory=list)


    class ChatMessage(BaseModel):
        role: str = ""
        content: str = ""


    class RiskItem(BaseModel):
        model_config = ConfigDict(extra="allow")

        title: str | None = None
        severity: str | None = None
        rationale: str | None = None


    class ChatRequest(BaseModel):
        question: str
        profile: ProfileModel | dict[str, Any] = Field(default_factory=dict)
        complexity: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        risks: list[RiskItem | str | dict[str, Any]] = Field(default_factory=list)
        recommendation: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        conversationHistory: list[ChatMessage | dict[str, Any]] = Field(default_factory=list)
        rawText: str = ""
        provider: str = "gpt"

    class QaChatRequest(BaseModel):
        question: str
        qaReview: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        rawText: str = ""
        provider: str = "gpt"

    class ExtractQaItemsRequest(BaseModel):
        rawText: str = ""
        provider: str = "gpt"

    class CompareQaReviewsRequest(BaseModel):
        question: str = ""
        preQaReview: str = ""
        currentReview: str = ""

    class ScoringChatRequest(BaseModel):
        question: str
        scoringReview: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        rawText: str = ""
        provider: str = "gpt"
        sessionId: str = ""
        conversationHistory: list[dict[str, Any]] = Field(default_factory=list)
        contextSummary: str = ""

    class ScoreDimensionsRequest(BaseModel):
        rawText: str = ""
        fileNames: list[str] = Field(default_factory=list)
        provider: str = "gpt"
        sessionId: str = ""

    class ScoreWithRubricRequest(BaseModel):
        responseText: str = ""
        rubricText: str = ""
        fileNames: list[str] = Field(default_factory=list)
        rubricFileName: str = ""
        provider: str = "gpt"
        sessionId: str = ""

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:5174",
            "http://127.0.0.1:5174",
            "https://cmatagent-gtahaagudefzdxbq.canadacentral-01.azurewebsites.net",
        ],
        allow_origin_regex=ALLOWED_CORS_ORIGIN_REGEX,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        allow_private_network=True,
    )

    @app.post("/extract")
    async def extract(files: list[UploadFile] = File(...), password: str | None = Form(None)):
        """
        Accepts one or more files, returns combined extracted text.
        The frontend Assignment Agent handles scoring/recommendation.
        """
        results = []
        combined_text = []
        for upload in files:
            content = await upload.read()
            result = parse_file(upload.filename, content, password=password)
            results.append(result)
            combined_text.append(f"{upload.filename}\n{result['text']}")

        password_error = next(
            (err for r in results if isinstance((err := r.get("error")), str) and err.startswith("PASSWORD_")),
            None,
        )
        if password_error:
            raise HTTPException(status_code=422, detail=password_error)

        raw_text = "\n\n".join(combined_text)
        errors = [r["error"] for r in results if r["error"]]
        persistence = persist_document_artifacts(
            raw_text=raw_text,
            file_names=[r["filename"] for r in results],
            errors=errors,
            source_type="parsed-document",
        )

        return {
            "rawText": raw_text,
            "fileNames": [r["filename"] for r in results],
            "errors": errors,
            "persistence": persistence,
        }

    @app.post("/extract-profile")
    async def extract_profile(files: list[UploadFile] = File(...), provider: str = Form("gpt"), password: str | None = Form(None)):
        """
        Parse uploaded files, call the configured backend LLM for factual field extraction,
        and return a profile for the frontend Assignment Agent.
        """
        results = []
        combined_text = []
        for upload in files:
            content = await upload.read()
            result = parse_file(upload.filename, content, password=password)
            results.append(result)
            combined_text.append(f"{upload.filename}\n{result['text']}")

        password_error = next(
            (err for r in results if isinstance((err := r.get("error")), str) and err.startswith("PASSWORD_")),
            None,
        )
        if password_error:
            raise HTTPException(status_code=422, detail=password_error)

        raw_text = "\n\n".join(combined_text)
        file_names = [r["filename"] for r in results]
        errors = [r["error"] for r in results if r["error"]]
        extraction = extract_intake_profile_with_provider(raw_text, file_names, provider)
        profile, validation_warnings, validation_errors = validate_intake_extraction_contract(extraction)
        profile = enrich_intake_profile(profile, raw_text)
        profile, enrichment_warnings = validate_profile_contract(profile)
        profile["_semanticEnrichmentApplied"] = True
        persistence = persist_document_artifacts(
            raw_text=raw_text,
            file_names=file_names,
            errors=errors + validation_errors,
            warnings=validation_warnings + enrichment_warnings,
            profile=profile,
            source_type="intake-profile",
        )
        return {
            "profile": profile,
            "rawText": raw_text,
            "fileNames": file_names,
            "errors": errors + validation_errors,
            "warnings": validation_warnings + enrichment_warnings,
            "persistence": persistence,
        }

    @app.post("/chat")
    async def chat(request: ChatRequest):
        return {"answer": answer_intake_question(request.model_dump())}

    @app.post("/chat-stream")
    async def chat_stream(request: ChatRequest):
        return StreamingResponse(
            stream_tokens_as_sse(answer_intake_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/qa-chat")
    async def qa_chat(request: QaChatRequest):
        return {"answer": answer_qa_question(request.model_dump())}

    @app.post("/qa-chat-stream")
    async def qa_chat_stream(request: QaChatRequest):
        return StreamingResponse(
            stream_tokens_as_sse(answer_qa_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/compare")
    async def compare_qa_reviews(request: CompareQaReviewsRequest):
        messages = [
            {
                "role": "system",
                "content": (
                    "You are a QA audit analyst. You compare a Pre-QA review against a current review "
                    "for the same RFP question to assess what has been addressed, what has not, and "
                    "what was newly suggested. Respond only with a valid JSON object."
                ),
            },
            {
                "role": "user",
                "content": json.dumps(
                    {
                        "question": request.question,
                        "preQaReview": request.preQaReview,
                        "currentReview": request.currentReview,
                        "instructions": (
                            "Return a JSON object with exactly these keys: "
                            "addressed (list of strings), "
                            "not_addressed (list of strings), "
                            "new_suggestions (list of strings), "
                            "addressed_pct (integer 0-100), "
                            "not_addressed_pct (integer 0-100), "
                            "overall_summary (string)."
                        ),
                    },
                    ensure_ascii=False,
                ),
            },
        ]
        raw = call_llm_chat(messages, temperature=0.1, provider="gpt", max_tokens=1200)
        raw = re.sub(r"^```[a-z]*\s*|\s*```$", "", raw.strip(), flags=re.IGNORECASE)
        try:
            return json.loads(raw)
        except Exception:
            return {"raw": raw, "parse_error": True}

    @app.post("/extract-qa-items")
    async def extract_qa_items(request: ExtractQaItemsRequest):
        return extract_qa_items_with_llm(request.model_dump())

    @app.post("/score-chat")
    async def score_chat(request: ScoringChatRequest):
        if request.sessionId and (request.rawText or request.contextSummary):
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "chat",
                    "scoringReview": request.scoringReview,
                    "contextSummary": request.contextSummary,
                    "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
                },
            )
        return {"answer": answer_scoring_question(request.model_dump())}

    @app.post("/score-chat-stream")
    async def score_chat_stream(request: ScoringChatRequest):
        if request.sessionId and (request.rawText or request.contextSummary):
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "chat",
                    "scoringReview": request.scoringReview,
                    "contextSummary": request.contextSummary,
                    "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
                },
            )
        return StreamingResponse(
            stream_tokens_as_sse(answer_scoring_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/score-dimensions")
    async def score_dimensions(request: ScoreDimensionsRequest):
        result = score_dimensions_with_llm(
            raw_text=request.rawText,
            file_names=request.fileNames,
            provider=request.provider,
        )
        _scoring_cache_set(
            request.sessionId,
            {
                "mode": "default-dimensions",
                "fileNames": request.fileNames,
                "overall": sum((d.get("weightedScore") or 0) for d in (result.get("dimensions") or [])),
                "dimensions": result.get("dimensions") or [],
                "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
            },
        )
        return result

    @app.post("/score-with-rubric")
    async def score_with_rubric(request: ScoreWithRubricRequest):
        try:
            result = score_with_rubric_llm(
                response_text=request.responseText,
                rubric_text=request.rubricText,
                file_names=request.fileNames,
                rubric_file_name=request.rubricFileName,
                provider=request.provider,
                session_id=request.sessionId,
            )
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "rubric",
                    "fileNames": request.fileNames,
                    "rubricFileName": request.rubricFileName,
                    "overall": result.get("overall"),
                    "criteria": result.get("criteria") or [],
                    "documentIssues": result.get("documentIssues") or {},
                    "documentExcerpt": _compact_text_window(request.responseText, max_chars=12000),
                    "rubricExcerpt": _compact_text_window(request.rubricText, max_chars=4000),
                },
            )
            return result
        except ValueError as err:
            # User-correctable rubric input issue (e.g., image-only rubric with no OCR text)
            raise HTTPException(status_code=422, detail=str(err))
        except Exception as err:
            raise HTTPException(status_code=500, detail=f"Rubric scoring failed: {err}")

    @app.post("/debug-docx")
    async def debug_docx(file: UploadFile = File(...)):
        """
        Returns paragraph metadata for a Word document so you can see exactly
        what python-docx detects for each paragraph.
        Upload a single .docx file and inspect the JSON response.
        """
        from docx import Document
        content = await file.read()
        doc = Document(io.BytesIO(content))

        def _chain_has_numpr(style) -> bool:
            visited: set = set()
            s = style
            while s is not None:
                sid = getattr(s, "style_id", id(s))
                if sid in visited:
                    break
                visited.add(sid)
                try:
                    if s.element is not None and "w:numPr" in s.element.xml:
                        return True
                except Exception:
                    pass
                s = getattr(s, "base_style", None)
            return False

        def _style_chain(style) -> list:
            names, visited = [], set()
            s = style
            while s is not None:
                sid = getattr(s, "style_id", id(s))
                if sid in visited:
                    break
                visited.add(sid)
                names.append(s.name)
                s = getattr(s, "base_style", None)
            return names

        paras = []
        for i, para in enumerate(doc.paragraphs):
            style_lower = para.style.name.lower()
            has_numpr_p = "w:numPr" in para._p.xml
            chain_numpr = _chain_has_numpr(para.style)
            is_list_name = any(kw in style_lower for kw in ("list", "number", "bullet"))
            is_l1numb = bool(re.match(r"^l\d.*numb", style_lower))
            runs = [r for r in para.runs if r.text.strip()]
            is_bold = bool(runs) and all(r.bold for r in runs)
            try:
                fi = para.paragraph_format.first_line_indent
                hanging = fi is not None and fi < 0
            except Exception:
                hanging = False
            is_list = is_list_name or is_l1numb or has_numpr_p or chain_numpr or hanging
            paras.append({
                "index": i,
                "style": para.style.name,
                "style_chain": _style_chain(para.style),
                "text": para.text.strip()[:120] or "(empty)",
                "numPr_in_para_xml": has_numpr_p,
                "numPr_in_style_chain": chain_numpr,
                "hanging_indent": hanging,
                "is_bold": is_bold,
                "detected_as": "list" if is_list else ("bold" if is_bold else "normal"),
            })
        return {"total": len(paras), "paragraphs": paras}

    @app.post("/add-word-comments")
    async def add_word_comments(
        file: UploadFile = File(...),
        comments: str = Form(...),
    ):
        import json as _json
        import zipfile
        import datetime
        from lxml import etree
        from fastapi.responses import StreamingResponse

        WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        W = f"{{{WNS}}}"
        XNSS = "http://www.w3.org/XML/1998/namespace"
        CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
        RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
        COMMENTS_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
        COMMENTS_CT_VAL = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"

        content = await file.read()
        comment_list = _json.loads(comments)
        in_zip = zipfile.ZipFile(io.BytesIO(content))
        names = set(in_zip.namelist())
        doc_tree = etree.fromstring(in_zip.read("word/document.xml"))
        nsmap = {"w": WNS}

        def _para_text(p_el):
            return "".join((t.text or "") for t in p_el.findall(".//w:t", nsmap))

        qnum_re = re.compile(r"^(?:question\s*\d+\s*[:\.\)]\s*|q\s*\d+\s*[:\.\)]\s*|\d+\s*[:\.\)]\s*)", re.IGNORECASE)

        def _normalize(text: str) -> str:
            value = re.sub(r"\s+", " ", (text or "").strip())
            value = qnum_re.sub("", value).strip()
            return value[:120].lower()

        para_map_norm = {}
        para_map_raw = {}
        for paragraph in doc_tree.findall(".//w:p", nsmap):
            raw_text = _para_text(paragraph)
            norm_key = _normalize(raw_text)
            raw_key = re.sub(r"\s+", " ", raw_text.strip())[:120].lower()
            if norm_key:
                para_map_norm.setdefault(norm_key, []).append(paragraph)
            if raw_key:
                para_map_raw.setdefault(raw_key, []).append(paragraph)

        def _find_para(question_text: str):
            norm_key = _normalize(question_text)
            raw_key = re.sub(r"\s+", " ", question_text.strip())[:120].lower()
            if norm_key in para_map_norm:
                return para_map_norm[norm_key][0]
            if raw_key in para_map_raw:
                return para_map_raw[raw_key][0]
            for para_key, paragraphs in para_map_norm.items():
                if norm_key and para_key and (norm_key.startswith(para_key) or para_key.startswith(norm_key[:80])):
                    return paragraphs[0]
            return None

        comments_existed = "word/comments.xml" in names
        if comments_existed:
            comments_tree = etree.fromstring(in_zip.read("word/comments.xml"))
        else:
            comments_tree = etree.fromstring(f'<w:comments xmlns:w="{WNS}"/>'.encode())

        existing_ids = [int(el.get(f"{W}id", 0)) for el in comments_tree.findall(f"{W}comment")]
        next_id = max(existing_ids, default=-1) + 1
        date_str = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")

        def _replace_para_highlighted(para_el, new_text: str):
            """Replace all runs in a paragraph with a single yellow-highlighted, bold, red-coloured run."""
            for child in list(para_el):
                if child.tag != f"{W}pPr":
                    para_el.remove(child)
            new_r = etree.Element(f"{W}r")
            rPr = etree.SubElement(new_r, f"{W}rPr")
            hl = etree.SubElement(rPr, f"{W}highlight")
            hl.set(f"{W}val", "yellow")
            etree.SubElement(rPr, f"{W}b")
            col = etree.SubElement(rPr, f"{W}color")
            col.set(f"{W}val", "FF0000")
            new_t = etree.SubElement(new_r, f"{W}t")
            new_t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
            new_t.text = new_text
            para_el.append(new_r)

        replaced = 0
        injected = 0
        not_found = []

        for entry in comment_list:
            question_text = entry.get("questionText", "")
            user_comment = entry.get("userComment", "")
            final_answer = entry.get("finalAnswer", "")
            orig_responses = entry.get("originalResponses", [])

            if not question_text:
                continue

            # Replace response paragraph text with finalAnswer (yellow highlight + bold + red)
            if final_answer and orig_responses:
                for orig in orig_responses:
                    if not orig:
                        continue
                    resp_para = _find_para(orig)
                    if resp_para is not None:
                        _replace_para_highlighted(resp_para, final_answer)
                        replaced += 1
                        break

            if not user_comment:
                continue
            paragraph = _find_para(question_text)
            if paragraph is None:
                not_found.append(question_text[:60])
                continue

            comment_id = next_id + injected
            comment_el = etree.Element(f"{W}comment")
            comment_el.set(f"{W}id", str(comment_id))
            comment_el.set(f"{W}author", "QA Reviewer")
            comment_el.set(f"{W}date", date_str)
            comment_el.set(f"{W}initials", "QR")

            comment_p = etree.Element(f"{W}p")
            comment_ppr = etree.Element(f"{W}pPr")
            comment_style = etree.Element(f"{W}pStyle")
            comment_style.set(f"{W}val", "CommentText")
            comment_ppr.append(comment_style)
            comment_p.append(comment_ppr)

            annotation_run = etree.Element(f"{W}r")
            annotation_rpr = etree.Element(f"{W}rPr")
            annotation_style = etree.Element(f"{W}rStyle")
            annotation_style.set(f"{W}val", "CommentReference")
            annotation_rpr.append(annotation_style)
            annotation_run.append(annotation_rpr)
            annotation_run.append(etree.Element(f"{W}annotationRef"))
            comment_p.append(annotation_run)

            text_run = etree.Element(f"{W}r")
            text_el = etree.Element(f"{W}t")
            text_el.set(f"{{{XNSS}}}space", "preserve")
            text_el.text = user_comment
            text_run.append(text_el)
            comment_p.append(text_run)
            comment_el.append(comment_p)
            comments_tree.append(comment_el)

            comment_start = etree.Element(f"{W}commentRangeStart")
            comment_start.set(f"{W}id", str(comment_id))
            paragraph.insert(0, comment_start)
            comment_end = etree.Element(f"{W}commentRangeEnd")
            comment_end.set(f"{W}id", str(comment_id))
            paragraph.append(comment_end)
            reference_run = etree.Element(f"{W}r")
            reference_rpr = etree.SubElement(reference_run, f"{W}rPr")
            reference_style = etree.SubElement(reference_rpr, f"{W}rStyle")
            reference_style.set(f"{W}val", "CommentReference")
            reference = etree.SubElement(reference_run, f"{W}commentReference")
            reference.set(f"{W}id", str(comment_id))
            paragraph.append(reference_run)
            injected += 1

        def _xml_bytes(tree):
            return etree.tostring(tree, xml_declaration=True, encoding="UTF-8", standalone=True)

        out_buf = io.BytesIO()
        with zipfile.ZipFile(out_buf, "w", zipfile.ZIP_DEFLATED) as out_zip:
            for name in in_zip.namelist():
                if name == "word/document.xml":
                    out_zip.writestr(name, _xml_bytes(doc_tree))
                elif name == "word/comments.xml":
                    out_zip.writestr(name, _xml_bytes(comments_tree))
                elif name == "[Content_Types].xml" and not comments_existed and injected:
                    ct_tree = etree.fromstring(in_zip.read(name))
                    override = etree.SubElement(ct_tree, f"{{{CT_NS}}}Override")
                    override.set("PartName", "/word/comments.xml")
                    override.set("ContentType", COMMENTS_CT_VAL)
                    out_zip.writestr(name, _xml_bytes(ct_tree))
                elif name == "word/_rels/document.xml.rels" and not comments_existed and injected:
                    rels_tree = etree.fromstring(in_zip.read(name))
                    used_ids = {el.get("Id", "") for el in rels_tree}
                    rel_id = next(f"rId{i}" for i in range(100, 999) if f"rId{i}" not in used_ids)
                    rel = etree.SubElement(rels_tree, f"{{{RELS_NS}}}Relationship")
                    rel.set("Id", rel_id)
                    rel.set("Type", COMMENTS_REL_TYPE)
                    rel.set("Target", "comments.xml")
                    out_zip.writestr(name, _xml_bytes(rels_tree))
                else:
                    out_zip.writestr(name, in_zip.read(name))
            if not comments_existed and injected:
                out_zip.writestr("word/comments.xml", _xml_bytes(comments_tree))

        print(f"[add-word-comments] injected={injected}, replaced={replaced}, not_found={len(not_found)}, not_found_list={not_found}")
        out_buf.seek(0)
        return StreamingResponse(
            out_buf,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={
                "Content-Disposition": 'attachment; filename="qa-reviewed.docx"',
                "X-Injected-Count": str(injected),
                "X-Not-Found-Count": str(len(not_found)),
                "Access-Control-Expose-Headers": "X-Injected-Count, X-Not-Found-Count",
            },
        )

    QA_SESSIONS_FILE = Path(__file__).parent / "qa_sessions.json"

    @app.get("/qa-sessions")
    def get_qa_sessions():
        try:
            if QA_SESSIONS_FILE.exists():
                return json.loads(QA_SESSIONS_FILE.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"[qa-sessions] read error: {exc}")
        return {}

    @app.post("/qa-sessions")
    async def save_qa_sessions(request: Request):
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JSON: {exc}")
        try:
            if QA_SESSIONS_FILE.exists():
                existing = json.loads(QA_SESSIONS_FILE.read_text(encoding="utf-8"))
            else:
                existing = {}
            # Deep-merge each file's session: preserve __ meta keys from existing
            # unless the incoming payload explicitly provides them
            for fname, incoming_session in body.items():
                stored_session = existing.get(fname, {})
                merged = {**incoming_session}
                for key, val in stored_session.items():
                    if key.startswith("__") and key not in incoming_session:
                        merged[key] = val
                existing[fname] = merged
            QA_SESSIONS_FILE.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[qa-sessions] saved {list(body.keys())} → {QA_SESSIONS_FILE}")
        except Exception as exc:
            print(f"[qa-sessions] write error: {exc}")
            raise HTTPException(status_code=500, detail=f"Could not save QA sessions: {exc}")

    # @app.delete("/qa-sessions/{filename:path}")
    # def delete_qa_session(filename: str):
    #     """Delete a stored QA session entry by filename."""
    #     try:
    #         if QA_SESSIONS_FILE.exists():
    #             existing = json.loads(QA_SESSIONS_FILE.read_text(encoding="utf-8"))
    #         else:
    #             existing = {}
    #         removed = existing.pop(filename, None) is not None
    #         QA_SESSIONS_FILE.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
    #         if removed:
    #             print(f"[qa-sessions] deleted {filename} → {QA_SESSIONS_FILE}")
    #         return {"ok": True, "deleted": removed, "files": list(existing.keys())}
    #     except Exception as exc:
    #         print(f"[qa-sessions] delete error: {exc}")
    #         from fastapi import HTTPException
    #         raise HTTPException(status_code=500, detail=str(exc))

    @app.get("/health")
    def health():
        tesseract_cmd = resolve_tesseract_path()
        return {
            "status": "ok",
            "defaultProvider": normalize_provider(),
            "gptConfigured": azure_configured(),
            "azureAnthropicConfigured": azure_anthropic_configured(),
            "ocrConfigured": bool(tesseract_cmd),
            "tesseractCmd": tesseract_cmd or "Not detected",
            **storage_status(),
        }

except ImportError:
    app = None  # FastAPI not installed — run as CLI only


# ── CLI usage ─────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python parse_file.py <path_to_file>")
        sys.exit(1)

    path = Path(sys.argv[1])
    if not path.exists():
        print(f"File not found: {path}")
        sys.exit(1)

    result = parse_file(path.name, path.read_bytes())
    if result["error"]:
        print(f"ERROR: {result['error']}")
    else:
        print(result["text"][:3000])  # Preview first 3000 chars
