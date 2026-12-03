package com.echotrace.tracker.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.echotrace.tracker.LocationAccessLevel
import com.echotrace.tracker.LocationPermissionUiState
import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.ui.ANDROID_READINESS_STEPS
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.StatusPill

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsModal(
    state: EchoTraceUiState,
    locationPermission: LocationPermissionUiState,
    viewModel: EchoTraceViewModel,
    onRequestPermissions: ((() -> Unit)?) -> Unit,
    onOpenAppSettings: () -> Unit,
    onDismiss: () -> Unit
) {
    var confirmClearAll by remember { mutableStateOf(false) }
    val scroll = rememberScrollState()
    val readinessDoneCount = ANDROID_READINESS_STEPS.count { state.checklistState[it.id] == true }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 24.dp)
                .heightIn(max = 680.dp),
            shape = RoundedCornerShape(16.dp),
            color = EchoColors.BgSurface,
            border = BorderStroke(1.dp, EchoColors.BorderStrong)
        ) {
            Column(
                modifier = Modifier
                    .padding(18.dp)
                    .verticalScroll(scroll),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.Top
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "App Permissions & Storage",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold,
                            color = EchoColors.TextPrimary
                        )
                        Text(
                            text = "Control GPS accuracy, Android permissions, and local storage preferences.",
                            style = MaterialTheme.typography.bodySmall,
                            color = EchoColors.TextSecondary
                        )
                    }
                    TextButton(onClick = onDismiss) {
                        Text("Close", color = EchoColors.Sky)
                    }
                }

                HorizontalDivider(color = EchoColors.BorderSubtle)

                // Location & Permissions Section
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(EchoColors.BgElevated, RoundedCornerShape(12.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "LOCATION & PERMISSIONS",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = EchoColors.TextSecondary
                        )
                        StatusPill(
                            text = when (locationPermission.accessLevel) {
                                LocationAccessLevel.PRECISE_GRANTED -> "PRECISE GPS"
                                LocationAccessLevel.COARSE_ONLY -> "APPROXIMATE"
                                LocationAccessLevel.DENIED -> "DENIED"
                            },
                            color = when (locationPermission.accessLevel) {
                                LocationAccessLevel.PRECISE_GRANTED -> EchoColors.Emerald
                                LocationAccessLevel.COARSE_ONLY -> EchoColors.Amber
                                LocationAccessLevel.DENIED -> EchoColors.Crimson
                            }
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "Post Notifications Permission",
                            style = MaterialTheme.typography.bodySmall,
                            color = EchoColors.TextSecondary
                        )
                        StatusPill(
                            text = if (locationPermission.notificationsGranted) "GRANTED" else "NOT GRANTED",
                            color = if (locationPermission.notificationsGranted) EchoColors.Emerald else EchoColors.Amber
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
                            Text(
                                text = "High-Accuracy Location (GPS)",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = EchoColors.TextPrimary
                            )
                            Text(
                                text = if (state.highAccuracyLocation) {
                                    "Uses GPS satellites (PRIORITY_HIGH_ACCURACY) with zero cache age."
                                } else {
                                    "Uses balanced Wi-Fi/cell location (PRIORITY_BALANCED_POWER_ACCURACY) to save battery and resolve indoor timeouts."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = EchoColors.TextSecondary
                            )
                        }
                        Switch(
                            checked = state.highAccuracyLocation,
                            onCheckedChange = { viewModel.setHighAccuracyLocation(it) }
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f).padding(end = 10.dp)) {
                            Text(
                                text = "Resume Guard on Reboot",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = EchoColors.TextPrimary
                            )
                            Text(
                                text = "Automatically resume foreground tracking after device reboot if consent is active.",
                                style = MaterialTheme.typography.bodySmall,
                                color = EchoColors.TextSecondary
                            )
                        }
                        Switch(
                            checked = state.autoStartOnBoot,
                            onCheckedChange = { viewModel.setAutoStartOnBoot(it) }
                        )
                    }

                    if (!locationPermission.denialMessage.isNullOrBlank()) {
                        Surface(
                            color = EchoColors.Amber.copy(alpha = 0.14f),
                            border = BorderStroke(1.dp, EchoColors.Amber.copy(alpha = 0.5f)),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text(
                                text = locationPermission.denialMessage,
                                modifier = Modifier.padding(10.dp),
                                style = MaterialTheme.typography.bodySmall,
                                color = EchoColors.TextPrimary
                            )
                        }
                    }

                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (!locationPermission.hasPreciseLocation || !locationPermission.notificationsGranted) {
                            Button(
                                onClick = { onRequestPermissions(null) },
                                colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Sky)
                            ) {
                                Text(
                                    text = if (locationPermission.accessLevel == LocationAccessLevel.COARSE_ONLY) {
                                        "Upgrade to Precise GPS"
                                    } else {
                                        "Request Permissions"
                                    },
                                    color = EchoColors.BgCanvas,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                        OutlinedButton(onClick = onOpenAppSettings) {
                            Text("Open Android App Settings", color = EchoColors.TextPrimary)
                        }
                    }
                }

                // Storage Preferences Section
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(EchoColors.BgElevated, RoundedCornerShape(12.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "STORAGE & DATA PREFERENCES",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = EchoColors.TextSecondary
                        )
                        StatusPill(
                            text = if (state.serverUrl == EchoTracePreferences.DEFAULT_SERVER_URL) "DEFAULT CONFIG" else "CUSTOMIZED",
                            color = EchoColors.Sky
                        )
                    }

                    Text(
                        text = "Server URL: ${state.serverUrl}\n" +
                            "Readiness Checklist: $readinessDoneCount / ${ANDROID_READINESS_STEPS.size} completed\n" +
                            "Offline Ping Buffer: ${state.serviceState.queuedOfflineCount} queued fix(es)\n" +
                            "Device Pairing: ${if (state.pairedDeviceId.isNotBlank()) state.pairedDeviceName.ifBlank { state.pairedDeviceId } else "Not paired"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = EchoColors.TextSecondary
                    )

                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Button(
                            onClick = {
                                confirmClearAll = false
                                viewModel.resetStoragePreferences(clearAllLocalData = false)
                            },
                            colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Amber)
                        ) {
                            Text(
                                text = "Reset Storage Preferences",
                                color = EchoColors.BgCanvas,
                                fontWeight = FontWeight.Bold
                            )
                        }

                        OutlinedButton(onClick = { confirmClearAll = true }) {
                            Text("Clear All Local Data", color = EchoColors.Crimson)
                        }
                    }

                    if (confirmClearAll) {
                        Surface(
                            color = EchoColors.Crimson.copy(alpha = 0.14f),
                            border = BorderStroke(1.dp, EchoColors.Crimson.copy(alpha = 0.55f)),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Column(
                                modifier = Modifier.padding(10.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(
                                    text = "This resets all preferences and also clears device pairing tokens, owner session, consent state, and buffered offline pings.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = EchoColors.TextPrimary
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        onClick = {
                                            confirmClearAll = false
                                            viewModel.resetStoragePreferences(clearAllLocalData = true)
                                            onDismiss()
                                        },
                                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                                    ) {
                                        Text("Confirm Clear All", color = EchoColors.TextPrimary, fontWeight = FontWeight.Bold)
                                    }
                                    OutlinedButton(onClick = { confirmClearAll = false }) {
                                        Text("Cancel", color = EchoColors.TextPrimary)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
