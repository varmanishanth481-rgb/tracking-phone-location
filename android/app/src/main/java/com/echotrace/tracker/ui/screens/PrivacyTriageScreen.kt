package com.echotrace.tracker.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.echotrace.tracker.RetentionMode
import com.echotrace.tracker.ui.ANDROID_READINESS_STEPS
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoPanel
import com.echotrace.tracker.ui.theme.StatusPill

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PrivacyTriageScreen(
    state: EchoTraceUiState,
    viewModel: EchoTraceViewModel,
    onOpenSettingsModal: () -> Unit = {}
) {
    val scroll = rememberScrollState()
    val device = state.selectedDevice
    val readyCount = ANDROID_READINESS_STEPS.count { state.checklistState[it.id] == true }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scroll)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        EchoPanel(
            title = "Owner Account & Session",
            subtitle = state.currentUser?.let {
                val label = it.displayName ?: it.username
                val extra = if (!it.displayName.isNullOrBlank() && it.displayName != it.username) " (${it.username})" else ""
                "Signed in as $label$extra"
            } ?: "Authenticated owner session",
            badge = {
                StatusPill(
                    text = state.authMode ?: "ACTIVE",
                    color = EchoColors.Emerald
                )
            }
        ) {
            val userEmail = state.currentUser?.email
            if (!userEmail.isNullOrBlank()) {
                Text(
                    "Email: $userEmail",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary
                )
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onOpenSettingsModal) {
                    Text("Permissions & Storage Settings", color = EchoColors.Sky)
                }
                if (state.authMode != "loopback") {
                    OutlinedButton(onClick = { viewModel.logoutOwnerAccount() }) {
                        Text("Sign Out", color = EchoColors.Amber)
                    }
                }
            }
        }

        EchoPanel(
            title = "GDPR / CCPA Privacy Vault & Exports",
            subtitle = if (device != null) "Managing ${device.name}" else "Select a device in Owner Radar to export or erase",
            badge = {
                StatusPill(
                    text = if (device?.consentAccepted == true || state.consentAccepted) "CONSENT ACTIVE" else "CONSENT OFF",
                    color = if (device?.consentAccepted == true || state.consentAccepted) EchoColors.Emerald else EchoColors.Amber
                )
            }
        ) {
            Text("Data Minimization Retention Policy", style = MaterialTheme.typography.labelMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    selected = (device?.retentionMode ?: state.retentionMode) == RetentionMode.TRAIL_24H,
                    onClick = { viewModel.updateRetentionPolicy(RetentionMode.TRAIL_24H) },
                    label = { Text("24h Auto-Pruned Trail") }
                )
                FilterChip(
                    selected = (device?.retentionMode ?: state.retentionMode) == RetentionMode.CURRENT_ONLY,
                    onClick = { viewModel.updateRetentionPolicy(RetentionMode.CURRENT_ONLY) },
                    label = { Text("Current Point Only") }
                )
            }

            if (device != null) {
                Text("Export Encrypted Vault Bundle", style = MaterialTheme.typography.labelMedium)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { viewModel.exportAndShareData("json") }) { Text("GDPR JSON") }
                    OutlinedButton(onClick = { viewModel.exportAndShareData("geojson") }) { Text("GeoJSON") }
                    OutlinedButton(onClick = { viewModel.exportAndShareData("gpx") }) { Text("GPX 1.1") }
                    OutlinedButton(onClick = { viewModel.exportAndShareData("csv") }) { Text("CSV") }
                }

                Text("Security & Hard Erasure", style = MaterialTheme.typography.labelMedium)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { viewModel.rotateBeaconToken() }) { Text("Rotate Token") }
                    Button(
                        onClick = { viewModel.rekeyVault() },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Amber)
                    ) { Text("Re-Key AES-256", color = EchoColors.BgCanvas) }
                    Button(
                        onClick = { viewModel.eraseHistory() },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                    ) { Text("Erase History", color = EchoColors.TextPrimary) }
                    OutlinedButton(onClick = { viewModel.deleteSelectedDevice() }) {
                        Text("Delete Device", color = EchoColors.Crimson)
                    }
                }
            }

            if (state.firebaseConfigured && state.firebaseUid != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { viewModel.exportFirebaseBundle() }) { Text("Export Firestore JSON") }
                    OutlinedButton(onClick = { viewModel.eraseFirebaseHistory() }) {
                        Text("Erase Firestore Data", color = EchoColors.Crimson)
                    }
                }
            }
        }

        if (device != null) {
            EchoPanel(
                title = "Tamper-Evident SHA-256 Audit Chain",
                subtitle = "Every consent, SOS, geofence breach & token rotation is hash-chained",
                badge = {
                    Button(onClick = { viewModel.verifyAuditChain() }) { Text("Verify Chain") }
                }
            ) {
                state.auditVerification?.let { res ->
                    Surface(
                        color = (if (res.valid) EchoColors.Emerald else EchoColors.Crimson).copy(alpha = 0.14f),
                        border = BorderStroke(1.dp, if (res.valid) EchoColors.Emerald else EchoColors.Crimson),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Text(
                            text = if (res.valid) {
                                "VERIFIED VALID: ${res.totalEntries} SHA-256 entries • head #${res.headHash?.take(12)}"
                            } else {
                                "INTEGRITY FAILURE at index ${res.brokenIndex}: ${res.reason}"
                            },
                            modifier = Modifier.padding(10.dp),
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                }

                device.auditLog.take(8).forEach { entry ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(EchoColors.BgElevated, RoundedCornerShape(8.dp))
                            .padding(8.dp)
                    ) {
                        Text(
                            "${entry.action} • #${entry.entryHash.take(10)}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = EchoColors.Sky
                        )
                        Text(entry.detail, style = MaterialTheme.typography.bodySmall, color = EchoColors.TextPrimary)
                    }
                }
            }
        }

        EchoPanel(
            title = "SQLite WAL Vault & Server Metrics",
            subtitle = "Encrypted storage engine & watchdog sweeps",
            badge = {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedButton(onClick = { viewModel.refreshMetrics() }) { Text("Refresh") }
                    Button(onClick = { viewModel.createServerBackup() }) { Text("Backup") }
                }
            }
        ) {
            val m = state.metricsSummary
            if (m == null) {
                Text("Tap Refresh to load server database, geocode cache & WebSocket telemetry.", style = MaterialTheme.typography.bodySmall, color = EchoColors.TextSecondary)
            } else {
                Text(
                    "Engine: ${m.storageEngine} (${m.journalMode}) • DB: ${m.dbSizeBytes / 1024} KB\n" +
                        "Devices: ${m.devicesCount} • Points: ${m.locationPointsCount} • Geofences: ${m.geofencesCount} • Shares: ${m.emergencySharesCount}\n" +
                        "Geocode Cache Hits/Misses: ${m.geocodeCacheHits}/${m.geocodeCacheMisses} • WS Clients: ${m.totalWsConnections} • Watchdog Sweeps: ${m.watchdogSweeps}",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextPrimary
                )
            }
        }

        EchoPanel(
            title = "Android Find My Readiness & Triage",
            subtitle = "Pre-loss hardening checklist saved locally on your phone",
            badge = { StatusPill("$readyCount / ${ANDROID_READINESS_STEPS.size} READY", EchoColors.Emerald) }
        ) {
            ANDROID_READINESS_STEPS.forEach { step ->
                val checked = state.checklistState[step.id] == true
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(EchoColors.BgElevated, RoundedCornerShape(10.dp))
                        .clickable { viewModel.toggleChecklistStep(step.id, !checked) }
                        .padding(8.dp),
                    verticalAlignment = Alignment.Top
                ) {
                    Checkbox(
                        checked = checked,
                        onCheckedChange = { viewModel.toggleChecklistStep(step.id, it) }
                    )
                    Column(modifier = Modifier.padding(top = 4.dp)) {
                        Text(step.title, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall)
                        Text(step.detail, style = MaterialTheme.typography.labelSmall, color = EchoColors.TextSecondary)
                    }
                }
            }
        }
    }
}
