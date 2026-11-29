package com.matelink.ui.screens.dashboard

import com.matelink.data.api.models.AdapterSnapshot
import com.matelink.data.api.models.CarStatus
import com.matelink.data.repository.ApiResponseMetadata
import com.matelink.data.repository.ApiResult
import com.matelink.domain.telemetry.SnapshotFreshness
import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class VehicleSnapshotDiagnosticTest {
    @Test fun snapshotReceiptSeparatesResponseObservationAndDisplayedTime() {
        val audit = VehicleSnapshotAudit("load")
        audit.adapterAttempted = true
        val received = Instant.parse("2026-11-28T10:00:00Z")
        val observed = "2026-11-27T09:47:00Z"
        audit.adapterResult(ApiResult.Success(AdapterSnapshot(status = CarStatus(),
            source = "database_latest", observedAt = observed)), received)
        val line = audit.line(DashboardUiState(snapshotSource = "database_latest",
            snapshotFreshness = SnapshotFreshness.HISTORY, observedAt = observed), true)
        assertTrue(line.contains("stage=vehicle_snapshot phase=load received_at=$received"))
        assertTrue(line.contains("adapter_http=2xx adapter_category=success"))
        assertTrue(line.contains("status_http=not_attempted status_category=not_attempted"))
        assertTrue(line.contains("upstream_source=database_latest upstream_observed_at=$observed"))
        assertTrue(line.contains("display_source=database_latest display_freshness=history display_observed_at=$observed"))
        assertTrue(line.contains("identity_verified=true cached_identity_verified=false"))

        val untrusted = VehicleSnapshotAudit("load").apply {
            adapterAttempted = true
            adapterResult(ApiResult.Success(AdapterSnapshot(status = CarStatus(),
                source = "token=secret", observedAt = "token=secret")), received)
        }.line(DashboardUiState(), false)
        assertTrue(untrusted.contains("upstream_source=other upstream_observed_at=none"))
        assertFalse(untrusted.contains("secret"))
    }

    @Test fun fallbackReportsBothOutcomesAndNeverIncludesRawData() {
        val audit = VehicleSnapshotAudit("poll")
        val first = Instant.parse("2026-11-28T10:00:00Z")
        audit.adapterAttempted = true
        audit.adapterResult(ApiResult.Error("token=secret first response body", code = 503), first)
        audit.statusAttempted = true
        audit.statusResult(ApiResult.Error("token=secret second response body", code = 401), first.plusSeconds(1))
        val display = DashboardUiState(snapshotSource = "token=secret", observedAt = "token=secret",
            snapshotFreshness = SnapshotFreshness.UNAVAILABLE)
        val line = audit.line(display, false)
        assertTrue(line.contains("received_at=2026-11-28T10:00:01Z"))
        assertTrue(line.contains("adapter_http=503 adapter_category=server"))
        assertTrue(line.contains("status_http=401 status_category=authentication"))
        assertTrue(line.contains("upstream_source=none upstream_observed_at=none"))
        assertTrue(line.contains("display_source=other display_freshness=unavailable display_observed_at=none"))
        assertFalse(line.contains("secret"))
        assertFalse(line.contains("response body"))
    }

    @Test fun legacySuccessAndExceptionPreserveSeparateProvenance() {
        val audit = VehicleSnapshotAudit("poll")
        val now = Instant.parse("2026-11-28T10:00:00Z")
        audit.adapterAttempted = true
        audit.adapterResult(ApiResult.Error("unreachable"), now)
        audit.statusAttempted = true
        audit.statusResult(ApiResult.Success(CarStatus(), ApiResponseMetadata(source = "fleet_api",
            observedAt = "2026-11-28T17:59:00+08:00")), now)
        val line = audit.line(DashboardUiState(snapshotSource = "fleet_api", snapshotFreshness = SnapshotFreshness.LIVE,
            observedAt = "2026-11-28T17:59:00+08:00"), false, true)
        assertTrue(line.contains("adapter_http=none"))
        assertTrue(line.contains("status_http=2xx status_category=success"))
        assertTrue(line.contains("upstream_source=fleet_api upstream_observed_at=2026-11-28T09:59:00Z"))
        assertTrue(line.contains("identity_verified=false cached_identity_verified=true"))

        val failed = VehicleSnapshotAudit("poll").apply { adapterAttempted = true }
            .line(DashboardUiState(), false)
        assertTrue(failed.contains("received_at=none adapter_http=none adapter_category=exception"))
        assertTrue(failed.contains("status_http=not_attempted status_category=not_attempted"))
    }
}
