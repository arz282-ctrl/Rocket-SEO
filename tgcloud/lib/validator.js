// Conservative, deterministic validator ported from
// dist/skills/technical-seo-audit/scripts/seo_audit_runner.py.
// Enforces schema shape, Core Web Vitals field-vs-lab separation, and JSON-LD rules.

export const ALLOWED_STATUSES = new Set([
  'pass',
  'issue',
  'intentional exception',
  'not applicable',
  'unable to verify',
  'needs human review',
]);

export const ALLOWED_CATEGORIES = new Set([
  'noindex',
  'meta_titles',
  'meta_descriptions',
  'image_alt_text',
  'core_web_vitals',
  'xml_sitemap',
  'og_image',
  'broken_links',
  'heading_hierarchy',
  'url_slugs',
  'internal_links',
  'canonical_tags',
  'https',
  'image_optimization',
  'schema_markup',
  'search_console',
  'h1_usage',
  'robots_txt',
  'mobile_responsiveness',
]);

export const REQUIRED_TOP_LEVEL = [
  'audit',
  'scope',
  'methodology',
  'executive_summary',
  'findings',
  'checklist_results',
  'uncertainty_register',
  'remediation_roadmap',
  'verification_plan',
];

function resultForCategory(report, category) {
  const results = report?.checklist_results;
  if (!Array.isArray(results)) return null;
  return results.find((item) => item && typeof item === 'object' && item.category === category) || null;
}

function evidenceText(result) {
  if (!result) return '';
  return JSON.stringify(result.evidence || []).toLowerCase();
}

export function validateCustomRules(report, evidence = null) {
  const errors = [];
  const warnings = [];
  const ruleResults = [];

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return {
      valid: false,
      errors: ['Custom rules require a JSON object report'],
      warnings: [],
      rule_results: [],
    };
  }

  const cwv = resultForCategory(report, 'core_web_vitals');
  if (cwv) {
    const text = evidenceText(cwv);
    const status = cwv.status;
    const hasFieldTerms = /field[ -]?(data|evidence)|crux|real[ -]?user|rum/.test(text);
    const hasNegativeField =
      /(?:field[ -]?(?:data|evidence)|crux|real[ -]?user|rum)[^.]{0,80}(?:not collected|unavailable|missing|not available|absent|without)|(?:not collected|unavailable|missing|not available|absent|without)[^.]{0,80}(?:field[ -]?(?:data|evidence)|crux|real[ -]?user|rum)/.test(
        text
      );
    const hasField = hasFieldTerms && !hasNegativeField;
    const hasLab = /lab|lighthouse|synthetic/.test(text);
    const hasMetrics = /\b(lcp|inp|cls)\b/.test(text);
    const hasSegmentation = /75th|percentile|mobile|desktop|template|geograph/.test(text);

    if (status === 'pass' && !hasField) {
      errors.push(
        'Core Web Vitals pass requires field/real-user evidence; lab-only or absent data cannot support a pass.'
      );
    } else if (status === 'issue' && hasLab && !hasField) {
      warnings.push(
        'Core Web Vitals issue is based on lab evidence only; confirm impact with field data.'
      );
    }
    if ((status === 'pass' || status === 'issue') && !hasMetrics) {
      warnings.push('Core Web Vitals result does not name LCP, INP, or CLS metrics.');
    }
    if (status === 'pass' && !hasSegmentation) {
      warnings.push(
        'Core Web Vitals pass should state the 75th percentile and relevant device/template segments.'
      );
    }

    const metricValues = {};
    let percentile = null;
    if (Array.isArray(cwv.evidence)) {
      for (const item of cwv.evidence) {
        if (!item || typeof item !== 'object') continue;
        const metrics = item.metrics;
        if (metrics && typeof metrics === 'object') {
          for (const key of ['lcp', 'inp', 'cls']) {
            if (typeof metrics[key] === 'number') metricValues[key] = metrics[key];
          }
          if (typeof metrics.percentile === 'number') percentile = metrics.percentile;
        }
      }
    }

    const thresholds = { lcp: 2.5, inp: 200.0, cls: 0.1 };
    if (Object.keys(metricValues).length > 0 && percentile !== null && percentile >= 75 && status === 'pass') {
      const failed = Object.entries(metricValues)
        .filter(([k, v]) => v > thresholds[k])
        .map(([k, v]) => `${k.toUpperCase()}=${v}`);
      if (failed.length > 0) {
        errors.push(
          `Core Web Vitals pass conflicts with failing 75th-percentile metrics: ${failed.join(', ')}.`
        );
      }
    }

    ruleResults.push({
      rule: 'cwv_field_evidence',
      valid: !errors.some((e) => e.includes('Core Web Vitals')),
      has_field_evidence: hasField,
      has_lab_evidence: hasLab,
    });
  }

  const schemaResult = resultForCategory(report, 'schema_markup');
  if (schemaResult) {
    const status = schemaResult.status;
    const jsonLdCount = Number(evidence?.json_ld_count || 0);
    const jsonLdErrors = Array.isArray(evidence?.json_ld_errors) ? evidence.json_ld_errors : [];

    if (status === 'pass' && jsonLdErrors.length > 0) {
      errors.push(
        `Schema markup pass conflicts with invalid JSON-LD: ${jsonLdErrors.slice(0, 3).join('; ')}`
      );
    } else if (status === 'issue' && jsonLdErrors.length > 0) {
      warnings.push(
        'Schema markup contains invalid or incomplete JSON-LD that should be remediated.'
      );
    }
    if (status === 'pass' && jsonLdCount === 0) {
      warnings.push(
        'No JSON-LD was detected; verify microdata, RDFa, or other structured data manually before accepting a schema pass.'
      );
    }

    ruleResults.push({
      rule: 'schema_json_ld',
      valid: !(status === 'pass' && jsonLdErrors.length > 0),
      json_ld_count: jsonLdCount,
      json_ld_errors: jsonLdErrors,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    rule_results: ruleResults,
  };
}

export function validateReportShape(report, evidence = null) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return {
      valid: false,
      missing: [...REQUIRED_TOP_LEVEL].sort(),
      errors: ['Report must be a JSON object'],
      warnings: [],
      rule_results: [],
    };
  }

  const missing = REQUIRED_TOP_LEVEL.filter((key) => !(key in report)).sort();
  const errors = [];

  if (!Array.isArray(report.findings)) errors.push('findings must be an array');
  if (!Array.isArray(report.checklist_results)) errors.push('checklist_results must be an array');

  if (Array.isArray(report.findings)) {
    report.findings.forEach((finding, i) => {
      if (!finding || typeof finding !== 'object') {
        errors.push(`findings[${i}] must be an object`);
        return;
      }
      if (!ALLOWED_STATUSES.has(finding.status)) {
        errors.push(`findings[${i}].status is invalid: ${JSON.stringify(finding.status)}`);
      }
      if (finding.category !== undefined && finding.category !== null && !ALLOWED_CATEGORIES.has(finding.category)) {
        errors.push(`findings[${i}].category is invalid: ${JSON.stringify(finding.category)}`);
      }
    });
  }

  if (Array.isArray(report.checklist_results)) {
    report.checklist_results.forEach((result, i) => {
      if (!result || typeof result !== 'object') {
        errors.push(`checklist_results[${i}] must be an object`);
        return;
      }
      if (!ALLOWED_STATUSES.has(result.status)) {
        errors.push(`checklist_results[${i}].status is invalid: ${JSON.stringify(result.status)}`);
      }
      if (result.category !== undefined && result.category !== null && !ALLOWED_CATEGORIES.has(result.category)) {
        errors.push(`checklist_results[${i}].category is invalid: ${JSON.stringify(result.category)}`);
      }
    });
  }

  const custom = validateCustomRules(report, evidence);
  errors.push(...custom.errors);

  return {
    valid: missing.length === 0 && errors.length === 0,
    missing,
    errors,
    warnings: custom.warnings,
    rule_results: custom.rule_results,
  };
}
