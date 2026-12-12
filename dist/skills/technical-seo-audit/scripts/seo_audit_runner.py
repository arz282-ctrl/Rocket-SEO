#!/usr/bin/env python3
"""Run the technical SEO system prompt against one or more target URLs.

The script has two modes:
- Evidence-only: fetch and inspect URLs without an LLM call.
- Live audit: send deterministic page evidence plus the system prompt to an
  OpenAI-compatible Chat Completions endpoint and save JSONL results.

The live mode requires the Sandbox OpenAI-compatible environment variables and
an explicitly supplied model. It intentionally runs URLs sequentially to keep
costs, rate limits, and reproducibility predictable.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlparse, urlunparse
from urllib.request import Request, urlopen

DEFAULT_USER_AGENT = "technical-seo-audit-runner/1.0 (+https://example.com/audit)"
DEFAULT_TIMEOUT = 20
DEFAULT_MAX_BYTES = 1_500_000
ALLOWED_STATUSES = {
    "pass",
    "issue",
    "intentional exception",
    "not applicable",
    "unable to verify",
    "needs human review",
}
ALLOWED_CATEGORIES = {
    "noindex",
    "meta_titles",
    "meta_descriptions",
    "image_alt_text",
    "core_web_vitals",
    "xml_sitemap",
    "og_image",
    "broken_links",
    "heading_hierarchy",
    "url_slugs",
    "internal_links",
    "canonical_tags",
    "https",
    "image_optimization",
    "schema_markup",
    "search_console",
    "h1_usage",
    "robots_txt",
    "mobile_responsiveness",
}
REQUIRED_TOP_LEVEL = {
    "audit",
    "scope",
    "methodology",
    "executive_summary",
    "findings",
    "checklist_results",
    "uncertainty_register",
    "remediation_roadmap",
    "verification_plan",
}


class EvidenceParser(HTMLParser):
    """Extract signals that can be collected without a browser or crawler."""

    def __init__(self, base_url: str) -> None:
        super().__init__(convert_charrefs=True)
        self.base_url = base_url
        self.title_parts: list[str] = []
        self._in_title = False
        self.meta: dict[str, str] = {}
        self.link_tags: list[dict[str, str]] = []
        self.headings: list[dict[str, str]] = []
        self.images: list[dict[str, str]] = []
        self.links: list[dict[str, str]] = []
        self.json_ld_count = 0
        self.json_ld_texts: list[str] = []
        self._current_script_parts: list[str] | None = None
        self._current_heading: dict[str, str] | None = None
        self._script_type: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {key.lower(): value or "" for key, value in attrs}
        tag = tag.lower()
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            key = values.get("name", "").lower() or values.get("property", "").lower()
            if key:
                self.meta[key] = values.get("content", "").strip()
        elif tag == "link":
            self.link_tags.append(values)
        elif tag in {f"h{i}" for i in range(1, 7)}:
            self._current_heading = {"level": tag, "text": ""}
            self.headings.append(self._current_heading)
        elif tag == "img":
            self.images.append(
                {
                    "src": urljoin(self.base_url, values.get("src", "")),
                    "alt": values.get("alt", ""),
                    "has_alt": "alt" in values,
                    "width": values.get("width", ""),
                    "height": values.get("height", ""),
                }
            )
        elif tag == "a":
            href = values.get("href", "")
            if href:
                self.links.append({"href": urljoin(self.base_url, href), "rel": values.get("rel", "")})
        elif tag == "script":
            self._script_type = values.get("type", "").lower()
            if self._script_type == "application/ld+json":
                self.json_ld_count += 1
                self._current_script_parts = []

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag == "title":
            self._in_title = False
        elif tag in {f"h{i}" for i in range(1, 7)}:
            self._current_heading = None
        elif tag == "script":
            if self._script_type == "application/ld+json" and self._current_script_parts is not None:
                self.json_ld_texts.append("".join(self._current_script_parts).strip())
            self._current_script_parts = None
            self._script_type = None

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
        if self._current_heading is not None:
            self._current_heading["text"] += data
        if self._current_script_parts is not None:
            self._current_script_parts.append(data)


def normalize_url(value: str) -> str:
    """Return a canonical input URL with HTTPS default and no fragment."""
    value = value.strip()
    if not value:
        raise ValueError("URL cannot be empty")
    if not re.match(r"^https?://", value, flags=re.IGNORECASE):
        value = "https://" + value
    parsed = urlparse(value)
    if not parsed.netloc:
        raise ValueError(f"Invalid URL: {value}")
    return urlunparse((parsed.scheme.lower(), parsed.netloc.lower(), parsed.path or "/", "", parsed.query, ""))


def _meta_value(parser: EvidenceParser, *keys: str) -> str | None:
    for key in keys:
        if key in parser.meta and parser.meta[key]:
            return parser.meta[key]
    return None


def _analyze_json_ld(parser: EvidenceParser) -> dict[str, Any]:
    errors: list[str] = []
    types: list[str] = []
    documents: list[dict[str, Any]] = []
    for index, raw in enumerate(parser.json_ld_texts):
        try:
            value = json.loads(raw)
        except json.JSONDecodeError as error:
            errors.append(f"JSON-LD block {index + 1}: {error.msg} at character {error.pos}")
            continue
        inherited_context = value.get("@context") if isinstance(value, dict) else None
        if isinstance(value, dict) and isinstance(value.get("@graph"), list):
            nodes = value["@graph"]
        else:
            nodes = value if isinstance(value, list) else [value]
        for node in nodes:
            if not isinstance(node, dict):
                errors.append(f"JSON-LD block {index + 1}: top level must be an object or array of objects")
                continue
            node_types = node.get("@type", [])
            if isinstance(node_types, str):
                node_types = [node_types]
            if isinstance(node_types, list):
                types.extend(str(item) for item in node_types if item)
            missing = [key for key in ("@context", "@type") if not node.get(key) and not (key == "@context" and inherited_context)]
            documents.append({"has_context": "@context" in node, "has_type": "@type" in node, "types": node_types, "missing_core_fields": missing})
            if missing:
                errors.append(f"JSON-LD block {index + 1}: missing {', '.join(missing)}")
    return {
        "json_ld_valid": parser.json_ld_count > 0 and not errors,
        "json_ld_errors": errors,
        "json_ld_types": sorted(set(types)),
        "json_ld_documents": documents,
    }


def extract_page_evidence(url: str, html: str, *, status_code: int | None = None, final_url: str | None = None) -> dict[str, Any]:
    """Extract reproducible HTML evidence for the LLM and offline tests."""
    parser = EvidenceParser(url)
    parser.feed(html)
    parsed_url = urlparse(final_url or url)
    internal_links = [link for link in parser.links if urlparse(link["href"]).netloc == parsed_url.netloc]
    heading_counts = {f"h{i}": sum(h["level"] == f"h{i}" for h in parser.headings) for i in range(1, 7)}
    missing_alt = sum(not image.get("has_alt", False) for image in parser.images)
    empty_alt = sum(image.get("has_alt", False) and image.get("alt", "") == "" for image in parser.images)
    evidence = {
        "url": url,
        "final_url": final_url or url,
        "status_code": status_code,
        "title": "".join(parser.title_parts).strip() or None,
        "meta_description": _meta_value(parser, "description"),
        "robots": _meta_value(parser, "robots", "googlebot"),
        "canonical": next(
            (tag.get("href") for tag in parser.link_tags if tag.get("rel", "").lower() == "canonical"),
            None,
        ),
        "og_image": _meta_value(parser, "og:image"),
        "viewport": _meta_value(parser, "viewport"),
        "heading_counts": heading_counts,
        "h1_count": heading_counts["h1"],
        "headings": parser.headings,
        "image_count": len(parser.images),
        "images_missing_alt": missing_alt,
        "images_with_empty_alt": empty_alt,
        "images": parser.images[:100],
        "link_count": len(parser.links),
        "internal_link_count": len(internal_links),
        "internal_links": internal_links[:100],
        "has_json_ld": parser.json_ld_count > 0,
        "json_ld_count": parser.json_ld_count,
        "html_bytes": len(html.encode("utf-8", errors="replace")),
    }
    evidence.update(_analyze_json_ld(parser))
    return evidence


def fetch_url(url: str, *, timeout: int = DEFAULT_TIMEOUT, max_bytes: int = DEFAULT_MAX_BYTES, user_agent: str = DEFAULT_USER_AGENT) -> dict[str, Any]:
    """Fetch a URL and return evidence or an explicit fetch error."""
    request = Request(url, headers={"User-Agent": user_agent, "Accept": "text/html,application/xhtml+xml"})
    observed_at = datetime.now(timezone.utc).isoformat()
    try:
        with urlopen(request, timeout=timeout) as response:
            raw = response.read(max_bytes + 1)
            truncated = len(raw) > max_bytes
            html = raw[:max_bytes].decode(response.headers.get_content_charset() or "utf-8", errors="replace")
            evidence = extract_page_evidence(
                url,
                html,
                status_code=getattr(response, "status", None),
                final_url=response.geturl(),
            )
            evidence.update(
                {
                    "observed_at": observed_at,
                    "content_type": response.headers.get("Content-Type"),
                    "truncated": truncated,
                    "fetch_error": None,
                }
            )
            return evidence
    except HTTPError as error:
        body = error.read(max_bytes).decode("utf-8", errors="replace")
        evidence = extract_page_evidence(url, body, status_code=error.code, final_url=error.geturl())
        evidence.update({"observed_at": observed_at, "fetch_error": f"HTTP {error.code}: {error.reason}", "truncated": False})
        return evidence
    except (URLError, TimeoutError, ValueError, OSError) as error:
        return {
            "url": url,
            "final_url": url,
            "status_code": None,
            "observed_at": observed_at,
            "fetch_error": f"{type(error).__name__}: {error}",
        }


def build_user_prompt(url: str, evidence: dict[str, Any]) -> str:
    """Build the per-URL user message for the system prompt."""
    evidence_json = json.dumps(evidence, ensure_ascii=False, indent=2, sort_keys=True)
    return f"""Audit this target URL using the technical SEO system instructions.\n\nTarget URL: {url}\n\nDeterministic page evidence:\n```json\n{evidence_json}\n```\n\nUse the supplied evidence as observations, distinguish missing evidence from defects, and do not invent crawl, Search Console, ranking, traffic, Core Web Vitals, or conversion data. Return the complete audit as valid JSON only, following the required response structure and exact status values in the system instructions."""


def _result_for_category(report: dict[str, Any], category: str) -> dict[str, Any] | None:
    results = report.get("checklist_results", [])
    if not isinstance(results, list):
        return None
    return next((item for item in results if isinstance(item, dict) and item.get("category") == category), None)


def _evidence_text(result: dict[str, Any] | None) -> str:
    if not result:
        return ""
    return json.dumps(result.get("evidence", []), ensure_ascii=False).lower()


def validate_custom_rules(report: Any, evidence: dict[str, Any] | None = None) -> dict[str, Any]:
    """Apply conservative, deterministic rules to CWV and structured data claims."""
    errors: list[str] = []
    warnings: list[str] = []
    rule_results: list[dict[str, Any]] = []
    if not isinstance(report, dict):
        return {"valid": False, "errors": ["Custom rules require a JSON object report"], "warnings": [], "rule_results": []}

    cwv = _result_for_category(report, "core_web_vitals")
    if cwv:
        text = _evidence_text(cwv)
        status = cwv.get("status")
        has_field_terms = bool(re.search(r"field[ -]?(data|evidence)|crux|real[ -]?user|rum", text))
        has_negative_field_statement = bool(
            re.search(
                r"(?:field[ -]?(?:data|evidence)|crux|real[ -]?user|rum)"
                r"[^.]{0,80}(?:not collected|unavailable|missing|not available|absent|without)"
                r"|(?:not collected|unavailable|missing|not available|absent|without)"
                r"[^.]{0,80}(?:field[ -]?(?:data|evidence)|crux|real[ -]?user|rum)",
                text,
            )
        )
        has_field = has_field_terms and not has_negative_field_statement
        has_lab = bool(re.search(r"lab|lighthouse|synthetic", text))
        has_metrics = bool(re.search(r"\b(lcp|inp|cls)\b", text))
        has_segmentation = bool(re.search(r"75th|percentile|mobile|desktop|template|geograph", text))
        if status == "pass" and not has_field:
            errors.append("Core Web Vitals pass requires field/real-user evidence; lab-only or absent data cannot support a pass.")
        elif status == "issue" and has_lab and not has_field:
            warnings.append("Core Web Vitals issue is based on lab evidence only; confirm impact with field data.")
        if status in {"pass", "issue"} and not has_metrics:
            warnings.append("Core Web Vitals result does not name LCP, INP, or CLS metrics.")
        if status == "pass" and not has_segmentation:
            warnings.append("Core Web Vitals pass should state the 75th percentile and relevant device/template segments.")

        metric_values: dict[str, float] = {}
        percentile: float | None = None
        for item in cwv.get("evidence", []) if isinstance(cwv.get("evidence"), list) else []:
            if not isinstance(item, dict):
                continue
            metrics = item.get("metrics")
            if isinstance(metrics, dict):
                for key in ("lcp", "inp", "cls"):
                    if isinstance(metrics.get(key), (int, float)):
                        metric_values[key] = float(metrics[key])
                if isinstance(metrics.get("percentile"), (int, float)):
                    percentile = float(metrics["percentile"])
        thresholds = {"lcp": 2.5, "inp": 200.0, "cls": 0.1}
        if metric_values and percentile is not None and percentile >= 75 and status == "pass":
            failed = [f"{key.upper()}={value:g}" for key, value in metric_values.items() if value > thresholds[key]]
            if failed:
                errors.append("Core Web Vitals pass conflicts with failing 75th-percentile metrics: " + ", ".join(failed) + ".")
        rule_results.append({"rule": "cwv_field_evidence", "valid": not any("Core Web Vitals" in error for error in errors), "has_field_evidence": has_field, "has_lab_evidence": has_lab})

    schema_result = _result_for_category(report, "schema_markup")
    if schema_result:
        status = schema_result.get("status")
        json_ld_count = int((evidence or {}).get("json_ld_count") or 0)
        json_ld_errors = (evidence or {}).get("json_ld_errors") or []
        if status == "pass" and json_ld_errors:
            errors.append("Schema markup pass conflicts with invalid JSON-LD: " + "; ".join(json_ld_errors[:3]))
        elif status == "issue" and json_ld_errors:
            warnings.append("Schema markup contains invalid or incomplete JSON-LD that should be remediated.")
        if status == "pass" and json_ld_count == 0:
            warnings.append("No JSON-LD was detected; verify microdata, RDFa, or other structured data manually before accepting a schema pass.")
        rule_results.append({"rule": "schema_json_ld", "valid": not (status == "pass" and bool(json_ld_errors)), "json_ld_count": json_ld_count, "json_ld_errors": json_ld_errors})

    return {"valid": not errors, "errors": errors, "warnings": warnings, "rule_results": rule_results}


def validate_report_shape(report: Any, evidence: dict[str, Any] | None = None) -> dict[str, Any]:
    """Validate the high-value contract fields without requiring jsonschema."""
    if not isinstance(report, dict):
        return {"valid": False, "missing": sorted(REQUIRED_TOP_LEVEL), "errors": ["Report must be a JSON object"], "warnings": [], "rule_results": []}
    missing = sorted(REQUIRED_TOP_LEVEL - set(report))
    errors: list[str] = []
    findings = report.get("findings", [])
    checklist_results = report.get("checklist_results", [])
    if not isinstance(findings, list):
        errors.append("findings must be an array")
    if not isinstance(checklist_results, list):
        errors.append("checklist_results must be an array")
    for index, finding in enumerate(findings if isinstance(findings, list) else []):
        if not isinstance(finding, dict):
            errors.append(f"findings[{index}] must be an object")
            continue
        status = finding.get("status")
        if status not in ALLOWED_STATUSES:
            errors.append(f"findings[{index}].status is invalid: {status!r}")
        category = finding.get("category")
        if category is not None and category not in ALLOWED_CATEGORIES:
            errors.append(f"findings[{index}].category is invalid: {category!r}")
    for index, result in enumerate(checklist_results if isinstance(checklist_results, list) else []):
        if not isinstance(result, dict):
            errors.append(f"checklist_results[{index}] must be an object")
            continue
        status = result.get("status")
        if status not in ALLOWED_STATUSES:
            errors.append(f"checklist_results[{index}].status is invalid: {status!r}")
        category = result.get("category")
        if category is not None and category not in ALLOWED_CATEGORIES:
            errors.append(f"checklist_results[{index}].category is invalid: {category!r}")
    custom = validate_custom_rules(report, evidence)
    errors.extend(custom["errors"])
    return {
        "valid": not missing and not errors,
        "missing": missing,
        "errors": errors,
        "warnings": custom["warnings"],
        "rule_results": custom["rule_results"],
    }


def _load_system_prompt(path: Path) -> str:
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        raise ValueError(f"System prompt is empty: {path}")
    return text


def _read_urls(values: Iterable[str], input_file: Path | None) -> list[str]:
    urls = list(values)
    if input_file:
        urls.extend(line.strip() for line in input_file.read_text(encoding="utf-8").splitlines() if line.strip() and not line.lstrip().startswith("#"))
    normalized: list[str] = []
    seen: set[str] = set()
    for value in urls:
        url = normalize_url(value)
        if url not in seen:
            normalized.append(url)
            seen.add(url)
    if not normalized:
        raise ValueError("Provide at least one URL or --input file")
    return normalized


def run_live_audit(system_prompt: str, url: str, evidence: dict[str, Any], model: str, *, max_completion_tokens: int | None = None) -> tuple[Any, dict[str, Any]]:
    """Call the Sandbox OpenAI-compatible Chat Completions endpoint."""
    try:
        from openai import OpenAI
    except ImportError as error:
        raise RuntimeError("Live mode requires the openai Python package") from error
    client = OpenAI()
    request: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": build_user_prompt(url, evidence)},
        ],
        "response_format": {"type": "json_object"},
    }
    if max_completion_tokens is not None:
        request["max_completion_tokens"] = max_completion_tokens
    response = client.chat.completions.create(**request)
    content = response.choices[0].message.content or ""
    try:
        report = json.loads(content)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"LLM returned non-JSON content: {content[:500]!r}") from error
    usage = response.usage.model_dump() if response.usage is not None else {}
    return report, usage


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("urls", nargs="*", help="Target URL(s)")
    parser.add_argument("--input", type=Path, help="Text file with one URL per line")
    parser.add_argument("--output", type=Path, default=Path("seo-audit-results.jsonl"), help="Output JSONL path")
    parser.add_argument("--system-prompt", type=Path, default=Path(__file__).resolve().parents[1] / "technical-seo-audit.system-prompt.md")
    parser.add_argument("--model", help="Explicit OpenAI-compatible model ID for live mode")
    parser.add_argument("--dry-run", action="store_true", help="Fetch evidence and write prompts without calling an LLM")
    parser.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT)
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    parser.add_argument("--max-completion-tokens", type=int)
    args = parser.parse_args(argv)

    try:
        urls = _read_urls(args.urls, args.input)
        system_prompt = _load_system_prompt(args.system_prompt)
        if not args.dry_run and not args.model:
            parser.error("--model is required unless --dry-run is used")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("w", encoding="utf-8") as output:
            for url in urls:
                evidence = fetch_url(url, timeout=args.timeout, max_bytes=args.max_bytes)
                record: dict[str, Any] = {
                    "url": url,
                    "observed_at": evidence.get("observed_at"),
                    "evidence": evidence,
                    "prompt": build_user_prompt(url, evidence) if args.dry_run else None,
                    "report": None,
                    "validation": None,
                    "usage": None,
                    "error": None,
                }
                if not args.dry_run:
                    try:
                        report, usage = run_live_audit(
                            system_prompt,
                            url,
                            evidence,
                            args.model,
                            max_completion_tokens=args.max_completion_tokens,
                        )
                        record["report"] = report
                        record["validation"] = validate_report_shape(report, evidence)
                        record["usage"] = usage
                    except Exception as error:  # Keep one URL failure from hiding other results.
                        record["error"] = f"{type(error).__name__}: {error}"
                output.write(json.dumps(record, ensure_ascii=False) + "\n")
                output.flush()
                print(f"processed {url}", file=sys.stderr)
    except (OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
