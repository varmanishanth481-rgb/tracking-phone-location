package com.echotrace.tracker.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.echotrace.tracker.LocationAccessLevel
import com.echotrace.tracker.LocationPermissionUiState
import com.echotrace.tracker.RetentionMode
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoPanel
import com.echotrace.tracker.ui.theme.KpiTile
import com.echotrace.tracker.ui.theme.StatusPill
import java.text.DateFormat
import java.util.Date

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BeaconGuardScreen(
    state: EchoTraceUiState,
    viewModel: EchoTraceViewModel,
    locationPermission: LocationPermissionUiState,
    onRequestPermissions: ((() -> Unit)?) -> Unit,
    onOpenAppSettings: () -> Unit,
    onOpenSettingsModal: () -> Unit = {},
    onOpenMaps: (Double, Double) -> Unit
) {
    val scroll = rememberScrollState()
    var serverInput by remember(state.serverUrl) { mutableStateOf(state.serverUrl) }
    var ownerKeyInput by remember(state.ownerKey) { mutableStateOf(state.ownerKey) }
    var pairingLinkInput by remember { mutableStateOf("") }
    var manualDeviceId by remember(state.pairedDeviceId) { mutableStateOf(state.pairedDeviceId) }
    var manualBeaconToken by remember(state.pairedBeaconToken) { mutableStateOf(state.pairedBeaconToken) }
    var newPhoneName by remember { mutableStateOf("My Android Phone") }
    var consentChecked by remember(state.consentAccepted) { mutableStateOf(state.consentAccepted) }
    var selectedRetention by remember(state.retentionMode) { mutableStateOf(state.retentionMode) }
    var selectedInterval by remember(state.intervalSeconds) { mutableStateOf(state.intervalSeconds) }
    var showPairingEditor by remember(state.pairedDeviceId) { mutableStateOf(state.pairedDeviceId.isBlank()) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scroll)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        if (!locationPermission.hasPreciseLocation && (state.highAccuracyLocation || locationPermission.accessLevel == LocationAccessLevel.DENIED)) {
            val isBlocked = locationPermission.accessLevel == LocationAccessLevel.DENIED
            val bannerColor = if (isBlocked && locationPermission.permanentlyDenied) EchoColors.Crimson else EchoColors.Amber
            Surface(
                color = bannerColor.copy(alpha = 0.14f),
                border = BorderStroke(1.dp, bannerColor.copy(alpha = 0.55f)),
                shape = RoundedCornerShape(12.dp)
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = when (locationPermission.accessLevel) {
                            LocationAccessLevel.COARSE_ONLY -> "Precise GPS Location Recommended"
                            LocationAccessLevel.DENIED -> if (locationPermission.permanentlyDenied) {
                                "Location Permission Blocked in Settings"
                            } else {
                                "Precise Location & Notification Permissions Required"
                            }
                            LocationAccessLevel.PRECISE_GRANTED -> ""
                        },
                        fontWeight = FontWeight.Bold,
                        color = bannerColor
                    )
                    Text(
                        text = locationPermission.denialMessage
                            ?: "EchoTrace only accesses GPS after your explicit consent and runtime permission.",
                        style = MaterialTheme.typography.bodySmall,
                        color = EchoColors.TextPrimary
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (!locationPermission.permanentlyDenied) {
                            Button(
                                onClick = { onRequestPermissions(null) },
                                colors = ButtonDefaults.buttonColors(containerColor = bannerColor)
                            ) {
                                Text(
                                    text = if (locationPermission.accessLevel == LocationAccessLevel.COARSE_ONLY) {
                                        "Enable Precise GPS"
                                    } else {
                                        "Grant Android Permissions"
                                    },
                                    color = EchoColors.BgCanvas,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                        if (locationPermission.permanentlyDenied || locationPermission.accessLevel == LocationAccessLevel.COARSE_ONLY) {
                            OutlinedButton(onClick = onOpenAppSettings) {
                                Text("Open App Settings", color = EchoColors.TextPrimary)
                            }
                        }
                        OutlinedButton(onClick = onOpenSettingsModal) {
                            Text("Manage Permissions", color = EchoColors.TextPrimary)
                        }
                    }
                }
            }
        }

        if (state.serviceState.isRinging || !state.serviceState.lastCommandTitle.isNullOrBlank()) {
            Surface(
                color = if (state.serviceState.isRinging) EchoColors.Crimson.copy(alpha = 0.18f) else EchoColors.Sky.copy(alpha = 0.14f),
                border = BorderStroke(1.dp, if (state.serviceState.isRinging) EchoColors.Crimson else EchoColors.Sky),
                shape = RoundedCornerShape(12.dp)
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = state.serviceState.lastCommandTitle ?: "Recovery Alert",
                        fontWeight = FontWeight.Bold,
                        color = if (state.serviceState.isRinging) EchoColors.Crimson else EchoColors.Sky
                    )
                    if (!state.serviceState.lastCommandBody.isNullOrBlank()) {
                        Text(state.serviceState.lastCommandBody, color = EchoColors.TextPrimary, style = MaterialTheme.typography.bodySmall)
                    }
                    if (state.serviceState.isRinging) {
                        Button(
                            onClick = { viewModel.stopRecoveryAlarm() },
                            colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                        ) {
                            Text("Stop Recovery Alarm", color = EchoColors.TextPrimary, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }

        // Server & Pairing Panel
        EchoPanel(
            title = "EchoTrace Command Center Link",
            subtitle = if (state.pairedDeviceId.isNotBlank()) "Paired: ${state.pairedDeviceName.ifBlank { state.pairedDeviceId }}" else "Connect to your local or LAN EchoTrace Server",
            badge = {
                StatusPill(
                    text = when (state.serverReachable) {
                        true -> if (state.serviceState.wsConnected) "WS LIVE" else "CONNECTED"
                        false -> "OFFLINE"
                        null -> "CHECKING"
                    },
                    color = when (state.serverReachable) {
                        true -> EchoColors.Emerald
                        false -> EchoColors.Amber
                        null -> EchoColors.Sky
                    }
                )
            }
        ) {
            OutlinedTextField(
                value = serverInput,
                onValueChange = { serverInput = it },
                label = { Text("Server Base URL (10.0.2.2 for Emulator, LAN IP for Phone)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = ownerKeyInput,
                onValueChange = { ownerKeyInput = it },
                label = { Text("Optional x-owner-key (if server requires remote auth)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { viewModel.updateServerConfig(serverInput, ownerKeyInput) }) {
                    Text("Save & Connect")
                }
                OutlinedButton(onClick = { showPairingEditor = !showPairingEditor }) {
                    Text(if (showPairingEditor) "Hide Pairing" else "Pair / Register Phone")
                }
            }

            if (showPairingEditor) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(EchoColors.BgElevated, RoundedCornerShape(10.dp))
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text("Quick Register This Phone", fontWeight = FontWeight.SemiBold, color = EchoColors.Sky)
                    OutlinedTextField(
                        value = newPhoneName,
                        onValueChange = { newPhoneName = it },
                        label = { Text("Device Nickname") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Button(
                        onClick = { viewModel.registerAndPairThisPhone(newPhoneName, selectedRetention) },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
                    ) {
                        Text("Create Vault & Pair This Device", color = EchoColors.BgCanvas, fontWeight = FontWeight.Bold)
                    }

                    Spacer(Modifier.height(4.dp))
                    Text("Or Pair Existing Device / QR Link", fontWeight = FontWeight.SemiBold, color = EchoColors.TextSecondary)
                    OutlinedTextField(
                        value = pairingLinkInput,
                        onValueChange = { pairingLinkInput = it },
                        label = { Text("Paste Pairing URL (/beacon?id=...&token=...)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = manualDeviceId,
                            onValueChange = { manualDeviceId = it },
                            label = { Text("Device ID") },
                            singleLine = true,
                            modifier = Modifier.weight(1f)
                        )
                        OutlinedTextField(
                            value = manualBeaconToken,
                            onValueChange = { manualBeaconToken = it },
                            label = { Text("Beacon Token") },
                            singleLine = true,
                            modifier = Modifier.weight(1f)
                        )
                    }
                    Button(onClick = { viewModel.pairFromLinkOrManual(pairingLinkInput, manualDeviceId, manualBeaconToken) }) {
                        Text("Connect Beacon")
                    }
                }
            }
        }

        // Explicit Informed Consent Gate
        EchoPanel(
            title = "Explicit Recovery Consent",
            subtitle = "Transparent foreground service — never collects silently.",
            badge = {
                StatusPill(
                    text = if (state.consentAccepted) "ACTIVE" else "REQUIRED",
                    color = if (state.consentAccepted) EchoColors.Emerald else EchoColors.Indigo
                )
            }
        ) {
            Text(
                "• Shares WGS84 coordinates, speed, bearing & battery % while active.\n" +
                    "• Triggers one high-accuracy Last-Gasp SOS fix on low battery.\n" +
                    "• Buffers offline fixes (up to 50) for atomic batch sync.\n" +
                    "• You can pause, revoke consent, or erase all history anytime.",
                style = MaterialTheme.typography.bodySmall,
                color = EchoColors.TextSecondary
            )

            Text("Privacy Retention Mode", style = MaterialTheme.typography.labelMedium, color = EchoColors.TextPrimary)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    selected = selectedRetention == RetentionMode.TRAIL_24H,
                    onClick = { selectedRetention = RetentionMode.TRAIL_24H },
                    label = { Text("24h Short Trail") }
                )
                FilterChip(
                    selected = selectedRetention == RetentionMode.CURRENT_ONLY,
                    onClick = { selectedRetention = RetentionMode.CURRENT_ONLY },
                    label = { Text("Current Point Only") }
                )
            }

            Text("Heartbeat Interval", style = MaterialTheme.typography.labelMedium, color = EchoColors.TextPrimary)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(60 to "1 min", 300 to "5 min (Balanced)", 900 to "15 min").forEach { (sec, label) ->
                    FilterChip(
                        selected = selectedInterval == sec,
                        onClick = { selectedInterval = sec },
                        label = { Text(label) }
                    )
                }
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { consentChecked = !consentChecked }
            ) {
                Checkbox(
                    checked = consentChecked,
                    onCheckedChange = { consentChecked = it },
                    colors = CheckboxDefaults.colors(checkedColor = EchoColors.Emerald)
                )
                Text(
                    "I am the authorized owner of this device and explicitly consent to share location with my EchoTrace Recovery Vault.",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextPrimary
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Resume guard automatically on reboot", style = MaterialTheme.typography.bodySmall, color = EchoColors.TextSecondary)
                Switch(
                    checked = state.autoStartOnBoot,
                    onCheckedChange = { viewModel.setAutoStartOnBoot(it) }
                )
            }

            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        if (!locationPermission.hasAnyLocation) {
                            onRequestPermissions {
                                viewModel.grantConsentAndStartBeacon(selectedRetention, selectedInterval)
                            }
                        } else {
                            viewModel.grantConsentAndStartBeacon(selectedRetention, selectedInterval)
                        }
                    },
                    enabled = consentChecked,
                    colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
                ) {
                    Text(
                        if (state.serviceState.isRunning) "Update & Restart Guard" else "Accept Consent & Start Guard",
                        color = EchoColors.BgCanvas,
                        fontWeight = FontWeight.Bold
                    )
                }

                if (state.consentAccepted || state.serviceState.isRunning) {
                    OutlinedButton(onClick = {
                        consentChecked = false
                        viewModel.revokeConsentAndStopBeacon()
                    }) {
                        Text("Stop & Revoke Consent", color = EchoColors.Amber)
                    }
                }
            }

            if (state.consentAcceptedAtMs > 0L) {
                Text(
                    "Last consented: ${DateFormat.getDateTimeInstance().format(Date(state.consentAcceptedAtMs))}",
                    style = MaterialTheme.typography.labelSmall,
                    color = EchoColors.TextSecondary
                )
            }
        }

        // Live Service Controls & Telemetry Snapshot
        EchoPanel(
            title = "Live Beacon Telemetry & SOS",
            subtitle = if (state.serviceState.highFreqSosMode) "30s High-Frequency SOS Mode Active" else "Foreground Service Status",
            badge = {
                StatusPill(
                    text = if (state.serviceState.isRunning) "RUNNING" else "STOPPED",
                    color = if (state.serviceState.isRunning) EchoColors.Emerald else EchoColors.TextSecondary
                )
            }
        ) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        if (!locationPermission.hasAnyLocation) {
                            onRequestPermissions { viewModel.sendManualCheckin() }
                        } else {
                            viewModel.sendManualCheckin()
                        }
                    },
                    enabled = state.consentAccepted
                ) {
                    Text("Send GPS Check-In Now")
                }
                Button(
                    onClick = {
                        if (!locationPermission.hasAnyLocation) {
                            onRequestPermissions { viewModel.triggerLastGaspSos() }
                        } else {
                            viewModel.triggerLastGaspSos()
                        }
                    },
                    enabled = state.consentAccepted,
                    colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                ) {
                    Text("Send Last-Gasp SOS", color = EchoColors.TextPrimary)
                }
                if (state.serviceState.queuedOfflineCount > 0) {
                    OutlinedButton(onClick = { viewModel.flushOfflineQueue() }) {
                        Text("Sync ${state.serviceState.queuedOfflineCount} Buffered")
                    }
                }
            }

            val live = state.serviceState
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                KpiTile(
                    label = "Coordinates",
                    value = if (live.lastLat != null && live.lastLng != null) {
                        "${"%.5f".format(live.lastLat)}, ${"%.5f".format(live.lastLng)}"
                    } else "Waiting for fix...",
                    modifier = Modifier.weight(1f)
                )
                KpiTile(
                    label = "Battery / Event",
                    value = "${live.batteryPct?.let { "$it%" } ?: "--"}${if (live.isCharging) " ⚡" else ""} • ${live.lastEventType ?: "idle"}",
                    modifier = Modifier.weight(1f)
                )
            }

            if (!live.lastAddress.isNullOrBlank()) {
                Text(
                    live.lastAddress,
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextPrimary
                )
            }
            if (live.lastLat != null && live.lastLng != null) {
                OutlinedButton(onClick = { onOpenMaps(live.lastLat, live.lastLng) }) {
                    Text("Open Current Coordinates in Maps")
                }
            }
            if (!live.lastError.isNullOrBlank()) {
                Text(live.lastError, style = MaterialTheme.typography.bodySmall, color = EchoColors.Amber)
            }
        }

        // Optional Firebase Auth / Firestore Status
        EchoPanel(
            title = "Optional Firebase Cloud Sync",
            subtitle = "Mirrors LocationTrackerService fixes to users/{uid}/last_location/current",
            badge = {
                StatusPill(
                    text = if (state.firebaseConfigured) {
                        if (state.firebaseUid != null) "SIGNED IN" else "READY"
                    } else "NOT CONFIGURED",
                    color = if (state.firebaseConfigured) EchoColors.Emerald else EchoColors.TextSecondary
                )
            }
        ) {
            if (!state.firebaseConfigured) {
                Text(
                    "Running in self-hosted EchoTrace mode (no google-services.json required). To also sync to Cloud Firestore, add google-services.json in android/app/ and deploy firebase/firestore.rules.",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary
                )
            } else {
                Text(
                    "Firebase UID: ${state.firebaseUid ?: "Not signed in"}",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = EchoColors.TextPrimary
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (state.firebaseUid == null) {
                        Button(onClick = { viewModel.signInFirebaseAnonymously() }) {
                            Text("Sign In Anonymously")
                        }
                    } else {
                        OutlinedButton(onClick = { viewModel.signOutFirebase() }) {
                            Text("Sign Out")
                        }
                    }
                }
            }
        }
    }
}
