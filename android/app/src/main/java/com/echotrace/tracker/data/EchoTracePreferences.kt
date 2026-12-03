package com.echotrace.tracker.data

import android.content.Context
import android.net.Uri
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class EchoTracePreferences @Inject constructor(
    @ApplicationContext context: Context
) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val webhookPrefs = context.getSharedPreferences(WEBHOOK_PREFS_NAME, Context.MODE_PRIVATE)

    var serverBaseUrl: String
        get() = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL
        set(value) {
            val cleaned = normalizeBaseUrl(value)
            prefs.edit().putString(KEY_SERVER_URL, cleaned).apply()
            syncLegacyWebhookPrefs()
        }

    var pairedDeviceId: String
        get() = prefs.getString(KEY_DEVICE_ID, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_DEVICE_ID, value.trim()).apply()
            syncLegacyWebhookPrefs()
        }

    var pairedBeaconToken: String
        get() = prefs.getString(KEY_BEACON_TOKEN, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_BEACON_TOKEN, value.trim()).apply()
            syncLegacyWebhookPrefs()
        }

    var pairedDeviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, "") ?: ""
        set(value) = prefs.edit().putString(KEY_DEVICE_NAME, value.trim()).apply()

    var pairedFinderCode: String
        get() = prefs.getString(KEY_FINDER_CODE, "") ?: ""
        set(value) = prefs.edit().putString(KEY_FINDER_CODE, value.trim()).apply()

    var ownerReturnNote: String
        get() = prefs.getString(
            KEY_RETURN_NOTE,
            "Lost personal phone. Please scan this QR code or visit the link to send a safe pickup pin."
        ) ?: ""
        set(value) = prefs.edit().putString(KEY_RETURN_NOTE, value.trim()).apply()

    var ownerKey: String
        get() = prefs.getString(KEY_OWNER_KEY, "") ?: ""
        set(value) = prefs.edit().putString(KEY_OWNER_KEY, value.trim()).apply()

    var sessionToken: String
        get() = prefs.getString(KEY_SESSION_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_SESSION_TOKEN, value.trim()).apply()

    var authUserId: String
        get() = prefs.getString(KEY_AUTH_USER_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_AUTH_USER_ID, value.trim()).apply()

    var authUsername: String
        get() = prefs.getString(KEY_AUTH_USERNAME, "") ?: ""
        set(value) = prefs.edit().putString(KEY_AUTH_USERNAME, value.trim()).apply()

    var authEmail: String
        get() = prefs.getString(KEY_AUTH_EMAIL, "") ?: ""
        set(value) = prefs.edit().putString(KEY_AUTH_EMAIL, value.trim()).apply()

    var authDisplayName: String
        get() = prefs.getString(KEY_AUTH_DISPLAY_NAME, "") ?: ""
        set(value) = prefs.edit().putString(KEY_AUTH_DISPLAY_NAME, value.trim()).apply()

    var authProvider: String
        get() = prefs.getString(KEY_AUTH_PROVIDER, "local") ?: "local"
        set(value) = prefs.edit().putString(KEY_AUTH_PROVIDER, value.trim()).apply()

    var googleClientId: String
        get() = prefs.getString(KEY_GOOGLE_CLIENT_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_GOOGLE_CLIENT_ID, value.trim()).apply()

    fun hasOwnerCredentials(): Boolean = sessionToken.isNotBlank() || ownerKey.isNotBlank()

    fun saveOwnerSession(token: String, user: OwnerUser) {
        prefs.edit()
            .putString(KEY_SESSION_TOKEN, token.trim())
            .putString(KEY_AUTH_USER_ID, user.id)
            .putString(KEY_AUTH_USERNAME, user.username)
            .putString(KEY_AUTH_EMAIL, user.email.orEmpty())
            .putString(KEY_AUTH_DISPLAY_NAME, user.displayName.orEmpty())
            .putString(KEY_AUTH_PROVIDER, user.authProvider)
            .apply()
    }

    fun clearOwnerSession() {
        prefs.edit()
            .remove(KEY_SESSION_TOKEN)
            .remove(KEY_AUTH_USER_ID)
            .remove(KEY_AUTH_USERNAME)
            .remove(KEY_AUTH_EMAIL)
            .remove(KEY_AUTH_DISPLAY_NAME)
            .remove(KEY_AUTH_PROVIDER)
            .apply()
    }

    fun loadSavedOwnerUser(): OwnerUser? {
        if (sessionToken.isBlank() || authUsername.isBlank()) return null
        return OwnerUser(
            id = authUserId.ifBlank { "owner" },
            username = authUsername,
            email = authEmail.takeIf { it.isNotBlank() },
            displayName = authDisplayName.takeIf { it.isNotBlank() },
            authProvider = authProvider.ifBlank { "local" }
        )
    }

    var autoStartOnBoot: Boolean
        get() = prefs.getBoolean(KEY_AUTO_BOOT, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_BOOT, value).apply()

    var highAccuracyLocation: Boolean
        get() = prefs.getBoolean(KEY_HIGH_ACCURACY_LOCATION, true)
        set(value) = prefs.edit().putBoolean(KEY_HIGH_ACCURACY_LOCATION, value).apply()

    var firebaseProjectId: String
        get() = prefs.getString(KEY_FS_PROJECT_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_FS_PROJECT_ID, value.trim()).apply()

    var firebaseUid: String
        get() = prefs.getString(KEY_FS_UID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_FS_UID, value.trim()).apply()

    var firebaseApiKey: String
        get() = prefs.getString(KEY_FS_API_KEY, "") ?: ""
        set(value) = prefs.edit().putString(KEY_FS_API_KEY, value.trim()).apply()

    var firebaseIdToken: String
        get() = prefs.getString(KEY_FS_ID_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_FS_ID_TOKEN, value.trim()).apply()

    fun isPaired(): Boolean = pairedDeviceId.isNotBlank() && pairedBeaconToken.isNotBlank()

    fun buildBeaconPingUrl(): String? {
        val dev = pairedDeviceId
        val base = serverBaseUrl
        if (dev.isBlank() || base.isBlank()) return null
        return "$base/api/beacon/${Uri.encode(dev)}/ping"
    }

    fun buildFinderPortalUrl(finderCodeOverride: String? = null): String {
        val code = (finderCodeOverride ?: pairedFinderCode).ifBlank { "unassigned" }
        return "$serverBaseUrl/found/${Uri.encode(code)}"
    }

    fun getChecklistMap(): Map<String, Boolean> {
        val raw = prefs.getString(KEY_CHECKLIST, null) ?: return emptyMap()
        return runCatching {
            val json = JSONObject(raw)
            val result = mutableMapOf<String, Boolean>()
            json.keys().forEach { key -> result[key] = json.optBoolean(key, false) }
            result
        }.getOrDefault(emptyMap())
    }

    fun setChecklistStep(stepId: String, checked: Boolean) {
        val current = getChecklistMap().toMutableMap()
        current[stepId] = checked
        val json = JSONObject()
        current.forEach { (k, v) -> json.put(k, v) }
        prefs.edit().putString(KEY_CHECKLIST, json.toString()).apply()
    }

    fun savePairing(
        baseUrl: String? = null,
        deviceId: String,
        beaconToken: String,
        deviceName: String? = null,
        finderCode: String? = null,
        returnNote: String? = null
    ) {
        if (!baseUrl.isNullOrBlank()) {
            serverBaseUrl = baseUrl
        }
        pairedDeviceId = deviceId
        pairedBeaconToken = beaconToken
        if (!deviceName.isNullOrBlank()) pairedDeviceName = deviceName
        if (!finderCode.isNullOrBlank()) pairedFinderCode = finderCode
        if (!returnNote.isNullOrBlank()) ownerReturnNote = returnNote
        syncLegacyWebhookPrefs()
    }

    fun resetStoragePreferences(clearPairingAndSession: Boolean = false) {
        val editor = prefs.edit()
            .remove(KEY_SERVER_URL)
            .remove(KEY_OWNER_KEY)
            .remove(KEY_RETURN_NOTE)
            .remove(KEY_CHECKLIST)
            .remove(KEY_FS_PROJECT_ID)
            .remove(KEY_FS_UID)
            .remove(KEY_FS_API_KEY)
            .remove(KEY_FS_ID_TOKEN)
            .putBoolean(KEY_AUTO_BOOT, true)
            .putBoolean(KEY_HIGH_ACCURACY_LOCATION, true)

        if (clearPairingAndSession) {
            editor
                .remove(KEY_DEVICE_ID)
                .remove(KEY_BEACON_TOKEN)
                .remove(KEY_DEVICE_NAME)
                .remove(KEY_FINDER_CODE)
                .remove(KEY_SESSION_TOKEN)
                .remove(KEY_AUTH_USER_ID)
                .remove(KEY_AUTH_USERNAME)
                .remove(KEY_AUTH_EMAIL)
                .remove(KEY_AUTH_DISPLAY_NAME)
                .remove(KEY_AUTH_PROVIDER)
                .remove(KEY_GOOGLE_CLIENT_ID)
        }
        editor.apply()

        if (clearPairingAndSession) {
            webhookPrefs.edit().clear().apply()
        } else {
            syncLegacyWebhookPrefs()
        }
    }

    private fun syncLegacyWebhookPrefs() {
        val pingUrl = buildBeaconPingUrl()
        webhookPrefs.edit()
            .putString("webhook_ping_url", pingUrl)
            .putString("beacon_token", pairedBeaconToken)
            .apply()
    }

    companion object {
        private const val PREFS_NAME = "echotrace_app_prefs"
        private const val WEBHOOK_PREFS_NAME = "echotrace_webhook_prefs"
        const val DEFAULT_SERVER_URL = "http://10.0.2.2:4173"

        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_BEACON_TOKEN = "beacon_token"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_FINDER_CODE = "finder_code"
        private const val KEY_RETURN_NOTE = "owner_return_note"
        private const val KEY_OWNER_KEY = "owner_key"
        private const val KEY_SESSION_TOKEN = "session_token"
        private const val KEY_AUTH_USER_ID = "auth_user_id"
        private const val KEY_AUTH_USERNAME = "auth_username"
        private const val KEY_AUTH_EMAIL = "auth_email"
        private const val KEY_AUTH_DISPLAY_NAME = "auth_display_name"
        private const val KEY_AUTH_PROVIDER = "auth_provider"
        private const val KEY_GOOGLE_CLIENT_ID = "google_client_id"
        private const val KEY_AUTO_BOOT = "auto_start_boot"
        private const val KEY_HIGH_ACCURACY_LOCATION = "high_accuracy_location"
        private const val KEY_CHECKLIST = "android_readiness_checklist"
        private const val KEY_FS_PROJECT_ID = "fs_project_id"
        private const val KEY_FS_UID = "fs_uid"
        private const val KEY_FS_API_KEY = "fs_api_key"
        private const val KEY_FS_ID_TOKEN = "fs_id_token"

        fun normalizeBaseUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isBlank()) return DEFAULT_SERVER_URL
            return if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                trimmed
            } else {
                "http://$trimmed"
            }
        }

        /**
         * Parses pairing links such as:
         *  - http://192.168.1.15:4173/beacon?id=dev_abc&token=etb_xyz
         *  - echotrace://pair?server=http://192.168.1.15:4173&id=dev_abc&token=etb_xyz
         */
        fun parsePairingUrl(rawInput: String): ParsedPairing? {
            val trimmed = rawInput.trim()
            if (trimmed.isBlank()) return null
            return runCatching {
                val uri = java.net.URI(trimmed)
                val rawQuery = uri.rawQuery ?: return null
                val params = rawQuery.split("&")
                    .mapNotNull { pair ->
                        val eq = pair.indexOf('=')
                        if (eq <= 0) null
                        else {
                            val k = java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8")
                            val v = java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                            k to v
                        }
                    }
                    .toMap()

                val id = params["id"]?.trim().orEmpty()
                val token = params["token"]?.trim().orEmpty()
                if (id.isBlank() || token.isBlank()) return null

                val serverParam = params["server"]?.trim()
                val derivedBase = when {
                    !serverParam.isNullOrBlank() -> normalizeBaseUrl(serverParam)
                    (uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrBlank() -> {
                        val portPart = if (uri.port != -1) ":${uri.port}" else ""
                        "${uri.scheme}://${uri.host}$portPart"
                    }
                    else -> null
                }
                ParsedPairing(baseUrl = derivedBase, deviceId = id, beaconToken = token)
            }.getOrNull()
        }
    }
}
