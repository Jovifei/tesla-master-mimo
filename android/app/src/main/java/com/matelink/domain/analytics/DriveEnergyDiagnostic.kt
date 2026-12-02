package com.matelink.domain.analytics

import com.matelink.data.api.models.DriveDetail
import com.matelink.data.api.models.driveEnergyIssue
import com.matelink.data.api.models.legacyScalarEnergyAllowed
import com.matelink.data.api.models.verifiedCoveredNetEnergy

/** Fixed vocabulary only: no record IDs, coordinates, response strings, tokens or URLs. */
internal fun DriveDetail.safeEnergyInputDiagnostic(): String {
    val metric = energyContract?.netEnergy
    val unit = when (lengthUnit) { "km" -> "km"; "mi" -> "mi"; null -> "legacy"; else -> "unknown" }
    val sourceCategory = source?.takeIf { it in setOf("telemetry_mqtt", "fleet_api", "teslamate_archive", "local_import", "local_history") }
        ?: if (source == null) "legacy" else "other"
    return "energy_contract=${energyContract != null} contract_value=${metric?.valueKwh?.isFinite() == true}" +
        " contract_qualified=${energyContract != null && netEnergyKwh != null} scalar_value=${energyConsumedNet?.isFinite() == true}" +
        " covered_wire=${coveredNetEnergy != null} covered_verified=${verifiedCoveredNetEnergy() != null}" +
        " scalar_source_allowed=${legacyScalarEnergyAllowed(source)} length_unit=$unit" +
        " distance_available=${distanceKm?.let { it.isFinite() && it > 0.0 } == true}" +
        " power_samples=${positions.orEmpty().count { it.power?.isFinite() == true }}" +
        " soc_endpoints=${startBatteryLevel != null && endBatteryLevel != null}" +
        " source_category=$sourceCategory identity_conflict=${sourceRecordIdentity.conflicted}" +
        " source_instance_present=${!sourceInstanceId.isNullOrBlank()} source_record_present=${!sourceRecordId.isNullOrBlank()}" +
        " contract_method=${metric?.method?.takeIf { it in driveEnergyMethods } ?: "other"}" +
        " contract_quality=${metric?.quality?.takeIf { it in driveEnergyQualities } ?: "other"}" +
        " contract_issue=${driveEnergyIssue()?.name?.lowercase() ?: "none"}"

}

private val driveEnergyMethods = setOf("api_reported_net", "drive_power_integral", "pack_power_integral",
    "energy_remaining_delta", "soc_capacity_estimate")
private val driveEnergyQualities = setOf("estimated", "reported", "unknown", "partial")

internal fun safeEnergyResolutionDiagnostic(proposed: ResolvedDriveEnergy, resolved: ResolvedDriveEnergy): String {
    val reasons = setOf("invalid_window", "non_finite_integral", "invalid_sample_timestamp", "missing_window",
        "no_covered_interval", "incomplete_power_coverage", "complete_power_window", "api_reported_net_energy",
        "energy_remaining_delta", "power_integral_short_trip", "soc_unchanged_resolution_limit",
        "soc_capacity_estimate", "rated_range_delta_estimate", "rated_range_nominal_short_trip",
        "no_verified_driving_net_energy", "unqualified_energy_contract", "calibrated_pack_power_estimate")
    val reason = resolved.estimate.qualityReason?.takeIf { it in reasons } ?: "other"
    val ratio = resolved.estimate.coverageRatio?.takeIf { it.isFinite() && it in 0.0..1.0 }
    return "proposed_energy=${proposed.estimate.energyKwh != null} resolved_energy=${resolved.estimate.energyKwh != null}" +
        " efficiency_available=${resolved.estimate.efficiencyWhKm != null}" +
        " source=${resolved.estimate.source.name.lowercase()}" +
        " coverage_available=${ratio != null} coverage_ratio=${ratio ?: "none"} reason=$reason"
}
