import { safeLocalStorage } from './safe-storage.js';

export const THEME_STORAGE_KEY = 'echotrace_theme_v1';

export const THEMES = Object.freeze([
  { id: 'dark', label: 'Deep Dark', shortLabel: 'Dark', description: 'Graphite charcoal dark mode' },
  { id: 'oled', label: 'Midnight OLED', shortLabel: 'OLED', description: 'Pure black high-contrast dark mode' },
  { id: 'light', label: 'Clean Light', shortLabel: 'Light', description: 'Crisp daylight mode' }
]);

const VALID_THEME_IDS = new Set(THEMES.map((t) => t.id));
export const DEFAULT_THEME = 'dark';

export function normalizeTheme(raw) {
  const candidate = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_THEME_IDS.has(candidate) ? candidate : DEFAULT_THEME;
}

export function loadTheme(storage = safeLocalStorage) {
  try {
    const saved = storage.getItem(THEME_STORAGE_KEY);
    if (saved) return normalizeTheme(saved);
  } catch {
    // safe-storage handles restricted contexts; fall back to default.
  }
  return DEFAULT_THEME;
}

function dispatchThemeChanged(theme, windowObj) {
  try {
    if (windowObj && typeof windowObj.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      windowObj.dispatchEvent(new CustomEvent('echotrace:theme-changed', { detail: { theme } }));
    }
  } catch {
    // Ignore event dispatch failures in restricted environments.
  }
}

export function applyTheme(
  theme,
  {
    documentObj = typeof document !== 'undefined' ? document : undefined,
    windowObj = typeof window !== 'undefined' ? window : undefined,
    storage = safeLocalStorage,
    persist = true
  } = {}
) {
  const normalized = normalizeTheme(theme);
  if (documentObj?.documentElement) {
    documentObj.documentElement.setAttribute('data-theme', normalized);
    if (documentObj.documentElement.style) {
      documentObj.documentElement.style.colorScheme = normalized === 'light' ? 'light' : 'dark';
    }
  }
  if (persist) {
    try {
      storage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage errors.
    }
  }
  if (documentObj) {
    syncThemeSwitcherButtons(normalized, documentObj);
  }
  dispatchThemeChanged(normalized, windowObj);
  return normalized;
}

export function syncThemeSwitcherButtons(activeTheme, documentObj = typeof document !== 'undefined' ? document : undefined) {
  if (!documentObj || typeof documentObj.querySelectorAll !== 'function') return;
  documentObj.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    const isSelected = btn.dataset?.themeChoice === activeTheme || btn.getAttribute?.('data-theme-choice') === activeTheme;
    btn.classList?.toggle('active', isSelected);
    btn.setAttribute?.('aria-pressed', isSelected ? 'true' : 'false');
  });
}

export function initThemeSwitcher({
  documentObj = typeof document !== 'undefined' ? document : undefined,
  windowObj = typeof window !== 'undefined' ? window : undefined,
  storage = safeLocalStorage
} = {}) {
  const initial = applyTheme(loadTheme(storage), {
    documentObj,
    windowObj,
    storage,
    persist: false
  });

  if (documentObj && typeof documentObj.querySelectorAll === 'function') {
    documentObj.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset?.themeChoice || btn.getAttribute?.('data-theme-choice');
        if (!chosen) return;
        applyTheme(chosen, { documentObj, windowObj, storage, persist: true });
      });
    });
  }

  return {
    getTheme: () => loadTheme(storage),
    setTheme: (next) => applyTheme(next, { documentObj, windowObj, storage, persist: true }),
    initialTheme: initial
  };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initThemeSwitcher();
}
