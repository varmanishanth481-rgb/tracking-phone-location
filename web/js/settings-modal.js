import {
  getStorageInventory,
  loadAppSettings,
  queryNotificationPermission,
  requestNotificationPermission,
  resetStoragePreferences,
  subscribeAppSettings,
  updateAppSetting
} from './app-settings.js';
import {
  isGeolocationSupported,
  isSecureGeolocationContext,
  observeGeolocationPermissionChange,
  queryGeolocationPermission,
  requestHighAccuracyPosition
} from './geolocation.js';

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function getPermissionBadgeInfo(state, { secure = true, supported = true } = {}) {
  if (!secure) {
    return { text: 'HTTPS REQUIRED', badgeClass: 'badge-low_battery_sos' };
  }
  if (!supported) {
    return { text: 'UNSUPPORTED', badgeClass: 'badge-offline' };
  }
  if (state === 'granted') {
    return { text: 'GRANTED', badgeClass: 'badge-online' };
  }
  if (state === 'denied') {
    return { text: 'BLOCKED / DENIED', badgeClass: 'badge-low_battery_sos' };
  }
  if (state === 'prompt') {
    return { text: 'ASK ON USE', badgeClass: 'badge-awaiting_consent' };
  }
  return { text: 'UNKNOWN', badgeClass: 'badge-demo' };
}

function createEl(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createSwitchRow(doc, { id, title, description, checked, badgeId }) {
  const row = createEl(doc, 'div', 'settings-row');
  const info = createEl(doc, 'div', 'settings-row-info');
  const titleLine = createEl(doc, 'div', 'settings-row-title-line');
  const label = createEl(doc, 'label', 'settings-row-title', title);
  label.setAttribute('for', id);
  titleLine.appendChild(label);

  if (badgeId) {
    const badge = createEl(doc, 'span', 'badge badge-demo');
    badge.id = badgeId;
    titleLine.appendChild(badge);
  }

  const desc = createEl(doc, 'div', 'panel-sub', description);
  info.append(titleLine, desc);

  const toggleWrap = createEl(doc, 'label', 'switch-control');
  const input = doc.createElement('input');
  input.type = 'checkbox';
  input.id = id;
  input.checked = Boolean(checked);
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', title);

  const track = createEl(doc, 'span', 'switch-track');
  toggleWrap.append(input, track);

  row.append(info, toggleWrap);
  return { row, input };
}

export function initSettingsModal({
  documentObj = typeof document !== 'undefined' ? document : undefined,
  windowObj = typeof window !== 'undefined' ? window : undefined,
  navigatorObj = typeof navigator !== 'undefined' ? navigator : undefined,
  onSettingsChange,
  onStorageReset,
  onToast
} = {}) {
  if (!documentObj) return null;

  let existing = documentObj.getElementById('settingsModalBackdrop');
  if (existing) {
    existing.remove();
  }

  const backdrop = createEl(documentObj, 'div', 'modal-backdrop hidden');
  backdrop.id = 'settingsModalBackdrop';
  backdrop.setAttribute('aria-hidden', 'true');

  const dialog = createEl(documentObj, 'div', 'modal-dialog panel stack-md');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'settingsModalTitle');
  dialog.tabIndex = -1;

  // Header
  const header = createEl(documentObj, 'div', 'modal-header');
  const headerText = createEl(documentObj, 'div');
  const title = createEl(documentObj, 'h2', 'panel-title', 'App Permissions & Storage Settings');
  title.id = 'settingsModalTitle';
  const subtitle = createEl(
    documentObj,
    'p',
    'panel-sub',
    'Control GPS accuracy, browser permissions, and local storage preferences.'
  );
  headerText.append(title, subtitle);

  const closeBtn = createEl(documentObj, 'button', 'btn btn-sm', 'Close');
  closeBtn.type = 'button';
  closeBtn.id = 'closeSettingsModalBtn';
  closeBtn.setAttribute('aria-label', 'Close settings');
  header.append(headerText, closeBtn);

  // Body
  const body = createEl(documentObj, 'div', 'modal-body stack-md');

  // Section 1: Location & Permissions
  const locationSection = createEl(documentObj, 'section', 'settings-section stack-sm');
  const locHeading = createEl(documentObj, 'div', 'section-heading');
  locHeading.appendChild(createEl(documentObj, 'span', '', 'Location & Accuracy Permissions'));
  const geoPermBadge = createEl(documentObj, 'span', 'badge badge-demo', 'CHECKING');
  geoPermBadge.id = 'settingsGeoPermBadge';
  locHeading.appendChild(geoPermBadge);

  const contextMeta = createEl(documentObj, 'div', 'panel-sub', '');
  contextMeta.id = 'settingsGeoContextMeta';

  const highAccSwitch = createSwitchRow(documentObj, {
    id: 'settingsHighAccuracyToggle',
    title: 'High-Accuracy Location (GPS)',
    description:
      'Uses GPS satellites with zero cache age for exact fixes. Turn off to use faster Wi-Fi/network positioning and conserve battery if GPS times out indoors.',
    checked: true,
    badgeId: 'settingsHighAccuracyBadge'
  });

  const autoWatchSwitch = createSwitchRow(documentObj, {
    id: 'settingsAutoWatchToggle',
    title: 'Auto-Start Beacon Location Watch',
    description:
      'Automatically watch location changes while the Mobile Beacon tab is active. Turn off for manual check-ins only.',
    checked: true
  });

  const locActions = createEl(documentObj, 'div', 'row-wrap');
  const testGeoBtn = createEl(documentObj, 'button', 'btn btn-primary btn-sm', 'Test / Request Location Access');
  testGeoBtn.type = 'button';
  testGeoBtn.id = 'settingsTestGeoBtn';

  const refreshPermBtn = createEl(documentObj, 'button', 'btn btn-sm', 'Refresh Status');
  refreshPermBtn.type = 'button';
  refreshPermBtn.id = 'settingsRefreshPermBtn';
  locActions.append(testGeoBtn, refreshPermBtn);

  const geoTestResult = createEl(documentObj, 'div', 'alert-banner alert-info hidden');
  geoTestResult.id = 'settingsGeoTestResult';

  const geoTroubleshooting = createEl(documentObj, 'div', 'alert-banner alert-offline hidden');
  geoTroubleshooting.id = 'settingsGeoHelpBox';

  locationSection.append(
    locHeading,
    contextMeta,
    highAccSwitch.row,
    autoWatchSwitch.row,
    locActions,
    geoTestResult,
    geoTroubleshooting
  );

  // Section 2: Notifications
  const notifSection = createEl(documentObj, 'section', 'settings-section stack-sm');
  const notifHeading = createEl(documentObj, 'div', 'section-heading');
  notifHeading.appendChild(createEl(documentObj, 'span', '', 'Alert Notifications'));
  const notifBadge = createEl(documentObj, 'span', 'badge badge-demo', 'CHECKING');
  notifBadge.id = 'settingsNotifPermBadge';
  notifHeading.appendChild(notifBadge);

  const notifSwitch = createSwitchRow(documentObj, {
    id: 'settingsDesktopNotifToggle',
    title: 'SOS & Finder Drop-Off Alerts',
    description: 'Show desktop notifications when a phone enters SOS, goes offline, or receives a Finder drop-off.',
    checked: true
  });

  const notifActions = createEl(documentObj, 'div', 'row-wrap');
  const reqNotifBtn = createEl(documentObj, 'button', 'btn btn-sm', 'Request Notification Permission');
  reqNotifBtn.type = 'button';
  reqNotifBtn.id = 'settingsReqNotifBtn';
  const notifHelpText = createEl(documentObj, 'span', 'panel-sub', '');
  notifHelpText.id = 'settingsNotifHelpText';
  notifActions.append(reqNotifBtn, notifHelpText);

  notifSection.append(notifHeading, notifSwitch.row, notifActions);

  // Section 3: Storage Preferences & Reset
  const storageSection = createEl(documentObj, 'section', 'settings-section stack-sm');
  const storageHeading = createEl(documentObj, 'div', 'section-heading');
  storageHeading.appendChild(createEl(documentObj, 'span', '', 'Storage & Data Preferences'));
  const storageEngineBadge = createEl(documentObj, 'span', 'badge badge-demo', 'CHECKING');
  storageEngineBadge.id = 'settingsStorageEngineBadge';
  storageHeading.appendChild(storageEngineBadge);

  const storageSummaryText = createEl(documentObj, 'div', 'panel-sub', '');
  storageSummaryText.id = 'settingsStorageSummary';

  const storageList = createEl(documentObj, 'div', 'feed-list');
  storageList.id = 'settingsStorageInventory';
  storageList.style.maxHeight = '185px';

  const storageResetActions = createEl(documentObj, 'div', 'row-wrap');
  const resetPrefsBtn = createEl(documentObj, 'button', 'btn btn-amber btn-sm', 'Reset Storage Preferences');
  resetPrefsBtn.type = 'button';
  resetPrefsBtn.id = 'settingsResetPrefsBtn';

  const clearAllBtn = createEl(documentObj, 'button', 'btn btn-danger btn-sm', 'Clear All Local Data & Vault');
  clearAllBtn.type = 'button';
  clearAllBtn.id = 'settingsClearAllBtn';
  storageResetActions.append(resetPrefsBtn, clearAllBtn);

  const clearConfirmBar = createEl(documentObj, 'div', 'alert-banner alert-sos hidden');
  clearConfirmBar.id = 'settingsClearConfirmBar';
  const clearConfirmMsg = createEl(
    documentObj,
    'div',
    '',
    'This erases saved preferences, Static Preview devices, and any remote session token stored in this browser.'
  );
  clearConfirmMsg.style.fontSize = '0.8rem';
  const clearConfirmActions = createEl(documentObj, 'div', 'row-wrap');
  const confirmWipeBtn = createEl(documentObj, 'button', 'btn btn-danger btn-sm', 'Confirm Clear All');
  confirmWipeBtn.type = 'button';
  confirmWipeBtn.id = 'settingsConfirmClearAllBtn';
  const cancelWipeBtn = createEl(documentObj, 'button', 'btn btn-sm', 'Cancel');
  cancelWipeBtn.type = 'button';
  cancelWipeBtn.id = 'settingsCancelClearAllBtn';
  clearConfirmActions.append(confirmWipeBtn, cancelWipeBtn);
  clearConfirmBar.append(clearConfirmMsg, clearConfirmActions);

  const storageFeedback = createEl(documentObj, 'div', 'alert-banner alert-emerald hidden');
  storageFeedback.id = 'settingsStorageFeedback';

  storageSection.append(
    storageHeading,
    storageSummaryText,
    storageList,
    storageResetActions,
    clearConfirmBar,
    storageFeedback
  );

  body.append(locationSection, notifSection, storageSection);
  dialog.append(header, body);
  backdrop.appendChild(dialog);
  documentObj.body.appendChild(backdrop);

  let isOpen = false;
  let lastTriggerEl = null;
  let permObserver = null;

  function notifyToast(msg) {
    if (typeof onToast === 'function') {
      onToast(msg);
    }
  }

  function renderSettingsValues(settings = loadAppSettings()) {
    highAccSwitch.input.checked = Boolean(settings.highAccuracyLocation);
    autoWatchSwitch.input.checked = Boolean(settings.autoWatchLocation);
    notifSwitch.input.checked = Boolean(settings.desktopNotifications);

    const accBadge = documentObj.getElementById('settingsHighAccuracyBadge');
    if (accBadge) {
      accBadge.className = `badge ${settings.highAccuracyLocation ? 'badge-online' : 'badge-offline'}`;
      accBadge.textContent = settings.highAccuracyLocation ? 'HIGH ACCURACY' : 'STANDARD MODE';
    }
  }

  function renderStorageSection() {
    const inv = getStorageInventory();
    const isFallback = inv.localMemoryFallback || inv.sessionMemoryFallback;
    storageEngineBadge.className = `badge ${isFallback ? 'badge-offline' : 'badge-online'}`;
    storageEngineBadge.textContent = isFallback ? 'IN-MEMORY FALLBACK' : 'PERSISTENT WEB STORAGE';

    storageSummaryText.textContent = isFallback
      ? 'Browser restricted persistent Web Storage (private/sandboxed context). Preferences stay active in memory for this tab.'
      : `${inv.preferenceCount} preference item(s) and ${inv.dataCount} local data item(s) saved (${formatBytes(inv.totalBytes)} total).`;

    storageList.replaceChildren();
    for (const item of inv.items) {
      const row = createEl(documentObj, 'div', 'feed-item settings-storage-row');
      const left = createEl(documentObj, 'div');
      const name = createEl(documentObj, 'div', '', item.label);
      name.style.fontWeight = '600';
      const meta = createEl(
        documentObj,
        'div',
        'feed-meta',
        `${item.key} • ${item.scope === 'session' ? 'Session' : 'Local'} • ${item.category === 'preference' ? 'Preference' : 'App Data'}`
      );
      if (item.preview) {
        meta.textContent += ` • ${item.preview}`;
      }
      left.append(name, meta);

      const status = createEl(
        documentObj,
        'span',
        `badge ${item.present ? 'badge-demo' : 'badge-awaiting_consent'}`,
        item.present ? formatBytes(item.sizeBytes) : 'DEFAULT'
      );
      row.append(left, status);
      storageList.appendChild(row);
    }
  }

  async function refreshPermissionsSection() {
    const secure = isSecureGeolocationContext(windowObj);
    const supported = isGeolocationSupported(navigatorObj);
    const geoPerm = supported && secure
      ? await queryGeolocationPermission(navigatorObj)
      : { state: 'unknown', permissionStatus: null };

    const geoInfo = getPermissionBadgeInfo(geoPerm.state, { secure, supported });
    geoPermBadge.className = `badge ${geoInfo.badgeClass}`;
    geoPermBadge.textContent = geoInfo.text;

    contextMeta.textContent = !secure
      ? 'Current page is not in a secure context. Geolocation requires HTTPS or localhost.'
      : !supported
        ? 'This browser does not expose the Geolocation API.'
        : 'Secure context verified. Toggle High-Accuracy GPS or test location access below.';

    geoTroubleshooting.classList.add('hidden');
    if (!secure) {
      geoTroubleshooting.className = 'alert-banner alert-sos';
      geoTroubleshooting.textContent =
        'Open EchoTrace via HTTPS (or localhost) so the browser unlocks Location permissions.';
      geoTroubleshooting.classList.remove('hidden');
    } else if (geoPerm.state === 'denied') {
      geoTroubleshooting.className = 'alert-banner alert-offline';
      geoTroubleshooting.textContent =
        'Location is blocked for this site. Open your browser address bar site-settings icon → Location → Allow, then tap Refresh Status or Test Location.';
      geoTroubleshooting.classList.remove('hidden');
    }

    const notifPerm = await queryNotificationPermission({ windowObj, navigatorObj });
    const notifInfo = getPermissionBadgeInfo(notifPerm.state, {
      secure: true,
      supported: notifPerm.supported
    });
    notifBadge.className = `badge ${notifInfo.badgeClass}`;
    notifBadge.textContent = notifInfo.text;

    reqNotifBtn.disabled = !notifPerm.supported || notifPerm.state === 'granted';
    if (!notifPerm.supported) {
      notifHelpText.textContent = 'Notifications API is unavailable in this browser.';
    } else if (notifPerm.state === 'granted') {
      notifHelpText.textContent = 'Browser notifications are allowed for this origin.';
    } else if (notifPerm.state === 'denied') {
      notifHelpText.textContent = 'Blocked in browser site settings — allow Notifications in the address bar icon.';
    } else {
      notifHelpText.textContent = 'Click to allow browser recovery notifications.';
    }
  }

  async function refreshAll() {
    renderSettingsValues(loadAppSettings());
    renderStorageSection();
    await refreshPermissionsSection();
  }

  function clearFeedbackBanners() {
    geoTestResult.classList.add('hidden');
    storageFeedback.classList.add('hidden');
    clearConfirmBar.classList.add('hidden');
  }

  async function openModal(triggerEl = null) {
    lastTriggerEl = triggerEl || documentObj.activeElement || null;
    clearFeedbackBanners();
    backdrop.classList.remove('hidden');
    backdrop.setAttribute('aria-hidden', 'false');
    isOpen = true;
    await refreshAll();

    if (!permObserver && isGeolocationSupported(navigatorObj) && isSecureGeolocationContext(windowObj)) {
      permObserver = await observeGeolocationPermissionChange(() => {
        if (isOpen) refreshPermissionsSection();
      }, navigatorObj);
    }

    setTimeout(() => {
      closeBtn.focus?.();
    }, 0);
  }

  function closeModal() {
    if (!isOpen) return;
    isOpen = false;
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
    if (permObserver) {
      permObserver.stop();
      permObserver = null;
    }
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') {
      lastTriggerEl.focus();
    }
    lastTriggerEl = null;
  }

  highAccSwitch.input.addEventListener('change', () => {
    const next = updateAppSetting('highAccuracyLocation', highAccSwitch.input.checked);
    renderSettingsValues(next);
    renderStorageSection();
    const label = next.highAccuracyLocation
      ? 'High-Accuracy GPS enabled.'
      : 'Standard (battery-saving) location enabled.';
    notifyToast(label);
    onSettingsChange?.(next);
  });

  autoWatchSwitch.input.addEventListener('change', () => {
    const next = updateAppSetting('autoWatchLocation', autoWatchSwitch.input.checked);
    renderSettingsValues(next);
    renderStorageSection();
    notifyToast(
      next.autoWatchLocation
        ? 'Automatic beacon GPS watch enabled.'
        : 'Automatic beacon GPS watch paused (manual check-in mode).'
    );
    onSettingsChange?.(next);
  });

  notifSwitch.input.addEventListener('change', () => {
    const next = updateAppSetting('desktopNotifications', notifSwitch.input.checked);
    renderSettingsValues(next);
    renderStorageSection();
    notifyToast(
      next.desktopNotifications
        ? 'Recovery desktop alerts enabled.'
        : 'Recovery desktop alerts muted.'
    );
    onSettingsChange?.(next);
  });

  testGeoBtn.addEventListener('click', async () => {
    const settings = loadAppSettings();
    testGeoBtn.disabled = true;
    testGeoBtn.textContent = 'Checking GPS...';
    geoTestResult.className = 'alert-banner alert-info';
    geoTestResult.textContent = settings.highAccuracyLocation
      ? 'Requesting high-accuracy GPS fix...'
      : 'Requesting standard location fix...';
    geoTestResult.classList.remove('hidden');

    try {
      const res = await requestHighAccuracyPosition({
        navigatorObj,
        windowObj,
        enableHighAccuracy: settings.highAccuracyLocation
      });
      await refreshPermissionsSection();
      if (res.ok) {
        const acc = Number.isFinite(res.coords.accuracyMeters)
          ? ` (±${Math.round(res.coords.accuracyMeters)}m)`
          : '';
        geoTestResult.className = 'alert-banner alert-emerald';
        geoTestResult.textContent = `Location verified: ${res.coords.lat.toFixed(5)}, ${res.coords.lng.toFixed(5)}${acc} [${settings.highAccuracyLocation ? 'High-Accuracy GPS' : 'Standard Mode'}].`;
      } else {
        geoTestResult.className = res.error.denied ? 'alert-banner alert-sos' : 'alert-banner alert-offline';
        geoTestResult.textContent = `${res.error.title}: ${res.error.message}`;
      }
    } finally {
      testGeoBtn.disabled = false;
      testGeoBtn.textContent = 'Test / Request Location Access';
    }
  });

  refreshPermBtn.addEventListener('click', () => {
    refreshAll();
    notifyToast('Permission and storage diagnostics refreshed.');
  });

  reqNotifBtn.addEventListener('click', async () => {
    const result = await requestNotificationPermission({ windowObj });
    await refreshPermissionsSection();
    if (result.state === 'granted') {
      notifyToast('Notification permission granted.');
    } else if (result.state === 'denied') {
      notifyToast('Notifications are blocked in browser site settings.');
    }
  });

  resetPrefsBtn.addEventListener('click', () => {
    const summary = resetStoragePreferences({ includeVaultData: false });
    clearConfirmBar.classList.add('hidden');
    renderSettingsValues(summary.settings);
    renderStorageSection();
    storageFeedback.className = 'alert-banner alert-emerald';
    storageFeedback.textContent =
      summary.resetKeys.length > 0
        ? `Reset ${summary.resetKeys.length} preference item(s) to factory defaults (High-Accuracy GPS ON, checklist & API override cleared).`
        : 'All storage preferences are already at factory defaults.';
    storageFeedback.classList.remove('hidden');
    notifyToast('Storage preferences reset to defaults.');
    onSettingsChange?.(summary.settings);
    onStorageReset?.(summary);
  });

  clearAllBtn.addEventListener('click', () => {
    clearConfirmBar.classList.remove('hidden');
    storageFeedback.classList.add('hidden');
  });

  cancelWipeBtn.addEventListener('click', () => {
    clearConfirmBar.classList.add('hidden');
  });

  confirmWipeBtn.addEventListener('click', () => {
    const summary = resetStoragePreferences({ includeVaultData: true });
    clearConfirmBar.classList.add('hidden');
    renderSettingsValues(summary.settings);
    renderStorageSection();
    storageFeedback.className = 'alert-banner alert-emerald';
    storageFeedback.textContent =
      'Cleared all local preferences, Static Preview vault data, and remote session tokens.';
    storageFeedback.classList.remove('hidden');
    notifyToast('All local EchoTrace browser data cleared.');
    onSettingsChange?.(summary.settings);
    onStorageReset?.(summary);
  });

  closeBtn.addEventListener('click', closeModal);
  backdrop.addEventListener('click', (evt) => {
    if (evt.target === backdrop) {
      closeModal();
    }
  });

  const keyHandler = (evt) => {
    if (evt.key === 'Escape' && isOpen) {
      closeModal();
    }
  };
  documentObj.addEventListener('keydown', keyHandler);

  const unsubscribeSettings = subscribeAppSettings((next) => {
    if (isOpen) {
      renderSettingsValues(next);
      renderStorageSection();
    }
  });

  documentObj.querySelectorAll('#openSettingsBtn, [data-open-settings]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openModal(btn);
    });
  });

  return {
    open: openModal,
    close: closeModal,
    refresh: refreshAll,
    isOpen: () => isOpen,
    destroy: () => {
      closeModal();
      unsubscribeSettings();
      documentObj.removeEventListener('keydown', keyHandler);
      backdrop.remove();
    }
  };
}
