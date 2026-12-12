// Pure-JS deterministic HTML evidence extractor ported from
// dist/skills/technical-seo-audit/scripts/seo_audit_runner.py for Telegram Serverless.

export const DEFAULT_USER_AGENT = 'Weekly-SEO-Auditor-Bot/1.0 (+TelegramServerless)';
export const DEFAULT_MAX_BYTES = 1_500_000;

export function normalizeUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    throw new Error('URL cannot be empty');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  parsed.hash = '';
  if (!parsed.pathname) parsed.pathname = '/';
  return parsed.toString();
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttributes(attrString) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

function resolveUrl(baseUrl, href) {
  if (!href) return '';
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

export function analyzeJsonLd(jsonLdTexts) {
  const errors = [];
  const typesSet = new Set();
  const documents = [];

  for (let i = 0; i < jsonLdTexts.length; i++) {
    const raw = jsonLdTexts[i];
    let value;
    try {
      value = JSON.parse(raw);
    } catch (err) {
      errors.push(`JSON-LD block ${i + 1}: ${err.message}`);
      continue;
    }

    const inheritedContext =
      value && typeof value === 'object' && !Array.isArray(value) ? value['@context'] : null;

    let nodes;
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value['@graph'])) {
      nodes = value['@graph'];
    } else if (Array.isArray(value)) {
      nodes = value;
    } else {
      nodes = [value];
    }

    for (const node of nodes) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        errors.push(`JSON-LD block ${i + 1}: top level must be an object or array of objects`);
        continue;
      }
      let nodeTypes = node['@type'] || [];
      if (typeof nodeTypes === 'string') nodeTypes = [nodeTypes];
      if (Array.isArray(nodeTypes)) {
        for (const item of nodeTypes) {
          if (item) typesSet.add(String(item));
        }
      }
      const missing = [];
      if (!node['@context'] && !inheritedContext) missing.push('@context');
      if (!node['@type']) missing.push('@type');
      documents.push({
        has_context: '@context' in node,
        has_type: '@type' in node,
        types: Array.isArray(nodeTypes) ? nodeTypes : [],
        missing_core_fields: missing,
      });
      if (missing.length > 0) {
        errors.push(`JSON-LD block ${i + 1}: missing ${missing.join(', ')}`);
      }
    }
  }

  return {
    json_ld_valid: jsonLdTexts.length > 0 && errors.length === 0,
    json_ld_errors: errors,
    json_ld_types: Array.from(typesSet).sort(),
    json_ld_documents: documents,
  };
}

export function extractPageEvidence(url, html, { statusCode = null, finalUrl = null } = {}) {
  const source = String(html || '');
  const effectiveFinalUrl = finalUrl || url;
  const parsedFinal = new URL(effectiveFinalUrl);

  // Title
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) || null : null;

  // Meta tags
  const meta = {};
  const metaRe = /<meta\b([^>]*)>/gi;
  let m;
  while ((m = metaRe.exec(source)) !== null) {
    const attrs = parseAttributes(m[1]);
    const key = (attrs.name || attrs.property || '').toLowerCase();
    if (key && attrs.content !== undefined) {
      meta[key] = attrs.content.trim();
    }
  }

  // Link tags (canonical)
  let canonical = null;
  const linkTagRe = /<link\b([^>]*)>/gi;
  while ((m = linkTagRe.exec(source)) !== null) {
    const attrs = parseAttributes(m[1]);
    if ((attrs.rel || '').toLowerCase().split(/\s+/).includes('canonical') && attrs.href) {
      canonical = attrs.href.trim();
      break;
    }
  }

  // Headings h1-h6
  const headings = [];
  const headingCounts = { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0 };
  const headingRe = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  while ((m = headingRe.exec(source)) !== null) {
    const level = m[1].toLowerCase();
    headingCounts[level] += 1;
    headings.push({ level, text: stripTags(m[2]) });
  }

  // Images
  const images = [];
  let missingAlt = 0;
  let emptyAlt = 0;
  const imgRe = /<img\b([^>]*)>/gi;
  while ((m = imgRe.exec(source)) !== null) {
    const attrs = parseAttributes(m[1]);
    const hasAlt = Object.prototype.hasOwnProperty.call(attrs, 'alt');
    const alt = attrs.alt ?? '';
    if (!hasAlt) missingAlt += 1;
    else if (alt === '') emptyAlt += 1;
    images.push({
      src: resolveUrl(effectiveFinalUrl, attrs.src || ''),
      alt,
      has_alt: hasAlt,
      width: attrs.width || '',
      height: attrs.height || '',
    });
  }

  // Anchor links
  const links = [];
  const internalLinks = [];
  const aRe = /<a\b([^>]*)>/gi;
  while ((m = aRe.exec(source)) !== null) {
    const attrs = parseAttributes(m[1]);
    if (!attrs.href) continue;
    const resolved = resolveUrl(effectiveFinalUrl, attrs.href);
    const entry = { href: resolved, rel: attrs.rel || '' };
    links.push(entry);
    try {
      if (new URL(resolved).host === parsedFinal.host) {
        internalLinks.push(entry);
      }
    } catch {
      // ignore malformed href
    }
  }

  // JSON-LD script blocks
  const jsonLdTexts = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  while ((m = scriptRe.exec(source)) !== null) {
    const attrs = parseAttributes(m[1]);
    if ((attrs.type || '').toLowerCase().split(';')[0].trim() === 'application/ld+json') {
      jsonLdTexts.push(m[2].trim());
    }
  }

  const jsonLdInfo = analyzeJsonLd(jsonLdTexts);

  return {
    url,
    final_url: effectiveFinalUrl,
    status_code: statusCode,
    title,
    meta_description: meta.description || null,
    robots: meta.robots || meta.googlebot || null,
    canonical,
    og_image: meta['og:image'] || null,
    viewport: meta.viewport || null,
    heading_counts: headingCounts,
    h1_count: headingCounts.h1,
    headings: headings.slice(0, 50),
    image_count: images.length,
    images_missing_alt: missingAlt,
    images_with_empty_alt: emptyAlt,
    images: images.slice(0, 50),
    link_count: links.length,
    internal_link_count: internalLinks.length,
    internal_links: internalLinks.slice(0, 50),
    has_json_ld: jsonLdTexts.length > 0,
    json_ld_count: jsonLdTexts.length,
    html_bytes: source.length,
    ...jsonLdInfo,
  };
}

export async function fetchUrlEvidence(
  rawUrl,
  fetchFn,
  { maxBytes = DEFAULT_MAX_BYTES, userAgent = DEFAULT_USER_AGENT } = {}
) {
  const url = normalizeUrl(rawUrl);
  const observedAt = new Date().toISOString();
  const startMs = Date.now();

  try {
    const res = await fetchFn(url, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    const loadMs = Date.now() - startMs;
    const rawText = await res.text();
    const truncated = rawText.length > maxBytes;
    const html = truncated ? rawText.slice(0, maxBytes) : rawText;
    const finalUrl = res.url || url;

    const evidence = extractPageEvidence(url, html, {
      statusCode: res.status,
      finalUrl,
    });

    // Check robots.txt and sitemap.xml on the final origin
    const origin = new URL(finalUrl).origin;
    const [robotsCheck, sitemapCheck] = await Promise.all([
      fetchFn(`${origin}/robots.txt`, { headers: { 'User-Agent': userAgent } })
        .then((r) => ({ ok: r.ok, status: r.status }))
        .catch(() => ({ ok: false, status: null })),
      fetchFn(`${origin}/sitemap.xml`, { headers: { 'User-Agent': userAgent } })
        .then((r) => ({ ok: r.ok, status: r.status }))
        .catch(() => ({ ok: false, status: null })),
    ]);

    return {
      ...evidence,
      observed_at: observedAt,
      load_ms: loadMs,
      content_type: res.headers?.get ? res.headers.get('content-type') : null,
      truncated,
      robots_txt_status: robotsCheck.status,
      robots_txt_ok: robotsCheck.ok,
      sitemap_xml_status: sitemapCheck.status,
      sitemap_xml_ok: sitemapCheck.ok,
      fetch_error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      url,
      final_url: url,
      status_code: null,
      observed_at: observedAt,
      load_ms: Date.now() - startMs,
      fetch_error: `${err.name || 'Error'}: ${err.message || String(err)}`,
    };
  }
}
