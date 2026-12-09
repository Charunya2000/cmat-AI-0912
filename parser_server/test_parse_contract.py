import unittest
import re
from unittest.mock import patch

from parse_file import (
    anthropic_messages_url,
    anthropic_payload_from_messages,
    enrich_intake_profile,
    normalize_provider,
    parse_file,
    read_anthropic_text,
    validate_intake_extraction_contract,
)
from storage import chunk_text, persist_document_artifacts, storage_status


class IntakeExtractionContractTests(unittest.TestCase):
    def test_product_text_is_removed_from_markets(self):
        profile, warnings, errors = validate_intake_extraction_contract({
            "profile": {
                "client": "AARP",
                "markets": "Fully Insured Medical",
                "product": "Not detected",
                "businessLine": "Not detected",
                "requestType": "RFR / Renewal Request",
                "opportunityType": "Renewal",
            }
        })

        self.assertEqual(errors, [])
        self.assertEqual(profile["markets"], [])
        self.assertEqual(profile["product"], "Fully Insured Medical")
        self.assertTrue(any("product/funding" in warning for warning in warnings))

    def test_valid_market_string_is_coerced_to_list(self):
        profile, warnings, errors = validate_intake_extraction_contract({
            "profile": {
                "client": "AARP",
                "markets": "California; Mid-Atlantic",
                "product": "Fully insured medical",
                "businessLine": "Multi-market",
                "requestType": "RFR / Renewal Request",
                "opportunityType": "Renewal",
            }
        })

        self.assertEqual(errors, [])
        self.assertEqual(profile["markets"], ["California", "Mid-Atlantic"])
        self.assertTrue(any("coerced to a list" in warning for warning in warnings))

    def test_non_object_profile_reports_error(self):
        profile, warnings, errors = validate_intake_extraction_contract({"profile": []})

        self.assertEqual(profile["markets"], [])
        self.assertEqual(warnings, [])
        self.assertTrue(errors)

    def test_anthropic_url_targets_messages_endpoint(self):
        self.assertEqual(
            anthropic_messages_url("https://example.services.ai.azure.com/anthropic/"),
            "https://example.services.ai.azure.com/anthropic/v1/messages",
        )

    def test_anthropic_payload_moves_system_message_to_system_field(self):
        with patch.dict("os.environ", {"AZURE_ANTHROPIC_DEPLOYMENT": "claude-sonnet-4-6"}):
            payload = anthropic_payload_from_messages(
                [
                    {"role": "system", "content": "Use only provided data."},
                    {"role": "user", "content": "Summarize this."},
                ],
                temperature=0,
                max_tokens=512,
            )

        self.assertEqual(payload["model"], "claude-sonnet-4-6")
        self.assertEqual(payload["system"], "Use only provided data.")
        self.assertEqual(payload["messages"], [{"role": "user", "content": "Summarize this."}])
        self.assertEqual(payload["max_tokens"], 512)

    def test_read_anthropic_text_extracts_text_blocks(self):
        self.assertEqual(
            read_anthropic_text({"content": [{"type": "text", "text": "hello"}, {"type": "text", "text": "world"}]}),
            "hello\nworld",
        )

    def test_normalize_provider_defaults_to_gpt(self):
        self.assertEqual(normalize_provider(None), "gpt")
        self.assertEqual(normalize_provider("gpt"), "gpt")
        self.assertEqual(normalize_provider("sonnet"), "anthropic")
        self.assertEqual(normalize_provider("anthropic"), "anthropic")

    def test_renewal_with_network_mention_is_not_network_primary(self):
        profile = enrich_intake_profile(
            {
                "client": "AARP",
                "requestType": "Network Adequacy",
                "primaryWorkType": "Network Adequacy",
                "opportunityType": "Renewal",
                "networkAdequacyScope": "Not detected",
            },
            "AARP 2027 RFR renewal questionnaire. Please answer one network adequacy question.",
        )

        self.assertEqual(profile["requestType"], "RFR / Renewal Request")
        self.assertEqual(profile["primaryWorkType"], "Renewal")
        self.assertEqual(profile["networkAdequacyScope"], "mentioned-only")

    def test_inflated_response_item_estimate_is_capped(self):
        raw_text = "\n".join(f"Please provide item {index + 1}." for index in range(147))
        profile = enrich_intake_profile(
            {
                "client": "AARP",
                "requestType": "RFR / Renewal Request",
                "opportunityType": "Renewal",
                "estimatedResponseItems": 250,
                "questionVolume": 250,
                "questionCountRationale": "LLM estimated workbook workload.",
            },
            raw_text,
        )

        self.assertEqual(profile["estimatedResponseItems"], 147)
        self.assertEqual(profile["questionVolume"], 147)
        self.assertIn("Adjusted to the parsed document response-item count", profile["questionCountRationale"])

    def test_storage_status_defaults_to_disabled(self):
        with patch.dict(
            "os.environ",
            {
                "MONGODB_CONNECTION_STRING": "",
                "MONGODB_DATABASE": "",
                "MONGODB_COLLECTION": "",
                "AZURE_SEARCH_ENDPOINT": "",
                "AZURE_SEARCH_KEY": "",
                "AZURE_SEARCH_INDEX_NAME": "",
            },
            clear=False,
        ):
            status = storage_status()

        self.assertFalse(status["cosmosConfigured"])
        self.assertFalse(status["searchConfigured"])

    def test_persistence_noops_when_storage_is_not_configured(self):
        with patch.dict(
            "os.environ",
            {
                "MONGODB_CONNECTION_STRING": "",
                "MONGODB_DATABASE": "",
                "MONGODB_COLLECTION": "",
                "AZURE_SEARCH_ENDPOINT": "",
                "AZURE_SEARCH_KEY": "",
                "AZURE_SEARCH_INDEX_NAME": "",
            },
            clear=False,
        ):
            result = persist_document_artifacts(raw_text="hello", file_names=["a.txt"])

        self.assertEqual(result, {"enabled": False})

    def test_chunk_text_splits_large_text(self):
        chunks = chunk_text("alpha\n" + ("x" * 20), max_chars=10)

        self.assertGreaterEqual(len(chunks), 3)
        self.assertTrue(all(len(chunk) <= 10 for chunk in chunks))

    def test_fehb_docx_uses_question_styles_not_decimal_answer_as_question(self):
        import io
        from docx import Document
        from docx.enum.style import WD_STYLE_TYPE

        doc = Document()
        styles = doc.styles
        question_style = styles.add_style("R.io Question L1 - Numbered", WD_STYLE_TYPE.PARAGRAPH)
        answer_style = styles.add_style("R.io Answer Style", WD_STYLE_TYPE.PARAGRAPH)
        doc.add_paragraph(
            "Please include the URL link to your online claim-filing method through your website.",
            style=question_style,
        )
        doc.add_paragraph("Members can file claims through kp.org.", style=answer_style)
        doc.add_paragraph("22.5 million virtual care visits, including 1.5 million on-demand encounters", style=answer_style)
        doc.add_paragraph("Do you confirm coverage of all ACIP-recommended vaccines, Yes or No?", style=question_style)
        doc.add_paragraph("Yes", style=answer_style)
        buffer = io.BytesIO()
        doc.save(buffer)

        result = parse_file("fehb-regression.docx", buffer.getvalue())
        text = result["text"]

        self.assertIsNone(result["error"])
        self.assertEqual(len(re.findall(r"(?m)^Q\d+:", text)), 2)
        self.assertIn("Q1: Please include the URL link to your online claim-filing method", text)
        self.assertNotIn("Q1: 5 million virtual care visits", text)

    def test_xlsx_parser_returns_workbook_text(self):
        import io
        import openpyxl

        workbook = openpyxl.Workbook()
        sheet = workbook.active
        sheet.title = "Instructions and Disclaimer"
        sheet.append(["AARP"])
        sheet.append(["Kaiser Mid-Atlantic and Kaiser California Renewal Instructions Document"])
        sheet.append(["Overview"])
        sheet.append(["WTW is issuing a request for renewal for 2027 fully insured medical programs."])
        buffer = io.BytesIO()
        workbook.save(buffer)

        result = parse_file("AARP - 2027 RFR - Kaiser.xlsx", buffer.getvalue())
        text = result["text"]

        self.assertIsNone(result["error"])
        self.assertIn("## Instructions and Disclaimer", text)
        self.assertIn("Kaiser Mid-Atlantic and Kaiser California", text)
        self.assertIn("fully insured medical programs", text)
        self.assertNotEqual(text, "None")


if __name__ == "__main__":
    unittest.main()
