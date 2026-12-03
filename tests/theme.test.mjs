import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryStorage } from '../web/js/safe-storage.js';
import {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  THEMES,
  applyTheme,
  initThemeSwitcher,
  loadTheme,
  normalizeTheme
} from '../web/js/theme.js';

function createThemeDom(themeChoices = ['dark', 'oled', 'light']) {
  const docEl = {
    attrs: new Map(),
    style: {},
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    getAttribute(k) {
      return this.attrs.get(k) ?? null;
    }
  };

  const buttons = themeChoices.map((choice) => {
    const classes = new Set(['theme-btn']);
    const attrs = new Map([['data-theme-choice', choice]]);
    const listeners = new Map();
    return {
      dataset: { themeChoice: choice },
      classList: {
        toggle(cls, force) {
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains(cls) {
          return classes.has(cls);
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn();
      }
    };
  });

  return {
    buttons,
    documentObj: {
      documentElement: docEl,
      querySelectorAll(selector) {
        if (selector === '[data-theme-choice]') return buttons;
        return [];
      }
    }
  };
}

test('normalizeTheme defaults invalid values to deep dark mode', () => {
  assert.equal(DEFAULT_THEME, 'dark');
  assert.deepEqual(
    THEMES.map((t) => t.id),
    ['dark', 'oled', 'light']
  );
  assert.equal(normalizeTheme('oled'), 'oled');
  assert.equal(normalizeTheme('  LIGHT '), 'light');
  assert.equal(normalizeTheme('unknown'), 'dark');
  assert.equal(normalizeTheme(null), 'dark');
});

test('applyTheme and initThemeSwitcher persist choice via storage and sync DOM buttons', () => {
  const storage = createMemoryStorage();
  const events = [];
  const win = {
    dispatchEvent(evt) {
      events.push(evt);
    }
  };

  storage.setItem(THEME_STORAGE_KEY, 'oled');
  const { buttons, documentObj } = createThemeDom();

  const controller = initThemeSwitcher({ documentObj, windowObj: win, storage });
  assert.equal(controller.initialTheme, 'oled');
  assert.equal(documentObj.documentElement.getAttribute('data-theme'), 'oled');
  assert.equal(documentObj.documentElement.style.colorScheme, 'dark');
  assert.equal(buttons[1].classList.contains('active'), true);
  assert.equal(buttons[1].getAttribute('aria-pressed'), 'true');
  assert.equal(buttons[0].classList.contains('active'), false);

  buttons[2].click();
  assert.equal(loadTheme(storage), 'light');
  assert.equal(documentObj.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(documentObj.documentElement.style.colorScheme, 'light');
  assert.equal(buttons[2].classList.contains('active'), true);
  assert.equal(buttons[2].getAttribute('aria-pressed'), 'true');
  assert.equal(events.at(-1)?.detail?.theme, 'light');

  const applied = applyTheme('dark', { documentObj, windowObj: win, storage });
  assert.equal(applied, 'dark');
  assert.equal(loadTheme(storage), 'dark');
  assert.equal(documentObj.documentElement.style.colorScheme, 'dark');
});
