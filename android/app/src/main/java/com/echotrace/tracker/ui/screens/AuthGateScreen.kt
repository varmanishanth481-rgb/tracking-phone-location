package com.echotrace.tracker.ui.screens

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.echotrace.tracker.ui.EchoTraceUiState
import com.echotrace.tracker.ui.EchoTraceViewModel
import com.echotrace.tracker.ui.theme.EchoColors
import com.echotrace.tracker.ui.theme.EchoPanel
import com.echotrace.tracker.ui.theme.StatusPill
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.android.libraries.identity.googleid.GoogleIdTokenParsingException
import kotlinx.coroutines.launch

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

@Composable
fun AuthGateScreen(
    state: EchoTraceUiState,
    viewModel: EchoTraceViewModel
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val scroll = rememberScrollState()
    var isRegisterMode by rememberSaveable { mutableStateOf(false) }
    var autoPickedInitialTab by rememberSaveable { mutableStateOf(false) }

    var identifier by rememberSaveable { mutableStateOf("") }
    var displayName by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    var showConfirmPassword by remember { mutableStateOf(false) }
    var enableMfaOnSignup by rememberSaveable { mutableStateOf(false) }
    var mfaCode by remember { mutableStateOf("") }

    var serverUrlInput by remember(state.serverUrl) { mutableStateOf(state.serverUrl) }
    var showServerEditor by rememberSaveable { mutableStateOf(false) }
    var googleClientIdInput by remember(state.googleClientId) { mutableStateOf(state.googleClientId) }
    var showGoogleConfigEditor by rememberSaveable { mutableStateOf(false) }
    var googleInFlight by remember { mutableStateOf(false) }

    LaunchedEffect(state.authChecked, state.hasRegisteredUsers) {
        if (state.authChecked && !autoPickedInitialTab) {
            autoPickedInitialTab = true
            if (!state.hasRegisteredUsers) {
                isRegisterMode = true
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scroll)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        Spacer(Modifier.height(4.dp))

        EchoPanel(
            title = "EchoTrace Owner Access",
            subtitle = "Sign in or create an account to access your private protected devices and recovery radar.",
            badge = { StatusPill("PRIVATE VAULT", EchoColors.Emerald) }
        ) {
            if (state.authChecked && !state.hasRegisteredUsers) {
                Surface(
                    color = EchoColors.Sky.copy(alpha = 0.12f),
                    border = BorderStroke(1.dp, EchoColors.Sky.copy(alpha = 0.4f)),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text(
                        text = "First-time setup: Create your first owner account below to initialize your private recovery vault.",
                        modifier = Modifier.padding(10.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = EchoColors.TextPrimary
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                FilterChip(
                    selected = !isRegisterMode,
                    onClick = {
                        isRegisterMode = false
                        viewModel.clearAuthError()
                    },
                    label = { Text("Sign In", fontWeight = FontWeight.SemiBold) },
                    modifier = Modifier.weight(1f)
                )
                FilterChip(
                    selected = isRegisterMode,
                    onClick = {
                        isRegisterMode = true
                        viewModel.clearAuthError()
                    },
                    label = { Text("Sign Up", fontWeight = FontWeight.SemiBold) },
                    modifier = Modifier.weight(1f)
                )
            }

            if (!state.authError.isNullOrBlank()) {
                Surface(
                    color = EchoColors.Crimson.copy(alpha = 0.16f),
                    border = BorderStroke(1.dp, EchoColors.Crimson.copy(alpha = 0.6f)),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text(
                        text = state.authError,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(10.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = EchoColors.TextPrimary
                    )
                }
            }

            if (!state.pendingMfaToken.isNullOrBlank()) {
                state.pendingMfaSetup?.let { setup ->
                    Surface(
                        color = EchoColors.Sky.copy(alpha = 0.12f),
                        border = BorderStroke(1.dp, EchoColors.Sky.copy(alpha = 0.4f)),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                "TOTP Authenticator Secret: ${setup.secretBase32}",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Bold,
                                color = EchoColors.Sky
                            )
                            if (setup.backupCodes.isNotEmpty()) {
                                Text(
                                    "Backup Codes: ${setup.backupCodes.joinToString(", ")}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = EchoColors.TextPrimary
                                )
                            }
                        }
                    }
                }

                OutlinedTextField(
                    value = mfaCode,
                    onValueChange = {
                        mfaCode = it
                        viewModel.clearAuthError()
                    },
                    label = { Text("6-Digit TOTP or Backup Code") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )

                Button(
                    onClick = { viewModel.verifyMfaCode(mfaCode) },
                    enabled = !state.isBusy,
                    colors = ButtonDefaults.buttonColors(containerColor = EchoColors.Emerald),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Verify MFA & Unlock Vault", color = EchoColors.BgCanvas, fontWeight = FontWeight.Bold)
                }

                if (state.pendingMfaEnrollmentRequired || state.pendingMfaSetup != null) {
                    OutlinedButton(
                        onClick = {
                            mfaCode = ""
                            viewModel.skipMfaSetup()
                        },
                        enabled = !state.isBusy,
                        border = BorderStroke(1.dp, EchoColors.BorderStrong),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("Skip MFA for now")
                    }
                }

                TextButton(
                    onClick = {
                        mfaCode = ""
                        viewModel.cancelMfaChallenge()
                    },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Cancel MFA Challenge")
                }
            } else {
                OutlinedButton(
                    onClick = {
                        val activeClientId = state.googleClientId.ifBlank { googleClientIdInput.trim() }
                        if (activeClientId.isBlank()) {
                            showGoogleConfigEditor = true
                            viewModel.reportAuthError(
                                "Set GOOGLE_CLIENT_ID on your EchoTrace server (or add google-services.json) or paste your Web Client ID below."
                            )
                            return@OutlinedButton
                        }
                        scope.launch {
                            googleInFlight = true
                            viewModel.clearAuthError()
                            try {
                                val hostActivity = context.findActivity() ?: context
                                val credentialManager = CredentialManager.create(hostActivity)
                                val googleOption = GetSignInWithGoogleOption.Builder(activeClientId).build()
                                val req = GetCredentialRequest.Builder()
                                    .addCredentialOption(googleOption)
                                    .build()
                                val result = credentialManager.getCredential(
                                    context = hostActivity,
                                    request = req
                                )
                                val cred = result.credential
                                if (cred is CustomCredential &&
                                    (cred.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL ||
                                        cred.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_SIWG_CREDENTIAL)
                                ) {
                                    val googleCred = GoogleIdTokenCredential.createFrom(cred.data)
                                    viewModel.signInWithGoogleIdToken(
                                        idToken = googleCred.idToken,
                                        serverUrlInput = serverUrlInput,
                                        enableMfa = if (isRegisterMode) enableMfaOnSignup else null
                                    )
                                } else {
                                    viewModel.reportAuthError("Unexpected credential returned by Google Sign-In.")
                                }
                            } catch (_: GetCredentialCancellationException) {
                                viewModel.reportAuthError("Google Sign-In was cancelled.")
                            } catch (_: NoCredentialException) {
                                viewModel.reportAuthError(
                                    "No Google account credential found on this device. Add a Google account in Android Settings or sign in with email/username."
                                )
                            } catch (err: GoogleIdTokenParsingException) {
                                viewModel.reportAuthError("Invalid Google ID token: ${err.message}")
                            } catch (err: GetCredentialException) {
                                showGoogleConfigEditor = true
                                viewModel.reportAuthError(err.message ?: "Google Sign-In failed. Verify your Web Client ID and Google Play Services configuration.")
                            } catch (err: Throwable) {
                                showGoogleConfigEditor = true
                                viewModel.reportAuthError(err.message ?: "Google Sign-In failed.")
                            } finally {
                                googleInFlight = false
                            }
                        }
                    },
                    enabled = !state.isBusy && !googleInFlight,
                    border = BorderStroke(1.dp, EchoColors.BorderStrong),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (googleInFlight) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Filled.AccountCircle,
                            contentDescription = null,
                            tint = EchoColors.Sky,
                            modifier = Modifier.padding(end = 8.dp).size(18.dp)
                        )
                        Text(
                            text = if (isRegisterMode) "Sign up with Google" else "Continue with Google",
                            color = EchoColors.TextPrimary,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }

                TextButton(
                    onClick = { showGoogleConfigEditor = !showGoogleConfigEditor },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        when {
                            showGoogleConfigEditor -> "Hide Google Client ID Settings"
                            state.hasGoogleClientIdOverride -> "Change / Clear Saved Google Client ID"
                            state.googleClientId.isNotBlank() -> "Google OAuth Setup / Troubleshoot"
                            else -> "Configure Google OAuth Web Client ID"
                        }
                    )
                }

                if (showGoogleConfigEditor) {
                    OutlinedTextField(
                        value = googleClientIdInput,
                        onValueChange = { googleClientIdInput = it },
                        label = { Text("Google OAuth Web Client ID") },
                        placeholder = { Text("123456-abc.apps.googleusercontent.com") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        OutlinedButton(
                            onClick = {
                                if (viewModel.saveGoogleClientIdOverride(googleClientIdInput) && googleClientIdInput.isNotBlank()) {
                                    showGoogleConfigEditor = false
                                }
                            },
                            modifier = Modifier.weight(1f)
                        ) {
                            Text("Save Client ID")
                        }
                        if (state.hasGoogleClientIdOverride || googleClientIdInput.isNotBlank()) {
                            OutlinedButton(
                                onClick = {
                                    googleClientIdInput = ""
                                    viewModel.saveGoogleClientIdOverride("")
                                },
                                modifier = Modifier.weight(1f)
                            ) {
                                Text("Clear Saved ID")
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    HorizontalDivider(modifier = Modifier.weight(1f), color = EchoColors.BorderSubtle)
                    Text(
                        text = "or use email / username",
                        style = MaterialTheme.typography.labelSmall,
                        color = EchoColors.TextSecondary
                    )
                    HorizontalDivider(modifier = Modifier.weight(1f), color = EchoColors.BorderSubtle)
                }

                OutlinedTextField(
                    value = identifier,
                    onValueChange = {
                        identifier = it
                        viewModel.clearAuthError()
                    },
                    label = { Text("Username or Email") },
                    placeholder = { Text("alex or alex@example.com") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Email,
                        imeAction = ImeAction.Next
                    ),
                    modifier = Modifier.fillMaxWidth()
                )

                if (isRegisterMode) {
                    Text(
                        "Use 3-40 chars (a-z, 0-9, . _ -) or a valid email address.",
                        style = MaterialTheme.typography.labelSmall,
                        color = EchoColors.TextSecondary
                    )
                    OutlinedTextField(
                        value = displayName,
                        onValueChange = { displayName = it },
                        label = { Text("Display Name (optional)") },
                        placeholder = { Text("Alex Mercer") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                        modifier = Modifier.fillMaxWidth()
                    )
                }

                OutlinedTextField(
                    value = password,
                    onValueChange = {
                        password = it
                        viewModel.clearAuthError()
                    },
                    label = { Text(if (isRegisterMode) "Password (8+ chars)" else "Password") },
                    singleLine = true,
                    visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                    trailingIcon = {
                        IconButton(onClick = { showPassword = !showPassword }) {
                            Icon(
                                imageVector = if (showPassword) Icons.Filled.VisibilityOff else Icons.Filled.Visibility,
                                contentDescription = if (showPassword) "Hide password" else "Show password"
                            )
                        }
                    },
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = if (isRegisterMode) ImeAction.Next else ImeAction.Done
                    ),
                    modifier = Modifier.fillMaxWidth()
                )

                if (isRegisterMode) {
                    OutlinedTextField(
                        value = confirmPassword,
                        onValueChange = {
                            confirmPassword = it
                            viewModel.clearAuthError()
                        },
                        label = { Text("Confirm Password") },
                        singleLine = true,
                        visualTransformation = if (showConfirmPassword) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showConfirmPassword = !showConfirmPassword }) {
                                Icon(
                                    imageVector = if (showConfirmPassword) Icons.Filled.VisibilityOff else Icons.Filled.Visibility,
                                    contentDescription = if (showConfirmPassword) "Hide confirm password" else "Show confirm password"
                                )
                            }
                        },
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Password,
                            imeAction = ImeAction.Done
                        ),
                        modifier = Modifier.fillMaxWidth()
                    )

                    if (state.requireMfa) {
                        Surface(
                            onClick = { enableMfaOnSignup = !enableMfaOnSignup },
                            color = EchoColors.Sky.copy(alpha = 0.08f),
                            border = BorderStroke(1.dp, EchoColors.BorderSubtle),
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Checkbox(
                                    checked = enableMfaOnSignup,
                                    onCheckedChange = { enableMfaOnSignup = it }
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "Set up TOTP Two-Factor Auth (optional)",
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = EchoColors.TextPrimary
                                    )
                                    Text(
                                        text = "Skip now to sign in faster; you can turn it on anytime later.",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = EchoColors.TextSecondary
                                    )
                                }
                            }
                        }
                    }
                }

                Button(
                    onClick = {
                        if (isRegisterMode) {
                            viewModel.registerOwnerAccount(
                                identifier = identifier,
                                displayName = displayName,
                                password = password,
                                confirmPassword = confirmPassword,
                                serverUrlInput = serverUrlInput,
                                enableMfa = enableMfaOnSignup
                            )
                        } else {
                            viewModel.loginOwnerAccount(
                                identifier = identifier,
                                password = password,
                                serverUrlInput = serverUrlInput
                            )
                        }
                    },
                    enabled = !state.isBusy,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (isRegisterMode) EchoColors.Emerald else EchoColors.Sky
                    ),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (state.isBusy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = EchoColors.BgCanvas
                        )
                    } else {
                        Text(
                            text = if (isRegisterMode) {
                                if (enableMfaOnSignup && state.requireMfa) {
                                    "Create Account & Setup MFA"
                                } else {
                                    "Create Private Vault Account"
                                }
                            } else {
                                "Sign In"
                            },
                            color = EchoColors.BgCanvas,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = if (isRegisterMode) "Already have an account?" else "New to EchoTrace?",
                        style = MaterialTheme.typography.bodySmall,
                        color = EchoColors.TextSecondary
                    )
                    TextButton(
                        onClick = {
                            isRegisterMode = !isRegisterMode
                            viewModel.clearAuthError()
                        }
                    ) {
                        Text(if (isRegisterMode) "Sign In" else "Create an account")
                    }
                }
            }
        }

        EchoPanel(
            title = "EchoTrace Server Connection",
            subtitle = state.serverUrl,
            badge = {
                StatusPill(
                    text = when (state.serverReachable) {
                        true -> "CONNECTED"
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
            TextButton(onClick = { showServerEditor = !showServerEditor }) {
                Text(if (showServerEditor) "Hide Server URL Settings" else "Change Server URL (Emulator / Wi-Fi LAN)")
            }

            if (showServerEditor) {
                OutlinedTextField(
                    value = serverUrlInput,
                    onValueChange = { serverUrlInput = it },
                    label = { Text("Server Base URL (10.0.2.2 for Emulator, LAN IP for Phone)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedButton(
                    onClick = { viewModel.updateServerUrlForAuth(serverUrlInput) },
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Save & Test Connection")
                }
            }
        }
    }
}
