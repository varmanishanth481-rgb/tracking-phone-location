import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';

export const APP_SETTINGS_STORAGE_KEY = 'echotrace_app_settings_v1';

export const STORAGE_PREFERENCE_KEYS = Object.freeze({
  appSettings: APP_SETTINGS_STORAGE_KEY,
  readinessChecklist: 'echotrace_android_checklist',
  apiBaseOverride: 'echotrace_api_base',
  googleClientId: 'echotrace_google_client_id',
  firebaseAuthConfig: 'echotrace_firebase_auth_config'
});

export const STORAGE_DATA_KEYS = Object.freeze({
  staticVault: 'echotrace_static_vault_v1',
  remoteSessionToken: 'echotrace_remote_session_token'
});

export const DEFAULT_APP_SETTINGS = Object.freeze({
  highAccuracyLocation: true,
  desktopNotifications: true,
  autoWatchLocation: true
});

const settingsListeners = new Set();
const resetListeners = new Set();

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    highAccuracyLocation:
      typeof source.highAccuracyLocation === 'boolean'
        ? source.highAccuracyLocation
        : DEFAULT_APP_SETTINGS.highAccuracyLocation,
    desktopNotifications:
      typeof source.desktopNotifications === 'boolean'
        ? source.desktopNotifications
        : DEFAULT_APP_SETTINGS.desktopNotifications,
    autoWatchLocation:
      typeof source.autoWatchLocation === 'boolean'
        ? source.autoWatchLocation
        : DEFAULT_APP_SETTINGS.autoWatchLocation
  };
}

function emitBrowserEvent(name, detail) {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    }
  } catch {
    // Ignore event dispatch failures in restricted environments.
  }
}

export function loadAppSettings(storage = safeLocalStorage) {
  try {
    const raw = storage.getItem(APP_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function saveAppSettings(updates = {}, storage = safeLocalStorage) {
  const current = loadAppSettings(storage);
  const next = normalizeSettings({ ...current, ...(updates || {}) });
  try {
    storage.setItem(APP_SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // safe-storage handles fallback; ignore unexpected host exceptions.
  }
  for (const listener of settingsListeners) {
    try {
      listener(next, current);
    } catch {
      // Keep notifying remaining listeners.
    }
  }
  emitBrowserEvent('echotrace:settings-changed', { settings: next, previous: current });
  return next;
}

export function updateAppSetting(key, value, storage = safeLocalStorage) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_APP_SETTINGS, key)) {
    throw new Error(`Unknown app setting "${key}".`);
  }
  return saveAppSettings({ [key]: Boolean(value) }, storage);
}

export function subscribeAppSettings(listener) {
  if (typeof listener !== 'function') return () => {};
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
}

export function subscribeStorageReset(listener) {
  if (typeof listener !== 'function') return () => {};
  resetListeners.add(listener);
  return () => resetListeners.delete(listener);
}

export function getStorageInventory({
  localStorageObj = safeLocalStorage,
  sessionStorageObj = safeSessionStorage
} = {}) {
  const specs = [
    {
      id: 'appSettings',
      label: 'Permission & Location Preferences',
      key: STORAGE_PREFERENCE_KEYS.appSettings,
      scope: 'local',
      category: 'preference',
      store: localStorageObj
    },
    {
      id: 'readinessChecklist',
      label: 'Android Readiness Checklist',
      key: STORAGE_PREFERENCE_KEYS.readinessChecklist,
      scope: 'local',
      category: 'preference',
      store: localStorageObj
    },
    {
      id: 'apiBaseOverride',
      label: 'Custom Backend API URL',
      key: STORAGE_PREFERENCE_KEYS.apiBaseOverride,
      scope: 'local',
      category: 'preference',
      store: localStorageObj
    },
    {
      id: 'googleClientId',
      label: 'Google OAuth Web Client ID',
      key: STORAGE_PREFERENCE_KEYS.googleClientId,
      scope: 'local',
      category: 'preference',
      store: localStorageObj
    },
    {
      id: 'firebaseAuthConfig',
      label: 'Firebase Web Auth Config',
      key: STORAGE_PREFERENCE_KEYS.firebaseAuthConfig,
      scope: 'local',
      category: 'preference',
      store: localStorageObj
    },
    {
      id: 'staticVault',
      label: 'Static Preview Device Vault',
      key: STORAGE_DATA_KEYS.staticVault,
      scope: 'local',
      category: 'data',
      store: localStorageObj
    },
    {
      id: 'remoteSessionToken',
      label: 'Remote Bearer Session Token',
      key: STORAGE_DATA_KEYS.remoteSessionToken,
      scope: 'session',
      category: 'data',
      store: sessionStorageObj
    }
  ];

  const items = specs.map((spec) => {
    let raw = null;
    try {
      raw = spec.store.getItem(spec.key);
    } catch {
      raw = null;
    }
    const present = raw !== null && raw !== undefined && raw !== '';
    const sizeBytes = present ? String(raw).length : 0;
    return {
      id: spec.id,
      label: spec.label,
      key: spec.key,
      scope: spec.scope,
      category: spec.category,
      present,
      sizeBytes,
      preview: spec.id === 'apiBaseOverride' && present ? String(raw) : null
    };
  });

  const localFallback =
    typeof localStorageObj?.isMemoryFallback === 'function' ? localStorageObj.isMemoryFallback() : false;
  const sessionFallback =
    typeof sessionStorageObj?.isMemoryFallback === 'function' ? sessionStorageObj.isMemoryFallback() : false;

  return {
    items,
    preferenceCount: items.filter((item) => item.category === 'preference' && item.present).length,
    dataCount: items.filter((item) => item.category === 'data' && item.present).length,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
    localMemoryFallback: localFallback,
    sessionMemoryFallback: sessionFallback
  };
}

export function resetStoragePreferences({
  includeVaultData = false,
  localStorageObj = safeLocalStorage,
  sessionStorageObj = safeSessionStorage
} = {}) {
  const previousSettings = loadAppSettings(localStorageObj);
  let hadApiOverride = false;
  try {
    hadApiOverride = Boolean(localStorageObj.getItem(STORAGE_PREFERENCE_KEYS.apiBaseOverride));
  } catch {
    hadApiOverride = false;
  }

  const resetKeys = [];
  for (const key of Object.values(STORAGE_PREFERENCE_KEYS)) {
    try {
      if (localStorageObj.getItem(key) !== null) {
        resetKeys.push(key);
      }
      localStorageObj.removeItem(key);
    } catch {
      // Ignore storage removal errors.
    }
  }

  if (includeVaultData) {
    try {
      if (localStorageObj.getItem(STORAGE_DATA_KEYS.staticVault) !== null) {
        resetKeys.push(STORAGE_DATA_KEYS.staticVault);
      }
      localStorageObj.removeItem(STORAGE_DATA_KEYS.staticVault);
    } catch {
      // Ignore storage removal errors.
    }
    try {
      if (sessionStorageObj.getItem(STORAGE_DATA_KEYS.remoteSessionToken) !== null) {
        resetKeys.push(STORAGE_DATA_KEYS.remoteSessionToken);
      }
      sessionStorageObj.removeItem(STORAGE_DATA_KEYS.remoteSessionToken);
    } catch {
      // Ignore storage removal errors.
    }
  }

  const nextSettings = { ...DEFAULT_APP_SETTINGS };
  for (const listener of settingsListeners) {
    try {
      listener(nextSettings, previousSettings);
    } catch {
      // Keep notifying remaining listeners.
    }
  }
  const summary = {
    resetKeys,
    clearedVaultData: Boolean(includeVaultData),
    hadApiOverride,
    settings: nextSettings
  };
  for (const listener of resetListeners) {
    try {
      listener(summary);
    } catch {
      // Keep notifying remaining listeners.
    }
  }
  emitBrowserEvent('echotrace:settings-changed', { settings: nextSettings, previous: previousSettings });
  emitBrowserEvent('echotrace:storage-reset', summary);
  return summary;
}

export async function queryNotificationPermission({
  windowObj = typeof window !== 'undefined' ? window : undefined,
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined
} = {}) {
  try {
    const NotificationCtor = windowObj?.Notification || globalThis.Notification;
    if (NotificationCtor && typeof NotificationCtor.permission === 'string') {
      const perm = NotificationCtor.permission;
      return {
        supported: true,
        state: perm === 'default' ? 'prompt' : perm
      };
    }
    if (navigatorObj?.permissions && typeof navigatorObj.permissions.query === 'function') {
      const status = await navigatorObj.permissions.query({ name: 'notifications' });
      const state = status?.state || 'unknown';
      return { supported: true, state };
    }
  } catch {
    // Ignore unsupported Notification / Permissions query errors.
  }
  return { supported: false, state: 'unsupported' };
}

export async function requestNotificationPermission({
  windowObj = typeof window !== 'undefined' ? window : undefined
} = {}) {
  const NotificationCtor = windowObj?.Notification || globalThis.Notification;
  if (!NotificationCtor || typeof NotificationCtor.requestPermission !== 'function') {
    return { supported: false, state: 'unsupported' };
  }
  try {
    const perm = await NotificationCtor.requestPermission();
    return {
      supported: true,
      state: perm === 'default' ? 'prompt' : perm
    };
  } catch {
    const current = typeof NotificationCtor.permission === 'string' ? NotificationCtor.permission : 'unknown';
    return {
      supported: true,
      state: current === 'default' ? 'prompt' : current
    };
  }
}
