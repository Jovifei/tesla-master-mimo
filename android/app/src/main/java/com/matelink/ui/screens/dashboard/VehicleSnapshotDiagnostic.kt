package com.matelink.ui.screens.dashboard

import com.matelink.BuildConfig
import com.matelink.data.api.models.AdapterSnapshot
import com.matelink.data.repository.ApiResult
import com.matelink.data.repository.historyFailureCategory
import com.matelink.util.parseIsoInstant
import java.time.Instant

/** Fixed vocabulary only; no response bodies, identities, vehicle values or request text. */
internal class VehicleSnapshotAudit(private val phase: String) {
    var adapterAttempted = false
    var statusAttempted = false
    private var adapter: ApiResult<*>? = null
    private var status: ApiResult<*>? = null
    private var receivedAt: Instant? = null

    fun adapterResult(result: ApiResult<*>, at: Instant) {
        adapter = result
        if (hasHttpResponse(result, false)) receivedAt = at
    }

    fun statusResult(result: ApiResult<*>, at: Instant) {
        status = result
        if (hasHttpResponse(result, isMockStatus(result))) receivedAt = at
    }

    fun line(display: DashboardUiState, identityVerified: Boolean, cachedIdentityVerified: Boolean = false): String {
        val snapshot = (adapter as? ApiResult.Success<*>)?.data as? AdapterSnapshot
        val statusMetadata = (status as? ApiResult.Success<*>)?.metadata
        val upstreamSource = if (snapshot != null) snapshot.source else statusMetadata?.source
        val upstreamObserved = if (snapshot != null) snapshot.observedAt else statusMetadata?.observedAt
        val adapterOutcome = safeOutcome(adapterAttempted, adapter, false)
        val statusOutcome = safeOutcome(statusAttempted, status, isMockStatus(status))
        return "stage=vehicle_snapshot phase=${if (phase == "poll") "poll" else "load"}" +
            " received_at=${receivedAt ?: "none"}" +
            " adapter_http=${adapterOutcome.first} adapter_category=${adapterOutcome.second}" +
            " status_http=${statusOutcome.first} status_category=${statusOutcome.second}" +
            " upstream_source=${safeSnapshotSource(upstreamSource)} upstream_observed_at=${safeSnapshotTime(upstreamObserved)}" +
            " display_source=${safeSnapshotSource(display.snapshotSource)} display_freshness=${display.snapshotFreshness.name.lowercase()}" +
            " display_observed_at=${safeSnapshotTime(display.observedAt)} identity_verified=$identityVerified" +
            " cached_identity_verified=$cachedIdentityVerified"
    }
}

private fun isMockStatus(result: ApiResult<*>?): Boolean = BuildConfig.JOURVOLT_MOCK_LOGIN &&
    result is ApiResult.Success && result.metadata?.source == BuildConfig.JOURVOLT_MOCK_SOURCE

private fun hasHttpResponse(result: ApiResult<*>, mock: Boolean): Boolean = when (result) {
    is ApiResult.Success -> !mock
    is ApiResult.Error -> result.code != null && result.code in 100..599
}

private fun safeOutcome(attempted: Boolean, result: ApiResult<*>?, mock: Boolean): Pair<String, String> = when (result) {
    is ApiResult.Success -> if (mock) "none" to "mock" else "2xx" to "success"
    is ApiResult.Error -> {
        val category = historyFailureCategory(result).takeIf { it in setOf(
            "dns", "connect", "timeout", "tls", "json_data", "json_encoding", "eof", "io",
            "client_config", "authentication", "authorization", "not_found", "rate_limited", "server",
            "http_other", "invalid_response", "network_unknown", "transport_or_decode", "unknown"
        ) } ?: "other"
        (result.code?.takeIf { it in 100..599 }?.toString() ?: "none") to category
    }
    null -> if (attempted) "none" to "exception" else "not_attempted" to "not_attempted"
}

private fun safeSnapshotSource(source: String?): String {
    val normalized = source?.trim()?.lowercase()
    return when (normalized) {
        null, "" -> "none"
        "live_mqtt", "telemetry_mqtt", "fleet_api", "mqtt_latest", "database_latest", "teslamate_api", "mock_fixture" -> normalized ?: "none"
        else -> "other"
    }
}

private fun safeSnapshotTime(value: String?): String = parseIsoInstant(value)?.toString() ?: "none"
