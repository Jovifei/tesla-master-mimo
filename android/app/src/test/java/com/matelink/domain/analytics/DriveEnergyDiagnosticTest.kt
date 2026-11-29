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
}
