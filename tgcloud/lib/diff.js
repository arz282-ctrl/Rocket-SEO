// Deterministic evidence evaluator, week-over-week diff engine,
// and human-in-the-loop remediation proposal builder.

export function evaluateDeterministicSignals(evidence) {
  const issues = [];
  const warnings = [];
  const unableToVerify = [
    'Core Web Vitals (field/CrUX data unavailable without authorized field source)',
    'Search Console indexing & performance (requires authorized integration)',
  ];

  if (evidence.fetch_error && !evidence.status_code) {
    issues.push({
      code: 'FETCH-ERR',
      category: 'broken_links',
      severity: 'critical',
      summary: `Fetch failed: ${evidence.fetch_error}`,
      proposal: `Verify server availability, DNS, and TLS for ${evidence.url} before re-running the audit.`,
    });
    return { issues, warnings, unableToVerify };
  }

  if (evidence.status_code && evidence.status_code >= 400) {
    issues.push({
      code: 'HTTP-ERR',
      category: 'broken_links',
      severity: 'critical',
      summary: `HTTP ${evidence.status_code} returned for ${evidence.final_url}`,
      proposal: `Investigate HTTP ${evidence.status_code} response and confirm whether a 200 or intentional redirect/410 is expected.`,
    });
  }

  if (evidence.final_url && !evidence.final_url.startsWith('https://')) {
    issues.push({
      code: 'HTTPS-001',
      category: 'https',
      severity: 'high',
      summary: `Final URL is not HTTPS (${evidence.final_url})`,
      proposal: 'Enforce HTTPS with a 301 redirect and verify canonical/sitemap URLs use https://.',
    });
  }

  if (evidence.robots && /noindex/i.test(evidence.robots)) {
    warnings.push({
      code: 'NOINDEX-001',
      category: 'noindex',
      severity: 'high',
      summary: `Page declares robots="${evidence.robots}" (needs human review if indexation is intended)`,
      proposal: 'Confirm whether noindex is intentional for this page type before modifying meta robots.',
    });
  }

  if (!evidence.title) {
    issues.push({
      code: 'TITLE-001',
      category: 'meta_titles',
      severity: 'high',
      summary: 'Missing <title> tag in raw HTML',
      proposal: 'Add a unique, descriptive <title> aligned with page intent in the page template.',
    });
  }

  if (!evidence.meta_description) {
    warnings.push({
      code: 'DESC-001',
      category: 'meta_descriptions',
      severity: 'medium',
      summary: 'Missing meta description (snippet/CTR opportunity)',
      proposal: 'Add a concise, accurate meta description summarizing the page value proposition.',
    });
  }

  if (!evidence.canonical) {
    warnings.push({
      code: 'CANON-001',
      category: 'canonical_tags',
      severity: 'medium',
      summary: 'No <link rel="canonical"> found in raw HTML',
      proposal: `Add an absolute self-referencing canonical tag pointing to ${evidence.final_url} if this is the canonical URL.`,
    });
  } else if (evidence.final_url) {
    try {
      const canonUrl = new URL(evidence.canonical, evidence.final_url);
      const finalUrl = new URL(evidence.final_url);
      const normPath = (p) => (p === '/' ? '/' : p.replace(/\/+$/, ''));
      const hostDiff = canonUrl.host.toLowerCase() !== finalUrl.host.toLowerCase();
      const protoDiff = canonUrl.protocol.toLowerCase() !== finalUrl.protocol.toLowerCase();
      const pathDiff = normPath(canonUrl.pathname) !== normPath(finalUrl.pathname);
      if (hostDiff || protoDiff || pathDiff) {
        warnings.push({
          code: 'CANON-002',
          category: 'canonical_tags',
          severity: 'medium',
          summary: `Canonical (${evidence.canonical}) differs from final URL (${evidence.final_url})`,
          proposal: `Confirm your primary canonical host/URL and add a 301 redirect or align <link rel="canonical"> so both match.`,
        });
      }
    } catch {
      warnings.push({
        code: 'CANON-002',
        category: 'canonical_tags',
        severity: 'medium',
        summary: `Canonical tag is not a valid URL (${evidence.canonical})`,
        proposal: `Fix <link rel="canonical"> to use an absolute HTTPS URL.`,
      });
    }
  }

  if (!evidence.viewport) {
    warnings.push({
      code: 'MOBILE-001',
      category: 'mobile_responsiveness',
      severity: 'medium',
      summary: 'Missing <meta name="viewport"> tag',
      proposal: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> and verify mobile rendering.',
    });
  }

  if ((evidence.h1_count || 0) === 0) {
    warnings.push({
      code: 'H1-001',
      category: 'h1_usage',
      severity: 'medium',
      summary: 'No <h1> element detected in raw HTML',
      proposal: 'Verify whether the primary heading is client-rendered or missing, and ensure a clear primary <h1>.',
    });
  }

  if ((evidence.images_missing_alt || 0) > 0) {
    warnings.push({
      code: 'IMG-ALT-001',
      category: 'image_alt_text',
      severity: 'low',
      summary: `${evidence.images_missing_alt} of ${evidence.image_count} <img> element(s) missing alt attribute`,
      proposal: 'Add descriptive alt text to informative images and empty alt="" to purely decorative images.',
    });
  }

  if (Array.isArray(evidence.json_ld_errors) && evidence.json_ld_errors.length > 0) {
    issues.push({
      code: 'SCHEMA-001',
      category: 'schema_markup',
      severity: 'high',
      summary: `Invalid JSON-LD: ${evidence.json_ld_errors[0]}`,
      proposal: 'Fix JSON-LD syntax and ensure @context and @type are present and match visible page content.',
    });
  }

  if (evidence.robots_txt_ok === false) {
    warnings.push({
      code: 'ROBOTS-001',
      category: 'robots_txt',
      severity: 'low',
      summary: `robots.txt returned HTTP ${evidence.robots_txt_status ?? 'unreachable'}`,
      proposal: 'Verify robots.txt is reachable and declares the canonical XML sitemap.',
    });
  }

  if (evidence.sitemap_xml_ok === false) {
    warnings.push({
      code: 'SITEMAP-001',
      category: 'xml_sitemap',
      severity: 'low',
      summary: `sitemap.xml returned HTTP ${evidence.sitemap_xml_status ?? 'unreachable'}`,
      proposal: 'Verify XML sitemap location (or check robots.txt for a custom sitemap path).',
    });
  }

  return { issues, warnings, unableToVerify };
}

export function compareAudits(currentEvidence, previousEvidence) {
  if (!previousEvidence) {
    return {
      isBaseline: true,
      regressions: [],
      improvements: [],
      changes: [],
      summary: 'Baseline audit recorded (no prior snapshot to compare).',
    };
  }

  const regressions = [];
  const improvements = [];
  const changes = [];

  if (currentEvidence.status_code !== previousEvidence.status_code) {
    const msg = `HTTP status changed: ${previousEvidence.status_code ?? 'none'} → ${currentEvidence.status_code ?? 'none'}`;
    if ((currentEvidence.status_code || 999) >= 400 && (previousEvidence.status_code || 200) < 400) {
      regressions.push(msg);
    } else if ((currentEvidence.status_code || 999) < 400 && (previousEvidence.status_code || 200) >= 400) {
      improvements.push(msg);
    } else {
      changes.push(msg);
    }
  }

  const prevNoindex = /noindex/i.test(previousEvidence.robots || '');
  const currNoindex = /noindex/i.test(currentEvidence.robots || '');
  if (!prevNoindex && currNoindex) regressions.push('New noindex directive detected');
  if (prevNoindex && !currNoindex) improvements.push('Previous noindex directive removed');

  if ((currentEvidence.title || '') !== (previousEvidence.title || '')) {
    changes.push(`Title changed: "${previousEvidence.title || '(none)'}" → "${currentEvidence.title || '(none)'}"`);
  }

  if ((currentEvidence.canonical || '') !== (previousEvidence.canonical || '')) {
    changes.push(`Canonical changed: ${previousEvidence.canonical || '(none)'} → ${currentEvidence.canonical || '(none)'}`);
  }

  const prevSchemaErrs = (previousEvidence.json_ld_errors || []).length;
  const currSchemaErrs = (currentEvidence.json_ld_errors || []).length;
  if (currSchemaErrs > prevSchemaErrs) {
    regressions.push(`JSON-LD errors increased: ${prevSchemaErrs} → ${currSchemaErrs}`);
  } else if (currSchemaErrs < prevSchemaErrs) {
    improvements.push(`JSON-LD errors decreased: ${prevSchemaErrs} → ${currSchemaErrs}`);
  }

  const prevMissingAlt = previousEvidence.images_missing_alt || 0;
  const currMissingAlt = currentEvidence.images_missing_alt || 0;
  if (currMissingAlt > prevMissingAlt) {
    regressions.push(`Images missing alt increased: ${prevMissingAlt} → ${currMissingAlt}`);
  } else if (currMissingAlt < prevMissingAlt) {
    improvements.push(`Images missing alt decreased: ${prevMissingAlt} → ${currMissingAlt}`);
  }

  const parts = [];
  if (regressions.length) parts.push(`${regressions.length} regression(s)`);
  if (improvements.length) parts.push(`${improvements.length} improvement(s)`);
  if (changes.length) parts.push(`${changes.length} metadata change(s)`);

  return {
    isBaseline: false,
    regressions,
    improvements,
    changes,
    summary: parts.length ? parts.join(', ') : 'No material changes since last audit.',
  };
}

export function buildRemediationProposals(signals, report = null) {
  // Prefer validated LLM remediation roadmap if present; otherwise use deterministic top issues/warnings.
  if (report && Array.isArray(report.findings) && report.findings.length > 0) {
    return report.findings
      .filter((f) => f && f.status === 'issue' && f.recommended_action)
      .slice(0, 3)
      .map((f, idx) => ({
        findingCode: f.id || `SEO-00${idx + 1}`,
        summary: `[${f.category || 'seo'}] ${f.recommended_action}`,
      }));
  }

  return [...signals.issues, ...signals.warnings].slice(0, 3).map((item) => ({
    findingCode: item.code,
    summary: `[${item.category}] ${item.proposal}`,
  }));
}
