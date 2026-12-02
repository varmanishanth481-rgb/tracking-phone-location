package com.echotrace.tracker.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.echotrace.tracker.RetentionMode
import com.echotrace.tracker.data.DeviceSnapshot
import com.echotrace.tracker.data.LocationFix
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoPanel
import com.echotrace.tracker.ui.theme.KpiTile
import com.echotrace.tracker.ui.theme.StatusPill
import com.echotrace.tracker.ui.theme.statusColorFor
import kotlin.math.cos
import kotlin.math.max

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OwnerRadarScreen(
    state: EchoTraceUiState,
    viewModel: EchoTraceViewModel,
    onOpenMaps: (Double, Double) -> Unit
) {
    val scroll = rememberScrollState()
    val device = state.selectedDevice
    val activeLoc = state.firestorePreviewFix ?: device?.lastLocation

    var showNewDeviceDialog by remember { mutableStateOf(false) }
    var lockMsgInput by remember { mutableStateOf("") }
    var gfNameInput by remember { mutableStateOf("Home Safe Zone") }
    var gfRadiusInput by remember { mutableStateOf("300") }
    var shareLabelInput by remember { mutableStateOf("Trusted Contact") }
    var sharePinInput by remember { mutableStateOf("") }
    var watchTokenInput by remember { mutableStateOf("") }
    var watchPinInput by remember { mutableStateOf("") }

    var fsProjectId by remember(state.fsProjectId) { mutableStateOf(state.fsProjectId) }
    var fsUid by remember(state.fsUid) { mutableStateOf(state.fsUid) }
    var fsApiKey by remember(state.fsApiKey) { mutableStateOf(state.fsApiKey) }
    var fsIdToken by remember(state.fsIdToken) { mutableStateOf(state.fsIdToken) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scroll)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        // Device Selector Rail
        EchoPanel(
            title = "Protected Devices (${state.devices.size})",
            subtitle = if (state.ownerWsConnected) "Live /ws/owner telemetry stream active" else "Tap Refresh to sync command center",
            badge = {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedButton(onClick = { viewModel.refreshServerAndDevices() }) {
                        Text("Sync")
                    }
                    Button(onClick = { showNewDeviceDialog = true }) {
                        Text("+ New")
                    }
                }
            }
        ) {
            if (state.devices.isEmpty()) {
                Text(
                    "No devices in your personal vault yet. Register a device or load a demo simulator to test radar & SOS.",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextSecondary
                )
                Button(
                    onClick = { viewModel.createDemoDeviceForOwner() },
                    colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
                ) {
                    Text("Load Demo Simulator Device", color = EchoColors.BgCanvas, fontWeight = FontWeight.Bold)
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    state.devices.forEach { d ->
                        FilterChip(
                            selected = d.id == device?.id,
                            onClick = { viewModel.selectDevice(d.id) },
                            label = {
                                Text("${d.name} (${d.status.replace('_', ' ')})")
                            }
                        )
                    }
                }
            }
        }

        if (device != null) {
            // KPI Row & Pair Shortcut
            EchoPanel(
                title = device.name,
                subtitle = "${device.platform.uppercase()}${if (device.isDemo) " • SIMULATOR" else ""}${if (device.wsConnected) " • WS ONLINE" else ""}",
                badge = { StatusPill(device.status) }
            ) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    KpiTile(
                        label = "Battery / Event",
                        value = "${activeLoc?.batteryPct?.let { "$it%" } ?: "--"} • ${activeLoc?.eventType ?: "none"}",
                        modifier = Modifier.weight(1f)
                    )
                    KpiTile(
                        label = "Coordinates",
                        value = activeLoc?.let { "${"%.5f".format(it.lat)}, ${"%.5f".format(it.lng)}" } ?: "No fix",
                        modifier = Modifier.weight(1f)
                    )
                }

                Text(
                    text = activeLoc?.address?.formattedAddress ?: "Awaiting location beacon...",
                    style = MaterialTheme.typography.bodySmall,
                    color = EchoColors.TextPrimary
                )

                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (activeLoc != null) {
                        Button(onClick = { onOpenMaps(activeLoc.lat, activeLoc.lng) }) {
                            Text("Open in Maps")
                        }
                    }
                    OutlinedButton(onClick = { viewModel.pairExistingDevice(device) }) {
                        Text(if (state.pairedDeviceId == device.id) "Paired to This Phone" else "Pair This Phone as Beacon")
                    }
                }
            }

            // Tactical Recovery Radar Canvas
            EchoPanel(
                title = "Tactical Recovery Radar",
                subtitle = "Breadcrumbs, Safe Zones, Dead-Reckoning Cones & Finder Drop-Off Pins",
                badge = {
                    val zone = device.recoveryZone
                    StatusPill(
                        text = if (zone?.active == true) zone.mobilityMode else "STANDBY",
                        color = if (zone?.active == true) EchoColors.Amber else EchoColors.Sky
                    )
                }
            ) {
                TacticalRadarCanvas(device = device, overrideFix = state.firestorePreviewFix)

                val rz = device.recoveryZone
                if (rz != null) {
                    Text(rz.summary, style = MaterialTheme.typography.bodySmall, color = EchoColors.TextPrimary)
                    Text(
                        "Speed: ${rz.estimatedSpeedKmh} km/h • Bearing: ${rz.compassDirection} • Radius: ${rz.searchRadiusMeters}m",
                        style = MaterialTheme.typography.labelSmall,
                        color = EchoColors.TextSecondary
                    )
                }

                val intel = device.intelligence
                if (intel != null && intel.hotspots.isNotEmpty()) {
                    Text(
                        "Dwell Hotspots: " + intel.hotspots.joinToString(" | ") { "${it.label} (${it.dwellMinutes}m)" },
                        style = MaterialTheme.typography.labelSmall,
                        color = EchoColors.Sky
                    )
                }
            }

            // Remote Commands Panel
            EchoPanel(
                title = "Bidirectional Remote Commands",
                subtitle = "Delivered instantly over /ws/beacon or queued for next ping"
            ) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = { viewModel.sendRemoteCommand("ring", "Owner triggered recovery ring alarm!") },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                    ) { Text("Ring Alarm", color = EchoColors.TextPrimary) }

                    Button(
                        onClick = { viewModel.sendRemoteCommand("high_freq_sos") },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Amber)
                    ) { Text("30s SOS Mode", color = EchoColors.BgCanvas) }

                    OutlinedButton(onClick = { viewModel.sendRemoteCommand("request_checkin") }) {
                        Text("Check-In")
                    }
                    OutlinedButton(onClick = { viewModel.sendRemoteCommand("normal_mode") }) {
                        Text("Balanced Mode")
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = lockMsgInput,
                        onValueChange = { lockMsgInput = it },
                        label = { Text("Push Lock Message to Beacon") },
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    Button(
                        onClick = {
                            if (lockMsgInput.isNotBlank()) {
                                viewModel.sendRemoteCommand("lock_message", lockMsgInput)
                                lockMsgInput = ""
                            }
                        }
                    ) { Text("Send") }
                }

                device.commands.take(4).forEach { cmd ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(EchoColors.BgElevated, RoundedCornerShape(8.dp))
                            .padding(8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(cmd.commandType, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall)
                            if (!cmd.message.isNullOrBlank()) {
                                Text(cmd.message, style = MaterialTheme.typography.labelSmall, color = EchoColors.TextSecondary)
                            }
                        }
                        StatusPill(cmd.status)
                    }
                }
            }

            // Safe-Zone Geofences & Anomalies
            EchoPanel(
                title = "Safe-Zone Geofences & Anomalies",
                subtitle = "Alerts fire when device exits a safe perimeter or teleports implausibly"
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = gfNameInput,
                        onValueChange = { gfNameInput = it },
                        label = { Text("Zone Name") },
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    OutlinedTextField(
                        value = gfRadiusInput,
                        onValueChange = { gfRadiusInput = it },
                        label = { Text("Meters") },
                        singleLine = true,
                        modifier = Modifier.weight(0.55f)
                    )
                }
                Button(onClick = {
                    val r = gfRadiusInput.toIntOrNull()?.coerceIn(25, 50_000) ?: 300
                    viewModel.addSafeZoneAtCurrentFix(gfNameInput, r)
                }) {
                    Text("Add Safe Zone at Current Fix")
                }

                device.geofences.forEach { gf ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(EchoColors.BgElevated, RoundedCornerShape(8.dp))
                            .padding(8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("${gf.name} (${gf.radiusMeters}m)", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall)
                            Text("State: ${gf.lastState}", style = MaterialTheme.typography.labelSmall, color = EchoColors.TextSecondary)
                        }
                        TextButton(onClick = { viewModel.deleteGeofence(gf.id) }) {
                            Text("Remove", color = EchoColors.Crimson)
                        }
                    }
                }

                device.anomalies.take(4).forEach { anm ->
                    Surface(
                        color = statusColorFor(anm.severity).copy(alpha = 0.12f),
                        border = BorderStroke(1.dp, statusColorFor(anm.severity).copy(alpha = 0.4f)),
                        shape = RoundedCornerShape(8.dp)
                    ) {
                        Text(
                            text = "[${anm.severity.uppercase()}] ${anm.summary}",
                            modifier = Modifier.padding(8.dp),
                            style = MaterialTheme.typography.bodySmall,
                            color = EchoColors.TextPrimary
                        )
                    }
                }
            }

            // Field Scenario Simulator
            EchoPanel(
                title = "Field Scenario Simulator",
                subtitle = "Safely test movement trails, 4% Last-Gasp SOS, offline cone, and Finder QR drop-off"
            ) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { viewModel.simulateScenario("step_move") }) { Text("1. Move Ping") }
                    Button(
                        onClick = { viewModel.simulateScenario("last_gasp_sos") },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Crimson)
                    ) { Text("2. 4% SOS", color = EchoColors.TextPrimary) }
                    Button(
                        onClick = { viewModel.simulateScenario("go_offline") },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Amber)
                    ) { Text("3. Drop Offline", color = EchoColors.BgCanvas) }
                    Button(
                        onClick = { viewModel.simulateScenario("finder_dropoff") },
                        colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald)
                    ) { Text("4. Finder Pin", color = EchoColors.BgCanvas) }
                    if (device.isDemo) {
                        OutlinedButton(onClick = { viewModel.simulateScenario("reset_demo") }) { Text("Reset Demo") }
                    }
                }
            }

            // Emergency Responder Share Links
            EchoPanel(
                title = "Emergency Responder Share Links",
                subtitle = "Create scoped, expiring, optionally PIN-locked /watch/:token links"
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = shareLabelInput,
                        onValueChange = { shareLabelInput = it },
                        label = { Text("Contact Label") },
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    OutlinedTextField(
                        value = sharePinInput,
                        onValueChange = { sharePinInput = it },
                        label = { Text("Optional PIN") },
                        singleLine = true,
                        modifier = Modifier.weight(0.75f)
                    )
                }
                Button(onClick = { viewModel.createEmergencyShare(shareLabelInput, 24, sharePinInput.ifBlank { null }) }) {
                    Text("Create 24h Share Link")
                }

                device.emergencyShares.forEach { sh ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(EchoColors.BgElevated, RoundedCornerShape(8.dp))
                            .padding(8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("${sh.label}${if (sh.pinProtected) " 🔒" else ""}", fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodySmall)
                            Text("Token: ${sh.token}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = EchoColors.Sky)
                        }
                        Row {
                            TextButton(onClick = { watchTokenInput = sh.token; viewModel.loadWatchShare(sh.token) }) {
                                Text("Inspect")
                            }
                            TextButton(onClick = { viewModel.revokeEmergencyShare(sh.token) }) {
                                Text("Revoke", color = EchoColors.Crimson)
                            }
                        }
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = watchTokenInput,
                        onValueChange = { watchTokenInput = it },
                        label = { Text("Inspect /watch/:token") },
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    OutlinedTextField(
                        value = watchPinInput,
                        onValueChange = { watchPinInput = it },
                        label = { Text("PIN") },
                        singleLine = true,
                        modifier = Modifier.weight(0.5f)
                    )
                    Button(onClick = { viewModel.loadWatchShare(watchTokenInput, watchPinInput.ifBlank { null }) }) {
                        Text("Open")
                    }
                }

                state.watchSnapshot?.let { w ->
                    Surface(
                        color = EchoColors.BgElevated,
                        border = BorderStroke(1.dp, EchoColors.Sky.copy(alpha = 0.4f)),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                if (w.locked) "Watch Link PIN-Locked (${w.shareLabel})"
                                else "Watch Live: ${w.device?.name ?: w.deviceLabel} • ${w.device?.status?.uppercase()}",
                                fontWeight = FontWeight.Bold,
                                color = EchoColors.Sky
                            )
                            w.device?.lastLocation?.let { loc ->
                                Text("Fix: ${loc.lat}, ${loc.lng} • Battery ${loc.batteryPct ?: "--"}%", style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
            }
        }

        // Firestore REST Reader (Option B from Web Dashboard)
        EchoPanel(
            title = "Live Firestore REST Reader",
            subtitle = "Directly read users/{uid}/last_location/current from Cloud Firestore"
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = fsProjectId,
                    onValueChange = { fsProjectId = it },
                    label = { Text("Project ID") },
                    singleLine = true,
                    modifier = Modifier.weight(1f)
                )
                OutlinedTextField(
                    value = fsUid,
                    onValueChange = { fsUid = it },
                    label = { Text("Auth UID") },
                    singleLine = true,
                    modifier = Modifier.weight(1f)
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = fsApiKey,
                    onValueChange = { fsApiKey = it },
                    label = { Text("Web API Key (opt)") },
                    singleLine = true,
                    modifier = Modifier.weight(1f)
                )
                OutlinedTextField(
                    value = fsIdToken,
                    onValueChange = { fsIdToken = it },
                    label = { Text("Bearer ID Token") },
                    singleLine = true,
                    modifier = Modifier.weight(1f)
                )
            }
            Button(onClick = { viewModel.fetchFromFirestoreRest(fsProjectId, fsUid, fsApiKey, fsIdToken) }) {
                Text("Fetch & Plot from Firestore")
            }
        }
    }

    if (showNewDeviceDialog) {
        var name by remember { mutableStateOf("") }
        var platform by remember { mutableStateOf("android") }
        var note by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showNewDeviceDialog = false },
            title = { Text("Register Personal Device") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it },
                        label = { Text("Device Nickname") },
                        singleLine = true
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("android", "ios", "cross-platform").forEach { p ->
                            FilterChip(
                                selected = platform == p,
                                onClick = { platform = p },
                                label = { Text(p) }
                            )
                        }
                    }
                    OutlinedTextField(
                        value = note,
                        onValueChange = { note = it },
                        label = { Text("Lock-Screen Return Note") }
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    viewModel.registerOwnerDevice(name.ifBlank { "New EchoTrace Device" }, platform, RetentionMode.TRAIL_24H, note)
                    showNewDeviceDialog = false
                }) { Text("Create Vault") }
            },
            dismissButton = {
                TextButton(onClick = { showNewDeviceDialog = false }) { Text("Cancel") }
            }
        )
    }
}

@Composable
private fun TacticalRadarCanvas(device: DeviceSnapshot, overrideFix: LocationFix?) {
    val allPoints = buildList {
        addAll(device.trail.map { it.lat to it.lng })
        overrideFix?.let { add(it.lat to it.lng) }
        device.finderReports.forEach { if (it.lat != null && it.lng != null) add(it.lat to it.lng) }
        device.recoveryZone?.conePolygon?.forEach { add(it) }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(230.dp)
            .background(Color(0xFF070C12), RoundedCornerShape(12.dp))
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val w = size.width
            val h = size.height
            val cx = w / 2f
            val cy = h / 2f

            // Concentric tactical range rings
            listOf(0.2f, 0.35f, 0.48f).forEach { factor ->
                drawCircle(
                    color = Color(0xFF1E293B),
                    radius = minOf(w, h) * factor,
                    center = Offset(cx, cy),
                    style = Stroke(width = 1.5f)
                )
            }
            drawLine(Color(0xFF1E293B), Offset(cx, 0f), Offset(cx, h), strokeWidth = 1f)
            drawLine(Color(0xFF1E293B), Offset(0f, cy), Offset(w, cy), strokeWidth = 1f)

            if (allPoints.isEmpty()) return@Canvas

            val anchorLat = (overrideFix ?: device.lastLocation ?: device.trail.lastOrNull())?.lat ?: allPoints.first().first
            val anchorLng = (overrideFix ?: device.lastLocation ?: device.trail.lastOrNull())?.lng ?: allPoints.first().second
            val cosLat = cos(Math.toRadians(anchorLat)).coerceAtLeast(0.2)

            fun toMeters(lat: Double, lng: Double): Pair<Double, Double> {
                val dx = (lng - anchorLng) * 111_320.0 * cosLat
                val dy = (lat - anchorLat) * 110_540.0
                return dx to dy
            }

            var maxMeters = 350.0
            allPoints.forEach { (lat, lng) ->
                val (dx, dy) = toMeters(lat, lng)
                maxMeters = max(maxMeters, max(kotlin.math.abs(dx), kotlin.math.abs(dy)) * 1.25)
            }
            device.geofences.forEach { maxMeters = max(maxMeters, it.radiusMeters * 1.3) }

            val scale = (minOf(w, h) * 0.44f) / maxMeters.toFloat()
            fun project(lat: Double, lng: Double): Offset {
                val (dx, dy) = toMeters(lat, lng)
                return Offset(cx + (dx.toFloat() * scale), cy - (dy.toFloat() * scale))
            }

            // Geofences
            device.geofences.forEach { gf ->
                val c = project(gf.centerLat, gf.centerLng)
                val rPx = gf.radiusMeters.toFloat() * scale
                drawCircle(EchoColors.Emerald.copy(alpha = 0.10f), radius = rPx, center = c)
                drawCircle(EchoColors.Emerald.copy(alpha = 0.65f), radius = rPx, center = c, style = Stroke(width = 2f))
            }

            // Dead-reckoning probability tiers & cone
            device.intelligence?.probabilityTiers?.forEach { tier ->
                val c = project(tier.centerLat, tier.centerLng)
                drawCircle(
                    color = EchoColors.Amber.copy(alpha = 0.35f),
                    radius = tier.radiusMeters.toFloat() * scale,
                    center = c,
                    style = Stroke(width = 1.5f)
                )
            }
            val cone = device.recoveryZone?.conePolygon.orEmpty()
            if (device.recoveryZone?.active == true && cone.size >= 3) {
                val path = Path()
                val first = project(cone.first().first, cone.first().second)
                path.moveTo(first.x, first.y)
                cone.drop(1).forEach { (lat, lng) ->
                    val p = project(lat, lng)
                    path.lineTo(p.x, p.y)
                }
                path.close()
                drawPath(path, EchoColors.Amber.copy(alpha = 0.16f))
                drawPath(path, EchoColors.Amber.copy(alpha = 0.8f), style = Stroke(width = 2.5f))
            }

            // Trail line & breadcrumbs
            val trailOffsets = device.trail.map { project(it.lat, it.lng) }
            for (i in 1 until trailOffsets.size) {
                drawLine(EchoColors.Sky.copy(alpha = 0.7f), trailOffsets[i - 1], trailOffsets[i], strokeWidth = 3f)
            }
            trailOffsets.forEach { pt ->
                drawCircle(EchoColors.Sky, radius = 5f, center = pt)
            }

            // Finder drop-off pins
            device.finderReports.forEach { r ->
                if (r.lat != null && r.lng != null) {
                    val p = project(r.lat, r.lng)
                    drawCircle(EchoColors.Violet, radius = 10f, center = p)
                }
            }

            // Current / Last Fix
            val currentFix = overrideFix ?: device.lastLocation
            if (currentFix != null) {
                val pos = project(currentFix.lat, currentFix.lng)
                val dotColor = if (device.status == "low_battery_sos") EchoColors.Crimson else EchoColors.Emerald
                drawCircle(dotColor.copy(alpha = 0.25f), radius = 20f, center = pos)
                drawCircle(dotColor, radius = 9f, center = pos)
            }
        }
    }
}
