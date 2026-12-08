/**
 * Automated Product PDF Finder, Validator & Integrator
 *
 * Usage:
 *   node scripts/integrateProductPdfs.js --sources=scripts/pdf-sources.json [--dry-run] [--limit=10] [--batch=5] [--resume] [--model=ZR190KCE]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const { PDFParse } = require('pdf-parse');

dotenv.config({ path: path.join(__dirname, '../.env') });

const connectDB = require('../config/db');
const Product = require('../models/Product');

const FRONTEND_PRODUCTS_PATH = path.resolve(__dirname, '../../Z-Cool-enterprises/src/data/products.js');
const PUBLIC_DATASHEETS_DIR = path.resolve(__dirname, '../../Z-Cool-enterprises/public/datasheets');
const BACKEND_DATASHEETS_DIR = path.resolve(__dirname, '../uploads/datasheets');
const STATE_FILE = path.join(__dirname, '.pdf-integration-state.json');
const REPORT_JSON_FILE = path.join(__dirname, 'pdf-integration-report.json');
const REPORT_MD_FILE = path.join(__dirname, 'pdf-integration-report.md');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function parseArgs(argv) {
  const args = {
    dryRun: false,
    resume: false,
    limit: Infinity,
    batch: 5,
    model: null,
    sources: path.join(__dirname, 'pdf-sources.json'),
  };

  for (const arg of argv.slice(2)) {
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--resume') args.resume = true;
    else if (arg.startsWith('--limit=')) args.limit = Math.max(1, parseInt(arg.split('=')[1], 10) || Infinity);
    else if (arg.startsWith('--batch=')) args.batch = Math.max(1, parseInt(arg.split('=')[1], 10) || 5);
    else if (arg.startsWith('--model=')) args.model = arg.split('=')[1].trim();
    else if (arg.startsWith('--sources=')) args.sources = path.resolve(process.cwd(), arg.split('=')[1].trim());
  }
  return args;
}

function isGenericProduct(product) {
  const code = (product.modelNumber || product.code || '').trim();
  const name = (product.name || '').trim();
  if (!code) return true;
  if (/^(IMG|WA\d|WHATSAPP|PRODUCT|FFFF|ALL-|1-?5?-?TON|2-?TON|1TR|SPLIT|DUCT|ROTARY|SCROLL|VRV|VOLTAS|CARRIER|SANYO|GEN-AC)/i.test(code)) {
    return true;
  }
  if (/Commercial Sourcing Technical Reference Lot/i.test(name)) return true;
  if (!/\d/.test(code) || !/[a-zA-Z]/.test(code)) return true;
  return false;
}

function slugifyFilename(brand, model) {
  const clean = `${brand || 'product'}-${model || 'datasheet'}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');
  return `${clean}-datasheet.pdf`;
}

function getBrandAliases(brand = '') {
  const b = brand.toLowerCase().trim();
  const aliases = [b];
  if (b.includes('copeland')) aliases.push('copeland', 'emerson');
  if (b.includes('mitsubishi')) aliases.push('mitsubishi');
  if (b.includes('danfoss')) aliases.push('danfoss', 'maneurop', 'performer');
  if (b.includes('daikin')) aliases.push('daikin');
  if (b.includes('bitzer')) aliases.push('bitzer', 'ecoline');
  if (b.includes('panasonic')) aliases.push('panasonic', 'matsushita');
  if (b.includes('tecumseh')) aliases.push('tecumseh');
  if (b.includes('highly')) aliases.push('highly', 'hitachi');
  return [...new Set(aliases.filter(Boolean))];
}

function verifyPdfMatchesProduct(pdfText, product) {
  if (!pdfText || pdfText.trim().length < 40) {
    return { matched: false, reason: 'PDF contains insufficient readable text (scanned or empty)' };
  }

  const rawModel = (product.modelNumber || product.code || '').trim();
  const compactModel = rawModel.replace(/[\s-]+/g, '').toUpperCase();
  const normalizedText = pdfText.toUpperCase();
  const compactText = normalizedText.replace(/[\s-]+/g, '');

  // Check exact model token (with word-like boundary on rawModel or compact match for multi-part codes)
  const escapedRaw = rawModel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s-]+/g, '[\\s-]*');
  const modelRegex = new RegExp(`(?<![A-Z0-9])${escapedRaw}(?![A-Z0-9])`, 'i');
  const hasExactModel = modelRegex.test(pdfText);

  // Also allow suffix variants like ZR190KCE-TFD when product model is ZR190KCE (prefix match with dash)
  const suffixRegex = new RegExp(`(?<![A-Z0-9])${escapedRaw}(?:-[A-Z0-9]{2,6})?(?![A-Z0-9])`, 'i');
  const hasModelWithSuffix = suffixRegex.test(pdfText);

  // Fallback compact check only for models >= 5 chars
  const hasCompactModel = compactModel.length >= 5 && compactText.includes(compactModel);

  if (!hasExactModel && !hasModelWithSuffix && !hasCompactModel) {
    return {
      matched: false,
      reason: `Model "${rawModel}" not found in PDF text`,
    };
  }

  const brandAliases = getBrandAliases(product.brand);
  const hasBrand = brandAliases.some((alias) => normalizedText.includes(alias.toUpperCase()));
  if (!hasBrand) {
    return {
      matched: false,
      reason: `Brand "${product.brand}" not found in PDF text`,
    };
  }

  return { matched: true, reason: 'Exact model and brand verified in PDF text' };
}

async function fetchWithRetry(url, retries = 2, timeoutMs = 25000) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/pdf,text/html,application/xhtml+xml,*/*;q=0.8',
        },
      });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

async function resolveCandidatePdfBuffers(sourceUrl, localPath) {
  const candidates = [];

  if (localPath && fs.existsSync(localPath)) {
    candidates.push({
      buffer: fs.readFileSync(localPath),
      finalUrl: sourceUrl || `file://${localPath}`,
    });
    return candidates;
  }

  if (!sourceUrl) return candidates;

  const res = await fetchWithRetry(sourceUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${sourceUrl}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const finalUrl = res.url || sourceUrl;
  const buf = Buffer.from(await res.arrayBuffer());

  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    candidates.push({ buffer: buf, finalUrl });
    return candidates;
  }

  // If HTML page, extract embedded .pdf links and try fetching up to 3 of them
  if (contentType.includes('text/html') || buf.subarray(0, 200).toString('utf8').includes('<html')) {
    const html = buf.toString('utf8');
    const pdfMatches = [...new Set(html.match(/https?:\/\/[^"'\s<>]+\.pdf(?:\?[^"'\s<>]*)?/gi) || [])];
    for (const pdfLink of pdfMatches.slice(0, 3)) {
      try {
        const pdfRes = await fetchWithRetry(pdfLink, 1, 20000);
        if (!pdfRes.ok) continue;
        const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
        if (pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-') {
          candidates.push({ buffer: pdfBuf, finalUrl: pdfRes.url || pdfLink });
        }
      } catch {
        // continue to next link
      }
    }
    if (candidates.length === 0) {
      throw new Error(`URL returned HTML without downloadable PDF links (${finalUrl})`);
    }
    return candidates;
  }

  throw new Error(`Response is not a valid PDF (Content-Type: ${contentType || 'unknown'})`);
}

function updateFrontendProductsFile(updatesById) {
  if (Object.keys(updatesById).length === 0) return 0;
  let content = fs.readFileSync(FRONTEND_PRODUCTS_PATH, 'utf8');
  let updatedCount = 0;

  for (const [id, pdfInfo] of Object.entries(updatesById)) {
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const idLineRegex = new RegExp(`("id":\\s*"${escapedId}",)(\\r?\\n)`, 'i');
    const match = content.match(idLineRegex);
    if (!match) continue;

    // Check if this product block already has pdfUrl at top level (within next 20 lines)
    const idx = content.indexOf(match[0]);
    const snippet = content.slice(idx, idx + 800);
    if (/"pdfUrl":/.test(snippet.split('"keySpecs":')[0])) continue;

    const eol = match[2];
    const insertion = `${match[1]}${eol}    "pdfUrl": ${JSON.stringify(pdfInfo.pdfUrl)},${eol}    "pdfTitle": ${JSON.stringify(pdfInfo.pdfTitle)},${eol}    "pdfSourceUrl": ${JSON.stringify(pdfInfo.pdfSourceUrl)},${eol}`;
    content = content.replace(idLineRegex, insertion);
    updatedCount++;
  }

  if (updatedCount > 0) {
    fs.writeFileSync(FRONTEND_PRODUCTS_PATH, content, 'utf8');
  }
  return updatedCount;
}

function writeReports(report) {
  fs.writeFileSync(REPORT_JSON_FILE, JSON.stringify(report, null, 2), 'utf8');

  const lines = [
    '# Product PDF Integration Report',
    '',
    `Generated: ${report.generatedAt}`,
    `Mode: ${report.dryRun ? 'DRY RUN' : 'LIVE UPDATE'}`,
    '',
    '## Summary',
    `- **Total products scanned:** ${report.summary.totalScanned}`,
    `- **Products already having PDFs:** ${report.summary.alreadyHadPdf}`,
    `- **Products with missing PDFs:** ${report.summary.missingPdf}`,
    `- **PDFs successfully found & verified:** ${report.summary.pdfsFound}`,
    `- **PDFs successfully integrated:** ${report.summary.pdfsIntegrated}`,
    `- **Products with PDFs unavailable (no candidate/match yet):** ${report.summary.unavailable}`,
    `- **Products requiring manual verification (generic/lot entries):** ${report.summary.manualVerification}`,
    `- **Failed downloads / validation rejections:** ${report.summary.failed}`,
    '',
  ];

  if (report.integrated.length > 0) {
    lines.push('## Integrated Products', '');
    lines.push('| Product Name | Model | PDF Path | Source URL |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const item of report.integrated) {
      lines.push(`| ${item.name} | ${item.model} | ${item.pdfUrl} | ${item.sourceUrl} |`);
    }
    lines.push('');
  }

  if (report.failed.length > 0) {
    lines.push('## Failed / Rejected Candidates', '');
    lines.push('| Product Name | Model | Reason | Candidate URL |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const item of report.failed) {
      lines.push(`| ${item.name} | ${item.model} | ${item.reason} | ${item.sourceUrl || 'N/A'} |`);
    }
    lines.push('');
  }

  if (report.manualVerification.length > 0) {
    lines.push('## Manual Verification Required (Generic / No Exact Model)', '');
    for (const item of report.manualVerification.slice(0, 30)) {
      lines.push(`- ${item.name} (\`${item.id}\`)`);
    }
    if (report.manualVerification.length > 30) {
      lines.push(`- ...and ${report.manualVerification.length - 30} more generic/lot entries.`);
    }
    lines.push('');
  }

  fs.writeFileSync(REPORT_MD_FILE, lines.join('\n'), 'utf8');
}

async function main() {
  const args = parseArgs(process.argv);
  console.log('[PDF Integrator] Starting...', { dryRun: args.dryRun, limit: args.limit, batch: args.batch, resume: args.resume, model: args.model });

  await connectDB();

  let sourceMap = {};
  if (fs.existsSync(args.sources)) {
    const raw = JSON.parse(fs.readFileSync(args.sources, 'utf8'));
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (entry.id) sourceMap[entry.id.toLowerCase()] = entry;
        if (entry.model) sourceMap[entry.model.toLowerCase()] = entry;
      }
    } else {
      sourceMap = raw;
    }
  }

  let state = { processedIds: [] };
  if (args.resume && fs.existsSync(STATE_FILE)) {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  }

  const allProducts = await Product.find({}).sort({ createdAt: 1 }).lean();
  const alreadyHadPdf = allProducts.filter((p) => p.pdfUrl && p.pdfUrl.trim() !== '');
  const missingPdf = allProducts.filter((p) => !p.pdfUrl || p.pdfUrl.trim() === '');

  const report = {
    generatedAt: new Date().toISOString(),
    dryRun: args.dryRun,
    summary: {
      totalScanned: allProducts.length,
      alreadyHadPdf: alreadyHadPdf.length,
      missingPdf: missingPdf.length,
      pdfsFound: 0,
      pdfsIntegrated: 0,
      unavailable: 0,
      manualVerification: 0,
      failed: 0,
    },
    integrated: [],
    unavailable: [],
    manualVerification: [],
    failed: [],
  };

  if (!args.dryRun) {
    fs.mkdirSync(PUBLIC_DATASHEETS_DIR, { recursive: true });
    fs.mkdirSync(BACKEND_DATASHEETS_DIR, { recursive: true });
  }

  const seenHashes = new Map();
  // Pre-hash existing datasheets for duplicate detection
  if (fs.existsSync(PUBLIC_DATASHEETS_DIR)) {
    for (const file of fs.readdirSync(PUBLIC_DATASHEETS_DIR)) {
      if (file.endsWith('.pdf')) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DATASHEETS_DIR, file))).digest('hex');
        seenHashes.set(hash, `/datasheets/${file}`);
      }
    }
  }

  const frontendUpdates = {};
  let processedCount = 0;

  for (const product of missingPdf) {
    if (args.model) {
      const m = args.model.toLowerCase();
      if (
        (product.id || '').toLowerCase() !== m &&
        (product.modelNumber || '').toLowerCase() !== m &&
        (product.code || '').toLowerCase() !== m
      ) {
        continue;
      }
    }

    if (args.resume && state.processedIds.includes(product.id)) {
      continue;
    }

    if (isGenericProduct(product)) {
      report.summary.manualVerification++;
      report.manualVerification.push({
        id: product.id,
        name: product.name,
        model: product.modelNumber || product.code || '',
      });
      continue;
    }

    if (processedCount >= args.limit) break;

    const modelKey = (product.modelNumber || product.code || '').toLowerCase();
    const idKey = (product.id || '').toLowerCase();
    const sourceEntry = sourceMap[idKey] || sourceMap[modelKey];

    if (!sourceEntry) {
      report.summary.unavailable++;
      report.unavailable.push({
        id: product.id,
        name: product.name,
        model: product.modelNumber || product.code,
      });
      continue;
    }

    processedCount++;
    const candidateUrls = sourceEntry.candidateUrls || (sourceEntry.sourceUrl ? [sourceEntry.sourceUrl] : []);
    const localPath = sourceEntry.localPath || null;

    let integrated = false;
    let lastFailReason = 'No valid PDF matched model';
    let lastCandidateUrl = candidateUrls[0] || localPath || '';

    const attempts = localPath ? [{ url: sourceEntry.sourceUrl || localPath, localPath }] : candidateUrls.map((u) => ({ url: u, localPath: null }));

    for (const attempt of attempts) {
      lastCandidateUrl = attempt.url;
      try {
        const resolvedList = await resolveCandidatePdfBuffers(attempt.url, attempt.localPath);
        for (const item of resolvedList) {
          if (item.buffer.length < 5000) {
            lastFailReason = `File too small (${item.buffer.length} bytes)`;
            continue;
          }

          const parser = new PDFParse({ data: item.buffer });
          const parsed = await parser.getText();
          const check = verifyPdfMatchesProduct(parsed.text, product);
          if (!check.matched) {
            lastFailReason = check.reason;
            continue;
          }

          report.summary.pdfsFound++;
          const hash = crypto.createHash('sha256').update(item.buffer).digest('hex');
          const filename = slugifyFilename(product.brand, product.modelNumber || product.code);
          const publicFilePath = path.join(PUBLIC_DATASHEETS_DIR, filename);
          const backendFilePath = path.join(BACKEND_DATASHEETS_DIR, filename);
          const webPdfUrl = `/datasheets/${filename}`;
          const pdfTitle = `${product.brand} ${product.modelNumber || product.code} Datasheet`;

          if (!args.dryRun) {
            // Re-check DB immediately before updating (NEVER overwrite existing PDF)
            const fresh = await Product.findById(product._id).select('pdfUrl').lean();
            if (fresh && fresh.pdfUrl && fresh.pdfUrl.trim() !== '') {
              console.log(`[SKIP] ${product.id} already has pdfUrl: ${fresh.pdfUrl}`);
              integrated = true;
              break;
            }

            if (!seenHashes.has(hash) || !fs.existsSync(publicFilePath)) {
              fs.writeFileSync(publicFilePath, item.buffer);
              fs.writeFileSync(backendFilePath, item.buffer);
              seenHashes.set(hash, webPdfUrl);
            }

            const updateRes = await Product.updateOne(
              {
                _id: product._id,
                $or: [{ pdfUrl: { $exists: false } }, { pdfUrl: '' }, { pdfUrl: null }],
              },
              {
                $set: {
                  pdfUrl: webPdfUrl,
                  pdfTitle,
                  pdfSourceUrl: item.finalUrl,
                },
              }
            );

            if (updateRes.modifiedCount > 0) {
              frontendUpdates[product.id] = {
                pdfUrl: webPdfUrl,
                pdfTitle,
                pdfSourceUrl: item.finalUrl,
              };
              report.summary.pdfsIntegrated++;
            }
          } else {
            report.summary.pdfsIntegrated++;
          }

          report.integrated.push({
            id: product.id,
            name: product.name,
            model: product.modelNumber || product.code,
            pdfUrl: webPdfUrl,
            sourceUrl: item.finalUrl,
            bytes: item.buffer.length,
          });
          integrated = true;
          console.log(`[OK] ${args.dryRun ? '(dry-run) ' : ''}${product.modelNumber || product.code} -> ${webPdfUrl}`);
          break;
        }
        if (integrated) break;
      } catch (err) {
        lastFailReason = err.message;
      }
    }

    if (!integrated) {
      report.summary.failed++;
      report.failed.push({
        id: product.id,
        name: product.name,
        model: product.modelNumber || product.code,
        reason: lastFailReason,
        sourceUrl: lastCandidateUrl,
      });
      console.log(`[FAIL] ${product.modelNumber || product.code}: ${lastFailReason}`);
    }

    state.processedIds.push(product.id);
    if (processedCount % args.batch === 0) {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    }
  }

  if (!args.dryRun && Object.keys(frontendUpdates).length > 0) {
    const staticCount = updateFrontendProductsFile(frontendUpdates);
    console.log(`[PDF Integrator] Updated ${staticCount} records in frontend products.js`);
  }

  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  writeReports(report);
  console.log('[PDF Integrator] Done. Summary:', report.summary);
  process.exit(0);
}

main().catch((err) => {
  console.error('[PDF Integrator] Fatal error:', err);
  process.exit(1);
});
