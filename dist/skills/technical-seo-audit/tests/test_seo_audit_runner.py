import json
from pathlib import Path

import pytest

from seo_audit_runner import (
    build_user_prompt,
    extract_page_evidence,
    normalize_url,
    validate_custom_rules,
    validate_report_shape,
)


PROMPT = "You are an evidence-led technical SEO audit agent."


def test_normalize_url_adds_scheme_and_removes_fragment():
    assert normalize_url("example.com/page#section") == "https://example.com/page"


def test_extract_page_evidence_collects_core_html_signals():
    html = """
    <html lang="en">
      <head>
        <title>Example product</title>
        <meta name="description" content="A useful product description">
        <meta name="robots" content="index,follow">
        <link rel="canonical" href="https://example.com/product">
        <meta property="og:image" content="https://example.com/image.jpg">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <script type="application/ld+json">{"@type":"Product"}</script>
      </head>
      <body>
        <h1>Example product</h1><h2>Features</h2>
        <img src="hero.jpg" alt="Product hero">
        <img src="decorative.svg" alt="">
        <a href="/buy">Buy now</a>
      </body>
    </html>
    """
    evidence = extract_page_evidence("https://example.com/product", html)
    assert evidence["title"] == "Example product"
    assert evidence["meta_description"] == "A useful product description"
    assert evidence["robots"] == "index,follow"
    assert evidence["canonical"] == "https://example.com/product"
    assert evidence["og_image"] == "https://example.com/image.jpg"
    assert evidence["h1_count"] == 1
    assert evidence["heading_counts"]["h2"] == 1
    assert evidence["image_count"] == 2
    assert evidence["images_missing_alt"] == 0
    assert evidence["internal_link_count"] == 1
    assert evidence["has_json_ld"] is True


def test_extract_page_evidence_distinguishes_missing_and_empty_alt():
    html = '<html><body><img src="missing.jpg"><img src="decorative.svg" alt=""></body></html>'
    evidence = extract_page_evidence("https://example.com", html)
    assert evidence["images_missing_alt"] == 1
    assert evidence["images_with_empty_alt"] == 1


def test_cwv_pass_requires_field_data_and_segmentation():
    report = {"checklist_results": [{
        "category": "core_web_vitals",
        "status": "pass",
        "evidence": [{
            "source": "Lighthouse lab audit",
            "observation": "LCP 1.8s, INP 120ms, CLS 0.04",
        }],
    }]}
    result = validate_custom_rules(report, {"url": "https://example.com"})
    assert result["valid"] is False
    assert any("field" in error.lower() for error in result["errors"])


def test_cwv_negative_field_data_wording_cannot_support_pass():
    report = {"checklist_results": [{
        "category": "core_web_vitals",
        "status": "pass",
        "evidence": [{
            "source": "Audit notes",
            "observation": "Field data was not collected; Lighthouse lab audit reports LCP 1.8s, INP 120ms, CLS 0.04.",
        }],
    }]}
    result = validate_custom_rules(report, {"url": "https://example.com"})
    assert result["valid"] is False
    assert any("field" in error.lower() for error in result["errors"])


def test_cwv_field_metrics_at_75th_percentile_can_pass():
    report = {"checklist_results": [{
        "category": "core_web_vitals",
        "status": "pass",
        "evidence": [{
            "source": "CrUX field data",
            "method": "75th percentile by mobile and desktop",
            "observation": "LCP 2.2s, INP 180ms, CLS 0.08",
        }],
    }]}
    result = validate_custom_rules(report, {"url": "https://example.com"})
    assert result["valid"] is True
    assert result["warnings"] == []


def test_invalid_json_ld_cannot_support_schema_pass():
    html = '<script type="application/ld+json">{"@context":"https://schema.org",</script>'
    evidence = extract_page_evidence("https://example.com", html)
    report = {"checklist_results": [{
        "category": "schema_markup",
        "status": "pass",
        "evidence": [{"source": "HTML", "observation": "Structured data is valid."}],
    }]}
    result = validate_custom_rules(report, evidence)
    assert result["valid"] is False
    assert any("JSON-LD" in error for error in result["errors"])


def test_json_ld_graph_container_is_valid_schema_evidence():
    html = '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage","name":"Example"}]}</script>'
    evidence = extract_page_evidence("https://example.com", html)
    assert evidence["json_ld_valid"] is True
    assert evidence["json_ld_types"] == ["WebPage"]


def test_build_user_prompt_contains_url_evidence_and_json_instruction():
    evidence = {"url": "https://example.com", "status_code": 200, "title": "Example"}
    prompt = build_user_prompt("https://example.com", evidence)
    assert "https://example.com" in prompt
    assert "status_code" in prompt
    assert "JSON" in prompt


def test_validate_report_shape_accepts_minimal_contract():
    report = {
        "audit": {"title": "Audit", "audit_date": "2026-12-09", "target": "https://example.com", "audit_type": "page", "overall_confidence": "medium"},
        "scope": {},
        "methodology": {},
        "executive_summary": {},
        "findings": [],
        "checklist_results": [],
        "uncertainty_register": [],
        "remediation_roadmap": [],
        "verification_plan": {},
    }
    result = validate_report_shape(report)
    assert result["valid"] is True
    assert result["missing"] == []


def test_validate_report_shape_rejects_missing_top_level_sections():
    result = validate_report_shape({"audit": {}})
    assert result["valid"] is False
    assert "findings" in result["missing"]


def test_validate_report_shape_flags_unknown_status():
    report = {
        "audit": {}, "scope": {}, "methodology": {}, "executive_summary": {},
        "findings": [{"id": "SEO-001", "status": "failed"}],
        "checklist_results": [], "uncertainty_register": [],
        "remediation_roadmap": [], "verification_plan": {},
    }
    result = validate_report_shape(report)
    assert result["valid"] is False
    assert any("status" in error for error in result["errors"])
