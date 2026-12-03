import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripWrappingQuotes, validateGoogleClientId } from '../web/js/api-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

function sha256Short(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
}

/**
 * Normalizes an optional public base path (e.g. '/tracking-phone-location/' -> '/tracking-phone-location').
 * Returns '' for relative root builds.
 */
export function normalizeBasePath(raw) {
  if (!raw || raw === '/' || raw === './') return '';
  const cleaned = `/${String(raw).trim().replace(/^\/+|\/+$/g, '')}`;
  return cleaned === '/' ? '' : cleaned;
}

/**
 * Normalizes an optional live backend API base URL (http:// or https://, without trailing slash).
 */
export function normalizeApiBase(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid API base URL protocol "${parsed.protocol}" (expected http: or https:).`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Strips CSS comments and redundant whitespace outside quoted strings.
 */
export function minifyCss(css) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < css.length) {
    const ch = css[i];
    const next = css[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n+/g, '\n')
    .trim() + '\n';
}

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'await', 'yield', 'else'
]);

function canPrecedeRegex(prevToken) {
  if (!prevToken) return true;
  if (REGEX_PREV_KEYWORDS.has(prevToken)) return true;
  return /^[=([{,;?:!&|^~+\-*%<>]$/.test(prevToken);
}

/**
 * Safely strips JS line and block comments while preserving strings, template literals, and regex literals.
 */
export function stripJsComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let prevToken = '';
  const templateBraceDepths = [];

  const readEscape = () => {
    out += source[i];
    if (i + 1 < len) {
      out += source[i + 1];
      i += 2;
    } else {
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Inside template literal text unless inside ${...}
    if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === 0) {
      if (ch === '\\') {
        readEscape();
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '${';
        i += 2;
        templateBraceDepths[templateBraceDepths.length - 1] = 1;
        prevToken = '{';
        continue;
      }
      out += ch;
      if (ch === '`') {
        templateBraceDepths.pop();
        prevToken = '`';
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const q = ch;
      out += q;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          readEscape();
          continue;
        }
        const c = source[i];
        out += c;
        i += 1;
        if (c === q) break;
      }
      prevToken = q;
      continue;
    }

    if (ch === '`') {
      out += ch;
      i += 1;
      templateBraceDepths.push(0);
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (ch === '/' && canPrecedeRegex(prevToken)) {
      out += ch;
      i += 1;
      let inCharClass = false;
      while (i < len) {
        if (source[i] === '\\') {
          readEscape();
          continue;
        }
        const c = source[i];
        out += c;
        i += 1;
        if (c === '[' && !inCharClass) inCharClass = true;
        else if (c === ']' && inCharClass) inCharClass = false;
        else if (c === '/' && !inCharClass) break;
      }
      while (i < len && /[a-z]/i.test(source[i])) {
        out += source[i];
        i += 1;
      }
      prevToken = '/';
      continue;
    }

    if (templateBraceDepths.length > 0) {
      if (ch === '{') templateBraceDepths[templateBraceDepths.length - 1] += 1;
      else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          out += ch;
          i += 1;
          prevToken = '}';
          continue;
        }
      }
    }

    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let word = ch;
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) {
        out += source[j];
        word += source[j];
        j += 1;
      }
      prevToken = word;
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevToken = ch;
    }
    i += 1;
  }

  return out
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .filter((line) => line.length > 0)
    .join('\n') + '\n';
}

function build404Html({ basePath, version }) {
  const escapedBase = basePath || '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="echotrace-build" content="${version}" />
  <title>EchoTrace — Redirecting</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d0e12; color: #f3f4f6; font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
    .card { max-width: 460px; margin: 24px; padding: 26px; border-radius: 18px; background: #14161c; border: 1px solid rgba(255, 255, 255, 0.1); box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55); }
    h1 { margin: 0 0 8px; font-size: 1.15rem; font-weight: 650; letter-spacing: -0.015em; }
    p { margin: 0 0 18px; color: #a1a7b3; font-size: 0.9rem; line-height: 1.55; }
    a { display: inline-block; padding: 9px 16px; border-radius: 10px; background: #3b82f6; color: #ffffff; font-size: 0.86rem; font-weight: 600; text-decoration: none; transition: transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.18s ease, box-shadow 0.18s ease; }
    a:hover { background: #2563eb; transform: translateY(-1px); box-shadow: 0 6px 16px -4px rgba(37, 99, 235, 0.45); }
  </style>
</head>
<body>
  <div class="card">
    <h1>EchoTrace Static Router</h1>
    <p id="statusMsg">Resolving recovery portal route...</p>
    <a id="homeLink" href="${escapedBase || '.'}/">Open Recovery Command Center</a>
  </div>
  <script>
    (function () {
      var pathname = window.location.pathname;
      var search = window.location.search || '';
      var configuredBase = ${JSON.stringify(escapedBase)};
      var foundMatch = pathname.match(/^(.*)\\/found\\/([^/]+)\\/?$/);
      if (foundMatch) {
        var prefix = foundMatch[1] || configuredBase;
        var extra = search ? '&' + search.replace(/^\\?/, '') : '';
        window.location.replace(prefix + '/found/?code=' + encodeURIComponent(decodeURIComponent(foundMatch[2])) + extra);
        return;
      }
      var watchMatch = pathname.match(/^(.*)\\/watch\\/([^/]+)\\/?$/);
      if (watchMatch) {
        var wPrefix = watchMatch[1] || configuredBase;
        var wExtra = search ? '&' + search.replace(/^\\?/, '') : '';
        window.location.replace(wPrefix + '/watch/?token=' + encodeURIComponent(decodeURIComponent(watchMatch[2])) + wExtra);
        return;
      }
      var home = document.getElementById('homeLink');
      var msg = document.getElementById('statusMsg');
      if (configuredBase) {
        home.setAttribute('href', configuredBase + '/');
      } else {
        var parts = pathname.split('/').filter(Boolean);
        home.setAttribute('href', parts.length > 0 ? '/' + parts[0] + '/' : '/');
      }
      msg.textContent = 'The requested EchoTrace route was not found on this static deployment.';
    })();
  </script>
</body>
</html>
`;
}

function escapeAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function rewriteHtmlPage(html, { assetPrefix, cssOutName, jsMapping, buildId, apiBase, googleClientId, firebaseConfig }) {
  let compiled = html
    .replace(/href="\/css\/styles\.css"/g, `href="${assetPrefix}css/${cssOutName}"`)
    .replace(/src="\/js\/([^"]+)"/g, (_match, file) => {
      const hashed = jsMapping.get(file) || file;
      return `src="${assetPrefix}js/${hashed}"`;
    });

  const extraMeta = [`  <meta name="echotrace-build" content="${escapeAttr(buildId)}" />`];
  if (apiBase && !compiled.includes('name="echotrace-api-base"')) {
    extraMeta.push(`  <meta name="echotrace-api-base" content="${escapeAttr(apiBase)}" />`);
  }
  if (googleClientId && !compiled.includes('name="echotrace-google-client-id"')) {
    extraMeta.push(`  <meta name="echotrace-google-client-id" content="${escapeAttr(googleClientId)}" />`);
  }
  if (firebaseConfig && !compiled.includes('name="echotrace-firebase-config"')) {
    extraMeta.push(`  <meta name="echotrace-firebase-config" content="${escapeAttr(JSON.stringify(firebaseConfig))}" />`);
  }

  if (!compiled.includes('name="echotrace-build"')) {
    compiled = compiled.replace('<head>', `<head>\n${extraMeta.join('\n')}`);
  } else {
    const injectOnly = extraMeta.slice(1);
    if (injectOnly.length > 0) {
      compiled = compiled.replace('<head>', `<head>\n${injectOnly.join('\n')}`);
    }
  }
  return compiled;
}

/**
 * Compiles the frontend from `srcDir` into a standalone static directory `outDir`.
 */
export async function buildFrontend({
  srcDir = path.join(PROJECT_ROOT, 'web'),
  outDir = path.join(PROJECT_ROOT, 'dist'),
  basePath = '',
  apiBase = '',
  googleClientId = '',
  firebaseConfig = null,
  minify = true,
  version = ''
} = {}) {
  const resolvedSrc = path.resolve(srcDir);
  const resolvedOut = path.resolve(outDir);
  const cleanBasePath = normalizeBasePath(basePath);
  const cleanApiBase = normalizeApiBase(apiBase);
  let cleanGoogleClientId = '';
  const rawGoogleClientId = stripWrappingQuotes(googleClientId);
  if (rawGoogleClientId) {
    const check = validateGoogleClientId(rawGoogleClientId);
    if (!check.valid) {
      throw new Error(`Invalid ECHOTRACE_GOOGLE_CLIENT_ID / GOOGLE_CLIENT_ID: ${check.error}`);
    }
    cleanGoogleClientId = check.clientId;
  }
  const cleanFirebaseProject = stripWrappingQuotes(firebaseConfig?.projectId);
  const cleanFirebaseApiKey = stripWrappingQuotes(firebaseConfig?.apiKey);
  const cleanFirebaseAuthDomain = stripWrappingQuotes(firebaseConfig?.authDomain);
  const cleanFirebaseConfig =
    firebaseConfig && typeof firebaseConfig === 'object' && cleanFirebaseProject
      ? {
          projectId: cleanFirebaseProject,
          apiKey: cleanFirebaseApiKey || undefined,
          authDomain: cleanFirebaseAuthDomain || `${cleanFirebaseProject}.firebaseapp.com`
        }
      : null;

  let pkgVersion = version;
  if (!pkgVersion) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
      pkgVersion = pkg.version || '1.0.0';
    } catch {
      pkgVersion = '1.0.0';
    }
  }

  await fs.rm(resolvedOut, { recursive: true, force: true });
  await fs.mkdir(path.join(resolvedOut, 'css'), { recursive: true });
  await fs.mkdir(path.join(resolvedOut, 'js'), { recursive: true });

  // 1. Compile CSS
  const cssSource = await fs.readFile(path.join(resolvedSrc, 'css', 'styles.css'), 'utf8');
  const cssCompiled = minify ? minifyCss(cssSource) : cssSource;
  const cssHash = sha256Short(cssCompiled);
  const cssOutName = `styles.${cssHash}.css`;
  await fs.writeFile(path.join(resolvedOut, 'css', cssOutName), cssCompiled, 'utf8');

  // 2. Compile JS modules recursively so relative ES module imports resolve to hashed filenames
  const jsDir = path.join(resolvedSrc, 'js');
  const jsEntries = (await fs.readdir(jsDir)).filter((name) => name.endsWith('.js')).sort();
  const jsSources = new Map();
  for (const file of jsEntries) {
    jsSources.set(file, await fs.readFile(path.join(jsDir, file), 'utf8'));
  }

  const jsMapping = new Map();
  const compiledJsContents = new Map();
  const visiting = new Set();

  function compileJsFile(file) {
    if (jsMapping.has(file)) return jsMapping.get(file);
    if (visiting.has(file)) {
      throw new Error(`Circular JS module import detected involving "${file}".`);
    }
    visiting.add(file);

    const raw = jsSources.get(file);
    if (raw === undefined) {
      throw new Error(`Referenced JS module "${file}" not found in ${jsDir}.`);
    }

    let processed = minify ? stripJsComments(raw) : raw;
    processed = processed.replace(
      /(from\s+['"]\.\/|import\s*\(\s*['"]\.\/)([^'"]+\.js)(['"])/g,
      (_m, prefix, depFile, quote) => {
        const depOut = compileJsFile(depFile);
        return `${prefix}${depOut}${quote}`;
      }
    );

    const hash = sha256Short(processed);
    const base = file.replace(/\.js$/, '');
    const outName = `${base}.${hash}.js`;
    jsMapping.set(file, outName);
    compiledJsContents.set(outName, processed);
    visiting.delete(file);
    return outName;
  }

  for (const file of jsEntries) {
    compileJsFile(file);
  }

  for (const [outName, content] of compiledJsContents.entries()) {
    await fs.writeFile(path.join(resolvedOut, 'js', outName), content, 'utf8');
  }

  // 3. Compile HTML pages + clean-URL directory indexes for static hosts
  const buildId = `${pkgVersion}-${cssHash}`;
  const htmlPages = ['index.html', 'beacon.html', 'found.html', 'watch.html', 'report.html'];
  const emittedPages = [];

  for (const page of htmlPages) {
    const rawHtml = await fs.readFile(path.join(resolvedSrc, page), 'utf8');
    const rootHtml = rewriteHtmlPage(rawHtml, {
      assetPrefix: './',
      cssOutName,
      jsMapping,
      buildId,
      apiBase: cleanApiBase,
      googleClientId: cleanGoogleClientId,
      firebaseConfig: cleanFirebaseConfig
    });
    await fs.writeFile(path.join(resolvedOut, page), rootHtml, 'utf8');
    emittedPages.push(page);

    if (page !== 'index.html') {
      const routeDir = page.replace(/\.html$/, '');
      await fs.mkdir(path.join(resolvedOut, routeDir), { recursive: true });
      const nestedHtml = rewriteHtmlPage(rawHtml, {
        assetPrefix: '../',
        cssOutName,
        jsMapping,
        buildId,
        apiBase: cleanApiBase,
        googleClientId: cleanGoogleClientId,
        firebaseConfig: cleanFirebaseConfig
      });
      await fs.writeFile(path.join(resolvedOut, routeDir, 'index.html'), nestedHtml, 'utf8');
      emittedPages.push(`${routeDir}/index.html`);
    }
  }

  // 4. Static GitHub Pages router fallback + Jekyll opt-out + manifest
  await fs.writeFile(
    path.join(resolvedOut, '404.html'),
    build404Html({ basePath: cleanBasePath, version: buildId }),
    'utf8'
  );
  await fs.writeFile(path.join(resolvedOut, '.nojekyll'), '', 'utf8');

  const manifest = {
    name: 'echotrace-frontend',
    version: pkgVersion,
    buildId,
    builtAt: new Date().toISOString(),
    sourceDir: path.relative(PROJECT_ROOT, resolvedSrc) || 'web',
    outDir: path.relative(PROJECT_ROOT, resolvedOut) || 'dist',
    basePath: cleanBasePath || '/',
    apiBase: cleanApiBase || null,
    googleClientId: cleanGoogleClientId || null,
    firebaseProjectId: cleanFirebaseConfig?.projectId || null,
    mode: cleanApiBase ? 'remote-api' : 'static-preview-capable',
    css: `css/${cssOutName}`,
    js: Object.fromEntries(Array.from(jsMapping.entries()).map(([src, out]) => [src, `js/${out}`])),
    pages: emittedPages
  };

  await fs.writeFile(
    path.join(resolvedOut, 'build-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  return manifest;
}

function parseCliArgs(argv) {
  const fbProject = process.env.ECHOTRACE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '';
  const fbApiKey = process.env.ECHOTRACE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY || '';
  const fbAuthDomain = process.env.ECHOTRACE_FIREBASE_AUTH_DOMAIN || process.env.FIREBASE_AUTH_DOMAIN || '';
  const opts = {
    srcDir: path.join(PROJECT_ROOT, 'web'),
    outDir: process.env.BUILD_OUT_DIR
      ? path.resolve(PROJECT_ROOT, process.env.BUILD_OUT_DIR)
      : path.join(PROJECT_ROOT, 'dist'),
    basePath: process.env.BASE_PATH || '',
    apiBase: process.env.API_BASE_URL || '',
    googleClientId: process.env.ECHOTRACE_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '',
    firebaseConfig: fbProject ? { projectId: fbProject, apiKey: fbApiKey, authDomain: fbAuthDomain } : null,
    minify: true
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--src' && argv[i + 1] !== undefined) {
      opts.srcDir = path.resolve(PROJECT_ROOT, argv[++i]);
    } else if (arg === '--out-dir' && argv[i + 1] !== undefined) {
      opts.outDir = path.resolve(PROJECT_ROOT, argv[++i]);
    } else if (arg === '--base-path' && argv[i + 1] !== undefined) {
      opts.basePath = argv[++i];
    } else if (arg === '--api-base' && argv[i + 1] !== undefined) {
      opts.apiBase = argv[++i];
    } else if (arg === '--google-client-id' && argv[i + 1] !== undefined) {
      opts.googleClientId = argv[++i];
    } else if (arg === '--no-minify') {
      opts.minify = false;
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const manifest = await buildFrontend(opts);
  console.log(`Built EchoTrace static frontend (${manifest.buildId}) -> ${manifest.outDir}/`);
  console.log(`  Mode  : ${manifest.mode}${manifest.apiBase ? ` (${manifest.apiBase})` : ''}`);
  console.log(`  CSS   : ${manifest.css}`);
  console.log(`  JS    : ${Object.keys(manifest.js).length} compiled ES modules`);
  console.log(`  Pages : ${manifest.pages.join(', ')}, 404.html`);
}
