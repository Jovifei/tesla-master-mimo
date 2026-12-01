package com.matelink.domain.analytics

import com.matelink.data.api.models.DriveDetail
import com.matelink.data.api.models.EnergyContract
import com.matelink.data.api.models.EnergyMetric
import org.junit.Assert.*
import org.junit.Test

class DriveEnergyDiagnosticTest {
    @Test fun unknownInputsAreNotMeasurementsAndArbitraryWireStringsNeverEscape() {
        val secret = "private-token-url-coordinate"
        val detail = DriveDetail(driveId = 1, source = secret, lengthUnit = secret,
            energyContract = EnergyContract(netEnergy = EnergyMetric(valueKwh = 4.0, source = secret, reason = secret)))
        val text = detail.safeEnergyInputDiagnostic()
        assertFalse(text.contains(secret))
        assertTrue(text.contains("source_category=other"))
        assertTrue(text.contains("contract_value=true contract_qualified=false"))
        assertTrue(text.contains("length_unit=unknown distance_available=false power_samples=0"))
        assertTrue(text.contains("scalar_source_allowed=false"))
    }

    @Test fun absentInputsStayAbsentWithoutInventingConsumption() {
        val detail = DriveDetail(driveId = 1)
        assertTrue(detail.safeEnergyInputDiagnostic().contains("energy_contract=false contract_value=false"))
        assertTrue(detail.safeEnergyInputDiagnostic().contains("soc_endpoints=false"))
        val resolved = detail.resolveDriveEnergy()
        assertTrue(safeEnergyResolutionDiagnostic(resolved, resolved).contains("proposed_energy=false resolved_energy=false"))
        assertNull(resolved.estimate.energyKwh)
    }

    @Test fun arbitraryUpstreamReasonsAndInvalidCoverageNeverBecomeDiagnosticText() {
        val secret = "private-token-url-coordinate"
        val resolved = ResolvedDriveEnergy(DriveEnergyEstimate(null, null, DriveEnergySource.UNAVAILABLE,
            coverageRatio = Double.NaN, qualityReason = secret), EnergyMetric(reason = secret))
        val text = safeEnergyResolutionDiagnostic(resolved, resolved)
        assertFalse(text.contains(secret))
        assertTrue(text.contains("coverage_available=false coverage_ratio=none reason=other"))
    }
    @Test fun partialNominalReadingHasAReasonWithoutBecomingWholeTripEnergy() {
        val start = "2026-12-01T00:00:00Z"
        val end = "2026-12-01T00:03:00Z"
        val metric = EnergyMetric(valueKwh = 0.2, source = "telemetry_mqtt", method = "energy_remaining_delta",
            quality = "estimated", measurementPoint = "nominal_battery_remaining", sourceField = "EnergyRemaining",
            timeBasis = "collector_received_at", coverageKind = "endpoints", coverageRatio = 0.896105436614449,
            startDate = start, endDate = end, observedStartAt = "2026-12-01T00:00:10Z",
            observedEndAt = "2026-12-01T00:02:51.299Z",
            activityEvidence = "continuous_drive_no_charging_with_valid_endpoints")
        val partial = DriveDetail(driveId = 1, source = "telemetry_mqtt", startDate = start, endDate = end,
            energyContract = EnergyContract(netEnergy = metric))
        assertNull(partial.resolveDriveEnergy().estimate.energyKwh)
        assertTrue(partial.safeEnergyInputDiagnostic().contains(
            "contract_method=energy_remaining_delta contract_quality=estimated contract_issue=coverage"))
        val inconsistent = partial.copy(energyContract = EnergyContract(netEnergy = metric.copy(coverageRatio = 0.99)))
        assertNull(inconsistent.resolveDriveEnergy().estimate.energyKwh)
        assertTrue(inconsistent.safeEnergyInputDiagnostic().contains("contract_issue=coverage"))
        assertTrue(partial.copy(endDate = "2026-12-01T00:04:00Z").safeEnergyInputDiagnostic()
            .contains("contract_issue=window"))
        assertTrue(partial.copy(energyContract = null).safeEnergyInputDiagnostic()
            .contains("contract_issue=missing_samples"))
    }
}
