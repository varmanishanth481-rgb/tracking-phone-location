import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripJsComments } from '../scripts/build.mjs';
import {
  getApiBase,
  getRemoteSessionToken,
  isStaticHostingMode,
  setApiBase,
  setRemoteSessionToken
} from '../web/js/api-client.js';
import { createSafeStorage, safeLocalStorage, safeSessionStorage } from '../web/js/safe-storage.js';
import { createStaticBackend } from '../web/js/static-preview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_JS_DIR = path.resolve(__dirname, '..', 'web', 'js');

function withMockedWindow(mockWindow, fn) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, 'window', prevDescriptor);
      } else {
        delete globalThis.window;
      }
    });
}

function makeSecurityErrorWindow(extra = {}) {
  const win = { ...extra };
  const throwAccessDenied = (prop) => {
    throw new DOMException(
      `Failed to read the '${prop}' property from 'Window': Access is denied for this document.`,
      'SecurityError'
    );
  };
  Object.defineProperty(win, 'localStorage', {
    configurable: true,
    get() {
      throwAccessDenied('localStorage');
    }
  });
  Object.defineProperty(win, 'sessionStorage', {
    configurable: true,
    get() {
      throwAccessDenied('sessionStorage');
    }
  });
  return win;
}

test('createSafeStorage falls back to in-memory storage when window.localStorage getter throws SecurityError', async () => {
  await withMockedWindow(makeSecurityErrorWindow(), () => {
    const store = createSafeStorage('localStorage');
    assert.equal(store.isMemoryFallback(), true);
    assert.equal(store.getItem('missing'), null);
    assert.equal(store.length, 0);

    store.setItem('echotrace_android_checklist', JSON.stringify({ google_signin: true }));
    assert.equal(store.length, 1);
    assert.equal(store.key(0), 'echotrace_android_checklist');
    assert.equal(store.getItem('echotrace_android_checklist'), '{"google_signin":true}');

    store.removeItem('echotrace_android_checklist');
    assert.equal(store.getItem('echotrace_android_checklist'), null);
    assert.equal(store.length, 0);

    store.setItem('a', '1');
    store.setItem('b', '2');
    store.clear();
    assert.equal(store.length, 0);
    assert.equal(store.getItem('a'), null);
  });
});

test('createSafeStorage falls back per-key when native storage methods throw SecurityError or QuotaExceededError', async () => {
  const nativeData = new Map([['existing', 'native_val']]);
  const brokenStorage = {
    get length() {
      return nativeData.size;
    },
    key(i) {
      return Array.from(nativeData.keys())[i] ?? null;
    },
    getItem(k) {
      if (k === 'blocked_read') {
        throw new DOMException('Access is denied', 'SecurityError');
      }
      return nativeData.has(k) ? nativeData.get(k) : null;
    },
    setItem(k, v) {
      if (k === 'quota_key') {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      nativeData.set(k, String(v));
    },
    removeItem(k) {
      if (k === 'existing') {
        throw new DOMException('Access is denied', 'SecurityError');
      }
      nativeData.delete(k);
    },
    clear() {
      throw new DOMException('Access is denied', 'SecurityError');
    }
  };

  await withMockedWindow({ localStorage: brokenStorage }, () => {
    const store = createSafeStorage('localStorage');
    assert.equal(store.getItem('blocked_read'), null);
    assert.equal(store.isMemoryFallback(), true);

    store.setItem('quota_key', 'mem_val');
    assert.equal(store.isMemoryFallback(), true);
    assert.equal(store.getItem('quota_key'), 'mem_val');

    assert.equal(store.getItem('existing'), 'native_val');
    store.removeItem('existing');
    assert.equal(store.getItem('existing'), null);

    store.clear();
    assert.equal(store.getItem('quota_key'), null);
  });
});

test('api-client helpers work without throwing when window.localStorage and window.sessionStorage throw SecurityError', async () => {
  const mockWin = makeSecurityErrorWindow({
    location: {
      protocol: 'https:',
      hostname: 'varmanishanth481-rgb.github.io',
      pathname: '/tracking-phone-location/',
      search: ''
    }
  });

  await withMockedWindow(mockWin, () => {
    safeLocalStorage.clear();
    safeSessionStorage.clear();

    assert.equal(isStaticHostingMode(), true);
    assert.equal(getApiBase(), '');
    assert.equal(getRemoteSessionToken(), '');

    const normalized = setApiBase('https://api.echotrace.example.com/');
    assert.equal(normalized, 'https://api.echotrace.example.com');
    assert.equal(getApiBase(), 'https://api.echotrace.example.com');
    assert.equal(isStaticHostingMode(), false);

    setRemoteSessionToken('tok_secret_123');
    assert.equal(getRemoteSessionToken(), 'tok_secret_123');

    setApiBase('');
    assert.equal(getApiBase(), '');
    assert.equal(getRemoteSessionToken(), '');
    assert.equal(isStaticHostingMode(), true);
  });
});

test('createStaticBackend operates in memory when window.localStorage throws SecurityError', async () => {
  await withMockedWindow(makeSecurityErrorWindow(), async () => {
    const backend = createStaticBackend();

    const list1 = await backend.request('/api/owner/devices');
    assert.equal(list1.devices.length, 1);

    const created = await backend.request('/api/owner/devices', {
      method: 'POST',
      body: JSON.stringify({ name: 'Pixel 9 Backup', platform: 'android' })
    });
    assert.equal(created.device.name, 'Pixel 9 Backup');

    const list2 = await backend.request('/api/owner/devices');
    assert.equal(list2.devices.length, 2);

    const metrics = await backend.request('/api/owner/metrics');
    assert.equal(metrics.database.engine, 'in-memory');
  });
});

test('all web/js modules route storage access through safe-storage.js', async () => {
  const files = (await fs.readdir(WEB_JS_DIR)).filter((f) => f.endsWith('.js') && f !== 'safe-storage.js');
  for (const file of files) {
    const raw = await fs.readFile(path.join(WEB_JS_DIR, file), 'utf8');
    // Strip comments and quoted literals before scanning for direct Web Storage identifiers.
    const codeOnly = stripJsComments(raw)
      .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');
    assert.equal(
      /\b(?:localStorage|sessionStorage)\b/.test(codeOnly),
      false,
      `${file} should not access localStorage or sessionStorage directly outside safe-storage.js`
    );
  }
});
