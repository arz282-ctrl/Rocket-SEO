// Deterministic evidence evaluator, week-over-week diff engine,
// and human-in-the-loop remediation proposal builder.

function scoreToGrade(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

export function evaluateDeterministicSignals(evidence) {
  const issues = [];
  const warnings = [];
  let score = 100;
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
      fixSnippet: `Verify DNS, TLS certificate, and origin uptime for ${evidence.url}`,
      verifyStep: 'Confirm HTTP 200 OK and tap Verify Fix Now.',
    });
    return { issues, warnings, unableToVerify, score: 0, grade: 'F' };
  }

  if (evidence.status_code && evidence.status_code >= 400) {
    score -= 35;
    issues.push({
      code: 'HTTP-ERR',
      category: 'broken_links',
      severity: 'critical',
      summary: `HTTP ${evidence.status_code} returned for ${evidence.final_url}`,
      proposal: `Investigate HTTP ${evidence.status_code} response and confirm whether a 200 or intentional redirect/410 is expected.`,
      fixSnippet: `Restore the route or configure a 301 redirect from ${evidence.final_url} to its active destination.`,
      verifyStep: 'Re-audit and confirm HTTP 200 (or expected 301 target).',
    });
  }

  if (evidence.final_url && !evidence.final_url.startsWith('https://')) {
    score -= 20;
    issues.push({
      code: 'HTTPS-001',
      category: 'https',
      severity: 'high',
      summary: `Final URL is not HTTPS (${evidence.final_url})`,
      proposal: 'Enforce HTTPS with a 301 redirect and verify canonical/sitemap URLs use https://.',
      fixSnippet: 'Enable Always Use HTTPS / 301 HTTP->HTTPS redirect in your host or CDN settings.',
      verifyStep: 'Verify http:// redirects with 301 to https:// and re-audit.',
    });
  }

  if (evidence.robots && /noindex/i.test(evidence.robots)) {
    score -= 15;
    warnings.push({
      code: 'NOINDEX-001',
      category: 'noindex',
      severity: 'high',
      summary: `Page declares robots="${evidence.robots}" (needs human review if indexation is intended)`,
      proposal: 'Confirm whether noindex is intentional for this page type before modifying meta robots.',
      fixSnippet: '<meta name="robots" content="index, follow">',
      verifyStep: 'Inspect raw HTML meta robots and re-audit.',
    });
  }

  if (!evidence.title) {
    score -= 15;
    issues.push({
      code: 'TITLE-001',
      category: 'meta_titles',
      severity: 'high',
      summary: 'Missing <title> tag in raw HTML',
      proposal: 'Add a unique, descriptive 30-60 char <title> aligned with page intent.',
      fixSnippet: '<title>Primary Topic — Brand Name</title>',
      verifyStep: 'Check raw HTML for <title> and re-audit.',
    });
  } else if (evidence.title.length < 25 || evidence.title.length > 65) {
    score -= 4;
    warnings.push({
      code: 'TITLE-002',
      category: 'meta_titles',
      severity: 'low',
      summary: `Title length is ${evidence.title.length} chars (aim ~30-60 to avoid SERP truncation)`,
      proposal: 'Adjust <title> length so the primary value proposition fits cleanly in search results.',
      fixSnippet: `<title>Concise Primary Keyword — Brand</title>`,
      verifyStep: 'Confirm updated title length is 30-60 chars and re-audit.',
    });
  }

  if (!evidence.meta_description) {
    score -= 8;
    warnings.push({
      code: 'DESC-001',
      category: 'meta_descriptions',
      severity: 'medium',
      summary: 'Missing meta description (snippet/CTR opportunity)',
      proposal: 'Add a concise 120-155 char meta description summarizing the page value proposition.',
      fixSnippet: '<meta name="description" content="Clear 120-155 char summary of what this page delivers.">',
      verifyStep: 'Check meta description in raw HTML and re-audit.',
    });
  } else if (evidence.meta_description.length < 70 || evidence.meta_description.length > 160) {
    score -= 3;
    warnings.push({
      code: 'DESC-002',
      category: 'meta_descriptions',
      severity: 'low',
      summary: `Meta description is ${evidence.meta_description.length} chars (aim 120-155 for clean snippets)`,
      proposal: 'Refine meta description length to avoid truncation or thin search snippets.',
      fixSnippet: '<meta name="description" content="Rewrite to 120-155 chars with a clear value prop.">',
      verifyStep: 'Confirm updated meta description length and re-audit.',
    });
  }

  if (!evidence.canonical) {
    score -= 8;
    warnings.push({
      code: 'CANON-001',
      category: 'canonical_tags',
      severity: 'medium',
      summary: 'No <link rel="canonical"> found in raw HTML',
      proposal: `Add an absolute self-referencing canonical tag pointing to ${evidence.final_url}.`,
      fixSnippet: `<link rel="canonical" href="${evidence.final_url}">`,
      verifyStep: 'Verify canonical tag in <head> and re-audit.',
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
        score -= 6;
        warnings.push({
          code: 'CANON-002',
          category: 'canonical_tags',
          severity: 'medium',
          summary: `Canonical (${evidence.canonical}) differs from final URL (${evidence.final_url})`,
          proposal: 'Consolidate to one primary host/URL with a 301 redirect or align <link rel="canonical"> so both match.',
          fixSnippet: `Option A: <link rel="canonical" href="${evidence.final_url}">\nOption B: Add 301 redirect from ${finalUrl.host} to ${canonUrl.host} in DNS/CDN/Vercel`,
          verifyStep: `Confirm ${finalUrl.host} redirects 301 to ${canonUrl.host} or canonical matches, then tap Verify Fix Now.`,
        });
      }
    } catch {
      score -= 6;
      warnings.push({
        code: 'CANON-002',
        category: 'canonical_tags',
        severity: 'medium',
        summary: `Canonical tag is not a valid URL (${evidence.canonical})`,
        proposal: 'Fix <link rel="canonical"> to use an absolute HTTPS URL.',
        fixSnippet: `<link rel="canonical" href="${evidence.final_url}">`,
        verifyStep: 'Inspect canonical tag in raw HTML and re-audit.',
      });
    }
  }

  if (!evidence.og_image) {
    score -= 3;
    warnings.push({
      code: 'OG-001',
      category: 'og_image',
      severity: 'low',
      summary: 'Missing og:image (social share cards will lack a preview image)',
      proposal: 'Add an absolute 1200x630 og:image URL for rich link previews.',
      fixSnippet: `<meta property="og:image" content="${new URL('/og-image.png', evidence.final_url || evidence.url).toString()}">`,
      verifyStep: 'Confirm og:image returns HTTP 200 and re-audit.',
    });
  }

  if (!evidence.viewport) {
    score -= 6;
    warnings.push({
      code: 'MOBILE-001',
      category: 'mobile_responsiveness',
      severity: 'medium',
      summary: 'Missing <meta name="viewport"> tag',
      proposal: 'Add a responsive viewport meta tag and verify mobile rendering.',
      fixSnippet: '<meta name="viewport" content="width=device-width, initial-scale=1">',
      verifyStep: 'Verify viewport meta tag in <head> and re-audit.',
    });
  }

  if ((evidence.h1_count || 0) === 0) {
    score -= 6;
    warnings.push({
      code: 'H1-001',
      category: 'h1_usage',
      severity: 'medium',
      summary: 'No <h1> element detected in raw HTML',
      proposal: 'Verify whether the primary heading is client-rendered or missing, and add a clear <h1>.',
      fixSnippet: '<h1>Clear Primary Page Heading</h1>',
      verifyStep: 'Check raw HTML for <h1> and re-audit.',
    });
  } else if ((evidence.h1_count || 0) > 1) {
    score -= 2;
    warnings.push({
      code: 'H1-002',
      category: 'h1_usage',
      severity: 'low',
      summary: `${evidence.h1_count} <h1> elements detected (review semantic hierarchy)`,
      proposal: 'Keep one primary <h1> per page and use <h2>/<h3> for subsections.',
      fixSnippet: 'Keep primary hero as <h1> and demote secondary titles to <h2>.',
      verifyStep: 'Verify heading outline and re-audit.',
    });
  }

  if ((evidence.images_missing_alt || 0) > 0) {
    score -= 5;
    warnings.push({
      code: 'IMG-ALT-001',
      category: 'image_alt_text',
      severity: 'low',
      summary: `${evidence.images_missing_alt} of ${evidence.image_count} <img> element(s) missing alt attribute`,
      proposal: 'Add descriptive alt text to informative images and empty alt="" to decorative images.',
      fixSnippet: '<img src="..." alt="Concise description" width="800" height="450">',
      verifyStep: 'Confirm images_missing_alt drops to 0 on re-audit.',
    });
  }

  const imgsMissingDims = Array.isArray(evidence.images)
    ? evidence.images.filter((img) => !img.width || !img.height).length
    : 0;
  if (imgsMissingDims > 0) {
    score -= 3;
    warnings.push({
      code: 'IMG-DIM-001',
      category: 'image_optimization',
      severity: 'low',
      summary: `${imgsMissingDims} of ${evidence.images.length} sampled <img> tag(s) missing width/height (CLS risk)`,
      proposal: 'Add explicit width and height attributes (or CSS aspect-ratio) to prevent layout shifts.',
      fixSnippet: '<img src="..." alt="..." width="800" height="600" loading="lazy">',
      verifyStep: 'Add width/height to <img> tags and tap Verify Fix Now.',
    });
  }

  if ((evidence.load_ms || 0) > 1000) {
    score -= 5;
    warnings.push({
      code: 'PERF-001',
      category: 'core_web_vitals',
      severity: 'medium',
      summary: `Slow HTML response time (${evidence.load_ms}ms from audit runner — aim < 600ms TTFB)`,
      proposal: 'Enable CDN edge caching or static pre-rendering to lower TTFB.',
      fixSnippet: 'Cache-Control: public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
      verifyStep: 'Verify CDN cache HIT headers and tap Verify Fix Now to confirm lower TTFB.',
    });
  }

  if (Array.isArray(evidence.json_ld_errors) && evidence.json_ld_errors.length > 0) {
    score -= 10;
    issues.push({
      code: 'SCHEMA-001',
      category: 'schema_markup',
      severity: 'high',
      summary: `Invalid JSON-LD: ${evidence.json_ld_errors[0]}`,
      proposal: 'Fix JSON-LD syntax and ensure @context and @type are present and match visible content.',
      fixSnippet: `Add valid @context ("https://schema.org") and @type to your JSON-LD script block.`,
      verifyStep: 'Validate in Google Rich Results Test and re-audit.',
    });
  } else if (!evidence.has_json_ld) {
    score -= 3;
    warnings.push({
      code: 'SCHEMA-002',
      category: 'schema_markup',
      severity: 'low',
      summary: 'No JSON-LD structured data detected',
      proposal: 'Add WebSite/Organization or Article JSON-LD matching visible page content.',
      fixSnippet: `Add a JSON-LD <script type="application/ld+json"> block with @context "https://schema.org" and @type "WebSite" for ${evidence.final_url}.`,
      verifyStep: 'Validate structured data and re-audit.',
    });
  }

  if (evidence.robots_txt_ok === false) {
    score -= 4;
    warnings.push({
      code: 'ROBOTS-001',
      category: 'robots_txt',
      severity: 'low',
      summary: `robots.txt returned HTTP ${evidence.robots_txt_status ?? 'unreachable'}`,
      proposal: 'Publish a reachable /robots.txt that declares your canonical XML sitemap.',
      fixSnippet: `User-agent: *\nAllow: /\nSitemap: ${new URL('/sitemap.xml', evidence.final_url || evidence.url).toString()}`,
      verifyStep: 'Verify /robots.txt returns HTTP 200 and re-audit.',
    });
  }

  if (evidence.sitemap_xml_ok === false) {
    score -= 4;
    warnings.push({
      code: 'SITEMAP-001',
      category: 'xml_sitemap',
      severity: 'low',
      summary: `sitemap.xml returned HTTP ${evidence.sitemap_xml_status ?? 'unreachable'}`,
      proposal: 'Generate and publish an XML sitemap listing canonical indexable URLs.',
      fixSnippet: `Publish /sitemap.xml containing <url><loc>${evidence.final_url}</loc></url>.`,
      verifyStep: 'Verify /sitemap.xml returns HTTP 200 and re-audit.',
    });
  }

  const finalScore = Math.max(0, Math.min(100, score));
  return { issues, warnings, unableToVerify, score: finalScore, grade: scoreToGrade(finalScore) };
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
        fixSnippet: f.fix_snippet || null,
        verifyStep:
          typeof f.validation_test === 'string'
            ? f.validation_test
            : f.validation_test?.expected_result || 'Re-run audit after applying fix.',
      }));
  }

  return [...signals.issues, ...signals.warnings].slice(0, 3).map((item) => ({
    findingCode: item.code,
    summary: `[${item.category}] ${item.proposal}`,
    fixSnippet: item.fixSnippet || null,
    verifyStep: item.verifyStep || 'Re-run audit after applying fix.',
  }));
}
