package com.echotrace.tracker

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Radar
import androidx.compose.material.icons.filled.Security
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.screens.AuthGateScreen
import com.echotrace.tracker.ui.screens.BeaconGuardScreen
import com.echotrace.tracker.ui.screens.OwnerRadarScreen
import com.echotrace.tracker.ui.screens.PrivacyTriageScreen
import com.echotrace.tracker.ui.screens.QrFinderScreen
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoTraceTheme
import com.echotrace.tracker.ui.theme.StatusPill
import dagger.hilt.android.AndroidEntryPoint

private data class NavTab(
    val label: String,
    val icon: ImageVector
)

@AndroidEntryPoint
class MainActivity : ComponentActivity() {

    private val viewModel: EchoTraceViewModel by viewModels()
    private var hasLocationPermission by mutableStateOf(false)

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        hasLocationPermission = checkLocationPermission()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        hasLocationPermission = checkLocationPermission()
        handleDeepLinkIntent(intent)

        setContent {
            EchoTraceTheme {
                EchoTraceRootApp(
                    viewModel = viewModel,
                    hasLocationPermission = hasLocationPermission,
                    onRequestPermissions = { requestRequiredPermissions() },
                    onOpenMaps = { lat, lng -> openExternalMaps(lat, lng) }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDeepLinkIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        hasLocationPermission = checkLocationPermission()
    }

    private fun handleDeepLinkIntent(intent: Intent?) {
        val uriString = intent?.dataString ?: return
        viewModel.pairFromLinkOrManual(uriString, "", "")
    }

    private fun checkLocationPermission(): Boolean {
        val fine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        return fine || coarse
    }

    private fun requestRequiredPermissions() {
        val perms = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        permissionLauncher.launch(perms.toTypedArray())
    }

    private fun openExternalMaps(lat: Double, lng: Double) {
        val geoUri = Uri.parse("geo:$lat,$lng?q=$lat,$lng(EchoTrace+Device)")
        val mapIntent = Intent(Intent.ACTION_VIEW, geoUri)
        val fallbackUri = Uri.parse("https://www.google.com/maps/search/?api=1&query=$lat,$lng")
        runCatching {
            if (mapIntent.resolveActivity(packageManager) != null) {
                startActivity(mapIntent)
            } else {
                startActivity(Intent(Intent.ACTION_VIEW, fallbackUri))
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EchoTraceRootApp(
    viewModel: EchoTraceViewModel,
    hasLocationPermission: Boolean,
    onRequestPermissions: () -> Unit,
    onOpenMaps: (Double, Double) -> Unit
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    var selectedTab by rememberSaveable { mutableIntStateOf(0) }

    val tabs = remember {
        listOf(
            NavTab("Beacon", Icons.Filled.LocationOn),
            NavTab("Radar", Icons.Filled.Radar),
            NavTab("QR / Finder", Icons.Filled.QrCode2),
            NavTab("Privacy", Icons.Filled.Security)
        )
    }

    LaunchedEffect(state.statusMessage) {
        val msg = state.statusMessage
        if (!msg.isNullOrBlank()) {
            snackbarHostState.showSnackbar(msg)
            viewModel.clearMessage()
        }
    }

    Scaffold(
        containerColor = EchoColors.BgCanvas,
        snackbarHost = { SnackbarHost(hostState = snackbarHostState) },
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = EchoColors.BgSurface,
                    titleContentColor = EchoColors.TextPrimary
                ),
                title = {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Column {
                            Text("EchoTrace Recovery", fontWeight = FontWeight.Bold, fontSize = 17.sp)
                            Text(
                                text = if (!state.isAuthenticated) {
                                    "Owner Sign In & Vault Registration"
                                } else {
                                    val accountLabel = state.currentUser?.displayName ?: state.currentUser?.username
                                    if (!accountLabel.isNullOrBlank()) "Signed in: $accountLabel" else "Consent-First Lost Device Suite"
                                },
                                fontSize = 11.sp,
                                color = EchoColors.TextSecondary
                            )
                        }
                    }
                },
                actions = {
                    if (!state.isAuthenticated) {
                        Box(modifier = Modifier.padding(end = 12.dp)) {
                            StatusPill(
                                text = "LOCKED",
                                color = EchoColors.Amber
                            )
                        }
                    } else {
                        Box(modifier = Modifier.padding(end = 4.dp)) {
                            StatusPill(
                                text = when {
                                    state.serviceState.isRinging -> "RINGING"
                                    state.serviceState.highFreqSosMode -> "30S SOS"
                                    state.serviceState.isRunning -> "GUARD ON"
                                    else -> "STANDBY"
                                },
                                color = when {
                                    state.serviceState.isRinging -> EchoColors.Crimson
                                    state.serviceState.highFreqSosMode -> EchoColors.Amber
                                    state.serviceState.isRunning -> EchoColors.Emerald
                                    else -> EchoColors.Sky
                                }
                            )
                        }
                        if (state.authMode != "loopback") {
                            IconButton(onClick = { viewModel.logoutOwnerAccount() }) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Filled.Logout,
                                    contentDescription = "Sign Out",
                                    tint = EchoColors.TextSecondary
                                )
                            }
                        }
                    }
                }
            )
        },
        bottomBar = {
            if (state.isAuthenticated) {
                NavigationBar(containerColor = EchoColors.BgSurface) {
                    tabs.forEachIndexed { idx, tab ->
                        NavigationBarItem(
                            selected = selectedTab == idx,
                            onClick = { selectedTab = idx },
                            icon = { Icon(tab.icon, contentDescription = tab.label) },
                            label = { Text(tab.label, maxLines = 1) }
                        )
                    }
                }
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            if (!state.isAuthenticated) {
                AuthGateScreen(state = state, viewModel = viewModel)
            } else {
                when (selectedTab) {
                    0 -> BeaconGuardScreen(state, viewModel, hasLocationPermission, onRequestPermissions, onOpenMaps)
                    1 -> OwnerRadarScreen(state, viewModel, onOpenMaps)
                    2 -> QrFinderScreen(state, viewModel, onOpenMaps)
                    3 -> PrivacyTriageScreen(state, viewModel)
                }
            }
        }
    }
}
