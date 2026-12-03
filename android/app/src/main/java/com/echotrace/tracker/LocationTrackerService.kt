package com.echotrace.tracker

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.location.Geocoder
import android.location.Location
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import com.echotrace.tracker.data.BufferedPing
import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.data.OfflinePingQueue
import com.echotrace.tracker.data.RemoteCommand
import com.echotrace.tracker.data.ServiceStateHolder
import com.echotrace.tracker.network.BeaconWebSocketManager
import com.echotrace.tracker.network.EchoTraceApiClient
import com.echotrace.tracker.util.AlarmTonePlayer
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import java.util.Locale
import javax.inject.Inject

/**
 * Consent-gated foreground service that publishes periodic balanced (or 30s SOS) location fixes
 * to the EchoTrace Command Center (with offline batch buffering + live RFC-6455 WebSocket commands)
 * and optionally mirrors fixes to Firebase Firestore when configured.
 */
@AndroidEntryPoint
class LocationTrackerService : Service() {

    @Inject lateinit var consentManager: ConsentManager
    @Inject lateinit var prefs: EchoTracePreferences
    @Inject lateinit var apiClient: EchoTraceApiClient
    @Inject lateinit var offlineQueue: OfflinePingQueue
    @Inject lateinit var wsManager: BeaconWebSocketManager
    @Inject lateinit var alarmPlayer: AlarmTonePlayer
    @Inject lateinit var stateHolder: ServiceStateHolder

    private val fused by lazy { LocationServices.getFusedLocationProviderClient(this) }
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private var commandPollJob: Job? = null
    private var wsCollectorJob: Job? = null
    private var highFreqSosActive = false
    private var locationUpdatesStarted = false

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            val loc = result.lastLocation ?: return
            val eventType = if (highFreqSosActive) "last_gasp_sos" else "heartbeat"
            handleLocationFix(loc, eventType)
        }
    }

    override fun onCreate() {
        super.onCreate()
        wsCollectorJob = serviceScope.launch {
            launch {
                wsManager.beaconConnected.collect { connected ->
                    stateHolder.update { it.copy(wsConnected = connected) }
                }
            }
            launch {
                wsManager.incomingCommands.collect { cmd ->
                    processRemoteCommands(listOf(cmd))
                }
            }
            launch {
                alarmPlayer.isRinging.collect { ringing ->
                    stateHolder.update { it.copy(isRinging = ringing) }
                    if (stateHolder.state.value.isRunning) {
                        updateOngoingNotification()
                    }
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_SHARING -> {
                alarmPlayer.stopAlarm()
                wsManager.disconnectBeacon()
                consentManager.revokeConsent()
                serviceScope.launch {
                    if (prefs.isPaired()) {
                        runCatching {
                            apiClient.postBeaconConsent(
                                accepted = false,
                                retentionMode = consentManager.getRetentionMode(),
                                intervalSeconds = consentManager.getIntervalSeconds()
                            )
                        }
                    }
                }
                stateHolder.update { it.copy(isRunning = false, highFreqSosMode = false, wsConnected = false) }
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_STOP_ALARM -> {
                alarmPlayer.stopAlarm()
                return START_STICKY
            }
        }

        if (!consentManager.hasExplicitConsent()) {
            stateHolder.update { it.copy(isRunning = false) }
            stopSelf()
            return START_NOT_STICKY
        }

        val accessLevel = LocationPermissionHelper.checkAccessLevel(this)
        if (accessLevel == LocationAccessLevel.DENIED) {
            stateHolder.update {
                it.copy(
                    isRunning = false,
                    lastError = LocationPermissionHelper.buildDenialMessage(LocationAccessLevel.DENIED, permanentlyDenied = false)
                )
            }
            stopSelf()
            return START_NOT_STICKY
        }

        val startedForeground = runCatching {
            startForeground(NOTIFICATION_ID, createOngoingNotification())
            true
        }.getOrElse { err ->
            stateHolder.update {
                it.copy(
                    isRunning = false,
                    lastError = "Location permission required for foreground beacon: ${err.message}"
                )
            }
            stopSelf()
            false
        }
        if (!startedForeground) {
            return START_NOT_STICKY
        }

        val coarseWarning = LocationPermissionHelper.buildDenialMessage(
            accessLevel = accessLevel,
            permanentlyDenied = false,
            highAccuracyEnabled = prefs.highAccuracyLocation
        )
        stateHolder.update {
            it.copy(
                isRunning = true,
                queuedOfflineCount = offlineQueue.size(),
                lastError = coarseWarning
            )
        }

        if (prefs.isPaired()) {
            wsManager.connectBeacon()
            ensureCommandPollLoop()
        }

        if (!locationUpdatesStarted || intent?.action == ACTION_RELOAD_LOCATION_SETTINGS) {
            requestLocationSchedule(highFreq = highFreqSosActive)
        }

        when (intent?.action) {
            ACTION_LAST_GASP_SOS -> triggerSingleFix(eventType = "last_gasp_sos")
            ACTION_REQUEST_CHECKIN -> triggerSingleFix(eventType = "manual_checkin")
            ACTION_FLUSH_OFFLINE_QUEUE -> serviceScope.launch { flushOfflineQueueIfAny() }
            ACTION_RELOAD_LOCATION_SETTINGS -> {
                if (coarseWarning == null) {
                    stateHolder.update { it.copy(lastError = null) }
                }
            }
            else -> triggerSingleFix(eventType = "manual_checkin")
        }

        return START_STICKY
    }

    @SuppressLint("MissingPermission")
    private fun requestLocationSchedule(highFreq: Boolean) {
        runCatching { fused.removeLocationUpdates(locationCallback) }
        locationUpdatesStarted = false
        val accessLevel = LocationPermissionHelper.checkAccessLevel(this)
        if (accessLevel == LocationAccessLevel.DENIED) {
            stateHolder.update {
                it.copy(
                    isRunning = false,
                    lastError = LocationPermissionHelper.buildDenialMessage(LocationAccessLevel.DENIED, permanentlyDenied = false)
                )
            }
            stopSelf()
            return
        }

        val intervalMs = LocationPermissionHelper.computeLocationIntervalMs(
            highFreq = highFreq,
            intervalSeconds = consentManager.getIntervalSeconds()
        )
        val req = LocationPermissionHelper.buildLocationRequest(
            intervalMs = intervalMs,
            highAccuracy = prefs.highAccuracyLocation
        )

        try {
            fused.requestLocationUpdates(req, locationCallback, Looper.getMainLooper())
                .addOnSuccessListener {
                    locationUpdatesStarted = true
                }
                .addOnFailureListener { err ->
                    locationUpdatesStarted = false
                    stateHolder.update { it.copy(lastError = "High-accuracy GPS failed: ${err.message}") }
                }
            locationUpdatesStarted = true
        } catch (secErr: SecurityException) {
            locationUpdatesStarted = false
            stateHolder.update {
                it.copy(
                    isRunning = false,
                    lastError = "Location permission denied: ${secErr.message}"
                )
            }
            stopSelf()
        }
    }

    @SuppressLint("MissingPermission")
    private fun triggerSingleFix(eventType: String) {
        val accessLevel = LocationPermissionHelper.checkAccessLevel(this)
        if (accessLevel == LocationAccessLevel.DENIED) {
            stateHolder.update {
                it.copy(
                    lastError = LocationPermissionHelper.buildDenialMessage(LocationAccessLevel.DENIED, permanentlyDenied = false)
                )
            }
            return
        }

        val currentReq = LocationPermissionHelper.buildCurrentLocationRequest(
            highAccuracy = prefs.highAccuracyLocation
        )
        try {
            fused.getCurrentLocation(currentReq, null)
                .addOnSuccessListener { loc ->
                    if (loc != null) {
                        handleLocationFix(loc, eventType)
                    } else {
                        try {
                            fused.lastLocation.addOnSuccessListener { fallback ->
                                if (fallback != null) {
                                    handleLocationFix(fallback, eventType)
                                } else {
                                    stateHolder.update {
                                        it.copy(lastError = "Waiting for high-accuracy GPS lock...")
                                    }
                                }
                            }
                        } catch (secErr: SecurityException) {
                            stateHolder.update { it.copy(lastError = "Location permission denied: ${secErr.message}") }
                        }
                    }
                }
                .addOnFailureListener { err ->
                    stateHolder.update { it.copy(lastError = "GPS unavailable: ${err.message}") }
                }
        } catch (secErr: SecurityException) {
            stateHolder.update { it.copy(lastError = "Location permission denied: ${secErr.message}") }
        }
    }

    private fun handleLocationFix(loc: Location, eventType: String) {
        if (!consentManager.hasExplicitConsent()) {
            stopSelf()
            return
        }

        val battery = readBatteryStatus()
        val tsIso = Instant.now().toString()
        val speedMps = if (loc.hasSpeed()) loc.speed.toDouble().coerceIn(0.0, 350.0) else 0.0
        val headingDeg = if (loc.hasBearing()) ((loc.bearing.toDouble() % 360.0) + 360.0) % 360.0 else 0.0
        val accuracy = if (loc.hasAccuracy()) loc.accuracy.toDouble().coerceIn(0.0, 100_000.0) else 25.0

        resolveReadableAddress(loc.latitude, loc.longitude) { resolvedAddress ->
            stateHolder.update {
                it.copy(
                    lastLat = loc.latitude,
                    lastLng = loc.longitude,
                    lastAccuracyMeters = accuracy,
                    lastAddress = resolvedAddress ?: it.lastAddress,
                    lastEventType = eventType,
                    lastPingTs = tsIso,
                    batteryPct = battery.first,
                    isCharging = battery.second
                )
            }

            mirrorToFirestoreIfConfigured(
                loc = loc,
                accuracy = accuracy,
                battery = battery,
                speedMps = speedMps,
                headingDeg = headingDeg,
                eventType = eventType,
                address = resolvedAddress
            )

            if (prefs.isPaired()) {
                val ping = BufferedPing(
                    lat = loc.latitude,
                    lng = loc.longitude,
                    ts = tsIso,
                    accuracyMeters = accuracy,
                    batteryPct = battery.first,
                    isCharging = battery.second,
                    speedMps = speedMps,
                    headingDeg = headingDeg,
                    source = "android-service",
                    eventType = eventType
                )
                serviceScope.launch {
                    transmitOrBufferPing(ping)
                }
            }
        }
    }

    private suspend fun transmitOrBufferPing(ping: BufferedPing) {
        flushOfflineQueueIfAny()
        runCatching {
            apiClient.sendPing(ping)
        }.onSuccess { resp ->
            stateHolder.update {
                it.copy(
                    lastAddress = resp.formattedAddress ?: it.lastAddress,
                    lastPingTs = resp.ts ?: ping.ts,
                    queuedOfflineCount = offlineQueue.size(),
                    lastError = null
                )
            }
            if (resp.pendingCommands.isNotEmpty()) {
                processRemoteCommands(resp.pendingCommands)
            }
        }.onFailure { err ->
            val newSize = offlineQueue.enqueue(ping)
            stateHolder.update {
                it.copy(
                    queuedOfflineCount = newSize,
                    lastError = "Offline buffered ($newSize): ${err.message}"
                )
            }
        }
    }

    private suspend fun flushOfflineQueueIfAny() {
        if (!prefs.isPaired()) return
        val batch = offlineQueue.peekBatch()
        if (batch.isEmpty()) return

        runCatching {
            apiClient.sendBatchPings(batch)
        }.onSuccess { resp ->
            val remaining = offlineQueue.removeFirst(batch.size)
            stateHolder.update {
                it.copy(queuedOfflineCount = remaining, lastError = null)
            }
            if (resp.pendingCommands.isNotEmpty()) {
                processRemoteCommands(resp.pendingCommands)
            }
        }
    }

    private fun ensureCommandPollLoop() {
        if (commandPollJob?.isActive == true) return
        commandPollJob = serviceScope.launch {
            while (isActive) {
                delay(20_000L)
                if (!prefs.isPaired() || !consentManager.hasExplicitConsent()) continue
                if (!wsManager.beaconConnected.value) {
                    wsManager.connectBeacon()
                    runCatching { apiClient.fetchPendingCommands() }
                        .onSuccess { cmds ->
                            if (cmds.isNotEmpty()) processRemoteCommands(cmds)
                        }
                }
                if (offlineQueue.size() > 0) {
                    flushOfflineQueueIfAny()
                }
            }
        }
    }

    private fun processRemoteCommands(commands: List<RemoteCommand>) {
        if (commands.isEmpty()) return
        serviceScope.launch {
            for (cmd in commands) {
                var ackNote = "Executed on Android beacon"
                when (cmd.commandType) {
                    "ring" -> {
                        alarmPlayer.startAlarm()
                        val msg = cmd.message ?: "Owner triggered recovery alarm!"
                        showCommandAlertNotification("Owner Triggered Recovery Ring", msg, includeStopAlarm = true)
                        stateHolder.update {
                            it.copy(lastCommandTitle = "Recovery Ring Alarm", lastCommandBody = msg)
                        }
                        ackNote = "Recovery alarm sounded on Android"
                    }
                    "high_freq_sos" -> {
                        highFreqSosActive = true
                        requestLocationSchedule(highFreq = true)
                        val msg = "Switched to 30s high-accuracy SOS interval."
                        showCommandAlertNotification("High-Frequency 30s SOS Enabled", msg, includeStopAlarm = false)
                        stateHolder.update {
                            it.copy(highFreqSosMode = true, lastCommandTitle = "30s SOS Mode Active", lastCommandBody = msg)
                        }
                        ackNote = "Switched to 30s high-accuracy SOS"
                    }
                    "normal_mode" -> {
                        highFreqSosActive = false
                        requestLocationSchedule(highFreq = false)
                        val msg = "Returned to balanced recovery schedule."
                        stateHolder.update {
                            it.copy(highFreqSosMode = false, lastCommandTitle = "Balanced Mode Restored", lastCommandBody = msg)
                        }
                        ackNote = "Restored balanced interval"
                    }
                    "lock_message" -> {
                        val msg = cmd.message ?: "Please return this device to its owner."
                        showCommandAlertNotification("Message from Device Owner", msg, includeStopAlarm = false)
                        stateHolder.update {
                            it.copy(lastCommandTitle = "Owner Message", lastCommandBody = msg)
                        }
                        ackNote = "Displayed owner lock message"
                    }
                    "request_checkin" -> {
                        triggerSingleFix(eventType = "manual_checkin")
                        stateHolder.update {
                            it.copy(lastCommandTitle = "Check-In Requested", lastCommandBody = "Sent immediate high-accuracy fix.")
                        }
                        ackNote = "Sent immediate high-accuracy fix"
                    }
                }

                val ackedViaWs = wsManager.sendBeaconAck(cmd.id, ackNote)
                if (!ackedViaWs) {
                    runCatching { apiClient.ackCommand(cmd.id, ackNote) }
                }
            }
        }
    }

    private fun mirrorToFirestoreIfConfigured(
        loc: Location,
        accuracy: Double,
        battery: Pair<Int, Boolean>,
        speedMps: Double,
        headingDeg: Double,
        eventType: String,
        address: String?
    ) {
        val uid = consentManager.currentFirebaseUid() ?: return
        runCatching {
            val firestoreEvent = if (eventType == "last_gasp_sos") "last_gasp_sos" else "heartbeat"
            val payload = hashMapOf<String, Any>(
                "uid" to uid,
                "lat" to loc.latitude,
                "lng" to loc.longitude,
                "accuracyMeters" to accuracy,
                "batteryPct" to battery.first,
                "isCharging" to battery.second,
                "speedMps" to speedMps,
                "headingDeg" to headingDeg,
                "eventType" to firestoreEvent,
                "ts" to FieldValue.serverTimestamp()
            )
            if (!address.isNullOrBlank()) {
                payload["address"] = address.take(250)
            }

            val db = FirebaseFirestore.getInstance()
            val userDoc = db.collection("users").document(uid)
            userDoc.collection("last_location").document("current")
                .set(payload, SetOptions.merge())

            if (consentManager.getRetentionMode() == RetentionMode.TRAIL_24H) {
                userDoc.collection("trail_24h").add(payload)
            }
        }
    }

    private fun readBatteryStatus(): Pair<Int, Boolean> {
        val bm = getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val pct = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.coerceIn(0, 100) ?: 100
        val charging = bm?.isCharging ?: false
        return pct to charging
    }

    private fun resolveReadableAddress(lat: Double, lng: Double, onComplete: (String?) -> Unit) {
        if (!Geocoder.isPresent()) {
            onComplete(null)
            return
        }
        val geocoder = Geocoder(this, Locale.getDefault())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching {
                geocoder.getFromLocation(lat, lng, 1) { addresses ->
                    onComplete(addresses.firstOrNull()?.getAddressLine(0))
                }
            }.onFailure { onComplete(null) }
        } else {
            serviceScope.launch {
                @Suppress("DEPRECATION")
                val formatted = runCatching {
                    geocoder.getFromLocation(lat, lng, 1)?.firstOrNull()?.getAddressLine(0)
                }.getOrNull()
                onComplete(formatted)
            }
        }
    }

    private fun updateOngoingNotification() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, createOngoingNotification())
    }

    private fun createOngoingNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val openPending = PendingIntent.getActivity(
            this, 100, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, LocationTrackerService::class.java).apply {
            action = ACTION_STOP_SHARING
        }
        val stopPending = PendingIntent.getService(
            this, 101, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(
                if (highFreqSosActive) "EchoTrace 30s SOS Guard Active"
                else "EchoTrace Recovery Guard Active"
            )
            .setContentText(
                if (highFreqSosActive) "High-frequency 30s recovery updates active."
                else "Consent-gated recovery beacon is protecting this device."
            )
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentIntent(openPending)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop Sharing", stopPending)

        if (alarmPlayer.isRinging.value) {
            val muteIntent = Intent(this, LocationTrackerService::class.java).apply {
                action = ACTION_STOP_ALARM
            }
            val mutePending = PendingIntent.getService(
                this, 102, muteIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(android.R.drawable.ic_lock_silent_mode_off, "Stop Alarm", mutePending)
        }

        return builder.build()
    }

    private fun showCommandAlertNotification(title: String, body: String, includeStopAlarm: Boolean) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val openPending = PendingIntent.getActivity(
            this, 200, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, COMMAND_CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openPending)
            .setAutoCancel(true)

        if (includeStopAlarm) {
            val muteIntent = Intent(this, LocationTrackerService::class.java).apply {
                action = ACTION_STOP_ALARM
            }
            val mutePending = PendingIntent.getService(
                this, 201, muteIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(android.R.drawable.ic_lock_silent_mode_off, "Stop Alarm", mutePending)
        }

        manager.notify(COMMAND_NOTIFICATION_ID, builder.build())
    }

    override fun onDestroy() {
        commandPollJob?.cancel()
        wsCollectorJob?.cancel()
        runCatching { fused.removeLocationUpdates(locationCallback) }
        wsManager.disconnectBeacon()
        alarmPlayer.stopAlarm()
        serviceScope.cancel()
        stateHolder.update { it.copy(isRunning = false, wsConnected = false, isRinging = false) }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val CHANNEL_ID = "echotrace_recovery_channel"
        const val COMMAND_CHANNEL_ID = "echotrace_command_channel"
        const val NOTIFICATION_ID = 1001
        const val COMMAND_NOTIFICATION_ID = 1002
        const val ACTION_START_TRACKING = "com.echotrace.tracker.ACTION_START_TRACKING"
        const val ACTION_REQUEST_CHECKIN = "com.echotrace.tracker.ACTION_REQUEST_CHECKIN"
        const val ACTION_LAST_GASP_SOS = "com.echotrace.tracker.ACTION_LAST_GASP_SOS"
        const val ACTION_STOP_ALARM = "com.echotrace.tracker.ACTION_STOP_ALARM"
        const val ACTION_STOP_SHARING = "com.echotrace.tracker.ACTION_STOP_SHARING"
        const val ACTION_FLUSH_OFFLINE_QUEUE = "com.echotrace.tracker.ACTION_FLUSH_OFFLINE_QUEUE"
        const val ACTION_RELOAD_LOCATION_SETTINGS = "com.echotrace.tracker.ACTION_RELOAD_LOCATION_SETTINGS"
    }
}
