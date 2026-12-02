package com.echotrace.tracker.ui.theme

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

object EchoColors {
    val BgCanvas = Color(0xFF090E14)
    val BgSurface = Color(0xFF111923)
    val BgElevated = Color(0xFF172230)
    val BorderSubtle = Color(0xFF1F2E40)
    val BorderStrong = Color(0xFF334155)
    val TextPrimary = Color(0xFFF1F5F9)
    val TextSecondary = Color(0xFF94A3B8)
    val Sky = Color(0xFF38BDF8)
    val Emerald = Color(0xFF10B981)
    val Amber = Color(0xFFF59E0B)
    val Crimson = Color(0xFFEF4444)
    val Violet = Color(0xFFA855F7)
    val Indigo = Color(0xFF818CF8)
}

private val DarkScheme = darkColorScheme(
    primary = EchoColors.Sky,
    onPrimary = Color(0xFF031521),
    secondary = EchoColors.Emerald,
    onSecondary = Color(0xFF031F16),
    tertiary = EchoColors.Amber,
    background = EchoColors.BgCanvas,
    onBackground = EchoColors.TextPrimary,
    surface = EchoColors.BgSurface,
    onSurface = EchoColors.TextPrimary,
    surfaceVariant = EchoColors.BgElevated,
    onSurfaceVariant = EchoColors.TextSecondary,
    error = EchoColors.Crimson,
    outline = EchoColors.BorderSubtle
)

@Composable
fun EchoTraceTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = DarkScheme,
        content = content
    )
}

@Composable
fun EchoPanel(
    title: String? = null,
    subtitle: String? = null,
    badge: @Composable (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = EchoColors.BgSurface),
        border = BorderStroke(1.dp, EchoColors.BorderSubtle)
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (title != null || badge != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        if (title != null) {
                            Text(
                                text = title,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.Bold,
                                color = EchoColors.TextPrimary
                            )
                        }
                        if (!subtitle.isNullOrBlank()) {
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = EchoColors.TextSecondary
                            )
                        }
                    }
                    if (badge != null) {
                        Box(modifier = Modifier.padding(start = 8.dp)) { badge() }
                    }
                }
            }
            content()
        }
    }
}

@Composable
fun StatusPill(
    text: String,
    color: Color = statusColorFor(text)
) {
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = color.copy(alpha = 0.16f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.5f))
    ) {
        Text(
            text = text.replace('_', ' ').uppercase(),
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Bold,
            color = color
        )
    }
}

@Composable
fun KpiTile(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    valueColor: Color = EchoColors.TextPrimary
) {
    Column(
        modifier = modifier
            .background(EchoColors.BgElevated, RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        Text(
            text = label.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            color = EchoColors.TextSecondary
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Bold,
            color = valueColor
        )
    }
}

fun statusColorFor(status: String): Color {
    return when (status.lowercase()) {
        "online", "active", "valid", "emerald" -> EchoColors.Emerald
        "low_battery_sos", "critical", "sos", "ring" -> EchoColors.Crimson
        "offline", "high_freq_sos", "pending", "warning" -> EchoColors.Amber
        "awaiting_consent", "ready", "info" -> EchoColors.Indigo
        else -> EchoColors.Sky
    }
}
