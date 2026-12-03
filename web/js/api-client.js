import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { createStaticBackend } from './static-preview.js';

const API_BASE_STORAGE_KEY = 'echotrace_api_base';
const SESSION_TOKEN_STORAGE_KEY = 'echotrace_remote_session_token';
const GOOGLE_CLIENT_ID_STORAGE_KEY = 'echotrace_google_client_id';
const FIREBASE_AUTH_CONFIG_STORAGE_KEY = 'echotrace_firebase_auth_config';
const KNOWN_LEAF_PAGES = new Set(['index.html', 'beacon.html', 'found.html', 'watch.html', 'report.html', 'beacon', 'found', 'watch', 'report']);
const STATIC_HOST_SUFFIXES = ['.github.io', '.pages.dev', '.netlify.app', '.vercel.app', '.gitlab.io', '.surge.sh'];
let sharedStaticBackend = null;

function normalizeHttpOrigin(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'local' || trimmed.toLowerCase() === 'same-origin') {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function getBuildApiBase() {
  try {
    const meta = document.querySelector('meta[name="echotrace-api-base"]');
    return normalizeHttpOrigin(meta?.getAttribute('content') || '');
  } catch {
    return '';
  }
}

export function getApiBase() {
  try {
    const search = typeof window !== 'undefined' && window.location ? window.location.search : '';
    const params = new URLSearchParams(search);
    const paramApi = params.get('api');
    if (paramApi !== null) {
      const normalized = normalizeHttpOrigin(paramApi);
      if (normalized) {
        safeLocalStorage.setItem(API_BASE_STORAGE_KEY, normalized);
      } else {
        safeLocalStorage.removeItem(API_BASE_STORAGE_KEY);
        safeSessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      }
      return normalized;
    }
  } catch {
    // Ignore URL / storage errors.
  }
  return normalizeHttpOrigin(safeLocalStorage.getItem(API_BASE_STORAGE_KEY) || '') || getBuildApiBase();
}

export function setApiBase(raw) {
  const normalized = normalizeHttpOrigin(raw);
  safeSessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
  if (normalized) {
    safeLocalStorage.setItem(API_BASE_STORAGE_KEY, normalized);
  } else {
    safeLocalStorage.removeItem(API_BASE_STORAGE_KEY);
  }
  return normalized;
}

export function getRemoteSessionToken() {
  return safeSessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY) || '';
}

export function setRemoteSessionToken(token) {
  if (token) {
    safeSessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, String(token));
  } else {
    safeSessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
  }
}

export function getBuildGoogleClientId() {
  try {
    const meta = document.querySelector('meta[name="echotrace-google-client-id"]');
    return String(meta?.getAttribute('content') || '').trim();
  } catch {
    return '';
  }
}

export function getGoogleClientId() {
  try {
    const search = typeof window !== 'undefined' && window.location ? window.location.search : '';
    const params = new URLSearchParams(search);
    const paramId = params.get('google_client_id');
    if (paramId !== null) {
      const cleaned = paramId.trim();
      if (cleaned) {
        safeLocalStorage.setItem(GOOGLE_CLIENT_ID_STORAGE_KEY, cleaned);
      } else {
        safeLocalStorage.removeItem(GOOGLE_CLIENT_ID_STORAGE_KEY);
      }
      return cleaned;
    }
  } catch {
    // Ignore URL / storage errors.
  }
  return String(safeLocalStorage.getItem(GOOGLE_CLIENT_ID_STORAGE_KEY) || '').trim() || getBuildGoogleClientId();
}

export function setGoogleClientId(clientId) {
  const cleaned = String(clientId || '').trim();
  if (cleaned) {
    safeLocalStorage.setItem(GOOGLE_CLIENT_ID_STORAGE_KEY, cleaned);
  } else {
    safeLocalStorage.removeItem(GOOGLE_CLIENT_ID_STORAGE_KEY);
  }
  return cleaned;
}

export function getBuildFirebaseAuthConfig() {
  try {
    const meta = document.querySelector('meta[name="echotrace-firebase-config"]');
    const raw = meta?.getAttribute('content');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.projectId ? parsed : null;
  } catch {
    return null;
  }
}

export function getFirebaseAuthConfig() {
  try {
    const raw = safeLocalStorage.getItem(FIREBASE_AUTH_CONFIG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.projectId) return parsed;
    }
  } catch {
    // Ignore parse errors.
  }
  return getBuildFirebaseAuthConfig();
}

export function setFirebaseAuthConfig(config) {
  if (config && config.projectId) {
    const cleaned = {
      projectId: String(config.projectId).trim(),
      apiKey: config.apiKey ? String(config.apiKey).trim() : '',
      authDomain: config.authDomain ? String(config.authDomain).trim() : `${String(config.projectId).trim()}.firebaseapp.com`
    };
    safeLocalStorage.setItem(FIREBASE_AUTH_CONFIG_STORAGE_KEY, JSON.stringify(cleaned));
    return cleaned;
  }
  safeLocalStorage.removeItem(FIREBASE_AUTH_CONFIG_STORAGE_KEY);
  return null;
}

export function isStaticHostingMode() {
  if (getApiBase()) return false;
  try {
    if (window.location.protocol === 'file:') return true;
    const host = (window.location.hostname || '').toLowerCase();
    return STATIC_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

export function buildApiUrl(apiPath) {
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const base = getApiBase();
  return base ? `${base}${cleanPath}` : cleanPath;
}

export function buildWsUrl(wsPathWithQuery) {
  const cleanPath = wsPathWithQuery.startsWith('/') ? wsPathWithQuery : `/${wsPathWithQuery}`;
  const base = getApiBase();
  const targetOrigin = base || window.location.origin;
  const parsed = new URL(targetOrigin);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${wsProto}//${parsed.host}${basePath}${cleanPath}`;
}

export function appendApiQueryIfNeeded(targetUrl) {
  const apiBase = getApiBase();
  if (!apiBase || apiBase === getBuildApiBase()) return targetUrl;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.origin !== apiBase && !parsed.searchParams.has('api')) {
      parsed.searchParams.set('api', apiBase);
      return parsed.toString();
    }
  } catch {
    // Return original string if URL parsing fails.
  }
  return targetUrl;
}

export function getAppBasePath() {
  const rawSegments = window.location.pathname.split('/').filter(Boolean);
  if (rawSegments.length === 0) return '';

  const routeIdx = rawSegments.findIndex((seg) => seg === 'found' || seg === 'watch' || seg === 'beacon' || seg === 'report');
  if (routeIdx >= 0) {
    const prefix = rawSegments.slice(0, routeIdx);
    return prefix.length ? `/${prefix.join('/')}` : '';
  }

  const last = rawSegments[rawSegments.length - 1];
  if (KNOWN_LEAF_PAGES.has(last)) {
    const prefix = rawSegments.slice(0, -1);
    return prefix.length ? `/${prefix.join('/')}` : '';
  }

  return `/${rawSegments.join('/')}`;
}

export function getDefaultQrBaseUrl() {
  return `${window.location.origin}${getAppBasePath()}`;
}

export function readRouteToken(queryKey, routePrefix) {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get(queryKey);
  if (fromQuery) return fromQuery.trim();

  const segments = window.location.pathname.split('/').filter(Boolean);
  const idx = segments.lastIndexOf(routePrefix);
  if (idx >= 0 && idx + 1 < segments.length) {
    return decodeURIComponent(segments[idx + 1]);
  }
  const last = segments[segments.length - 1] || '';
  if (last && !KNOWN_LEAF_PAGES.has(last)) {
    return decodeURIComponent(last);
  }
  return '';
}

export function isNonJsonStaticResponse(res) {
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  return (res.status === 404 || res.status === 405) && !contentType.includes('application/json');
}

export function getSharedStaticBackend() {
  if (!sharedStaticBackend) {
    sharedStaticBackend = createStaticBackend();
  }
  return sharedStaticBackend;
}

export function isUsingStaticFallback() {
  return Boolean(sharedStaticBackend) || isStaticHostingMode();
}

export async function requestJsonOrStatic(apiPath, options = {}) {
  if (isUsingStaticFallback()) {
    return getSharedStaticBackend().request(apiPath, options);
  }
  const res = await fetch(buildApiUrl(apiPath), options);
  if (!getApiBase() && isNonJsonStaticResponse(res)) {
    return getSharedStaticBackend().request(apiPath, options);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}
