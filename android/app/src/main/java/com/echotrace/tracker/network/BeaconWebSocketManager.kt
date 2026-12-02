package com.echotrace.tracker.network

import android.net.Uri
import com.echotrace.tracker.data.DeviceSnapshot
import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.data.RemoteCommand
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import javax.inject.Inject
import javax.inject.Singleton

sealed interface OwnerWsEvent {
    data class DeviceUpdated(val device: DeviceSnapshot) : OwnerWsEvent
    data class DeviceCreated(val device: DeviceSnapshot) : OwnerWsEvent
    data class DeviceDeleted(val deviceId: String) : OwnerWsEvent
    data class AlertToast(val message: String) : OwnerWsEvent
}

/**
 * Manages RFC-6455 WebSocket connections to /ws/beacon (for instant remote commands & ACKs)
 * and /ws/owner (for live Owner Radar updates).
 */
@Singleton
class BeaconWebSocketManager @Inject constructor(
    private val apiClient: EchoTraceApiClient,
    private val prefs: EchoTracePreferences
) {
    private var beaconSocket: WebSocket? = null
    private var ownerSocket: WebSocket? = null

    private val _beaconConnected = MutableStateFlow(false)
    val beaconConnected: StateFlow<Boolean> = _beaconConnected.asStateFlow()

    private val _incomingCommands = MutableSharedFlow<RemoteCommand>(extraBufferCapacity = 16)
    val incomingCommands: SharedFlow<RemoteCommand> = _incomingCommands.asSharedFlow()

    private val _ownerConnected = MutableStateFlow(false)
    val ownerConnected: StateFlow<Boolean> = _ownerConnected.asStateFlow()

    private val _ownerEvents = MutableSharedFlow<OwnerWsEvent>(extraBufferCapacity = 24)
    val ownerEvents: SharedFlow<OwnerWsEvent> = _ownerEvents.asSharedFlow()

    private fun toWsBase(httpBase: String): String {
        return when {
            httpBase.startsWith("https://") -> "wss://" + httpBase.removePrefix("https://")
            httpBase.startsWith("http://") -> "ws://" + httpBase.removePrefix("http://")
            else -> "ws://$httpBase"
        }
    }

    @Synchronized
    fun connectBeacon() {
        if (beaconSocket != null) return
        val deviceId = prefs.pairedDeviceId
        val token = prefs.pairedBeaconToken
        if (deviceId.isBlank() || token.isBlank()) return

        val wsUrl = "${toWsBase(prefs.serverBaseUrl)}/ws/beacon?id=${Uri.encode(deviceId)}&token=${Uri.encode(token)}"
        val req = Request.Builder().url(wsUrl).build()

        beaconSocket = apiClient.httpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                _beaconConnected.value = true
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching {
                    val msg = JSONObject(text)
                    if (msg.optString("type") == "command") {
                        val cmdObj = msg.optJSONObject("command") ?: return@runCatching
                        val payload = cmdObj.optJSONObject("payload")
                        val cmd = RemoteCommand(
                            id = cmdObj.optString("id"),
                            commandType = cmdObj.optString("commandType"),
                            message = payload?.optString("message")?.takeIf { it.isNotBlank() && it != "null" },
                            status = cmdObj.optString("status", "delivered"),
                            createdAt = cmdObj.optString("createdAt")
                        )
                        _incomingCommands.tryEmit(cmd)
                    }
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                cleanupBeaconSocket(webSocket)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                cleanupBeaconSocket(webSocket)
            }
        })
    }

    fun sendBeaconAck(commandId: String, note: String): Boolean {
        val ws = beaconSocket ?: return false
        val frame = JSONObject().apply {
            put("type", "command_ack")
            put("commandId", commandId)
            put("note", note)
        }.toString()
        return ws.send(frame)
    }

    @Synchronized
    fun disconnectBeacon() {
        beaconSocket?.close(1000, "Beacon stopped")
        beaconSocket = null
        _beaconConnected.value = false
    }

    @Synchronized
    private fun cleanupBeaconSocket(socket: WebSocket) {
        if (beaconSocket === socket) {
            beaconSocket = null
            _beaconConnected.value = false
        }
    }

    @Synchronized
    fun connectOwner() {
        if (ownerSocket != null) return
        val wsUrl = "${toWsBase(prefs.serverBaseUrl)}/ws/owner"
        val builder = Request.Builder().url(wsUrl)
        if (prefs.ownerKey.isNotBlank()) {
            builder.header("x-owner-key", prefs.ownerKey)
        }
        if (prefs.sessionToken.isNotBlank()) {
            builder.header("Authorization", "Bearer ${prefs.sessionToken}")
        }

        ownerSocket = apiClient.httpClient.newWebSocket(builder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                _ownerConnected.value = true
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching {
                    val msg = JSONObject(text)
                    val type = msg.optString("type")
                    when (type) {
                        "device_updated" -> {
                            msg.optJSONObject("device")?.let {
                                _ownerEvents.tryEmit(OwnerWsEvent.DeviceUpdated(EchoTraceApiClient.parseDeviceSnapshot(it)))
                            }
                        }
                        "device_created" -> {
                            msg.optJSONObject("device")?.let {
                                _ownerEvents.tryEmit(OwnerWsEvent.DeviceCreated(EchoTraceApiClient.parseDeviceSnapshot(it)))
                            }
                        }
                        "device_deleted" -> {
                            val devId = msg.optString("deviceId")
                            if (devId.isNotBlank()) {
                                _ownerEvents.tryEmit(OwnerWsEvent.DeviceDeleted(devId))
                            }
                        }
                        "finder_report" -> {
                            msg.optJSONObject("device")?.let {
                                val dev = EchoTraceApiClient.parseDeviceSnapshot(it)
                                _ownerEvents.tryEmit(OwnerWsEvent.DeviceUpdated(dev))
                                _ownerEvents.tryEmit(OwnerWsEvent.AlertToast("Good Samaritan drop-off alert for ${dev.name}!"))
                            }
                        }
                        "offline_alert", "escalation_alert" -> {
                            msg.optJSONObject("device")?.let {
                                val dev = EchoTraceApiClient.parseDeviceSnapshot(it)
                                _ownerEvents.tryEmit(OwnerWsEvent.DeviceUpdated(dev))
                                _ownerEvents.tryEmit(OwnerWsEvent.AlertToast("${dev.name}: ${type.replace('_', ' ')}"))
                            }
                        }
                    }
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                cleanupOwnerSocket(webSocket)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                cleanupOwnerSocket(webSocket)
            }
        })
    }

    @Synchronized
    fun disconnectOwner() {
        ownerSocket?.close(1000, "Owner closed")
        ownerSocket = null
        _ownerConnected.value = false
    }

    @Synchronized
    private fun cleanupOwnerSocket(socket: WebSocket) {
        if (ownerSocket === socket) {
            ownerSocket = null
            _ownerConnected.value = false
        }
    }
}
