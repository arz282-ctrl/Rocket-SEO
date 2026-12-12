#!/usr/bin/env python3
"""Normalize a Google Search Console performance CSV into audit evidence JSON.

The script accepts common Search Console export variants, validates the required
performance columns, normalizes numeric values, preserves useful dimensions,
and writes a provider-neutral JSON evidence document for an SEO agent.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from datetime import date
from pathlib import Path
from typing import Any, Iterable, TextIO

SCHEMA_VERSION = "1.0"

# Search Console exports use slightly different labels depending on report type,
# locale, and whether the export is a query or page report.
HEADER_ALIASES: dict[str, set[str]] = {
    "query": {"query", "queries", "top query", "top queries", "search query"},
    "page": {"page", "pages", "top page", "top pages", "landing page", "landing page url", "url"},
    "clicks": {"clicks", "click"},
    "impressions": {"impressions", "impression"},
    "ctr": {"ctr", "click through rate", "clickthrough rate", "click through percentage"},
    "position": {"position", "average position", "avg position"},
    "country": {"country", "countries"},
    "device": {"device", "devices"},
    "date": {"date", "day"},
    "search_appearance": {"search appearance", "search appearances", "appearance"},
}
REQUIRED_METRICS = ("clicks", "impressions", "ctr", "position")
DIMENSIONS = ("query", "page")
OPTIONAL_DIMENSIONS = ("country", "device", "date", "search_appearance")
BLANK_VALUES = {"", "-", "—", "n/a", "na", "null", "none"}


class GSCValidationError(ValueError):
    """A structured input or row-validation error."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        missing_columns: list[str] | None = None,
        row_number: int | None = None,
        column: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.missing_columns = missing_columns or []
        self.row_number = row_number
        self.column = column

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.missing_columns:
            payload["missing_columns"] = self.missing_columns
        if self.row_number is not None:
            payload["row_number"] = self.row_number
        if self.column is not None:
            payload["column"] = self.column
        return payload


def _header_key(value: str) -> str:
    value = value.lstrip("\ufeff").strip().lower()
    return re.sub(r"[^a-z0-9]+", " ", value).strip()


def _alias_to_canonical() -> dict[str, str]:
    return {alias: canonical for canonical, aliases in HEADER_ALIASES.items() for alias in aliases}


_ALIAS_TO_CANONICAL = _alias_to_canonical()


def normalize_headers(headers: Iterable[str]) -> tuple[dict[str, str], list[str]]:
    """Map canonical field names to their original CSV headers.

    The missing list includes the four required metric columns and a combined
    ``page_or_query`` requirement when neither dimension is present.
    """
    mapping: dict[str, str] = {}
    duplicates: list[str] = []
    for raw_header in headers:
        key = _header_key(raw_header)
        canonical = _ALIAS_TO_CANONICAL.get(key)
        if canonical is None:
            continue
        if canonical in mapping:
            duplicates.append(canonical)
        else:
            mapping[canonical] = raw_header

    if duplicates:
        duplicate_names = sorted(set(duplicates))
        raise GSCValidationError(
            "DUPLICATE_CANONICAL_COLUMNS",
            "Multiple CSV headers map to the same canonical field: " + ", ".join(duplicate_names),
            column=duplicate_names[0],
        )

    missing = [field for field in REQUIRED_METRICS if field not in mapping]
    if not any(field in mapping for field in DIMENSIONS):
        missing.append("page_or_query")
    return mapping, missing


def parse_numeric(value: Any, *, percentage: bool = False) -> float | None:
    """Parse a Search Console numeric cell, returning None for blank markers."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("boolean is not a numeric Search Console value")
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if text.lower() in BLANK_VALUES:
        return None
    had_percent_sign = text.endswith("%")
    cleaned = text.replace(",", "").replace(" ", "").rstrip("%")
    try:
        number = float(cleaned)
    except ValueError as error:
        raise ValueError(f"invalid numeric value: {value!r}") from error
    if percentage and had_percent_sign:
        number /= 100
    return number


def _validate_iso_date(value: str | None, field_name: str) -> str | None:
    if value is None:
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError as error:
        raise GSCValidationError("INVALID_DATE", f"{field_name} must use YYYY-MM-DD: {value!r}", column=field_name) from error
    return parsed.isoformat()


def _date_range(start_date: str | None, end_date: str | None) -> dict[str, str] | None:
    start = _validate_iso_date(start_date, "start_date")
    end = _validate_iso_date(end_date, "end_date")
    if start and end and start > end:
        raise GSCValidationError("INVALID_DATE_RANGE", "start_date must be on or before end_date")
    if not start and not end:
        return None
    return {"start": start or "", "end": end or ""}


def _value(row: dict[str, Any], headers: dict[str, str], field: str) -> Any:
    original = headers.get(field)
    return row.get(original) if original else None


def _normalized_row(row: dict[str, Any], headers: dict[str, str], row_number: int) -> dict[str, Any]:
    result: dict[str, Any] = {}
    query = _value(row, headers, "query")
    page = _value(row, headers, "page")
    if query is not None:
        result["query"] = str(query).strip() or None
    if page is not None:
        result["page"] = str(page).strip() or None

    for field in OPTIONAL_DIMENSIONS:
        value = _value(row, headers, field)
        if value is not None and str(value).strip() not in BLANK_VALUES:
            result[field] = str(value).strip()

    for field in REQUIRED_METRICS:
        raw_value = _value(row, headers, field)
        try:
            result[field] = parse_numeric(raw_value, percentage=field == "ctr")
        except ValueError as error:
            raise GSCValidationError(
                "INVALID_NUMERIC_VALUE",
                f"Row {row_number} has an invalid {field} value: {raw_value!r}",
                row_number=row_number,
                column=field,
            ) from error
    return result


def _sum_values(rows: list[dict[str, Any]], field: str) -> float | None:
    values = [row[field] for row in rows if isinstance(row.get(field), (int, float))]
    return round(sum(values), 10) if values else None


def ingest_csv(
    input_path: str | Path,
    *,
    site_url: str | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
    search_type: str = "web",
) -> dict[str, Any]:
    """Read, validate, normalize, and summarize one GSC CSV export."""
    path = Path(input_path)
    if not path.is_file():
        raise GSCValidationError("INPUT_NOT_FOUND", f"CSV input does not exist: {path}")

    try:
        handle: TextIO = path.open("r", newline="", encoding="utf-8-sig")
    except OSError as error:
        raise GSCValidationError("INPUT_READ_ERROR", f"Unable to read CSV input: {error}") from error

    with handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None:
            raise GSCValidationError("MISSING_HEADER", "CSV input does not contain a header row", row_number=1)
        headers, missing = normalize_headers(reader.fieldnames)
        if missing:
            raise GSCValidationError(
                "MISSING_REQUIRED_COLUMNS",
                "CSV input is missing required columns: " + ", ".join(missing),
                missing_columns=missing,
                row_number=1,
            )

        rows: list[dict[str, Any]] = []
        for row_number, row in enumerate(reader, start=2):
            if None in row:
                raise GSCValidationError(
                    "EXTRA_CSV_FIELDS",
                    f"Row {row_number} contains more cells than the header row",
                    row_number=row_number,
                )
            rows.append(_normalized_row(row, headers, row_number))

    date_range = _date_range(start_date, end_date)
    return {
        "schema_version": SCHEMA_VERSION,
        "evidence_type": "google_search_console_performance",
        "source": {
            "file": str(path),
            "site_url": site_url,
            "search_type": search_type,
            "date_range": date_range,
            "input_columns": reader.fieldnames,
            "mapped_columns": headers,
        },
        "row_count": len(rows),
        "rows": rows,
        "summary": {
            "clicks": _sum_values(rows, "clicks"),
            "impressions": _sum_values(rows, "impressions"),
            "rows_with_missing_clicks": sum(row["clicks"] is None for row in rows),
            "rows_with_missing_impressions": sum(row["impressions"] is None for row in rows),
            "rows_with_missing_ctr": sum(row["ctr"] is None for row in rows),
            "rows_with_missing_position": sum(row["position"] is None for row in rows),
        },
        "validation": {
            "valid": True,
            "required_columns": list(REQUIRED_METRICS) + ["page_or_query"],
            "warnings": [],
        },
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="GSC CSV export path")
    parser.add_argument("--output", required=True, type=Path, help="JSON evidence output path; use - for stdout")
    parser.add_argument("--site-url", help="Authorized site URL represented by the export")
    parser.add_argument("--start-date", help="Export start date in YYYY-MM-DD format")
    parser.add_argument("--end-date", help="Export end date in YYYY-MM-DD format")
    parser.add_argument("--search-type", default="web", help="Search type metadata, such as web, image, video, or news")
    parser.add_argument("--pretty", action="store_true", help="Indent JSON output")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        evidence = ingest_csv(
            args.input,
            site_url=args.site_url,
            start_date=args.start_date,
            end_date=args.end_date,
            search_type=args.search_type,
        )
        text = json.dumps(evidence, ensure_ascii=False, indent=2 if args.pretty else None) + "\n"
        if str(args.output) == "-":
            sys.stdout.write(text)
        else:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(text, encoding="utf-8")
        return 0
    except GSCValidationError as error:
        print(json.dumps({"valid": False, "error": error.to_dict()}, ensure_ascii=False), file=sys.stderr)
        return 2
    except OSError as error:
        print(json.dumps({"valid": False, "error": {"code": "OUTPUT_WRITE_ERROR", "message": str(error)}}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
