package com.echotrace.tracker.data

import android.content.Context
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONArray
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Persists up to 50 buffered offline telemetry points chronologically for atomic batch sync
 * to POST /api/beacon/:id/pings/batch once connectivity is restored.
 */
@Singleton
class OfflinePingQueue @Inject constructor(
    @ApplicationContext context: Context
) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val lock = Any()

    fun enqueue(point: BufferedPing): Int = synchronized(lock) {
        val list = readAllInternal().toMutableList()
        list.add(point)
        while (list.size > MAX_BUFFERED_POINTS) {
            list.removeAt(0)
        }
        writeAllInternal(list)
        list.size
    }

    fun peekBatch(limit: Int = MAX_BUFFERED_POINTS): List<BufferedPing> = synchronized(lock) {
        readAllInternal().take(limit.coerceIn(1, MAX_BUFFERED_POINTS))
    }

    fun removeFirst(count: Int): Int = synchronized(lock) {
        if (count <= 0) return@synchronized readAllInternal().size
        val list = readAllInternal()
        val remaining = list.drop(count.coerceAtMost(list.size))
        writeAllInternal(remaining)
        remaining.size
    }

    fun size(): Int = synchronized(lock) {
        readAllInternal().size
    }

    fun clear() = synchronized(lock) {
        prefs.edit().remove(KEY_POINTS).apply()
    }

    private fun readAllInternal(): List<BufferedPing> {
        val raw = prefs.getString(KEY_POINTS, null) ?: return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            val result = ArrayList<BufferedPing>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.getJSONObject(i)
                result.add(
                    BufferedPing(
                        lat = obj.getDouble("lat"),
                        lng = obj.getDouble("lng"),
                        ts = obj.getString("ts"),
                        accuracyMeters = if (obj.isNull("accuracyMeters")) null else obj.optDouble("accuracyMeters"),
                        batteryPct = if (obj.isNull("batteryPct")) null else obj.optInt("batteryPct"),
                        isCharging = if (obj.isNull("isCharging")) null else obj.optBoolean("isCharging"),
                        speedMps = if (obj.isNull("speedMps")) null else obj.optDouble("speedMps"),
                        headingDeg = if (obj.isNull("headingDeg")) null else obj.optDouble("headingDeg"),
                        source = obj.optString("source", "android-service"),
                        eventType = obj.optString("eventType", "heartbeat")
                    )
                )
            }
            result
        }.getOrDefault(emptyList())
    }

    private fun writeAllInternal(points: List<BufferedPing>) {
        val arr = JSONArray()
        for (p in points) {
            val obj = JSONObject().apply {
                put("lat", p.lat)
                put("lng", p.lng)
                put("ts", p.ts)
                put("accuracyMeters", p.accuracyMeters)
                put("batteryPct", p.batteryPct)
                put("isCharging", p.isCharging)
                put("speedMps", p.speedMps)
                put("headingDeg", p.headingDeg)
                put("source", p.source)
                put("eventType", p.eventType)
            }
            arr.put(obj)
        }
        prefs.edit().putString(KEY_POINTS, arr.toString()).apply()
    }

    companion object {
        private const val PREFS_NAME = "echotrace_offline_queue"
        private const val KEY_POINTS = "buffered_points"
        const val MAX_BUFFERED_POINTS = 50
    }
}
