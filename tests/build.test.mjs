import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildFrontend, minifyCss, stripJsComments } from '../scripts/build.mjs';
import { createAppServer } from '../server/app.mjs';
import { RecoveryVaultStore } from '../server/store.mjs';

const execFileAsync = promisify(execFile);

test('stripJsComments preserves URLs, template literals, and regexes with character classes', () => {
  const sample = `
    // top comment
    const url = 'https://example.com/a//b';
    const tpl = \`prefix \${ { x: 1 }.x } // not comment\`;
    const rx = cleanPath.match(/^\\/api\\/owner\\/devices\\/([^/]+)\\/simulate$/);
    /* multi
       line */
    const div = (10 + 2) / 3;
  `;
  const stripped = stripJsComments(sample);
  assert.ok(!stripped.includes('top comment'));
  assert.ok(!stripped.includes('multi'));
  assert.ok(stripped.includes("'https://example.com/a//b'"));
  assert.ok(stripped.includes('// not comment'));
  assert.ok(stripped.includes('/^\\/api\\/owner\\/devices\\/([^/]+)\\/simulate$/'));
  assert.ok(stripped.includes('(10 + 2) / 3'));
});

test('minifyCss removes comments while keeping quoted strings intact', () => {
  const css = `
    /* header */
    body { color: #fff; background: url("https://example.com/*keep*/bg.png"); }
  `;
  const min = minifyCss(css);
  assert.ok(!min.includes('header'));
  assert.ok(min.includes('/*keep*/'));
});

test('buildFrontend compiles frontend into a standalone static directory for GitHub Pages', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-build-'));
  const outDir = path.join(tmpRoot, 'dist');
  try {
    const manifest = await buildFrontend({
      outDir,
      basePath: '/tracking-phone-location'
    });

    assert.equal(manifest.basePath, '/tracking-phone-location');
    assert.ok(manifest.css.startsWith('css/styles.'));
    assert.ok(manifest.js['dashboard.js'].startsWith('js/dashboard.'));
    assert.ok(manifest.js['api-client.js'].startsWith('js/api-client.'));
    assert.ok(manifest.js['static-preview.js'].startsWith('js/static-preview.'));

    // .nojekyll, 404.html, and build-manifest.json exist in outDir
    await fs.access(path.join(outDir, '.nojekyll'));
    await fs.access(path.join(outDir, 'build-manifest.json'));
    const notFoundHtml = await fs.readFile(path.join(outDir, '404.html'), 'utf8');
    assert.ok(notFoundHtml.includes('/tracking-phone-location'));
    assert.ok(notFoundHtml.includes('/found/?code='));
    assert.ok(notFoundHtml.includes('/watch/?token='));

    // Every compiled JS file passes Node syntax check and resolves relative module imports
    const jsFiles = await fs.readdir(path.join(outDir, 'js'));
    assert.ok(jsFiles.length >= 8);
    for (const file of jsFiles) {
      const fullPath = path.join(outDir, 'js', file);
      await execFileAsync(process.execPath, ['--check', fullPath]);
      const code = await fs.readFile(fullPath, 'utf8');
      for (const match of code.matchAll(/(?:from\s+['"]|import\s*\(\s*['"])(\.\/[^'"]+)['"]/g)) {
        const depPath = path.join(outDir, 'js', match[1].slice(2));
        await fs.access(depPath);
      }
    }

    // Root and nested HTML pages reference existing relative hashed assets (no absolute /css or /js)
    const checks = [
      { file: 'index.html', prefix: './' },
      { file: 'beacon.html', prefix: './' },
      { file: 'found.html', prefix: './' },
      { file: 'watch.html', prefix: './' },
      { file: path.join('beacon', 'index.html'), prefix: '../' },
      { file: path.join('found', 'index.html'), prefix: '../' },
      { file: path.join('watch', 'index.html'), prefix: '../' }
    ];
    for (const { file, prefix } of checks) {
      const html = await fs.readFile(path.join(outDir, file), 'utf8');
      assert.equal(html.includes('href="/css/'), false, `${file} must not use root-absolute /css/`);
      assert.equal(html.includes('src="/js/'), false, `${file} must not use root-absolute /js/`);
      assert.ok(html.includes(`href="${prefix}${manifest.css}"`), `${file} missing hashed CSS`);
    }

    // Verify Node app server can also serve directly from the compiled static directory
    const dbTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'echotrace-serve-dist-'));
    const store = await RecoveryVaultStore.create({
      dbFile: path.join(dbTmp, 'echotrace.db'),
      autoSeed: false
    });
    const { server, closeAll } = createAppServer({
      store,
      webDir: outDir,
      dataDir: dbTmp,
      enableWatchdog: false,
      geocodeOptions: { offlineOnly: true }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;
      const resIndex = await fetch(`${base}/`);
      assert.equal(resIndex.status, 200);
      const resCss = await fetch(`${base}/${manifest.css}`);
      assert.equal(resCss.status, 200);
      const resNestedFoundCss = await fetch(`${base}/found/${manifest.css}`);
      assert.equal(resNestedFoundCss.status, 200);
      const resFoundPage = await fetch(`${base}/found/demo123`);
      assert.equal(resFoundPage.status, 200);
    } finally {
      await closeAll();
      store.db.close();
      await fs.rm(dbTmp, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
