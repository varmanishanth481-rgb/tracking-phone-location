import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_SETTINGS_STORAGE_KEY,
  DEFAULT_APP_SETTINGS,
  STORAGE_DATA_KEYS,
  STORAGE_PREFERENCE_KEYS,
  getStorageInventory,
  loadAppSettings,
  queryNotificationPermission,
  requestNotificationPermission,
  resetStoragePreferences,
  saveAppSettings,
  subscribeAppSettings,
  subscribeStorageReset,
  updateAppSetting
} from '../web/js/app-settings.js';
import { createMemoryStorage, safeLocalStorage, safeSessionStorage } from '../web/js/safe-storage.js';
import { initSettingsModal } from '../web/js/settings-modal.js';

function withMockedBrowserGlobals(overrides, fn) {
  const keys = Object.keys(overrides);
  const previous = new Map();
  for (const key of keys) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: overrides[key],
      configurable: true,
      writable: true
    });
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of keys) {
        const desc = previous.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete globalThis[key];
        }
      }
    });
}

function createFakeDom() {
  const elementsById = new Map();

  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...tokens) {
      tokens.forEach((t) => this.set.add(t));
    }
    remove(...tokens) {
      tokens.forEach((t) => this.set.delete(t));
    }
    toggle(token, force) {
      if (force === undefined) {
        if (this.set.has(token)) this.set.delete(token);
        else this.set.add(token);
      } else if (force) {
        this.set.add(token);
      } else {
        this.set.delete(token);
      }
    }
    contains(token) {
      return this.set.has(token);
    }
    toString() {
      return Array.from(this.set).join(' ');
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.classList = new FakeClassList(this);
      this._id = '';
      this._textContent = '';
      this.type = '';
      this.checked = false;
      this.disabled = false;
      this.tabIndex = 0;
    }
    get id() {
      return this._id;
    }
    set id(val) {
      if (this._id && elementsById.get(this._id) === this) {
        elementsById.delete(this._id);
      }
      this._id = String(val || '');
      if (this._id) {
        elementsById.set(this._id, this);
      }
    }
    get className() {
      return this.classList.toString();
    }
    set className(val) {
      this.classList._syncFromString(val);
    }
    get textContent() {
      return this._textContent;
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
    }
    setAttribute(name, value) {
      const k = String(name);
      const v = String(value);
      this.attributes.set(k, v);
      if (k === 'id') this.id = v;
      if (k === 'class') this.className = v;
      if (k.startsWith('data-')) {
        const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[prop] = v;
      }
    }
    getAttribute(name) {
      return this.attributes.get(String(name)) ?? null;
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const event = { target: this, currentTarget: this, ...evt };
      for (const fn of this.listeners.get(event.type) || []) {
        fn(event);
      }
    }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent({ type: 'change' });
      }
      this.dispatchEvent({ type: 'click' });
    }
    focus() {
      doc.activeElement = this;
    }
  }

  const docListeners = new Map();
  const doc = {
    activeElement: null,
    body: new FakeElement('body'),
    createElement(tag) {
      return new FakeElement(tag);
    },
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const matchFn = (el) => {
        if (selector.includes('#openSettingsBtn') && el.id === 'openSettingsBtn') return true;
        if (selector.includes('[data-open-settings]') && el.attributes.has('data-open-settings')) return true;
        return false;
      };
      const walk = (node) => {
        if (matchFn(node)) results.push(node);
        for (const child of node.children || []) walk(child);
      };
      walk(doc.body);
      return results;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      for (const fn of docListeners.get(evt.type) || []) {
        fn(evt);
      }
    }
  };

  return doc;
}

test('loadAppSettings defaults to highAccuracyLocation true and persists updates cleanly', () => {
  const mem = createMemoryStorage();
  assert.deepEqual(loadAppSettings(mem), DEFAULT_APP_SETTINGS);

  const observed = [];
  const unsub = subscribeAppSettings((next) => observed.push(next));
  try {
    const updated = updateAppSetting('highAccuracyLocation', false, mem);
    assert.equal(updated.highAccuracyLocation, false);
    assert.equal(loadAppSettings(mem).highAccuracyLocation, false);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].highAccuracyLocation, false);

    assert.throws(() => updateAppSetting('nonExistentKey', true, mem), /Unknown app setting/);
  } finally {
    unsub();
  }
});

test('resetStoragePreferences clears preferences while preserving or wiping vault data as requested', () => {
  const local = createMemoryStorage();
  const session = createMemoryStorage();

  saveAppSettings({ highAccuracyLocation: false, autoWatchLocation: false }, local);
  local.setItem(STORAGE_PREFERENCE_KEYS.readinessChecklist, JSON.stringify({ google_signin: true }));
  local.setItem(STORAGE_PREFERENCE_KEYS.apiBaseOverride, 'https://api.example.com');
  local.setItem(STORAGE_DATA_KEYS.staticVault, JSON.stringify({ devices: [{ id: 'd1' }] }));
  session.setItem(STORAGE_DATA_KEYS.remoteSessionToken, 'tok_abc');

  const invBefore = getStorageInventory({ localStorageObj: local, sessionStorageObj: session });
  assert.equal(invBefore.preferenceCount, 3);
  assert.equal(invBefore.dataCount, 2);
  assert.ok(invBefore.totalBytes > 0);

  const resetEvents = [];
  const unsub = subscribeStorageReset((summary) => resetEvents.push(summary));
  try {
    const prefReset = resetStoragePreferences({
      includeVaultData: false,
      localStorageObj: local,
      sessionStorageObj: session
    });
    assert.equal(prefReset.clearedVaultData, false);
    assert.equal(prefReset.hadApiOverride, true);
    assert.deepEqual(prefReset.settings, DEFAULT_APP_SETTINGS);
    assert.equal(local.getItem(APP_SETTINGS_STORAGE_KEY), null);
    assert.equal(local.getItem(STORAGE_PREFERENCE_KEYS.readinessChecklist), null);
    assert.equal(local.getItem(STORAGE_PREFERENCE_KEYS.apiBaseOverride), null);
    assert.ok(local.getItem(STORAGE_DATA_KEYS.staticVault));
    assert.equal(session.getItem(STORAGE_DATA_KEYS.remoteSessionToken), 'tok_abc');

    const fullReset = resetStoragePreferences({
      includeVaultData: true,
      localStorageObj: local,
      sessionStorageObj: session
    });
    assert.equal(fullReset.clearedVaultData, true);
    assert.equal(local.getItem(STORAGE_DATA_KEYS.staticVault), null);
    assert.equal(session.getItem(STORAGE_DATA_KEYS.remoteSessionToken), null);
    assert.equal(resetEvents.length, 2);
  } finally {
    unsub();
  }
});

test('queryNotificationPermission and requestNotificationPermission handle supported and unsupported environments', async () => {
  const unsupported = await queryNotificationPermission({ windowObj: {}, navigatorObj: {} });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.state, 'unsupported');

  const mockNotif = {
    permission: 'default',
    async requestPermission() {
      this.permission = 'granted';
      return 'granted';
    }
  };
  const q1 = await queryNotificationPermission({ windowObj: { Notification: mockNotif }, navigatorObj: {} });
  assert.equal(q1.supported, true);
  assert.equal(q1.state, 'prompt');

  const req = await requestNotificationPermission({ windowObj: { Notification: mockNotif } });
  assert.equal(req.supported, true);
  assert.equal(req.state, 'granted');
});

test('initSettingsModal manages high-accuracy location toggle, permission diagnostics, and storage reset', async () => {
  const doc = createFakeDom();
  const triggerBtn = doc.createElement('button');
  triggerBtn.id = 'openSettingsBtn';
  doc.body.appendChild(triggerBtn);

  const capturedGeoOptions = [];
  const mockWin = {
    isSecureContext: true,
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    Notification: {
      permission: 'default',
      async requestPermission() {
        this.permission = 'granted';
        return 'granted';
      }
    }
  };
  const mockNav = {
    permissions: {
      query: async () => ({
        state: 'granted',
        addEventListener() {},
        removeEventListener() {}
      })
    },
    geolocation: {
      getCurrentPosition(onSuccess, _onError, options) {
        capturedGeoOptions.push(options);
        onSuccess({ coords: { latitude: 17.4442, longitude: 78.3769, accuracy: 8 } });
      },
      watchPosition() {
        return 1;
      }
    }
  };

  await withMockedBrowserGlobals({ window: mockWin, document: doc, navigator: mockNav }, async () => {
    safeLocalStorage.clear();
    safeSessionStorage.clear();
    safeLocalStorage.setItem(STORAGE_PREFERENCE_KEYS.readinessChecklist, JSON.stringify({ google_signin: true }));
    safeLocalStorage.setItem(STORAGE_DATA_KEYS.staticVault, JSON.stringify({ devices: [{ id: 'dev_1' }] }));

    const resetSummaries = [];
    const settingsChanges = [];
    const modal = initSettingsModal({
      documentObj: doc,
      windowObj: mockWin,
      navigatorObj: mockNav,
      onSettingsChange: (s) => settingsChanges.push(s),
      onStorageReset: (r) => resetSummaries.push(r)
    });

    assert.equal(modal.isOpen(), false);
    triggerBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(modal.isOpen(), true);
    assert.equal(doc.getElementById('settingsGeoPermBadge').textContent, 'GRANTED');
    assert.equal(doc.getElementById('settingsHighAccuracyBadge').textContent, 'HIGH ACCURACY');

    // Toggle High-Accuracy OFF
    const highAccToggle = doc.getElementById('settingsHighAccuracyToggle');
    assert.equal(highAccToggle.checked, true);
    highAccToggle.click();
    assert.equal(highAccToggle.checked, false);
    assert.equal(loadAppSettings().highAccuracyLocation, false);
    assert.equal(doc.getElementById('settingsHighAccuracyBadge').textContent, 'STANDARD MODE');
    assert.equal(settingsChanges.at(-1).highAccuracyLocation, false);

    // Test Location Access uses enableHighAccuracy: false when toggled off
    doc.getElementById('settingsTestGeoBtn').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(capturedGeoOptions.length, 1);
    assert.equal(capturedGeoOptions[0].enableHighAccuracy, false);
    assert.ok(doc.getElementById('settingsGeoTestResult').textContent.includes('Standard Mode'));

    // Reset Storage Preferences restores High-Accuracy ON and clears checklist while keeping vault
    doc.getElementById('settingsResetPrefsBtn').click();
    assert.equal(loadAppSettings().highAccuracyLocation, true);
    assert.equal(highAccToggle.checked, true);
    assert.equal(safeLocalStorage.getItem(STORAGE_PREFERENCE_KEYS.readinessChecklist), null);
    assert.ok(safeLocalStorage.getItem(STORAGE_DATA_KEYS.staticVault));
    assert.equal(resetSummaries.at(-1).clearedVaultData, false);

    // Clear All Local Data requires confirmation then clears vault
    doc.getElementById('settingsClearAllBtn').click();
    assert.equal(doc.getElementById('settingsClearConfirmBar').classList.contains('hidden'), false);
    doc.getElementById('settingsConfirmClearAllBtn').click();
    assert.equal(safeLocalStorage.getItem(STORAGE_DATA_KEYS.staticVault), null);
    assert.equal(resetSummaries.at(-1).clearedVaultData, true);

    // Escape closes modal
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(modal.isOpen(), false);
    modal.destroy();
  });
});
