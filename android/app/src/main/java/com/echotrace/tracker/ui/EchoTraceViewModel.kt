package com.echotrace.tracker.ui

import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.echotrace.tracker.ConsentManager
import com.echotrace.tracker.LocationPermissionHelper
import com.echotrace.tracker.LocationPermissionUiState
import com.echotrace.tracker.LocationTrackerService
import com.echotrace.tracker.RecoveryDataManager
import com.echotrace.tracker.RetentionMode
import com.echotrace.tracker.data.AuditVerificationResult
import com.echotrace.tracker.data.DeviceSnapshot
import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.data.EngineMetricsSummary
import com.echotrace.tracker.data.FinderCardInfo
import com.echotrace.tracker.data.LocationFix
import com.echotrace.tracker.data.MfaSetupInfo
import com.echotrace.tracker.data.OfflinePingQueue
import com.echotrace.tracker.data.OwnerUser
import com.echotrace.tracker.data.ServiceLiveState
import com.echotrace.tracker.data.ServiceStateHolder
import com.echotrace.tracker.data.WatchViewSnapshot
import com.echotrace.tracker.network.ApiHttpException
import com.echotrace.tracker.network.BeaconWebSocketManager
import com.echotrace.tracker.network.EchoTraceApiClient
import com.echotrace.tracker.network.OwnerWsEvent
import com.echotrace.tracker.util.AlarmTonePlayer
import com.echotrace.tracker.util.QrCodeRenderer
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import javax.inject.Inject

data class ReadinessStep(
    val id: String,
    val title: String,
    val detail: String
)

val ANDROID_READINESS_STEPS = listOf(
    ReadinessStep("google_signin", "1. Verify Google Account Sign-In", "Open Settings → Passwords & accounts and confirm your primary Google account is active."),
    ReadinessStep("global_location", "2. Turn On Global Location Services", "Open Settings → Location and toggle Use Location ON + Google Location Accuracy."),
    ReadinessStep("enable_fmd", "3. Enable Find My Device", "Settings → Security & privacy → Device finders → Find My Device ON."),
    ReadinessStep("offline_network", "4. Enable Offline Finding", "Inside Find My Device settings, enable Find your offline devices (with network)."),
    ReadinessStep("maps_timeline", "5. Activate Google Maps Timeline", "Google Maps → Profile → Your Timeline for encrypted device-backed history."),
    ReadinessStep("lockscreen_qr", "6. Set Lock-Screen Return Card / QR", "Export your EchoTrace Good Samaritan QR wallpaper and set it on your lock screen.")
)

data class EchoTraceUiState(
    val serverUrl: String = EchoTracePreferences.DEFAULT_SERVER_URL,
    val ownerKey: String = "",
    val authChecked: Boolean = false,
    val isAuthenticated: Boolean = false,
    val authMode: String? = null,
    val requireAuth: Boolean = true,
    val requireMfa: Boolean = true,
    val hasRegisteredUsers: Boolean = false,
    val googleAuthAvailable: Boolean = false,
    val googleClientId: String = "",
    val hasGoogleClientIdOverride: Boolean = false,
    val currentUser: OwnerUser? = null,
    val authError: String? = null,
    val pendingMfaToken: String? = null,
    val pendingMfaEnrollmentRequired: Boolean = false,
    val pendingMfaSetup: MfaSetupInfo? = null,
    val pairedDeviceId: String = "",
    val pairedBeaconToken: String = "",
    val pairedDeviceName: String = "",
    val pairedFinderCode: String = "",
    val ownerReturnNote: String = "",
    val autoStartOnBoot: Boolean = true,
    val highAccuracyLocation: Boolean = true,
    val consentAccepted: Boolean = false,
    val consentAcceptedAtMs: Long = 0L,
    val retentionMode: RetentionMode = RetentionMode.TRAIL_24H,
    val intervalSeconds: Int = 300,
    val firebaseConfigured: Boolean = false,
    val firebaseUid: String? = null,
    val locationPermission: LocationPermissionUiState = LocationPermissionUiState(),
    val serviceState: ServiceLiveState = ServiceLiveState(),
    val ownerWsConnected: Boolean = false,
    val serverReachable: Boolean? = null,
    val devices: List<DeviceSnapshot> = emptyList(),
    val selectedDeviceId: String? = null,
    val firestorePreviewFix: LocationFix? = null,
    val auditVerification: AuditVerificationResult? = null,
    val metricsSummary: EngineMetricsSummary? = null,
    val finderLookupCard: FinderCardInfo? = null,
    val watchSnapshot: WatchViewSnapshot? = null,
    val checklistState: Map<String, Boolean> = emptyMap(),
    val fsProjectId: String = "",
    val fsUid: String = "",
    val fsApiKey: String = "",
    val fsIdToken: String = "",
    val isBusy: Boolean = false,
    val statusMessage: String? = null
) {
    val selectedDevice: DeviceSnapshot?
        get() = devices.firstOrNull { it.id == selectedDeviceId } ?: devices.firstOrNull()
}

@HiltViewModel
class EchoTraceViewModel @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val prefs: EchoTracePreferences,
    private val consentManager: ConsentManager,
    private val apiClient: EchoTraceApiClient,
    private val offlineQueue: OfflinePingQueue,
    private val wsManager: BeaconWebSocketManager,
    private val alarmPlayer: AlarmTonePlayer,
    private val dataManager: RecoveryDataManager,
    private val stateHolder: ServiceStateHolder
) : ViewModel() {

    private var serverGoogleClientId: String? = null
    private val _uiState = MutableStateFlow(loadInitialState())
    val uiState: StateFlow<EchoTraceUiState> = _uiState.asStateFlow()

    init {
        viewModelScope.launch {
            stateHolder.state.collect { live ->
                _uiState.update { it.copy(serviceState = live) }
            }
        }
        viewModelScope.launch {
            wsManager.ownerConnected.collect { connected ->
                _uiState.update { it.copy(ownerWsConnected = connected) }
            }
        }
        viewModelScope.launch {
            wsManager.ownerEvents.collect { evt ->
                when (evt) {
                    is OwnerWsEvent.DeviceCreated -> upsertDevice(evt.device)
                    is OwnerWsEvent.DeviceUpdated -> upsertDevice(evt.device)
                    is OwnerWsEvent.DeviceDeleted -> {
                        _uiState.update { st ->
                            val next = st.devices.filterNot { it.id == evt.deviceId }
                            st.copy(
                                devices = next,
                                selectedDeviceId = if (st.selectedDeviceId == evt.deviceId) next.firstOrNull()?.id else st.selectedDeviceId
                            )
                        }
                    }
                    is OwnerWsEvent.AlertToast -> setMessage(evt.message)
                }
            }
        }
        refreshServerAndDevices()
    }

    private fun loadInitialState(): EchoTraceUiState {
        return EchoTraceUiState(
            serverUrl = prefs.serverBaseUrl,
            ownerKey = prefs.ownerKey,
            isAuthenticated = prefs.hasOwnerCredentials(),
            currentUser = prefs.loadSavedOwnerUser(),
            googleClientId = resolveEffectiveGoogleClientId(),
            googleAuthAvailable = resolveEffectiveGoogleClientId().isNotBlank(),
            hasGoogleClientIdOverride = prefs.googleClientId.isNotBlank(),
            pairedDeviceId = prefs.pairedDeviceId,
            pairedBeaconToken = prefs.pairedBeaconToken,
            pairedDeviceName = prefs.pairedDeviceName,
            pairedFinderCode = prefs.pairedFinderCode,
            ownerReturnNote = prefs.ownerReturnNote,
            autoStartOnBoot = prefs.autoStartOnBoot,
            highAccuracyLocation = prefs.highAccuracyLocation,
            consentAccepted = consentManager.hasExplicitConsent(),
            consentAcceptedAtMs = consentManager.getAcceptedTimestampMs(),
            retentionMode = consentManager.getRetentionMode(),
            intervalSeconds = consentManager.getIntervalSeconds(),
            firebaseConfigured = consentManager.isFirebaseConfigured(),
            firebaseUid = consentManager.currentFirebaseUid(),
            locationPermission = LocationPermissionHelper.checkCurrentUiState(
                context,
                highAccuracyEnabled = prefs.highAccuracyLocation
            ),
            serviceState = stateHolder.state.value.copy(queuedOfflineCount = offlineQueue.size()),
            checklistState = prefs.getChecklistMap(),
            fsProjectId = prefs.firebaseProjectId,
            fsUid = prefs.firebaseUid,
            fsApiKey = prefs.firebaseApiKey,
            fsIdToken = prefs.firebaseIdToken
        )
    }

    private fun syncPrefsSnapshot() {
        _uiState.update {
            it.copy(
                serverUrl = prefs.serverBaseUrl,
                ownerKey = prefs.ownerKey,
                pairedDeviceId = prefs.pairedDeviceId,
                pairedBeaconToken = prefs.pairedBeaconToken,
                pairedDeviceName = prefs.pairedDeviceName,
                pairedFinderCode = prefs.pairedFinderCode,
                ownerReturnNote = prefs.ownerReturnNote,
                autoStartOnBoot = prefs.autoStartOnBoot,
                highAccuracyLocation = prefs.highAccuracyLocation,
                consentAccepted = consentManager.hasExplicitConsent(),
                consentAcceptedAtMs = consentManager.getAcceptedTimestampMs(),
                retentionMode = consentManager.getRetentionMode(),
                intervalSeconds = consentManager.getIntervalSeconds(),
                firebaseConfigured = consentManager.isFirebaseConfigured(),
                firebaseUid = consentManager.currentFirebaseUid(),
                checklistState = prefs.getChecklistMap()
            )
        }
    }

    fun clearMessage() {
        _uiState.update { it.copy(statusMessage = null) }
    }

    private fun setMessage(msg: String) {
        _uiState.update { it.copy(statusMessage = msg) }
    }

    private fun upsertDevice(device: DeviceSnapshot) {
        _uiState.update { st ->
            val mutable = st.devices.toMutableList()
            val idx = mutable.indexOfFirst { it.id == device.id }
            if (idx >= 0) mutable[idx] = device else mutable.add(device)
            val nextSelected = st.selectedDeviceId ?: device.id
            if (device.id == prefs.pairedDeviceId) {
                prefs.pairedFinderCode = device.finderCode
                prefs.pairedDeviceName = device.name
                prefs.ownerReturnNote = device.ownerReturnNote
            }
            st.copy(
                devices = mutable,
                selectedDeviceId = nextSelected,
                pairedFinderCode = prefs.pairedFinderCode,
                pairedDeviceName = prefs.pairedDeviceName,
                ownerReturnNote = prefs.ownerReturnNote
            )
        }
    }

    fun clearAuthError() {
        _uiState.update { it.copy(authError = null) }
    }

    fun reportAuthError(message: String) {
        _uiState.update { it.copy(isBusy = false, authError = message) }
    }

    fun saveGoogleClientIdOverride(clientId: String): Boolean {
        val raw = clientId.trim()
        val unquoted = if (raw.length >= 2 && ((raw.startsWith("\"") && raw.endsWith("\"")) || (raw.startsWith("'") && raw.endsWith("'")))) {
            raw.substring(1, raw.length - 1).trim()
        } else {
            raw
        }
        val candidate = if (unquoted.contains(',')) {
            unquoted.split(',').map { it.trim() }.firstOrNull { it.isNotEmpty() }.orEmpty()
        } else {
            unquoted
        }

        if (candidate.isBlank()) {
            prefs.googleClientId = ""
            val resolved = resolveEffectiveGoogleClientId(serverGoogleClientId)
            _uiState.update {
                it.copy(
                    googleClientId = resolved,
                    googleAuthAvailable = resolved.isNotBlank(),
                    hasGoogleClientIdOverride = false,
                    authError = null
                )
            }
            setMessage("Cleared local Google Client ID override.")
            return true
        }

        val error = when {
            candidate.startsWith("AIza", ignoreCase = true) ->
                "That looks like a Firebase Web API Key (AIza...), not an OAuth Web Client ID (*.apps.googleusercontent.com)."
            candidate.startsWith("GOCSPX-", ignoreCase = true) ->
                "That looks like an OAuth Client Secret (GOCSPX-...), not a Google OAuth Web Client ID."
            candidate.equals("123456-abc.apps.googleusercontent.com", ignoreCase = true) ||
                candidate.equals("123456789-abc.apps.googleusercontent.com", ignoreCase = true) ||
                candidate.startsWith("your-", ignoreCase = true) ||
                candidate.startsWith("replace-with-", ignoreCase = true) ->
                "Replace the example placeholder with your real Google Cloud OAuth Web Client ID."
            !Regex("^[A-Za-z0-9._-]+\\.apps\\.googleusercontent\\.com$").matches(candidate) ->
                "Invalid Google OAuth Web Client ID. Copy the Web application Client ID ending in .apps.googleusercontent.com."
            else -> null
        }

        if (error != null) {
            _uiState.update { it.copy(authError = error) }
            return false
        }

        prefs.googleClientId = candidate
        _uiState.update {
            it.copy(
                googleClientId = candidate,
                googleAuthAvailable = true,
                hasGoogleClientIdOverride = true,
                authError = null
            )
        }
        setMessage("Google OAuth Client ID saved.")
        return true
    }

    private fun resolveEffectiveGoogleClientId(serverClientId: String? = null): String {
        val fromPrefs = prefs.googleClientId.trim()
        if (fromPrefs.isNotBlank()) return fromPrefs
        val fromServer = serverClientId?.trim().orEmpty()
        if (fromServer.isNotBlank()) return fromServer
        val resId = context.resources.getIdentifier("default_web_client_id", "string", context.packageName)
        return if (resId != 0) runCatching { context.getString(resId).trim() }.getOrDefault("") else ""
    }

    fun updateServerConfig(url: String, ownerKey: String) {
        prefs.serverBaseUrl = url
        prefs.ownerKey = ownerKey
        syncPrefsSnapshot()
        wsManager.disconnectOwner()
        refreshServerAndDevices()
    }

    fun updateServerUrlForAuth(url: String) {
        prefs.serverBaseUrl = url
        _uiState.update { it.copy(serverUrl = prefs.serverBaseUrl, authError = null) }
        wsManager.disconnectOwner()
        refreshServerAndDevices()
    }

    fun setAutoStartOnBoot(enabled: Boolean) {
        prefs.autoStartOnBoot = enabled
        syncPrefsSnapshot()
    }

    fun setHighAccuracyLocation(enabled: Boolean) {
        prefs.highAccuracyLocation = enabled
        val updatedPerm = LocationPermissionHelper.checkCurrentUiState(
            context,
            previousPermanentlyDenied = _uiState.value.locationPermission.permanentlyDenied,
            highAccuracyEnabled = enabled
        )
        _uiState.update {
            it.copy(
                highAccuracyLocation = enabled,
                locationPermission = updatedPerm
            )
        }
        if (!enabled) {
            stateHolder.update {
                if (it.lastError?.contains("Approximate", ignoreCase = true) == true) {
                    it.copy(lastError = null)
                } else {
                    it
                }
            }
        }
        if (stateHolder.state.value.isRunning) {
            startServiceAction(LocationTrackerService.ACTION_RELOAD_LOCATION_SETTINGS)
        }
        setMessage(
            if (enabled) "High-accuracy GPS location enabled."
            else "Standard (battery-saving) location enabled."
        )
    }

    fun resetStoragePreferences(clearAllLocalData: Boolean = false) {
        if (clearAllLocalData) {
            if (stateHolder.state.value.isRunning) {
                startServiceAction(LocationTrackerService.ACTION_STOP_SHARING)
            }
            consentManager.revokeConsent()
            offlineQueue.clear()
            wsManager.disconnectBeacon()
            wsManager.disconnectOwner()
            stateHolder.update { it.copy(queuedOfflineCount = 0, lastError = null) }
        }

        prefs.resetStoragePreferences(clearPairingAndSession = clearAllLocalData)
        val updatedPerm = LocationPermissionHelper.checkCurrentUiState(
            context,
            previousPermanentlyDenied = _uiState.value.locationPermission.permanentlyDenied,
            highAccuracyEnabled = prefs.highAccuracyLocation
        )
        syncPrefsSnapshot()
        _uiState.update { st ->
            st.copy(
                locationPermission = updatedPerm,
                fsProjectId = prefs.firebaseProjectId,
                fsUid = prefs.firebaseUid,
                fsApiKey = prefs.firebaseApiKey,
                fsIdToken = prefs.firebaseIdToken,
                isAuthenticated = if (clearAllLocalData) false else st.isAuthenticated,
                authMode = if (clearAllLocalData) null else st.authMode,
                currentUser = if (clearAllLocalData) null else st.currentUser,
                devices = if (clearAllLocalData) emptyList() else st.devices,
                selectedDeviceId = if (clearAllLocalData) null else st.selectedDeviceId,
                auditVerification = if (clearAllLocalData) null else st.auditVerification,
                metricsSummary = if (clearAllLocalData) null else st.metricsSummary,
                firestorePreviewFix = if (clearAllLocalData) null else st.firestorePreviewFix
            )
        }
        if (stateHolder.state.value.isRunning && !clearAllLocalData) {
            startServiceAction(LocationTrackerService.ACTION_RELOAD_LOCATION_SETTINGS)
        }
        setMessage(
            if (clearAllLocalData) "Cleared all local preferences, pairing credentials, and cached pings."
            else "Storage preferences reset to factory defaults."
        )
        refreshServerAndDevices()
    }

    private fun handleOwnerApiError(err: Throwable, prefix: String) {
        if (err is ApiHttpException && (err.statusCode == 401 || err.statusCode == 403) && err.errorCode == "OWNER_AUTH_REQUIRED") {
            prefs.clearOwnerSession()
            wsManager.disconnectOwner()
            _uiState.update {
                it.copy(
                    isBusy = false,
                    isAuthenticated = false,
                    authMode = null,
                    currentUser = null,
                    devices = emptyList(),
                    selectedDeviceId = null,
                    authError = "Your session expired. Please sign in again."
                )
            }
            return
        }
        setMessage("$prefix: ${err.message}")
    }

    fun refreshServerAndDevices() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val healthRes = runCatching { apiClient.checkHealth() }
            if (healthRes.isFailure) {
                _uiState.update {
                    it.copy(
                        isBusy = false,
                        authChecked = true,
                        serverReachable = false,
                        statusMessage = "Server unreachable at ${prefs.serverBaseUrl}: ${healthRes.exceptionOrNull()?.message}"
                    )
                }
                return@launch
            }

            val authMe = runCatching { apiClient.getAuthMe() }.getOrNull()
            if (authMe != null) {
                serverGoogleClientId = authMe.authProviders.googleClientId?.trim()?.takeIf { it.isNotBlank() }
                val effectiveGoogleClientId = resolveEffectiveGoogleClientId(serverGoogleClientId)
                val googleAvailable = authMe.authProviders.googleEnabled || effectiveGoogleClientId.isNotBlank()
                if (!authMe.authenticated) {
                    prefs.clearOwnerSession()
                    wsManager.disconnectOwner()
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            serverReachable = true,
                            authChecked = true,
                            isAuthenticated = false,
                            authMode = null,
                            requireAuth = authMe.requireAuth,
                            requireMfa = authMe.requireMfa,
                            hasRegisteredUsers = authMe.hasRegisteredUsers,
                            googleAuthAvailable = googleAvailable,
                            googleClientId = effectiveGoogleClientId,
                            hasGoogleClientIdOverride = prefs.googleClientId.isNotBlank(),
                            currentUser = null,
                            devices = emptyList(),
                            selectedDeviceId = null
                        )
                    }
                    return@launch
                }

                _uiState.update {
                    it.copy(
                        authChecked = true,
                        isAuthenticated = true,
                        authMode = authMe.mode,
                        requireAuth = authMe.requireAuth,
                        requireMfa = authMe.requireMfa,
                        hasRegisteredUsers = authMe.hasRegisteredUsers,
                        googleAuthAvailable = googleAvailable,
                        googleClientId = effectiveGoogleClientId,
                        hasGoogleClientIdOverride = prefs.googleClientId.isNotBlank(),
                        currentUser = authMe.user ?: it.currentUser
                    )
                }
            }

            runCatching { apiClient.listDevices() }
                .onSuccess { list ->
                    wsManager.connectOwner()
                    val matchedPaired = list.firstOrNull { it.id == prefs.pairedDeviceId }
                    if (matchedPaired != null) {
                        prefs.pairedFinderCode = matchedPaired.finderCode
                        prefs.pairedDeviceName = matchedPaired.name
                        prefs.ownerReturnNote = matchedPaired.ownerReturnNote
                    }
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            serverReachable = true,
                            authChecked = true,
                            isAuthenticated = true,
                            devices = list,
                            selectedDeviceId = it.selectedDeviceId ?: prefs.pairedDeviceId.takeIf { id -> id.isNotBlank() } ?: list.firstOrNull()?.id,
                            pairedFinderCode = prefs.pairedFinderCode,
                            pairedDeviceName = prefs.pairedDeviceName,
                            ownerReturnNote = prefs.ownerReturnNote
                        )
                    }
                }
                .onFailure { err ->
                    _uiState.update { it.copy(isBusy = false, serverReachable = true) }
                    handleOwnerApiError(err, "Connected to server")
                }
        }
    }

    private fun handleAuthSessionOutcome(session: com.echotrace.tracker.data.AuthSessionResponse, successMessage: String) {
        if (session.mfaRequired && !session.mfaToken.isNullOrBlank()) {
            _uiState.update {
                it.copy(
                    isBusy = false,
                    pendingMfaToken = session.mfaToken,
                    pendingMfaEnrollmentRequired = session.mfaEnrollmentRequired,
                    pendingMfaSetup = session.mfaSetup,
                    authError = null
                )
            }
            return
        }
        _uiState.update {
            it.copy(
                isAuthenticated = true,
                authMode = "bearer-session",
                hasRegisteredUsers = true,
                currentUser = session.user,
                pendingMfaToken = null,
                pendingMfaEnrollmentRequired = false,
                pendingMfaSetup = null,
                authError = null
            )
        }
        setMessage(successMessage)
        refreshServerAndDevices()
    }

    fun loginOwnerAccount(identifier: String, password: String, serverUrlInput: String? = null) {
        val cleanId = identifier.trim()
        if (cleanId.isBlank() || password.isBlank()) {
            _uiState.update { it.copy(authError = "Enter your username or email and password.") }
            return
        }
        if (!serverUrlInput.isNullOrBlank()) {
            prefs.serverBaseUrl = serverUrlInput
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, authError = null, serverUrl = prefs.serverBaseUrl) }
            runCatching { apiClient.loginOwner(cleanId, password) }
                .onSuccess { session ->
                    handleAuthSessionOutcome(session, "Signed in as ${session.user.displayName ?: session.user.username}.")
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            authError = err.message ?: "Sign in failed."
                        )
                    }
                }
        }
    }

    fun registerOwnerAccount(
        identifier: String,
        displayName: String,
        password: String,
        confirmPassword: String,
        serverUrlInput: String? = null,
        enableMfa: Boolean = false
    ) {
        val cleanId = identifier.trim()
        if (cleanId.isBlank()) {
            _uiState.update { it.copy(authError = "Enter a username or email address.") }
            return
        }
        if (password.length < 8) {
            _uiState.update { it.copy(authError = "Password must be at least 8 characters.") }
            return
        }
        if (password != confirmPassword) {
            _uiState.update { it.copy(authError = "Passwords do not match.") }
            return
        }
        if (!serverUrlInput.isNullOrBlank()) {
            prefs.serverBaseUrl = serverUrlInput
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, authError = null, serverUrl = prefs.serverBaseUrl) }
            runCatching { apiClient.registerOwner(cleanId, password, displayName.ifBlank { null }, enableMfa = enableMfa) }
                .onSuccess { session ->
                    handleAuthSessionOutcome(session, "Account created for ${session.user.displayName ?: session.user.username}.")
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            authError = err.message ?: "Account creation failed."
                        )
                    }
                }
        }
    }

    fun signInWithGoogleIdToken(
        idToken: String,
        serverUrlInput: String? = null,
        enableMfa: Boolean? = null
    ) {
        val cleanToken = idToken.trim()
        if (cleanToken.isBlank()) {
            _uiState.update { it.copy(authError = "Google ID token was empty.") }
            return
        }
        if (!serverUrlInput.isNullOrBlank()) {
            prefs.serverBaseUrl = serverUrlInput
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, authError = null, serverUrl = prefs.serverBaseUrl) }
            if (consentManager.isFirebaseConfigured()) {
                runCatching {
                    val cred = GoogleAuthProvider.getCredential(cleanToken, null)
                    FirebaseAuth.getInstance().signInWithCredential(cred)
                }
            }
            runCatching {
                apiClient.loginWithGoogle(
                    idToken = cleanToken,
                    enableMfa = enableMfa,
                    skipMfa = enableMfa?.let { !it }
                )
            }
                .onSuccess { session ->
                    handleAuthSessionOutcome(
                        session,
                        "Signed in with Google as ${session.user.displayName ?: session.user.email ?: session.user.username}."
                    )
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            authError = err.message ?: "Google sign-in failed."
                        )
                    }
                }
        }
    }

    fun skipMfaSetup() {
        val token = _uiState.value.pendingMfaToken
        if (token.isNullOrBlank()) return
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, authError = null) }
            runCatching { apiClient.skipMfa(token) }
                .onSuccess { session ->
                    handleAuthSessionOutcome(
                        session,
                        "MFA skipped for now. You can enable TOTP authenticator anytime later."
                    )
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            authError = err.message ?: "Could not skip MFA setup."
                        )
                    }
                }
        }
    }

    fun verifyMfaCode(code: String) {
        val token = _uiState.value.pendingMfaToken
        if (token.isNullOrBlank()) return
        val clean = code.trim()
        if (clean.isBlank()) {
            _uiState.update { it.copy(authError = "Enter your 6-digit TOTP code or backup recovery code.") }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, authError = null) }
            runCatching { apiClient.verifyMfa(token, clean) }
                .onSuccess { session ->
                    handleAuthSessionOutcome(session, "MFA verified. Private vault unlocked.")
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isBusy = false,
                            authError = err.message ?: "MFA verification failed."
                        )
                    }
                }
        }
    }

    fun cancelMfaChallenge() {
        _uiState.update {
            it.copy(
                pendingMfaToken = null,
                pendingMfaEnrollmentRequired = false,
                pendingMfaSetup = null,
                authError = null
            )
        }
    }

    fun logoutOwnerAccount() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            runCatching { apiClient.logoutOwner() }
            if (consentManager.isFirebaseConfigured()) {
                runCatching { FirebaseAuth.getInstance().signOut() }
            }
            wsManager.disconnectOwner()
            _uiState.update {
                it.copy(
                    isBusy = false,
                    isAuthenticated = false,
                    authMode = null,
                    currentUser = null,
                    authError = null,
                    devices = emptyList(),
                    selectedDeviceId = null,
                    auditVerification = null,
                    metricsSummary = null,
                    firestorePreviewFix = null
                )
            }
            setMessage("Signed out of EchoTrace vault.")
            refreshServerAndDevices()
        }
    }

    /* ---------- Pairing & Consent (Beacon Mode) ---------- */

    fun pairFromLinkOrManual(pairingLink: String, deviceId: String, beaconToken: String) {
        viewModelScope.launch {
            val parsed = EchoTracePreferences.parsePairingUrl(pairingLink)
            val resolvedId = parsed?.deviceId ?: deviceId.trim()
            val resolvedToken = parsed?.beaconToken ?: beaconToken.trim()
            val resolvedBase = parsed?.baseUrl ?: prefs.serverBaseUrl

            if (resolvedId.isBlank() || resolvedToken.isBlank()) {
                setMessage("Enter a valid pairing URL or Device ID + Beacon Token.")
                return@launch
            }

            _uiState.update { it.copy(isBusy = true) }
            runCatching {
                val info = apiClient.getBeaconInfo(resolvedId, resolvedToken, resolvedBase)
                prefs.savePairing(
                    baseUrl = resolvedBase,
                    deviceId = info.deviceId,
                    beaconToken = resolvedToken,
                    deviceName = info.name
                )
                consentManager.setRetentionMode(info.retentionMode)
                consentManager.setIntervalSeconds(info.intervalSeconds)
                info
            }.onSuccess { info ->
                syncPrefsSnapshot()
                _uiState.update { it.copy(isBusy = false, serverReachable = true) }
                setMessage("Paired with ${info.name} (${info.deviceId}).")
                refreshServerAndDevices()
            }.onFailure { err ->
                _uiState.update { it.copy(isBusy = false) }
                setMessage("Pairing failed: ${err.message}")
            }
        }
    }

    fun registerAndPairThisPhone(deviceName: String, retentionMode: RetentionMode) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            runCatching {
                val cleanName = deviceName.trim().ifBlank { "${Build.MANUFACTURER} ${Build.MODEL}" }
                val created = apiClient.registerDevice(
                    name = cleanName,
                    platform = "android",
                    retentionMode = retentionMode
                )
                prefs.savePairing(
                    deviceId = created.id,
                    beaconToken = created.beaconToken,
                    deviceName = created.name,
                    finderCode = created.finderCode,
                    returnNote = created.ownerReturnNote
                )
                consentManager.setRetentionMode(retentionMode)
                created
            }.onSuccess { created ->
                upsertDevice(created)
                syncPrefsSnapshot()
                _uiState.update { it.copy(isBusy = false, selectedDeviceId = created.id) }
                setMessage("Created vault & paired ${created.name}.")
            }.onFailure { err ->
                _uiState.update { it.copy(isBusy = false) }
                setMessage("Failed to register phone: ${err.message}")
            }
        }
    }

    fun pairExistingDevice(device: DeviceSnapshot) {
        prefs.savePairing(
            deviceId = device.id,
            beaconToken = device.beaconToken,
            deviceName = device.name,
            finderCode = device.finderCode,
            returnNote = device.ownerReturnNote
        )
        consentManager.setRetentionMode(device.retentionMode)
        consentManager.setIntervalSeconds(device.intervalSeconds)
        syncPrefsSnapshot()
        setMessage("Paired this device as ${device.name}.")
    }

    fun updateLocationPermissionState(permState: LocationPermissionUiState) {
        _uiState.update { it.copy(locationPermission = permState) }
        if (permState.hasPreciseLocation) {
            stateHolder.update {
                if (it.lastError?.contains("permission", ignoreCase = true) == true ||
                    it.lastError?.contains("Approximate", ignoreCase = true) == true
                ) {
                    it.copy(lastError = null)
                } else {
                    it
                }
            }
        }
    }

    fun reportPermissionDenied(permState: LocationPermissionUiState) {
        _uiState.update { it.copy(locationPermission = permState) }
        val msg = permState.denialMessage
            ?: "Location permission denied. Grant Precise Location in settings to enable GPS recovery."
        stateHolder.update { it.copy(isRunning = false, lastError = msg) }
        setMessage(msg)
    }

    fun reportPermissionWarning(warning: String?) {
        if (!warning.isNullOrBlank()) {
            stateHolder.update { it.copy(lastError = warning) }
            setMessage(warning)
        }
    }

    private fun ensureLocationPermissionOrReport(): Boolean {
        if (LocationPermissionHelper.hasAnyLocationPermission(context)) {
            return true
        }
        val permState = LocationPermissionHelper.checkCurrentUiState(
            context,
            previousPermanentlyDenied = _uiState.value.locationPermission.permanentlyDenied,
            highAccuracyEnabled = _uiState.value.highAccuracyLocation
        )
        reportPermissionDenied(permState)
        return false
    }

    fun grantConsentAndStartBeacon(retentionMode: RetentionMode, intervalSeconds: Int) {
        if (!ensureLocationPermissionOrReport()) return

        consentManager.grantConsent(retentionMode, intervalSeconds)
        syncPrefsSnapshot()
        startServiceAction(LocationTrackerService.ACTION_START_TRACKING)

        if (prefs.isPaired()) {
            viewModelScope.launch {
                runCatching {
                    apiClient.postBeaconConsent(
                        accepted = true,
                        retentionMode = retentionMode,
                        intervalSeconds = intervalSeconds
                    )
                }.onSuccess {
                    refreshServerAndDevices()
                    setMessage("Explicit consent active — High-Accuracy Beacon Guard started.")
                }.onFailure { err ->
                    setMessage("Local tracking started (server sync deferred: ${err.message}).")
                }
            }
        } else {
            setMessage("Local consent active — High-Accuracy Beacon Guard started.")
        }
    }

    fun revokeConsentAndStopBeacon() {
        startServiceAction(LocationTrackerService.ACTION_STOP_SHARING)
        consentManager.revokeConsent()
        syncPrefsSnapshot()
        setMessage("Consent revoked and foreground location sharing stopped.")
    }

    fun sendManualCheckin() {
        if (!ensureLocationPermissionOrReport()) return
        startServiceAction(LocationTrackerService.ACTION_REQUEST_CHECKIN)
    }

    fun triggerLastGaspSos() {
        if (!ensureLocationPermissionOrReport()) return
        startServiceAction(LocationTrackerService.ACTION_LAST_GASP_SOS)
    }

    fun flushOfflineQueue() = startServiceAction(LocationTrackerService.ACTION_FLUSH_OFFLINE_QUEUE)

    fun stopRecoveryAlarm() {
        alarmPlayer.stopAlarm()
        startServiceAction(LocationTrackerService.ACTION_STOP_ALARM)
    }

    private fun startServiceAction(action: String) {
        val intent = Intent(context, LocationTrackerService::class.java).apply {
            this.action = action
        }
        if (action == LocationTrackerService.ACTION_STOP_SHARING || action == LocationTrackerService.ACTION_STOP_ALARM) {
            context.startService(intent)
        } else {
            ContextCompat.startForegroundService(context, intent)
        }
    }

    /* ---------- Owner Command Center ---------- */

    fun selectDevice(deviceId: String) {
        _uiState.update { it.copy(selectedDeviceId = deviceId, auditVerification = null, firestorePreviewFix = null) }
    }

    fun registerOwnerDevice(name: String, platform: String, retentionMode: RetentionMode, returnNote: String) {
        viewModelScope.launch {
            runCatching {
                apiClient.registerDevice(name, platform, retentionMode, returnNote)
            }.onSuccess { dev ->
                upsertDevice(dev)
                _uiState.update { it.copy(selectedDeviceId = dev.id) }
                setMessage("Registered ${dev.name}.")
            }.onFailure { err -> handleOwnerApiError(err, "Create failed") }
        }
    }

    fun createDemoDeviceForOwner() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            runCatching { apiClient.createDemoDevice() }
                .onSuccess { dev ->
                    upsertDevice(dev)
                    _uiState.update { it.copy(isBusy = false, selectedDeviceId = dev.id) }
                    setMessage("Loaded Demo Pixel 9 simulator into your private vault.")
                }
                .onFailure { err ->
                    _uiState.update { it.copy(isBusy = false) }
                    handleOwnerApiError(err, "Demo setup failed")
                }
        }
    }

    fun sendRemoteCommand(commandType: String, message: String = "") {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.queueCommand(device.id, commandType, message) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    setMessage("Command \"$commandType\" sent to ${updated.name}.")
                }
                .onFailure { err -> setMessage("Command failed: ${err.message}") }
        }
    }

    fun addSafeZoneAtCurrentFix(name: String, radiusMeters: Int) {
        val device = _uiState.value.selectedDevice ?: return
        val anchor = _uiState.value.firestorePreviewFix ?: device.lastLocation
        if (anchor == null) {
            setMessage("Record a location fix before adding a Safe Zone.")
            return
        }
        viewModelScope.launch {
            runCatching {
                apiClient.addGeofence(device.id, name, anchor.lat, anchor.lng, radiusMeters)
            }.onSuccess { updated ->
                upsertDevice(updated)
                setMessage("Added Safe Zone \"$name\" (${radiusMeters}m).")
            }.onFailure { err -> setMessage("Safe Zone failed: ${err.message}") }
        }
    }

    fun deleteGeofence(geofenceId: String) {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.deleteGeofence(device.id, geofenceId) }
                .onSuccess { updated -> upsertDevice(updated); setMessage("Safe Zone removed.") }
                .onFailure { err -> setMessage("Delete failed: ${err.message}") }
        }
    }

    fun simulateScenario(action: String) {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.simulateScenario(device.id, action) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    setMessage("Simulated ${action.replace('_', ' ')}.")
                }
                .onFailure { err -> setMessage("Simulation error: ${err.message}") }
        }
    }

    fun createEmergencyShare(label: String, ttlHours: Int, pin: String?) {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.createEmergencyShare(device.id, label, ttlHours, pin) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    setMessage("Emergency Responder share created.")
                }
                .onFailure { err -> setMessage("Share creation failed: ${err.message}") }
        }
    }

    fun revokeEmergencyShare(token: String) {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.revokeEmergencyShare(device.id, token) }
                .onSuccess { updated -> upsertDevice(updated); setMessage("Share revoked.") }
                .onFailure { err -> setMessage("Revoke failed: ${err.message}") }
        }
    }

    fun loadWatchShare(shareToken: String, pin: String? = null) {
        viewModelScope.launch {
            val clean = shareToken.substringAfterLast("/watch/").trim()
            runCatching {
                if (!pin.isNullOrBlank()) {
                    apiClient.unlockWatchShare(clean, pin)
                } else {
                    apiClient.getWatchShare(clean)
                }
            }.onSuccess { snap ->
                _uiState.update { it.copy(watchSnapshot = snap) }
            }.onFailure { err -> setMessage("Watch share error: ${err.message}") }
        }
    }

    /* ---------- Lock-Screen QR & Good Samaritan Finder ---------- */

    fun updateOwnerReturnNote(note: String) {
        val device = _uiState.value.selectedDevice
        prefs.ownerReturnNote = note
        syncPrefsSnapshot()
        if (device == null) {
            setMessage("Saved local lock-screen return note.")
            return
        }
        viewModelScope.launch {
            runCatching { apiClient.updateDeviceSettings(device.id, ownerReturnNote = note) }
                .onSuccess { updated -> upsertDevice(updated); setMessage("Return note updated.") }
                .onFailure { err -> setMessage("Saved locally (server sync failed: ${err.message}).") }
        }
    }

    fun rotateFinderCode() {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.rotateFinderCode(device.id) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    setMessage("Finder QR code rotated.")
                }
                .onFailure { err -> setMessage("Rotate failed: ${err.message}") }
        }
    }

    fun exportAndShareLockScreenCard(deviceName: String, returnNote: String, finderUrl: String) {
        viewModelScope.launch {
            runCatching {
                val bmp = withContext(Dispatchers.Default) {
                    QrCodeRenderer.generateLockScreenCardBitmap(deviceName, returnNote, finderUrl)
                }
                val file = withContext(Dispatchers.IO) {
                    dataManager.saveBitmapForSharing(bmp, "echotrace-lockscreen-card.png")
                }
                dataManager.shareFile(file, "image/png", "Share or Set Lock-Screen Return Card")
            }.onFailure { err ->
                setMessage("Could not export QR wallpaper: ${err.message}")
            }
        }
    }

    fun lookupFinderCard(codeOrUrl: String) {
        val code = codeOrUrl.substringAfterLast("/found/").trim()
        if (code.isBlank()) return
        viewModelScope.launch {
            runCatching { apiClient.getFinderCard(code) }
                .onSuccess { card -> _uiState.update { it.copy(finderLookupCard = card) } }
                .onFailure { err -> setMessage("Finder lookup failed: ${err.message}") }
        }
    }

    fun submitFinderReport(codeOrUrl: String, note: String, contactHint: String, attachDeviceLocation: Boolean) {
        val code = codeOrUrl.substringAfterLast("/found/").trim()
        if (code.isBlank()) {
            setMessage("Enter a valid Finder Code or URL.")
            return
        }
        viewModelScope.launch {
            val lat = if (attachDeviceLocation) _uiState.value.serviceState.lastLat else null
            val lng = if (attachDeviceLocation) _uiState.value.serviceState.lastLng else null
            runCatching { apiClient.submitFinderReport(code, note, contactHint, lat, lng) }
                .onSuccess { receipt ->
                    setMessage("Sent safely to owner of ${receipt.deviceLabel} (${receipt.reportId}).")
                    refreshServerAndDevices()
                }
                .onFailure { err -> setMessage("Report failed: ${err.message}") }
        }
    }

    /* ---------- Privacy, GDPR Vault & Audit Chain ---------- */

    fun updateRetentionPolicy(mode: RetentionMode) {
        consentManager.setRetentionMode(mode)
        syncPrefsSnapshot()
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.updateDeviceSettings(device.id, retentionMode = mode) }
                .onSuccess { updated -> upsertDevice(updated); setMessage("Retention set to ${mode.wireValue}.") }
                .onFailure { err -> setMessage("Policy update failed: ${err.message}") }
        }
    }

    fun exportAndShareData(format: String) {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            dataManager.exportServerBundle(device.id, format)
                .onSuccess { file ->
                    val mime = when (format) {
                        "csv" -> "text/csv"
                        "gpx" -> "application/gpx+xml"
                        else -> "application/json"
                    }
                    dataManager.shareFile(file, mime, "Export EchoTrace ${format.uppercase()}")
                }
                .onFailure { err -> setMessage("Export failed: ${err.message}") }
        }
    }

    fun verifyAuditChain() {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.verifyAuditChain(device.id) }
                .onSuccess { res -> _uiState.update { it.copy(auditVerification = res) } }
                .onFailure { err -> setMessage("Audit verify failed: ${err.message}") }
        }
    }

    fun refreshMetrics() {
        viewModelScope.launch {
            runCatching { apiClient.getEngineMetrics() }
                .onSuccess { m -> _uiState.update { it.copy(metricsSummary = m) } }
                .onFailure { err -> setMessage("Metrics unavailable: ${err.message}") }
        }
    }

    fun rotateBeaconToken() {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.rotateBeaconToken(device.id) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    if (updated.id == prefs.pairedDeviceId) {
                        prefs.pairedBeaconToken = updated.beaconToken
                        syncPrefsSnapshot()
                    }
                    setMessage("Beacon token rotated.")
                }
                .onFailure { err -> setMessage("Rotate failed: ${err.message}") }
        }
    }

    fun rekeyVault() {
        viewModelScope.launch {
            runCatching { apiClient.rekeyVault() }
                .onSuccess { rows ->
                    setMessage("AES-256-GCM Master Key rotated ($rows encrypted rows re-wrapped).")
                    refreshServerAndDevices()
                }
                .onFailure { err -> setMessage("Rekey failed: ${err.message}") }
        }
    }

    fun createServerBackup() {
        viewModelScope.launch {
            runCatching { apiClient.createServerBackup() }
                .onSuccess { bytes -> setMessage("SQLite WAL snapshot saved (${bytes / 1024} KB).") }
                .onFailure { err -> setMessage("Backup failed: ${err.message}") }
        }
    }

    fun eraseHistory() {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.eraseDeviceTrail(device.id) }
                .onSuccess { updated ->
                    upsertDevice(updated)
                    setMessage("Erased location trail, anomalies, and finder reports.")
                }
                .onFailure { err -> setMessage("Erase failed: ${err.message}") }
        }
    }

    fun deleteSelectedDevice() {
        val device = _uiState.value.selectedDevice ?: return
        viewModelScope.launch {
            runCatching { apiClient.deleteDevice(device.id) }
                .onSuccess {
                    _uiState.update { st ->
                        val next = st.devices.filterNot { it.id == device.id }
                        st.copy(devices = next, selectedDeviceId = next.firstOrNull()?.id)
                    }
                    setMessage("Deleted ${device.name}.")
                }
                .onFailure { err -> setMessage("Delete failed: ${err.message}") }
        }
    }

    /* ---------- Optional Firebase & Readiness Checklist ---------- */

    fun signInFirebaseAnonymously() {
        if (!consentManager.isFirebaseConfigured()) {
            setMessage("Drop google-services.json into android/app/ to enable Firebase SDK.")
            return
        }
        FirebaseAuth.getInstance().signInAnonymously()
            .addOnSuccessListener { authRes ->
                syncPrefsSnapshot()
                setMessage("Signed into Firebase Auth (UID: ${authRes.user?.uid?.take(10)}...).")
            }
            .addOnFailureListener { err ->
                setMessage("Firebase Auth failed: ${err.message}")
            }
    }

    fun signOutFirebase() {
        if (!consentManager.isFirebaseConfigured()) return
        FirebaseAuth.getInstance().signOut()
        syncPrefsSnapshot()
        setMessage("Signed out of Firebase Auth.")
    }

    fun fetchFromFirestoreRest(projectId: String, uid: String, apiKey: String, idToken: String) {
        prefs.firebaseProjectId = projectId
        prefs.firebaseUid = uid
        prefs.firebaseApiKey = apiKey
        prefs.firebaseIdToken = idToken
        viewModelScope.launch {
            runCatching {
                apiClient.fetchLastLocationFromFirestoreRest(projectId, uid, apiKey, idToken)
            }.onSuccess { fix ->
                _uiState.update {
                    it.copy(
                        firestorePreviewFix = fix,
                        fsProjectId = projectId,
                        fsUid = uid,
                        fsApiKey = apiKey,
                        fsIdToken = idToken
                    )
                }
                setMessage("Synced Firestore location ${fix.lat}, ${fix.lng}.")
            }.onFailure { err ->
                setMessage("Firestore REST failed: ${err.message}")
            }
        }
    }

    fun exportFirebaseBundle() {
        dataManager.exportFirebaseUserDataJson { res ->
            res.onSuccess { json ->
                runCatching {
                    val file = java.io.File(context.cacheDir, "exports/firebase-gdpr.json").apply {
                        parentFile?.mkdirs()
                        writeText(json)
                    }
                    dataManager.shareFile(file, "application/json", "Export Firestore GDPR JSON")
                }
            }.onFailure { err -> setMessage("Firestore export failed: ${err.message}") }
        }
    }

    fun eraseFirebaseHistory() {
        dataManager.eraseFirebaseLocationData { res ->
            res.onSuccess { setMessage("Firestore last_location & trail_24h erased.") }
                .onFailure { err -> setMessage("Firestore erase failed: ${err.message}") }
        }
    }

    fun toggleChecklistStep(stepId: String, checked: Boolean) {
        prefs.setChecklistStep(stepId, checked)
        syncPrefsSnapshot()
    }

    override fun onCleared() {
        wsManager.disconnectOwner()
        super.onCleared()
    }
}
