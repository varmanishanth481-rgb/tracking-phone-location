const API_BASE_STORAGE_KEY = 'echotrace_api_base';
const KNOWN_LEAF_PAGES = new Set(['index.html', 'beacon.html', 'found.html', 'watch.html', 'beacon', 'found', 'watch']);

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

export function getApiBase() {
  try {
    const params = new URLSearchParams(window.location.search);
    const paramApi = params.get('api');
    if (paramApi !== null) {
      const normalized = normalizeHttpOrigin(paramApi);
      if (normalized) {
        localStorage.setItem(API_BASE_STORAGE_KEY, normalized);
      } else {
        localStorage.removeItem(API_BASE_STORAGE_KEY);
      }
      return normalized;
    }
    return normalizeHttpOrigin(localStorage.getItem(API_BASE_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

export function setApiBase(raw) {
  const normalized = normalizeHttpOrigin(raw);
  try {
    if (normalized) {
      localStorage.setItem(API_BASE_STORAGE_KEY, normalized);
    } else {
      localStorage.removeItem(API_BASE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy restrictions.
  }
  return normalized;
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

export function getAppBasePath() {
  const rawSegments = window.location.pathname.split('/').filter(Boolean);
  if (rawSegments.length === 0) return '';

  // Strip dynamic route parameters (/found/:code, /watch/:token) and known page names.
  const routeIdx = rawSegments.findIndex((seg) => seg === 'found' || seg === 'watch' || seg === 'beacon');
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
  const apiBase = getApiBase();
  if (apiBase) return apiBase;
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
