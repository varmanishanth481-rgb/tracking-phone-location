package com.echotrace.tracker

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import dagger.hilt.android.HiltAndroidApp

@HiltAndroidApp
class EchoTraceApplication : Application() {

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()
    }

    private fun createNotificationChannels() {
        val manager = getSystemService(NotificationManager::class.java) ?: return

        val recoveryChannel = NotificationChannel(
            LocationTrackerService.CHANNEL_ID,
            "EchoTrace Recovery Beacon",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Visible ongoing notification while consent-based lost phone recovery is active."
        }

        val commandChannel = NotificationChannel(
            LocationTrackerService.COMMAND_CHANNEL_ID,
            "EchoTrace Remote Commands & Alerts",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Urgent owner recovery commands such as Ring Alarm, 30s SOS Mode, and Lock Messages."
        }

        manager.createNotificationChannel(recoveryChannel)
        manager.createNotificationChannel(commandChannel)
    }
}
