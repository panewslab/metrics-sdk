package com.panewslab.metrics

/** Request a short-lived proof for the signed-in account. Return immediately and complete asynchronously. */
fun interface IdentitySigner {
    fun sign(deviceId: String, complete: (IdentityProof?) -> Unit)
}

internal data class Renewal(val delay: Long, val request: String? = null)

// Owned by the capture queue. Each login has its own request, even after logout
// and login with the same ID. A failed refresh never replaces a usable proof.
internal class Account(val id: String, private val renewable: Boolean) {
    var proof: IdentityProof? = null
        private set
    private var failure: String? = if (renewable) "sign_pending" else null
    val issue get() = failure.takeIf { proof == null }
    private var due = 0L
    private var pending: String? = null

    fun accept(value: IdentityProof?, now: Long, request: String? = null): Boolean {
        if (request != null && (request != pending || now >= due)) return false
        pending = null
        failure = when {
            value == null || !value.valid || value.expires !in (now + 1)..(now + 900_000) -> "sign_failed"
            value.id != id -> "sign_mismatch"
            else -> {
                proof = value
                null
            }
        }
        due = if (failure == null && value != null) {
            maxOf(now + 1_000, value.expires - minOf(60_000, (value.expires - now) / 2))
        } else now + 30_000
        return true
    }

    fun pause() {
        if (pending != null) {
            pending = null
            due = 0
        }
    }

    fun advance(now: Long): Renewal? {
        val expires = proof?.expires
        if (expires != null && expires <= now) {
            proof = null
            failure = failure ?: "sign_failed"
        }
        if (!renewable) return proof?.let { Renewal(it.expires - now) }
        if (now >= due) {
            if (pending == null) {
                pending = uuid()
                failure = "sign_pending"
                due = now + 10_000
            } else {
                pending = null
                failure = "sign_timeout"
                due = now + 30_000
            }
        }
        return Renewal(minOf(due, proof?.expires ?: due) - now, pending)
    }
}
