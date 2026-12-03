package com.echotrace.tracker.data

import com.echotrace.tracker.RetentionMode

data class BufferedPing(
    val lat: Double,
    val lng: Double,
    val ts: String,
    val accuracyMeters: Double?,
    val batteryPct: Int?,
    val isCharging: Boolean?,
    val speedMps: Double?,
    val headingDeg: Double?,
    val source: String = "android-service",
    val eventType: String = "heartbeat"
)

data class AddressSnapshot(
    val formattedAddress: String,
    val shortLabel: String,
    val googleMapsUrl: String?,
    val openStreetMapUrl: String?
)

data class LocationFix(
    val lat: Double,
    val lng: Double,
    val ts: String,
    val accuracyMeters: Double?,
    val batteryPct: Int?,
    val isCharging: Boolean?,
    val speedMps: Double?,
    val headingDeg: Double?,
    val source: String,
    val eventType: String,
    val address: AddressSnapshot?
)

data class RemoteCommand(
    val id: String,
    val commandType: String,
    val message: String?,
    val status: String,
    val createdAt: String,
    val deliveredAt: String? = null,
    val ackedAt: String? = null
)

data class GeofenceInfo(
    val id: String,
    val name: String,
    val centerLat: Double,
    val centerLng: Double,
    val radiusMeters: Int,
    val mode: String,
    val lastState: String
)

data class AnomalyInfo(
    val id: String,
    val ts: String,
    val kind: String,
    val severity: String,
    val summary: String
)

data class FinderReportInfo(
    val id: String,
    val ts: String,
    val finderNote: String,
    val contactHint: String?,
    val lat: Double?,
    val lng: Double?,
    val addressLabel: String?
)

data class EmergencyShareInfo(
    val token: String,
    val label: String,
    val pinProtected: Boolean,
    val expiresAt: String,
    val viewCount: Int
)

data class AuditLogEntry(
    val id: String,
    val ts: String,
    val action: String,
    val detail: String,
    val entryHash: String
)

data class AuditVerificationResult(
    val valid: Boolean,
    val totalEntries: Int,
    val headHash: String?,
    val brokenIndex: Int? = null,
    val reason: String? = null
)

data class ProbabilityTier(
    val label: String,
    val horizonMinutes: Int,
    val confidencePct: Int,
    val radiusMeters: Int,
    val centerLat: Double,
    val centerLng: Double
)

data class DwellHotspot(
    val id: String,
    val centerLat: Double,
    val centerLng: Double,
    val pointCount: Int,
    val dwellMinutes: Double,
    val label: String
)

data class RecoveryZone(
    val active: Boolean,
    val confidence: String,
    val mobilityMode: String,
    val estimatedSpeedMps: Double,
    val estimatedSpeedKmh: Double,
    val bearingDeg: Double?,
    val compassDirection: String,
    val elapsedMinutes: Double,
    val searchRadiusMeters: Int,
    val conePolygon: List<Pair<Double, Double>>,
    val summary: String
)

data class SpatialIntelligence(
    val smoothedSpeedMps: Double?,
    val smoothedSpeedKmh: Double?,
    val smoothedHeadingDeg: Double?,
    val compassDirection: String?,
    val hotspots: List<DwellHotspot>,
    val probabilityTiers: List<ProbabilityTier>
)

data class DeviceSnapshot(
    val id: String,
    val name: String,
    val platform: String,
    val isDemo: Boolean,
    val retentionMode: RetentionMode,
    val lostMode: Boolean,
    val forceOffline: Boolean,
    val escalationTier: Int,
    val ownerReturnNote: String,
    val beaconToken: String,
    val finderCode: String,
    val consentAccepted: Boolean,
    val consentAcceptedAt: String?,
    val consentRevokedAt: String?,
    val intervalSeconds: Int,
    val status: String,
    val wsConnected: Boolean,
    val lastLocation: LocationFix?,
    val trail: List<LocationFix>,
    val geofences: List<GeofenceInfo>,
    val commands: List<RemoteCommand>,
    val anomalies: List<AnomalyInfo>,
    val emergencyShares: List<EmergencyShareInfo>,
    val finderReports: List<FinderReportInfo>,
    val auditLog: List<AuditLogEntry>,
    val recoveryZone: RecoveryZone?,
    val intelligence: SpatialIntelligence?,
    val updatedAt: String
)

data class EngineMetricsSummary(
    val storageEngine: String,
    val journalMode: String,
    val dbSizeBytes: Long,
    val devicesCount: Int,
    val locationPointsCount: Int,
    val geofencesCount: Int,
    val emergencySharesCount: Int,
    val geocodeCacheHits: Int,
    val geocodeCacheMisses: Int,
    val totalWsConnections: Int,
    val watchdogSweeps: Int
)

data class FinderCardInfo(
    val deviceLabel: String,
    val platform: String,
    val lostMode: Boolean,
    val ownerReturnNote: String,
    val reportCount: Int
)

data class WatchViewSnapshot(
    val locked: Boolean,
    val requiresPin: Boolean,
    val shareLabel: String,
    val deviceLabel: String?,
    val expiresAt: String,
    val unlockToken: String?,
    val device: DeviceSnapshot?
)

data class ServiceLiveState(
    val isRunning: Boolean = false,
    val highFreqSosMode: Boolean = false,
    val isRinging: Boolean = false,
    val wsConnected: Boolean = false,
    val lastLat: Double? = null,
    val lastLng: Double? = null,
    val lastAccuracyMeters: Double? = null,
    val lastAddress: String? = null,
    val lastEventType: String? = null,
    val lastPingTs: String? = null,
    val batteryPct: Int? = null,
    val isCharging: Boolean = false,
    val queuedOfflineCount: Int = 0,
    val lastCommandTitle: String? = null,
    val lastCommandBody: String? = null,
    val lastError: String? = null
)

data class ParsedPairing(
    val baseUrl: String?,
    val deviceId: String,
    val beaconToken: String
)

data class OwnerUser(
    val id: String,
    val username: String,
    val email: String? = null,
    val displayName: String? = null,
    val role: String = "tenant_admin",
    val tenantId: String? = null,
    val tenantName: String? = null,
    val vaultId: String? = null,
    val authProvider: String = "local",
    val avatarUrl: String? = null,
    val mfaEnabled: Boolean = false,
    val mfaOptedOut: Boolean = false,
    val createdAt: String? = null
)

data class AuthProvidersInfo(
    val local: Boolean = true,
    val googleEnabled: Boolean = false,
    val googleClientId: String? = null,
    val firebaseProjectId: String? = null
)

data class MfaSetupInfo(
    val secretBase32: String,
    val otpauthUri: String,
    val backupCodes: List<String> = emptyList()
)

data class AuthMeResponse(
    val authenticated: Boolean,
    val mode: String?,
    val requireAuth: Boolean,
    val requireMfa: Boolean = true,
    val mfaVerified: Boolean = false,
    val mfaOptedOut: Boolean = false,
    val hasRegisteredUsers: Boolean,
    val authProviders: AuthProvidersInfo = AuthProvidersInfo(),
    val user: OwnerUser?
)

data class AuthSessionResponse(
    val user: OwnerUser,
    val sessionToken: String = "",
    val mfaRequired: Boolean = false,
    val mfaEnrollmentRequired: Boolean = false,
    val mfaSkipped: Boolean = false,
    val mfaToken: String? = null,
    val mfaSetup: MfaSetupInfo? = null
)
