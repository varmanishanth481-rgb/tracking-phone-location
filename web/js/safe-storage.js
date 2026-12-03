/**
 * Creates an in-memory Web Storage-compatible fallback object.
 */
export function createMemoryStorage() {
  const data = Object.create(null);
  return {
    get length() {
      return Object.keys(data).length;
    },
    key(index) {
      const keys = Object.keys(data);
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(key) {
      const k = String(key);
      return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
    },
    setItem(key, value) {
      data[String(key)] = String(value);
    },
    removeItem(key) {
      delete data[String(key)];
    },
    clear() {
      for (const k of Object.keys(data)) {
        delete data[k];
      }
    }
  };
}

function resolveNativeStorage(storageType) {
  try {
    const storage =
      typeof window !== 'undefined'
        ? (storageType === 'sessionStorage' ? window.sessionStorage : window.localStorage)
        : (storageType === 'sessionStorage' ? globalThis.sessionStorage : globalThis.localStorage);
    if (
      storage &&
      typeof storage.getItem === 'function' &&
      typeof storage.setItem === 'function' &&
      typeof storage.removeItem === 'function'
    ) {
      return storage;
    }
  } catch {
    // SecurityError or storage access restriction; fall back to in-memory storage.
  }
  return null;
}

/**
 * Wraps browser localStorage/sessionStorage access in try/catch blocks and
 * gracefully falls back to an in-memory storage object if SecurityError or
 * quota restrictions occur.
 */
export function createSafeStorage(storageType = 'localStorage') {
  const memoryStorage = createMemoryStorage();
  const fallbackKeysPerNative = new WeakMap();
  let lastUsedMemoryFallback = false;

  const getOverriddenKeys = (native) => {
    let keys = fallbackKeysPerNative.get(native);
    if (!keys) {
      keys = new Set();
      fallbackKeysPerNative.set(native, keys);
    }
    return keys;
  };

  const isUsingMemoryFor = (native) =>
    !native || lastUsedMemoryFallback || Boolean(fallbackKeysPerNative.get(native)?.size);

  return {
    get length() {
      const native = resolveNativeStorage(storageType);
      if (isUsingMemoryFor(native)) {
        return memoryStorage.length;
      }
      try {
        return Number.isFinite(native.length) ? native.length : memoryStorage.length;
      } catch {
        lastUsedMemoryFallback = true;
        return memoryStorage.length;
      }
    },
    key(index) {
      const native = resolveNativeStorage(storageType);
      if (isUsingMemoryFor(native)) {
        return memoryStorage.key(index);
      }
      try {
        return typeof native.key === 'function' ? native.key(index) : memoryStorage.key(index);
      } catch {
        lastUsedMemoryFallback = true;
        return memoryStorage.key(index);
      }
    },
    getItem(key) {
      const k = String(key);
      const native = resolveNativeStorage(storageType);
      if (!native) {
        lastUsedMemoryFallback = true;
        return memoryStorage.getItem(k);
      }
      const overridden = fallbackKeysPerNative.get(native);
      if (overridden?.has(k)) {
        lastUsedMemoryFallback = true;
        return memoryStorage.getItem(k);
      }
      try {
        lastUsedMemoryFallback = false;
        return native.getItem(k);
      } catch {
        lastUsedMemoryFallback = true;
        return memoryStorage.getItem(k);
      }
    },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      const native = resolveNativeStorage(storageType);
      if (!native) {
        lastUsedMemoryFallback = true;
        memoryStorage.setItem(k, v);
        return;
      }
      try {
        native.setItem(k, v);
        fallbackKeysPerNative.get(native)?.delete(k);
        lastUsedMemoryFallback = false;
      } catch {
        lastUsedMemoryFallback = true;
        getOverriddenKeys(native).add(k);
        memoryStorage.setItem(k, v);
      }
    },
    removeItem(key) {
      const k = String(key);
      memoryStorage.removeItem(k);
      const native = resolveNativeStorage(storageType);
      if (!native) {
        lastUsedMemoryFallback = true;
        return;
      }
      fallbackKeysPerNative.get(native)?.delete(k);
      try {
        native.removeItem(k);
        lastUsedMemoryFallback = false;
      } catch {
        lastUsedMemoryFallback = true;
        getOverriddenKeys(native).add(k);
      }
    },
    clear() {
      memoryStorage.clear();
      const native = resolveNativeStorage(storageType);
      if (!native) {
        lastUsedMemoryFallback = true;
        return;
      }
      fallbackKeysPerNative.delete(native);
      try {
        if (typeof native.clear === 'function') {
          native.clear();
        }
        lastUsedMemoryFallback = false;
      } catch {
        lastUsedMemoryFallback = true;
      }
    },
    isMemoryFallback() {
      return isUsingMemoryFor(resolveNativeStorage(storageType));
    }
  };
}

export const safeLocalStorage = createSafeStorage('localStorage');
export const safeSessionStorage = createSafeStorage('sessionStorage');
