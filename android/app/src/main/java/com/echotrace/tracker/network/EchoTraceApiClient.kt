package com.echotrace.tracker.network

import android.net.Uri
import com.echotrace.tracker.RetentionMode
import com.echotrace.tracker.data.AddressSnapshot
import com.echotrace.tracker.data.AnomalyInfo
import com.echotrace.tracker.data.AuditLogEntry
import com.echotrace.tracker.data.AuditVerificationResult
import com.echotrace.tracker.data.AuthMeResponse
import com.echotrace.tracker.data.AuthProvidersInfo
import com.echotrace.tracker.data.AuthSessionResponse
import com.echotrace.tracker.data.BufferedPing
import com.echotrace.tracker.data.DeviceSnapshot
import com.echotrace.tracker.data.DwellHotspot
import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.data.EmergencyShareInfo
import com.echotrace.tracker.data.EngineMetricsSummary
import com.echotrace.tracker.data.FinderCardInfo
import com.echotrace.tracker.data.FinderReportInfo
import com.echotrace.tracker.data.GeofenceInfo
import com.echotrace.tracker.data.LocationFix
import com.echotrace.tracker.data.MfaSetupInfo
import com.echotrace.tracker.data.OwnerUser
import com.echotrace.tracker.data.ProbabilityTier
import com.echotrace.tracker.data.RecoveryZone
import com.echotrace.tracker.data.RemoteCommand
import com.echotrace.tracker.data.SpatialIntelligence
import com.echotrace.tracker.data.WatchViewSnapshot
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

data class PingResponse(
    val recorded: Boolean,
    val ts: String?,
    val formattedAddress: String?,
    val status: String,
    val pendingCommands: List<RemoteCommand>
)

data class BatchSyncResponse(
    val ingestedCount: Int,
    val status: String,
    val pendingCommands: List<RemoteCommand>
)

data class BeaconInfoResponse(
    val deviceId: String,
    val name: String,
    val platform: String,
    val retentionMode: RetentionMode,
    val consentAccepted: Boolean,
    val intervalSeconds: Int,
    val status: String
)

data class FinderReceipt(
    val reportId: String,
    val receivedAt: String,
    val deviceLabel: String
)

class ApiHttpException(
    val statusCode: Int,
    val errorCode: String?,
    message: String
) : IOException(message)

@Singleton
class EchoTraceApiClient @Inject constructor(
    private val prefs: EchoTracePreferences
) {
    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private fun baseUrl(override: String? = null): String {
        return EchoTracePreferences.normalizeBaseUrl(override ?: prefs.serverBaseUrl)
    }

    private fun Request.Builder.addOwnerAuthHeaders(): Request.Builder {
        if (prefs.ownerKey.isNotBlank()) {
            header("x-owner-key", prefs.ownerKey)
        }
        if (prefs.sessionToken.isNotBlank()) {
            header("Authorization", "Bearer ${prefs.sessionToken}")
        }
        return this
    }

    private suspend fun executeRaw(request: Request): String = withContext(Dispatchers.IO) {
        httpClient.newCall(request).execute().use { response ->
            val bodyStr = response.body.string()
            if (!response.isSuccessful) {
                val parsedErr = runCatching { JSONObject(bodyStr) }.getOrNull()
                val errMsg = parsedErr?.optString("error")?.takeIf { it.isNotBlank() } ?: "HTTP ${response.code}"
                val errCode = parsedErr?.optString("code")?.takeIf { it.isNotBlank() }
                throw ApiHttpException(response.code, errCode, errMsg)
            }
            bodyStr
        }
    }

    private suspend fun executeJson(request: Request): JSONObject {
        val raw = executeRaw(request)
        return if (raw.isBlank()) JSONObject() else JSONObject(raw)
    }

    /* ---------- Health & Auth ---------- */

    suspend fun checkHealth(serverUrlOverride: String? = null): JSONObject {
        val req = Request.Builder()
            .url("${baseUrl(serverUrlOverride)}/api/health")
            .get()
            .build()
        return executeJson(req)
    }

    suspend fun getAuthMe(serverUrlOverride: String? = null): AuthMeResponse {
        val req = Request.Builder()
            .url("${baseUrl(serverUrlOverride)}/api/auth/me")
            .addOwnerAuthHeaders()
            .get()
            .build()
        return parseAuthMe(executeJson(req))
    }

    private suspend fun submitAuthRequest(endpoint: String, payload: JSONObject): AuthSessionResponse {
        val body = payload.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}$endpoint")
            .post(body)
            .build()
        val json = executeJson(req)
        val token = json.optString("sessionToken")
        val mfaRequired = json.optBoolean("mfaRequired", false)
        val mfaEnrollmentRequired = json.optBoolean("mfaEnrollmentRequired", false)
        val mfaSkipped = json.optBoolean("mfaSkipped", false)
        val mfaToken = json.optString("mfaToken").takeIf { it.isNotBlank() && it != "null" }
        val user = parseOwnerUser(json.getJSONObject("user"))
        val mfaObj = json.optJSONObject("mfaSetup")
        val mfaSetup = mfaObj?.let { ms ->
            val codesArr = ms.optJSONArray("backupCodes") ?: JSONArray()
            val codes = (0 until codesArr.length()).mapNotNull { i -> codesArr.optString(i).takeIf { it.isNotBlank() } }
            MfaSetupInfo(
                secretBase32 = ms.optString("secretBase32"),
                otpauthUri = ms.optString("otpauthUri"),
                backupCodes = codes
            )
        }
        if (!mfaRequired && token.isNotBlank()) {
            prefs.saveOwnerSession(token, user)
        }
        return AuthSessionResponse(
            user = user,
            sessionToken = token,
            mfaRequired = mfaRequired,
            mfaEnrollmentRequired = mfaEnrollmentRequired,
            mfaSkipped = mfaSkipped,
            mfaToken = mfaToken,
            mfaSetup = mfaSetup
        )
    }

    suspend fun verifyMfa(mfaToken: String, code: String): AuthSessionResponse {
        val payload = JSONObject().apply {
            put("mfaToken", mfaToken)
            put("code", code.trim())
        }
        return submitAuthRequest("/api/auth/mfa/verify", payload)
    }

    suspend fun skipMfa(mfaToken: String): AuthSessionResponse {
        val payload = JSONObject().apply {
            put("mfaToken", mfaToken)
        }
        return submitAuthRequest("/api/auth/mfa/skip", payload)
    }

    suspend fun loginOwner(identifier: String, password: String): AuthSessionResponse {
        val payload = JSONObject().apply {
            put("identifier", identifier.trim())
            put("password", password)
        }
        return submitAuthRequest("/api/auth/login", payload)
    }

    suspend fun registerOwner(
        identifier: String,
        password: String,
        displayName: String? = null,
        enableMfa: Boolean = false
    ): AuthSessionResponse {
        val payload = JSONObject().apply {
            put("username", identifier.trim())
            if (!displayName.isNullOrBlank()) put("displayName", displayName.trim())
            put("password", password)
            put("enableMfa", enableMfa)
            put("skipMfa", !enableMfa)
        }
        return submitAuthRequest("/api/auth/register", payload)
    }

    suspend fun loginWithGoogle(
        idToken: String,
        enableMfa: Boolean? = null,
        skipMfa: Boolean? = null
    ): AuthSessionResponse {
        val payload = JSONObject().apply {
            put("idToken", idToken.trim())
            if (enableMfa != null) put("enableMfa", enableMfa)
            if (skipMfa != null) put("skipMfa", skipMfa)
        }
        return submitAuthRequest("/api/auth/google", payload)
    }

    suspend fun logoutOwner() {
        val req = Request.Builder()
            .url("${baseUrl()}/api/auth/logout")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        runCatching { executeJson(req) }
        prefs.clearOwnerSession()
    }

    /* ---------- Beacon Endpoints ---------- */

    suspend fun getBeaconInfo(
        deviceId: String = prefs.pairedDeviceId,
        beaconToken: String = prefs.pairedBeaconToken,
        serverUrlOverride: String? = null
    ): BeaconInfoResponse {
        val req = Request.Builder()
            .url("${baseUrl(serverUrlOverride)}/api/beacon/${Uri.encode(deviceId)}/info")
            .header("x-beacon-token", beaconToken)
            .get()
            .build()
        val json = executeJson(req)
        val consent = json.optJSONObject("consent")
        return BeaconInfoResponse(
            deviceId = json.optString("deviceId", deviceId),
            name = json.optString("name", "EchoTrace Device"),
            platform = json.optString("platform", "android"),
            retentionMode = RetentionMode.fromWire(json.optString("retentionMode")),
            consentAccepted = consent?.optBoolean("accepted", false) ?: false,
            intervalSeconds = consent?.optInt("intervalSeconds", 300) ?: 300,
            status = json.optString("status", "awaiting_consent")
        )
    }

    suspend fun postBeaconConsent(
        accepted: Boolean,
        retentionMode: RetentionMode,
        intervalSeconds: Int
    ): BeaconInfoResponse {
        val payload = JSONObject().apply {
            put("accepted", accepted)
            put("retentionMode", retentionMode.wireValue)
            put("intervalSeconds", intervalSeconds)
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/beacon/${Uri.encode(prefs.pairedDeviceId)}/consent")
            .header("x-beacon-token", prefs.pairedBeaconToken)
            .post(payload)
            .build()
        val json = executeJson(req)
        val consent = json.optJSONObject("consent")
        return BeaconInfoResponse(
            deviceId = json.optString("deviceId", prefs.pairedDeviceId),
            name = prefs.pairedDeviceName,
            platform = "android",
            retentionMode = RetentionMode.fromWire(json.optString("retentionMode")),
            consentAccepted = consent?.optBoolean("accepted", accepted) ?: accepted,
            intervalSeconds = consent?.optInt("intervalSeconds", intervalSeconds) ?: intervalSeconds,
            status = json.optString("status", if (accepted) "ready" else "awaiting_consent")
        )
    }

    suspend fun sendPing(ping: BufferedPing): PingResponse {
        val payload = pingToJson(ping).toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/beacon/${Uri.encode(prefs.pairedDeviceId)}/ping")
            .header("x-beacon-token", prefs.pairedBeaconToken)
            .post(payload)
            .build()
        val json = executeJson(req)
        val addrObj = json.optJSONObject("address")
        return PingResponse(
            recorded = json.optBoolean("recorded", true),
            ts = json.optString("ts").takeIf { it.isNotBlank() },
            formattedAddress = addrObj?.optString("formattedAddress")?.takeIf { it.isNotBlank() },
            status = json.optString("status", "online"),
            pendingCommands = parseCommandList(json.optJSONArray("pendingCommands"))
        )
    }

    suspend fun sendBatchPings(points: List<BufferedPing>): BatchSyncResponse {
        val arr = JSONArray()
        points.forEach { arr.put(pingToJson(it)) }
        val payload = JSONObject().apply { put("points", arr) }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/beacon/${Uri.encode(prefs.pairedDeviceId)}/pings/batch")
            .header("x-beacon-token", prefs.pairedBeaconToken)
            .post(payload)
            .build()
        val json = executeJson(req)
        return BatchSyncResponse(
            ingestedCount = json.optInt("ingestedCount", points.size),
            status = json.optString("status", "online"),
            pendingCommands = parseCommandList(json.optJSONArray("pendingCommands"))
        )
    }

    suspend fun fetchPendingCommands(): List<RemoteCommand> {
        val req = Request.Builder()
            .url("${baseUrl()}/api/beacon/${Uri.encode(prefs.pairedDeviceId)}/commands")
            .header("x-beacon-token", prefs.pairedBeaconToken)
            .get()
            .build()
        val json = executeJson(req)
        return parseCommandList(json.optJSONArray("pendingCommands"))
    }

    suspend fun ackCommand(commandId: String, note: String) {
        val payload = JSONObject().apply { put("note", note) }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/beacon/${Uri.encode(prefs.pairedDeviceId)}/commands/${Uri.encode(commandId)}/ack")
            .header("x-beacon-token", prefs.pairedBeaconToken)
            .post(payload)
            .build()
        executeJson(req)
    }

    /* ---------- Owner Command Center Endpoints ---------- */

    suspend fun listDevices(): List<DeviceSnapshot> {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices")
            .addOwnerAuthHeaders()
            .get()
            .build()
        val json = executeJson(req)
        val arr = json.optJSONArray("devices") ?: JSONArray()
        val list = ArrayList<DeviceSnapshot>(arr.length())
        for (i in 0 until arr.length()) {
            list.add(parseDeviceSnapshot(arr.getJSONObject(i)))
        }
        return list
    }

    suspend fun registerDevice(
        name: String,
        platform: String = "android",
        retentionMode: RetentionMode = RetentionMode.TRAIL_24H,
        ownerReturnNote: String = ""
    ): DeviceSnapshot {
        val payload = JSONObject().apply {
            put("name", name.trim())
            put("platform", platform)
            put("retentionMode", retentionMode.wireValue)
            if (ownerReturnNote.isNotBlank()) put("ownerReturnNote", ownerReturnNote.trim())
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices")
            .addOwnerAuthHeaders()
            .post(payload)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun createDemoDevice(): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/demo")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun updateDeviceSettings(
        deviceId: String,
        retentionMode: RetentionMode? = null,
        ownerReturnNote: String? = null,
        lostMode: Boolean? = null
    ): DeviceSnapshot {
        val body = JSONObject().apply {
            if (retentionMode != null) put("retentionMode", retentionMode.wireValue)
            if (ownerReturnNote != null) put("ownerReturnNote", ownerReturnNote)
            if (lostMode != null) put("lostMode", lostMode)
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}")
            .addOwnerAuthHeaders()
            .patch(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun setOwnerConsent(deviceId: String, accepted: Boolean): DeviceSnapshot {
        val body = JSONObject().apply { put("accepted", accepted) }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/consent")
            .addOwnerAuthHeaders()
            .post(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun queueCommand(deviceId: String, commandType: String, message: String = ""): DeviceSnapshot {
        val body = JSONObject().apply {
            put("commandType", commandType)
            if (message.isNotBlank()) put("message", message)
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/commands")
            .addOwnerAuthHeaders()
            .post(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun addGeofence(
        deviceId: String,
        name: String,
        centerLat: Double,
        centerLng: Double,
        radiusMeters: Int
    ): DeviceSnapshot {
        val body = JSONObject().apply {
            put("name", name)
            put("centerLat", centerLat)
            put("centerLng", centerLng)
            put("radiusMeters", radiusMeters)
            put("mode", "safe_zone")
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/geofences")
            .addOwnerAuthHeaders()
            .post(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun deleteGeofence(deviceId: String, geofenceId: String): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/geofences/${Uri.encode(geofenceId)}")
            .addOwnerAuthHeaders()
            .delete()
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun createEmergencyShare(deviceId: String, label: String, ttlHours: Int, pin: String?): DeviceSnapshot {
        val body = JSONObject().apply {
            put("label", label)
            put("ttlHours", ttlHours)
            if (!pin.isNullOrBlank()) put("pin", pin)
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/shares")
            .addOwnerAuthHeaders()
            .post(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun revokeEmergencyShare(deviceId: String, token: String): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/shares/${Uri.encode(token)}")
            .addOwnerAuthHeaders()
            .delete()
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun simulateScenario(deviceId: String, action: String): DeviceSnapshot {
        val body = JSONObject().apply { put("action", action) }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/simulate")
            .addOwnerAuthHeaders()
            .post(body)
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun rotateBeaconToken(deviceId: String): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/rotate-token")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun rotateFinderCode(deviceId: String): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/rotate-finder-code")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun verifyAuditChain(deviceId: String): AuditVerificationResult {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/audit/verify")
            .addOwnerAuthHeaders()
            .get()
            .build()
        val json = executeJson(req)
        return AuditVerificationResult(
            valid = json.optBoolean("valid", false),
            totalEntries = json.optInt("totalEntries", 0),
            headHash = json.optString("headHash").takeIf { it.isNotBlank() },
            brokenIndex = if (json.has("brokenIndex") && !json.isNull("brokenIndex")) json.optInt("brokenIndex") else null,
            reason = json.optString("reason").takeIf { it.isNotBlank() }
        )
    }

    suspend fun exportDeviceData(deviceId: String, format: String): String {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/export?format=${Uri.encode(format)}")
            .addOwnerAuthHeaders()
            .get()
            .build()
        return executeRaw(req)
    }

    suspend fun eraseDeviceTrail(deviceId: String): DeviceSnapshot {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}/trail")
            .addOwnerAuthHeaders()
            .delete()
            .build()
        return parseDeviceSnapshot(executeJson(req).getJSONObject("device"))
    }

    suspend fun deleteDevice(deviceId: String) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/devices/${Uri.encode(deviceId)}")
            .addOwnerAuthHeaders()
            .delete()
            .build()
        executeJson(req)
    }

    suspend fun getEngineMetrics(): EngineMetricsSummary {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/metrics")
            .addOwnerAuthHeaders()
            .get()
            .build()
        val json = executeJson(req)
        val metrics = json.getJSONObject("metrics")
        val db = json.getJSONObject("database")
        val counts = db.getJSONObject("counts")
        val ws = json.getJSONObject("websocket")
        val wd = json.getJSONObject("watchdog")
        return EngineMetricsSummary(
            storageEngine = db.optString("engine", "sqlite-wal"),
            journalMode = db.optString("journalMode", "WAL"),
            dbSizeBytes = db.optLong("dbSizeBytes", 0L),
            devicesCount = counts.optInt("devices", 0),
            locationPointsCount = counts.optInt("locationPoints", 0),
            geofencesCount = counts.optInt("geofences", 0),
            emergencySharesCount = counts.optInt("emergencyShares", 0),
            geocodeCacheHits = metrics.optInt("geocodeCacheHits", 0),
            geocodeCacheMisses = metrics.optInt("geocodeCacheMisses", 0),
            totalWsConnections = ws.optInt("totalWsConnections", 0),
            watchdogSweeps = wd.optInt("sweepsRun", 0)
        )
    }

    suspend fun rekeyVault(): Int {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/vault/rekey")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        return executeJson(req).optInt("reEncryptedRows", 0)
    }

    suspend fun createServerBackup(): Long {
        val req = Request.Builder()
            .url("${baseUrl()}/api/owner/backup")
            .addOwnerAuthHeaders()
            .post("{}".toRequestBody(jsonMedia))
            .build()
        return executeJson(req).getJSONObject("backup").optLong("sizeBytes", 0L)
    }

    /* ---------- Good Samaritan Finder & Emergency Responder Watch ---------- */

    suspend fun getFinderCard(finderCode: String): FinderCardInfo {
        val req = Request.Builder()
            .url("${baseUrl()}/api/finder/${Uri.encode(finderCode.trim())}")
            .get()
            .build()
        val json = executeJson(req)
        return FinderCardInfo(
            deviceLabel = json.optString("deviceLabel", "Lost Device"),
            platform = json.optString("platform", "android"),
            lostMode = json.optBoolean("lostMode", false),
            ownerReturnNote = json.optString("ownerReturnNote", ""),
            reportCount = json.optInt("reportCount", 0)
        )
    }

    suspend fun submitFinderReport(
        finderCode: String,
        finderNote: String,
        contactHint: String,
        lat: Double?,
        lng: Double?
    ): FinderReceipt {
        val body = JSONObject().apply {
            put("finderNote", finderNote.trim())
            if (contactHint.isNotBlank()) put("contactHint", contactHint.trim())
            if (lat != null && lng != null) {
                put("lat", lat)
                put("lng", lng)
            }
        }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/finder/${Uri.encode(finderCode.trim())}/report")
            .post(body)
            .build()
        val json = executeJson(req)
        return FinderReceipt(
            reportId = json.optString("reportId", ""),
            receivedAt = json.optString("receivedAt", ""),
            deviceLabel = json.optString("deviceLabel", "")
        )
    }

    suspend fun getWatchShare(shareToken: String, unlockToken: String? = null): WatchViewSnapshot {
        val builder = Request.Builder()
            .url("${baseUrl()}/api/watch/${Uri.encode(shareToken.trim())}")
            .get()
        if (!unlockToken.isNullOrBlank()) {
            builder.header("x-watch-unlock", unlockToken)
        }
        val json = executeJson(builder.build())
        return parseWatchSnapshot(json, unlockToken)
    }

    suspend fun unlockWatchShare(shareToken: String, pin: String): WatchViewSnapshot {
        val body = JSONObject().apply { put("pin", pin.trim()) }.toString().toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("${baseUrl()}/api/watch/${Uri.encode(shareToken.trim())}/unlock")
            .post(body)
            .build()
        val json = executeJson(req)
        return parseWatchSnapshot(json, json.optString("unlockToken").takeIf { it.isNotBlank() })
    }

    /* ---------- Optional Firestore REST Reader ---------- */

    suspend fun fetchLastLocationFromFirestoreRest(
        projectId: String,
        uid: String,
        apiKey: String = "",
        idToken: String = ""
    ): LocationFix {
        val cleanProject = Uri.encode(projectId.trim())
        val cleanUid = Uri.encode(uid.trim())
        val base = "https://firestore.googleapis.com/v1/projects/$cleanProject/databases/(default)/documents/users/$cleanUid/last_location/current"
        val url = if (apiKey.isNotBlank()) "$base?key=${Uri.encode(apiKey.trim())}" else base

        val builder = Request.Builder().url(url).header("Accept", "application/json").get()
        if (idToken.isNotBlank()) {
            builder.header("Authorization", "Bearer ${idToken.trim()}")
        }
        val json = executeJson(builder.build())
        val fields = json.optJSONObject("fields") ?: throw IOException("Firestore document fields missing.")

        fun readNumber(name: String): Double? {
            val f = fields.optJSONObject(name) ?: return null
            return when {
                f.has("doubleValue") -> f.optDouble("doubleValue")
                f.has("integerValue") -> f.optString("integerValue").toDoubleOrNull()
                else -> null
            }
        }

        fun readString(name: String): String? {
            val f = fields.optJSONObject(name) ?: return null
            return when {
                f.has("stringValue") -> f.optString("stringValue")
                f.has("timestampValue") -> f.optString("timestampValue")
                else -> null
            }
        }

        fun readBool(name: String): Boolean? {
            val f = fields.optJSONObject(name) ?: return null
            return if (f.has("booleanValue")) f.optBoolean("booleanValue") else null
        }

        val lat = readNumber("lat") ?: throw IOException("Missing lat in Firestore document.")
        val lng = readNumber("lng") ?: throw IOException("Missing lng in Firestore document.")
        val addrStr = readString("address")

        return LocationFix(
            lat = lat,
            lng = lng,
            ts = readString("ts") ?: json.optString("updateTime"),
            accuracyMeters = readNumber("accuracyMeters"),
            batteryPct = readNumber("batteryPct")?.toInt(),
            isCharging = readBool("isCharging"),
            speedMps = readNumber("speedMps"),
            headingDeg = readNumber("headingDeg"),
            source = "firestore-sync",
            eventType = readString("eventType") ?: "firestore_sync",
            address = addrStr?.let {
                AddressSnapshot(
                    formattedAddress = it,
                    shortLabel = it,
                    googleMapsUrl = "https://www.google.com/maps/search/?api=1&query=$lat,$lng",
                    openStreetMapUrl = "https://www.openstreetmap.org/?mlat=$lat&mlon=$lng#map=17/$lat/$lng"
                )
            }
        )
    }

    /* ---------- JSON Parsers ---------- */

    companion object {
        fun pingToJson(p: BufferedPing): JSONObject = JSONObject().apply {
            put("lat", p.lat)
            put("lng", p.lng)
            put("ts", p.ts)
            if (p.accuracyMeters != null) put("accuracyMeters", p.accuracyMeters)
            if (p.batteryPct != null) put("batteryPct", p.batteryPct)
            if (p.isCharging != null) put("isCharging", p.isCharging)
            if (p.speedMps != null) put("speedMps", p.speedMps)
            if (p.headingDeg != null) put("headingDeg", p.headingDeg)
            put("source", p.source)
            put("eventType", p.eventType)
        }

        fun parseCommandList(arr: JSONArray?): List<RemoteCommand> {
            if (arr == null) return emptyList()
            val out = ArrayList<RemoteCommand>(arr.length())
            for (i in 0 until arr.length()) {
                val c = arr.optJSONObject(i) ?: continue
                val payload = c.optJSONObject("payload")
                val msg = payload?.optString("message")?.takeIf { it.isNotBlank() && it != "null" }
                out.add(
                    RemoteCommand(
                        id = c.optString("id"),
                        commandType = c.optString("commandType"),
                        message = msg,
                        status = c.optString("status", "queued"),
                        createdAt = c.optString("createdAt"),
                        deliveredAt = c.optString("deliveredAt").takeIf { it.isNotBlank() && it != "null" },
                        ackedAt = c.optString("ackedAt").takeIf { it.isNotBlank() && it != "null" }
                    )
                )
            }
            return out
        }

        fun parseLocationFix(obj: JSONObject?): LocationFix? {
            if (obj == null) return null
            val addrObj = obj.optJSONObject("address")
            val links = addrObj?.optJSONObject("mapsLinks")
            val address = addrObj?.let {
                AddressSnapshot(
                    formattedAddress = it.optString("formattedAddress", ""),
                    shortLabel = it.optString("shortLabel", ""),
                    googleMapsUrl = links?.optString("googleMaps")?.takeIf { u -> u.isNotBlank() },
                    openStreetMapUrl = links?.optString("openStreetMap")?.takeIf { u -> u.isNotBlank() }
                )
            }
            return LocationFix(
                lat = obj.optDouble("lat"),
                lng = obj.optDouble("lng"),
                ts = obj.optString("ts"),
                accuracyMeters = if (obj.isNull("accuracyMeters")) null else obj.optDouble("accuracyMeters"),
                batteryPct = if (obj.isNull("batteryPct")) null else obj.optInt("batteryPct"),
                isCharging = if (obj.isNull("isCharging")) null else obj.optBoolean("isCharging"),
                speedMps = if (obj.isNull("speedMps")) null else obj.optDouble("speedMps"),
                headingDeg = if (obj.isNull("headingDeg")) null else obj.optDouble("headingDeg"),
                source = obj.optString("source", ""),
                eventType = obj.optString("eventType", "heartbeat"),
                address = address
            )
        }

        fun parseDeviceSnapshot(d: JSONObject): DeviceSnapshot {
            val consent = d.optJSONObject("consent")
            val trailArr = d.optJSONArray("trail") ?: JSONArray()
            val trail = ArrayList<LocationFix>(trailArr.length())
            for (i in 0 until trailArr.length()) {
                parseLocationFix(trailArr.optJSONObject(i))?.let { trail.add(it) }
            }

            val gfArr = d.optJSONArray("geofences") ?: JSONArray()
            val geofences = (0 until gfArr.length()).mapNotNull { idx ->
                val g = gfArr.optJSONObject(idx) ?: return@mapNotNull null
                GeofenceInfo(
                    id = g.optString("id"),
                    name = g.optString("name"),
                    centerLat = g.optDouble("centerLat"),
                    centerLng = g.optDouble("centerLng"),
                    radiusMeters = g.optInt("radiusMeters"),
                    mode = g.optString("mode", "safe_zone"),
                    lastState = g.optString("lastState", "unknown")
                )
            }

            val anmArr = d.optJSONArray("anomalies") ?: JSONArray()
            val anomalies = (0 until anmArr.length()).mapNotNull { idx ->
                val a = anmArr.optJSONObject(idx) ?: return@mapNotNull null
                AnomalyInfo(
                    id = a.optString("id"),
                    ts = a.optString("ts"),
                    kind = a.optString("kind"),
                    severity = a.optString("severity"),
                    summary = a.optString("summary")
                )
            }

            val shareArr = d.optJSONArray("emergencyShares") ?: JSONArray()
            val shares = (0 until shareArr.length()).mapNotNull { idx ->
                val s = shareArr.optJSONObject(idx) ?: return@mapNotNull null
                EmergencyShareInfo(
                    token = s.optString("token"),
                    label = s.optString("label"),
                    pinProtected = s.optBoolean("pinProtected", false),
                    expiresAt = s.optString("expiresAt"),
                    viewCount = s.optInt("viewCount", 0)
                )
            }

            val frArr = d.optJSONArray("finderReports") ?: JSONArray()
            val finderReports = (0 until frArr.length()).mapNotNull { idx ->
                val r = frArr.optJSONObject(idx) ?: return@mapNotNull null
                FinderReportInfo(
                    id = r.optString("id"),
                    ts = r.optString("ts"),
                    finderNote = r.optString("finderNote"),
                    contactHint = r.optString("contactHint").takeIf { it.isNotBlank() && it != "null" },
                    lat = if (r.isNull("lat")) null else r.optDouble("lat"),
                    lng = if (r.isNull("lng")) null else r.optDouble("lng"),
                    addressLabel = r.optJSONObject("address")?.optString("shortLabel")?.takeIf { it.isNotBlank() }
                )
            }

            val audArr = d.optJSONArray("auditLog") ?: JSONArray()
            val auditLogs = (0 until audArr.length()).mapNotNull { idx ->
                val a = audArr.optJSONObject(idx) ?: return@mapNotNull null
                AuditLogEntry(
                    id = a.optString("id"),
                    ts = a.optString("ts"),
                    action = a.optString("action"),
                    detail = a.optString("detail"),
                    entryHash = a.optString("entryHash")
                )
            }

            val rzObj = d.optJSONObject("recoveryZone")
            val recoveryZone = rzObj?.let { rz ->
                val polyArr = rz.optJSONArray("conePolygon") ?: JSONArray()
                val poly = (0 until polyArr.length()).mapNotNull { idx ->
                    val pt = polyArr.optJSONArray(idx) ?: return@mapNotNull null
                    if (pt.length() >= 2) pt.getDouble(0) to pt.getDouble(1) else null
                }
                RecoveryZone(
                    active = rz.optBoolean("active", false),
                    confidence = rz.optString("confidence", "high"),
                    mobilityMode = rz.optString("mobilityMode", "stationary"),
                    estimatedSpeedMps = rz.optDouble("estimatedSpeedMps", 0.0),
                    estimatedSpeedKmh = rz.optDouble("estimatedSpeedKmh", 0.0),
                    bearingDeg = if (rz.isNull("bearingDeg")) null else rz.optDouble("bearingDeg"),
                    compassDirection = rz.optString("compassDirection", "Stationary"),
                    elapsedMinutes = rz.optDouble("elapsedMinutes", 0.0),
                    searchRadiusMeters = rz.optInt("searchRadiusMeters", 0),
                    conePolygon = poly,
                    summary = rz.optString("summary", "")
                )
            }

            val intelObj = d.optJSONObject("intelligence")
            val intelligence = intelObj?.let { intel ->
                val filter = intel.optJSONObject("filter")
                val hsArr = intel.optJSONArray("hotspots") ?: JSONArray()
                val hotspots = (0 until hsArr.length()).mapNotNull { idx ->
                    val h = hsArr.optJSONObject(idx) ?: return@mapNotNull null
                    DwellHotspot(
                        id = h.optString("id"),
                        centerLat = h.optDouble("centerLat"),
                        centerLng = h.optDouble("centerLng"),
                        pointCount = h.optInt("pointCount"),
                        dwellMinutes = h.optDouble("dwellMinutes"),
                        label = h.optString("label")
                    )
                }
                val tierArr = intel.optJSONArray("probabilityTiers") ?: JSONArray()
                val tiers = (0 until tierArr.length()).mapNotNull { idx ->
                    val t = tierArr.optJSONObject(idx) ?: return@mapNotNull null
                    val center = t.optJSONObject("center")
                    ProbabilityTier(
                        label = t.optString("label"),
                        horizonMinutes = t.optInt("horizonMinutes"),
                        confidencePct = t.optInt("confidencePct"),
                        radiusMeters = t.optInt("radiusMeters"),
                        centerLat = center?.optDouble("lat") ?: 0.0,
                        centerLng = center?.optDouble("lng") ?: 0.0
                    )
                }
                SpatialIntelligence(
                    smoothedSpeedMps = filter?.optDouble("smoothedSpeedMps"),
                    smoothedSpeedKmh = filter?.optDouble("smoothedSpeedKmh"),
                    smoothedHeadingDeg = if (filter == null || filter.isNull("smoothedHeadingDeg")) null else filter.optDouble("smoothedHeadingDeg"),
                    compassDirection = filter?.optString("compassDirection")?.takeIf { it.isNotBlank() },
                    hotspots = hotspots,
                    probabilityTiers = tiers
                )
            }

            return DeviceSnapshot(
                id = d.optString("id"),
                name = d.optString("name", "EchoTrace Device"),
                platform = d.optString("platform", "android"),
                isDemo = d.optBoolean("isDemo", false),
                retentionMode = RetentionMode.fromWire(d.optString("retentionMode")),
                lostMode = d.optBoolean("lostMode", false),
                forceOffline = d.optBoolean("forceOffline", false),
                escalationTier = d.optInt("escalationTier", 0),
                ownerReturnNote = d.optString("ownerReturnNote", ""),
                beaconToken = d.optString("beaconToken", ""),
                finderCode = d.optString("finderCode", ""),
                consentAccepted = consent?.optBoolean("accepted", false) ?: false,
                consentAcceptedAt = consent?.optString("acceptedAt")?.takeIf { it.isNotBlank() && it != "null" },
                consentRevokedAt = consent?.optString("revokedAt")?.takeIf { it.isNotBlank() && it != "null" },
                intervalSeconds = consent?.optInt("intervalSeconds", 300) ?: 300,
                status = d.optString("status", "awaiting_consent"),
                wsConnected = d.optBoolean("wsConnected", false),
                lastLocation = parseLocationFix(d.optJSONObject("lastLocation")),
                trail = trail,
                geofences = geofences,
                commands = parseCommandList(d.optJSONArray("commands")),
                anomalies = anomalies,
                emergencyShares = shares,
                finderReports = finderReports,
                auditLog = auditLogs,
                recoveryZone = recoveryZone,
                intelligence = intelligence,
                updatedAt = d.optString("updatedAt", "")
            )
        }

        private fun parseWatchSnapshot(json: JSONObject, unlockToken: String?): WatchViewSnapshot {
            val locked = json.optBoolean("locked", false)
            val deviceObj = json.optJSONObject("device")
            return WatchViewSnapshot(
                locked = locked,
                requiresPin = json.optBoolean("requiresPin", false),
                shareLabel = json.optString("shareLabel", "Emergency Watch"),
                deviceLabel = json.optString("deviceLabel").takeIf { it.isNotBlank() },
                expiresAt = json.optString("expiresAt", ""),
                unlockToken = unlockToken,
                device = deviceObj?.let { parseDeviceSnapshot(it) }
            )
        }

        fun parseOwnerUser(obj: JSONObject): OwnerUser {
            return OwnerUser(
                id = obj.optString("id"),
                username = obj.optString("username"),
                email = obj.optString("email").takeIf { it.isNotBlank() && it != "null" },
                displayName = obj.optString("displayName").takeIf { it.isNotBlank() && it != "null" },
                role = obj.optString("role", "tenant_admin"),
                tenantId = obj.optString("tenantId").takeIf { it.isNotBlank() && it != "null" },
                tenantName = obj.optString("tenantName").takeIf { it.isNotBlank() && it != "null" },
                vaultId = obj.optString("vaultId").takeIf { it.isNotBlank() && it != "null" },
                authProvider = obj.optString("authProvider", "local").ifBlank { "local" },
                avatarUrl = obj.optString("avatarUrl").takeIf { it.isNotBlank() && it != "null" },
                mfaEnabled = obj.optBoolean("mfaEnabled", false),
                mfaOptedOut = obj.optBoolean("mfaOptedOut", false),
                createdAt = obj.optString("createdAt").takeIf { it.isNotBlank() && it != "null" }
            )
        }

        fun parseAuthMe(json: JSONObject): AuthMeResponse {
            val userObj = json.optJSONObject("user")
            val providersObj = json.optJSONObject("authProviders")
            val authProviders = if (providersObj != null) {
                AuthProvidersInfo(
                    local = providersObj.optBoolean("local", true),
                    googleEnabled = providersObj.optBoolean("googleEnabled", false),
                    googleClientId = providersObj.optString("googleClientId").takeIf { it.isNotBlank() && it != "null" },
                    firebaseProjectId = providersObj.optString("firebaseProjectId").takeIf { it.isNotBlank() && it != "null" }
                )
            } else {
                AuthProvidersInfo()
            }
            return AuthMeResponse(
                authenticated = json.optBoolean("authenticated", false),
                mode = json.optString("mode").takeIf { it.isNotBlank() && it != "null" },
                requireAuth = json.optBoolean("requireAuth", true),
                requireMfa = json.optBoolean("requireMfa", true),
                mfaVerified = json.optBoolean("mfaVerified", false),
                mfaOptedOut = json.optBoolean("mfaOptedOut", false),
                hasRegisteredUsers = json.optBoolean("hasRegisteredUsers", false),
                authProviders = authProviders,
                user = userObj?.let { parseOwnerUser(it) }
            )
        }
    }
}
