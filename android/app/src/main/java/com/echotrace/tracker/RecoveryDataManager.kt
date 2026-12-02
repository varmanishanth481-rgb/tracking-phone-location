package com.echotrace.tracker

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import androidx.core.content.FileProvider
import com.echotrace.tracker.network.EchoTraceApiClient
import com.google.firebase.firestore.FirebaseFirestore
import dagger.hilt.android.qualifiers.ApplicationContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Implements GDPR/CCPA data portability export and immediate hard erasure
 * for both EchoTrace Server Vaults and optional Firebase Firestore collections.
 */
@Singleton
class RecoveryDataManager @Inject constructor(
    @param:ApplicationContext private val context: Context,
    private val consentManager: ConsentManager,
    private val apiClient: EchoTraceApiClient
) {
    suspend fun exportServerBundle(deviceId: String, format: String): Result<File> = runCatching {
        val body = apiClient.exportDeviceData(deviceId, format)
        val ext = when (format.lowercase()) {
            "geojson" -> "geojson"
            "gpx" -> "gpx"
            "csv" -> "csv"
            else -> "json"
        }
        val dir = File(context.cacheDir, "exports").apply { mkdirs() }
        val file = File(dir, "echotrace-$deviceId.$ext")
        file.writeText(body, Charsets.UTF_8)
        file
    }

    fun saveBitmapForSharing(bitmap: Bitmap, filename: String): File {
        val dir = File(context.cacheDir, "qr_cards").apply { mkdirs() }
        val file = File(dir, filename)
        FileOutputStream(file).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        return file
    }

    fun shareFile(file: File, mimeType: String, chooserTitle: String) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(intent, chooserTitle).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    }

    fun exportFirebaseUserDataJson(onResult: (Result<String>) -> Unit) {
        val uid = consentManager.currentFirebaseUid()
        if (uid == null) {
            onResult(Result.failure(IllegalStateException("Firebase is not configured or user is not signed in.")))
            return
        }

        val db = FirebaseFirestore.getInstance()
        val userRef = db.collection("users").document(uid)
        userRef.collection("last_location").document("current").get()
            .addOnSuccessListener { currentDoc ->
                userRef.collection("trail_24h").get()
                    .addOnSuccessListener { trailSnap ->
                        val bundle = JSONObject().apply {
                            put("uid", uid)
                            put("consentAccepted", consentManager.hasExplicitConsent())
                            put("consentAcceptedAtMs", consentManager.getAcceptedTimestampMs())
                            put("retentionMode", consentManager.getRetentionMode().wireValue)
                            put("lastLocation", JSONObject(currentDoc.data ?: emptyMap<String, Any>()))
                            val trailArr = JSONArray()
                            trailSnap.documents.forEach { doc ->
                                trailArr.put(JSONObject(doc.data ?: emptyMap<String, Any>()))
                            }
                            put("trail24h", trailArr)
                        }
                        onResult(Result.success(bundle.toString(2)))
                    }
                    .addOnFailureListener { err -> onResult(Result.failure(err)) }
            }
            .addOnFailureListener { err -> onResult(Result.failure(err)) }
    }

    fun eraseFirebaseLocationData(onComplete: (Result<Unit>) -> Unit) {
        val uid = consentManager.currentFirebaseUid()
        if (uid == null) {
            onComplete(Result.failure(IllegalStateException("Firebase is not configured or user is not signed in.")))
            return
        }

        val db = FirebaseFirestore.getInstance()
        val userRef = db.collection("users").document(uid)
        userRef.collection("trail_24h").get()
            .addOnSuccessListener { trailSnap ->
                val batch = db.batch()
                batch.delete(userRef.collection("last_location").document("current"))
                trailSnap.documents.forEach { doc -> batch.delete(doc.reference) }
                batch.commit()
                    .addOnSuccessListener { onComplete(Result.success(Unit)) }
                    .addOnFailureListener { err -> onComplete(Result.failure(err)) }
            }
            .addOnFailureListener { err -> onComplete(Result.failure(err)) }
    }
}
