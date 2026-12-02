package com.echotrace.tracker.ui.screens

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoPanel
import com.echotrace.tracker.ui.theme.StatusPill
import com.echotrace.tracker.util.QrCodeRenderer

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun QrFinderScreen(
    state: EchoTraceUiState,
    viewModel: EchoTraceViewModel,
    onOpenMaps: (Double, Double) -> Unit
) {
    val scroll = rememberScrollState()
    val selected = state.selectedDevice
    val deviceName = selected?.name ?: state.pairedDeviceName.ifBlank { "My EchoTrace Phone" }
    val finderCode = selected?.finderCode ?: state.pairedFinderCode.ifBlank { "demo" }
    val finderUrl = "${state.serverUrl.trimEnd('/')}/found/$finderCode"
    val initialNote = selected?.ownerReturnNote ?: state.ownerReturnNote
    var noteInput by remember(initialNote) { mutableStateOf(initialNote) }

    var lookupCodeInput by remember { mutableStateOf(finderCode) }
    var finderNoteInput by remember { mutableStateOf("") }
    var finderContactInput by remember { mutableStateOf("") }
    var attachMyGps by remember { mutableStateOf(false) }

    val qrBitmap: Bitmap = remember(finderUrl) {
        QrCodeRenderer.generateQrBitmap(finderUrl, sizePx = 420)
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scroll)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        EchoPanel(
            title = "Lock-Screen QR \"Good Samaritan\" Card",
            subtitle = "Zero private data exposed — finders scan to send you a safe drop-off note or GPS pin.",
            badge = { StatusPill("PRIVACY ISOLATED", EchoColors.Emerald) }
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(EchoColors.BgElevated, RoundedCornerShape(16.dp))
                    .padding(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                StatusPill("LOST DEVICE RETURN CARD", EchoColors.Sky)
                Text(deviceName, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text(
                    noteInput.ifBlank { "If found, scan to notify the owner safely." },
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary,
                    textAlign = TextAlign.Center
                )
                Image(
                    bitmap = qrBitmap.asImageBitmap(),
                    contentDescription = "Lock Screen Return QR Code",
                    modifier = Modifier
                        .size(200.dp)
                        .background(androidx.compose.ui.graphics.Color.White, RoundedCornerShape(12.dp))
                        .padding(8.dp)
                )
                Text(
                    finderUrl,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = EchoColors.Sky,
                    textAlign = TextAlign.Center
                )
            }

            OutlinedTextField(
                value = noteInput,
                onValueChange = { noteInput = it },
                label = { Text("Custom Lock-Screen Return Note") },
                modifier = Modifier.fillMaxWidth()
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { viewModel.updateOwnerReturnNote(noteInput) }) {
                    Text("Save Return Note")
                }
                Button(
                    onClick = { viewModel.exportAndShareLockScreenCard(deviceName, noteInput, finderUrl) },
                    colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
                ) {
                    Text("Export Lock-Screen Card PNG", color = EchoColors.BgCanvas, fontWeight = FontWeight.Bold)
                }
                if (selected != null) {
                    OutlinedButton(onClick = { viewModel.rotateFinderCode() }) {
                        Text("Rotate Finder Code")
                    }
                }
            }
        }

        EchoPanel(
            title = "Finder Drop-Off Inbox",
            subtitle = "Real-time notifications from finders who scanned your QR card",
            badge = { StatusPill("${selected?.finderReports?.size ?: 0} REPORTS", EchoColors.Emerald) }
        ) {
            val reports = selected?.finderReports.orEmpty()
            if (reports.isEmpty()) {
                Text(
                    "No finder reports yet. Use Field Scenario Simulator → Finder Pin to test safely.",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary
                )
            } else {
                reports.forEach { rep ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(EchoColors.BgElevated, RoundedCornerShape(10.dp))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Text(rep.finderNote, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
                        if (!rep.contactHint.isNullOrBlank()) {
                            Text("Contact hint: ${rep.contactHint}", style = MaterialTheme.typography.bodySmall, color = EchoColors.Sky)
                        }
                        if (!rep.addressLabel.isNullOrBlank()) {
                            Text("Pickup area: ${rep.addressLabel}", style = MaterialTheme.typography.bodySmall, color = EchoColors.TextSecondary)
                        }
                        if (rep.lat != null && rep.lng != null) {
                            OutlinedButton(onClick = { onOpenMaps(rep.lat, rep.lng) }) {
                                Text("Open Pickup Pin (${"%.4f".format(rep.lat)}, ${"%.4f".format(rep.lng)})")
                            }
                        }
                    }
                }
            }
        }

        EchoPanel(
            title = "Good Samaritan Finder Submission",
            subtitle = "Submit a safe drop-off report on behalf of any found EchoTrace card code"
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = lookupCodeInput,
                    onValueChange = { lookupCodeInput = it },
                    label = { Text("Finder Code or /found/... URL") },
                    singleLine = true,
                    modifier = Modifier.weight(1f)
                )
                OutlinedButton(onClick = { viewModel.lookupFinderCard(lookupCodeInput) }) {
                    Text("Lookup")
                }
            }

            state.finderLookupCard?.let { card ->
                Text(
                    "Registered Card: ${card.deviceLabel} (${card.platform}) — \"${card.ownerReturnNote}\"",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.Sky
                )
            }

            OutlinedTextField(
                value = finderNoteInput,
                onValueChange = { finderNoteInput = it },
                label = { Text("Where can the owner pick up the phone?") },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = finderContactInput,
                onValueChange = { finderContactInput = it },
                label = { Text("Optional Safe Contact Hint (e.g. Front Desk Ext 104)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = attachMyGps, onCheckedChange = { attachMyGps = it })
                Text(
                    "Attach latest local GPS fix if available",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary
                )
            }
            Button(
                onClick = {
                    viewModel.submitFinderReport(lookupCodeInput, finderNoteInput, finderContactInput, attachMyGps)
                    finderNoteInput = ""
                    finderContactInput = ""
                },
                colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
            ) {
                Text("Notify Owner Safely", color = EchoColors.BgCanvas, fontWeight = FontWeight.Bold)
            }
        }
    }
}
