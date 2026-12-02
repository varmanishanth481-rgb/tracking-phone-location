package com.echotrace.tracker

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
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
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import dagger.hilt.android.AndroidEntryPoint
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import javax.inject.Inject

/**
 * Consent-gated foreground service that pushes periodic balanced location updates
 * (and immediate low-battery Last-Gasp SOS snapshots) to Firebase Firestore and an optional
 * self-hosted EchoTrace Command Center webhook.
 */
@AndroidEntryPoint
class LocationTrackerService : Service() {

    @Inject
    lateinit var consentManager: ConsentManager

    private val fused by lazy { LocationServices.getFusedLocationProviderClient(this) }
    private val db by lazy { FirebaseFirestore.getInstance() }
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private val request = LocationRequest.Builder(
        Priority.PRIORITY_BALANCED_POWER_ACCURACY,
        5 * 60_000L // 5 min battery-conscious interval
    )
        .setMinUpdateIntervalMillis(2 * 60_000L)
        .setWaitForAccurateLocation(true)
        .build()

    private val callback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            val loc = result.lastLocation ?: return
            publishLocation(loc, eventType = "heartbeat")
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP_SHARING) {
            consentManager.revokeConsent()
            stopSelf()
            return START_NOT_STICKY
        }

        if (!consentManager.hasExplicitConsent()) {
            stopSelf()
            return START_NOT_STICKY
        }

        ensureNotificationChannel()
        startForeground(NOTIFICATION_ID, createNotification())

        if (intent?.action == ACTION_LAST_GASP_SOS) {
            triggerImmediateLastGaspFix()
        } else {
            startPeriodicLocationUpdates()
        }

        return START_STICKY
    }

    @SuppressLint("MissingPermission")
    private fun startPeriodicLocationUpdates() {
        fused.requestLocationUpdates(request, callback, Looper.getMainLooper())
    }

    @SuppressLint("MissingPermission")
    private fun triggerImmediateLastGaspFix() {
        fused.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, null)
            .addOnSuccessListener { loc ->
                if (loc != null) {
                    publishLocation(loc, eventType = "last_gasp_sos")
                }
            }
    }

    private fun publishLocation(loc: Location, eventType: String) {
        val uid = FirebaseAuth.getInstance().currentUser?.uid ?: return
        if (!consentManager.hasExplicitConsent()) {
            stopSelf()
            return
        }

        val batteryInfo = readBatteryStatus()
        resolveReadableAddress(loc.latitude, loc.longitude) { address ->
            val payload = hashMapOf<String, Any>(
                "uid" to uid,
                "lat" to loc.latitude,
                "lng" to loc.longitude,
                "accuracyMeters" to loc.accuracy.toDouble(),
                "batteryPct" to batteryInfo.first,
                "isCharging" to batteryInfo.second,
                "speedMps" to loc.speed.toDouble(),
                "headingDeg" to loc.bearing.toDouble(),
                "eventType" to eventType,
                "ts" to FieldValue.serverTimestamp()
            )
            if (!address.isNullOrBlank()) {
                payload["address"] = address.take(250)
            }

            val userDoc = db.collection("users").document(uid)
            userDoc.collection("last_location").document("current")
                .set(payload, SetOptions.merge())

            if (consentManager.getRetentionMode() == RetentionMode.TRAIL_24H) {
                userDoc.collection("trail_24h").add(payload)
            }

            postOptionalSelfHostedWebhook(loc, batteryInfo, eventType)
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
            geocoder.getFromLocation(lat, lng, 1) { addresses ->
                onComplete(addresses.firstOrNull()?.getAddressLine(0))
            }
        } else {
            ioExecutor.execute {
                @Suppress("DEPRECATION")
                val formatted = runCatching {
                    geocoder.getFromLocation(lat, lng, 1)?.firstOrNull()?.getAddressLine(0)
                }.getOrNull()
                onComplete(formatted)
            }
        }
    }

    private fun postOptionalSelfHostedWebhook(
        loc: Location,
        batteryInfo: Pair<Int, Boolean>,
        eventType: String
    ) {
        val prefs = getSharedPreferences("echotrace_webhook_prefs", Context.MODE_PRIVATE)
        val endpointUrl = prefs.getString("webhook_ping_url", null) ?: return
        val beaconToken = prefs.getString("beacon_token", null) ?: return

        ioExecutor.execute {
            runCatching {
                val conn = (URL(endpointUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 5000
                    readTimeout = 5000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("x-beacon-token", beaconToken)
                }
                val json = JSONObject().apply {
                    put("lat", loc.latitude)
                    put("lng", loc.longitude)
                    put("accuracyMeters", loc.accuracy.toDouble())
                    put("batteryPct", batteryInfo.first)
                    put("isCharging", batteryInfo.second)
                    put("speedMps", loc.speed.toDouble())
                    put("headingDeg", loc.bearing.toDouble())
                    put("source", "android-service")
                    put("eventType", eventType)
                }
                conn.outputStream.use { it.write(json.toString().toByteArray(Charsets.UTF_8)) }
                conn.responseCode
                conn.disconnect()
            }
        }
    }

    private fun ensureNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "EchoTrace Recovery Beacon",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Visible notification while consent-based lost phone recovery is active."
        }
        manager.createNotificationChannel(channel)
    }

    private fun createNotification(): Notification {
        val stopIntent = Intent(this, LocationTrackerService::class.java).apply {
            action = ACTION_STOP_SHARING
        }
        val stopPendingIntent = PendingIntent.getService(
            this,
            101,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("EchoTrace Recovery Guard Active")
            .setContentText("Balanced 5-min last-location backup is enabled by your consent.")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop Sharing", stopPendingIntent)
            .build()
    }

    override fun onDestroy() {
        fused.removeLocationUpdates(callback)
        ioExecutor.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val CHANNEL_ID = "echotrace_recovery_channel"
        const val NOTIFICATION_ID = 1001
        const val ACTION_LAST_GASP_SOS = "com.echotrace.tracker.ACTION_LAST_GASP_SOS"
        const val ACTION_STOP_SHARING = "com.echotrace.tracker.ACTION_STOP_SHARING"
    }
}
