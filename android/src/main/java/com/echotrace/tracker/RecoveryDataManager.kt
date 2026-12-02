package com.echotrace.tracker

import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import org.json.JSONArray
import org.json.JSONObject

/**
 * Implements GDPR/CCPA data portability export and immediate hard erasure
 * of all stored location coordinates in Firestore.
 */
class RecoveryDataManager(
    private val consentManager: ConsentManager
) {
    private val db = FirebaseFirestore.getInstance()

    fun exportUserDataJson(onResult: (Result<String>) -> Unit) {
        val uid = FirebaseAuth.getInstance().currentUser?.uid
        if (uid == null) {
            onResult(Result.failure(IllegalStateException("User must be signed in to export data.")))
            return
        }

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

    fun eraseAllLocationData(onComplete: (Result<Unit>) -> Unit) {
        val uid = FirebaseAuth.getInstance().currentUser?.uid
        if (uid == null) {
            onComplete(Result.failure(IllegalStateException("User must be signed in to erase data.")))
            return
        }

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
