import csv
from pathlib import Path
from tempfile import TemporaryDirectory

from gsc_ingest import GSCValidationError, ingest_csv, normalize_headers, parse_numeric


def write_csv(path: Path, fieldnames, rows):
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def test_normalize_headers_accepts_common_gsc_names_and_reports_no_missing_columns():
    headers = ["Query", "Page", "Clicks", "Impressions", "CTR", "Position"]
    normalized, missing = normalize_headers(headers)

    assert normalized == {
        "query": "Query",
        "page": "Page",
        "clicks": "Clicks",
        "impressions": "Impressions",
        "ctr": "CTR",
        "position": "Position",
    }
    assert missing == []


def test_normalize_headers_reports_missing_required_columns():
    normalized, missing = normalize_headers(["Query", "Clicks", "Impressions"])

    assert normalized["query"] == "Query"
    assert missing == ["ctr", "position"]


def test_parse_numeric_handles_thousands_separators_percentages_and_blanks():
    assert parse_numeric("1,234") == 1234.0
    assert parse_numeric("12.5%", percentage=True) == 0.125
    assert parse_numeric("-") is None
    assert parse_numeric(3) == 3.0


def test_ingest_csv_returns_normalized_rows_and_summary():
    with TemporaryDirectory() as temporary_directory:
        source = Path(temporary_directory) / "gsc.csv"
        write_csv(
            source,
            ["Top queries", "Landing Page", "Clicks", "Impressions", "CTR", "Position"],
            [
                {
                    "Top queries": "seo audit",
                    "Landing Page": "https://example.com/a",
                    "Clicks": "12",
                    "Impressions": "1,200",
                    "CTR": "1%",
                    "Position": "4.5",
                }
            ],
        )

        result = ingest_csv(source, site_url="https://example.com", start_date="2026-12-01", end_date="2026-12-07")

        assert result["schema_version"] == "1.0"
        assert result["source"]["site_url"] == "https://example.com"
        assert result["source"]["date_range"] == {"start": "2026-12-01", "end": "2026-12-07"}
        assert result["row_count"] == 1
        assert result["rows"][0]["query"] == "seo audit"
        assert result["rows"][0]["page"] == "https://example.com/a"
        assert result["rows"][0]["clicks"] == 12.0
        assert result["rows"][0]["impressions"] == 1200.0
        assert result["rows"][0]["ctr"] == 0.01
        assert result["summary"]["clicks"] == 12.0
        assert result["summary"]["impressions"] == 1200.0


def test_ingest_csv_raises_a_structured_error_for_invalid_headers():
    with TemporaryDirectory() as temporary_directory:
        source = Path(temporary_directory) / "invalid.csv"
        write_csv(source, ["Query", "Clicks"], [{"Query": "seo", "Clicks": "1"}])

        try:
            ingest_csv(source)
        except GSCValidationError as error:
            payload = error.to_dict()
        else:
            raise AssertionError("Expected GSCValidationError")

        assert payload["code"] == "MISSING_REQUIRED_COLUMNS"
        assert "impressions" in payload["missing_columns"]
        assert payload["row_number"] == 1
