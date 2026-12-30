package com.matelink.data.api.models

import com.squareup.moshi.Json
import com.squareup.moshi.JsonClass
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.math.abs

/** Versioned, additive contract. Values do not acquire measurement status merely by crossing an API. */
@JsonClass(generateAdapter = true)
data class EnergyContract(
    @Json(name = "version") val version: Int = 1,
    @Json(name = "net_energy") val netEnergy: EnergyMetric? = null,
    @Json(name = "battery_input") val batteryInput: EnergyMetric? = null,
    @Json(name = "ac_input") val acInput: EnergyMetric? = null,
    @Json(name = "stored_change") val storedChange: EnergyMetric? = null,
    @Json(name = "ac_loss") val acLoss: EnergyMetric? = null,
    @Json(name = "ac_efficiency") val acEfficiency: Double? = null,
    @Json(name = "charge_mode") val chargeMode: String? = null,
    @Json(name = "charge_mode_evidence") val chargeModeEvidence: String? = null
)

@JsonClass(generateAdapter = true)
data class EnergyMetric(
    @Json(name = "value_kwh") val valueKwh: Double? = null,
    @Json(name = "unit") val unit: String = "kWh",
    @Json(name = "method") val method: String? = null,
    @Json(name = "measurement_point") val measurementPoint: String? = null,
    @Json(name = "source") val source: String? = null,
    @Json(name = "source_field") val sourceField: String? = null,
    @Json(name = "quality") val quality: String = "unknown",
    @Json(name = "reason") val reason: String? = null,
    @Json(name = "start_date") val startDate: String? = null,
    @Json(name = "end_date") val endDate: String? = null,
    @Json(name = "observed_start_at") val observedStartAt: String? = null,
    @Json(name = "observed_end_at") val observedEndAt: String? = null,
    @Json(name = "time_basis") val timeBasis: String? = null,
    @Json(name = "coverage_kind") val coverageKind: String? = null,
    @Json(name = "coverage_seconds") val coverageSeconds: Double? = null,
    @Json(name = "coverage_ratio") val coverageRatio: Double? = null,
    /** Diagnostic covered-subset integral; never a substitute for whole-window value_kwh. */
    @Json(name = "covered_energy_kwh") val coveredEnergyKwh: Double? = null,
    @Json(name = "activity_evidence") val activityEvidence: String? = null,
    @Json(name = "capacity_kwh") val capacityKwh: Double? = null,
    @Json(name = "capacity_basis") val capacityBasis: String? = null,
    @Json(name = "capacity_source_field") val capacitySourceField: String? = null,
    @Json(name = "capacity_model") val capacityModel: String? = null,
    @Json(name = "capacity_trim") val capacityTrim: String? = null,
    @Json(name = "calculation_version") val calculationVersion: Int? = null,
    @Json(name = "start_soc") val startSoc: Int? = null,
    @Json(name = "end_soc") val endSoc: Int? = null,
    @Json(name = "current_polarity") val currentPolarity: String? = null,
    @Json(name = "calibration_basis") val calibrationBasis: String? = null,
    @Json(name = "calibration_sample_count") val calibrationSampleCount: Int? = null,
    @Json(name = "gap_fill_method") val gapFillMethod: String? = null,
    @Json(name = "gap_fill_seconds") val gapFillSeconds: Double? = null
) {
    val isEstimated: Boolean get() = quality == "estimated"

    fun valueForWindow(start: String?, end: String?): Double? {
        val value = valueKwh?.takeIf(Double::isFinite) ?: return null
        if (unit != "kWh" || source.isNullOrBlank() || quality !in setOf("reported", "estimated")) return null
        if (!matchesWindow(start, end)) return null
        val validMethod = when (method) {
            "api_reported_net" -> quality == "reported" && measurementPoint == "reported_net"
            "drive_power_integral" -> isEstimated && measurementPoint == "drive_power" && coverageKind == "time" && validPowerCoverage()
            "pack_power_integral" -> validPackPowerWindow(start, end)
            "energy_remaining_delta" -> isEstimated && measurementPoint in setOf("nominal_battery_remaining", "battery_energy_remaining") && coverageKind == "endpoints" && fullCoverage()
            "soc_capacity_estimate" -> isEstimated && measurementPoint == "battery_soc" && coverageKind == "endpoints" && fullCoverage() && validCapacityEstimate(value)
            "session_counter_delta" -> quality == "reported" && measurementPoint in setOf("battery_input", "ac_charger_input") && coverageKind == "endpoints" && fullCoverage()
            "compatible_ac_balance" -> isEstimated && measurementPoint == "ac_to_battery" && coverageKind == "endpoints" && fullCoverage()
            else -> false
        }
        return value.takeIf { validMethod }
    }

    internal fun matchesWindow(start: String?, end: String?): Boolean {
        val expectedStart = energyInstant(start) ?: return false
        val expectedEnd = energyInstant(end) ?: return false
        return expectedEnd.isAfter(expectedStart) && energyInstant(startDate) == expectedStart && energyInstant(endDate) == expectedEnd
    }

    internal fun fullCoverage() = coverageRatio?.takeIf(Double::isFinite)?.let { it >= 1.0 - 1e-9 && it <= 1.0 } == true
    internal fun validPowerCoverage() = coverageRatio?.takeIf(Double::isFinite)?.let { it >= 0.85 && it <= 1.0 + 1e-6 } == true

    private fun validPackPowerWindow(start: String?, end: String?): Boolean {
        if (!isEstimated || measurementPoint != "battery_terminal" || source != "telemetry_mqtt" ||
            sourceField != "PackVoltage*PackCurrent" || coverageKind != "time" || timeBasis != "collector_received_at" ||
            reason != "calibrated_pack_power_estimate" || calibrationBasis != "same_vehicle_charge_counter_soc" ||
            (calibrationSampleCount ?: 0) <= 0 || currentPolarity !in setOf("positive_current_charging", "negative_current_charging")) return false
        val ratio = coverageRatio?.takeIf { it.isFinite() && it > 0.0 && it <= 1.0 } ?: return false

        val from = energyInstant(start) ?: return false
        val to = energyInstant(end) ?: return false
        val duration = Duration.between(from, to)
        val windowSeconds = duration.seconds + duration.nano / 1e9
        val covered = coverageSeconds?.takeIf { it.isFinite() && it > 0.0 } ?: return false
        if (covered > windowSeconds + 1e-3 || abs(covered / windowSeconds - ratio) > 1e-5) return false
        if (gapFillMethod == null && gapFillSeconds == null) return validPowerCoverage()
        if (gapFillMethod != "last_valid_sample") return false
        val filled = gapFillSeconds?.takeIf { it.isFinite() && it > 0.0 } ?: return false
        val first = energyInstant(observedStartAt) ?: return false
        if (first.isBefore(from) || !first.isBefore(to)) return false
        val remaining = Duration.between(first, to).let { it.seconds + it.nano / 1e9 }
        val estimatedSeconds = covered + filled
        return estimatedSeconds.isFinite() && estimatedSeconds <= windowSeconds + 1e-3 &&
            abs(estimatedSeconds - remaining) <= 1e-3 && estimatedSeconds / windowSeconds >= 0.85
    }

    /** Returns observed battery input only for its proven subwindow, never as a full-session reading. */
    internal fun partialBatteryInputForWindow(start: String?, end: String?): Double? {
        if (unit != "kWh" || method != "session_counter_delta" ||
            measurementPoint != "battery_input" || source != "telemetry_mqtt" ||
            sourceField != "DCChargingEnergyIn" || quality != "unknown" ||
            reason != "partial_counter_window" || valueKwh != null ||
            coverageKind != "endpoints" || timeBasis != "collector_received_at") return null
        val sessionStart = energyInstant(start) ?: return null
        val sessionEnd = energyInstant(end) ?: return null
        val metricStart = energyInstant(startDate) ?: return null
        val metricEnd = energyInstant(endDate) ?: return null
        if (!sessionEnd.isAfter(sessionStart) ||
            metricStart.truncatedTo(ChronoUnit.MICROS) != sessionStart.truncatedTo(ChronoUnit.MICROS) ||
            metricEnd.truncatedTo(ChronoUnit.MICROS) != sessionEnd.truncatedTo(ChronoUnit.MICROS)) return null
        val first = energyInstant(observedStartAt) ?: return null
        val last = energyInstant(observedEndAt) ?: return null
        if (first.isBefore(sessionStart) || last.isAfter(sessionEnd) || !last.isAfter(first)) return null
        val observed = Duration.between(first, last)
        val session = Duration.between(sessionStart, sessionEnd)
        fun Duration.secondsWithFraction() = seconds.toDouble() + nano / 1e9
        val actualRatio = observed.secondsWithFraction() / session.secondsWithFraction()
        val declaredRatio = coverageRatio?.takeIf { it.isFinite() && it > 0 && it < 1 }
            ?: if (coverageRatio == null) actualRatio else return null
        if (!actualRatio.isFinite() || abs(actualRatio - declaredRatio) > 1e-6) return null
        return coveredEnergyKwh?.takeIf { it.isFinite() && it >= 0.0 }
    }

    private fun validCapacityEstimate(value: Double): Boolean {
        val capacity = capacityKwh?.takeIf { it.isFinite() && it > 0.0 } ?: return false
        val first = startSoc?.takeIf { it in 0..100 } ?: return false
        val last = endSoc?.takeIf { it in 0..100 } ?: return false
        if (calculationVersion != 1 || capacityBasis !in setOf("default_assumption", "model_assumption",
                "model_trim_assumption", "provided_capacity", "api_reported_current_capacity")) return false
        if (reason in setOf("rated_range_delta_estimate", "rated_range_nominal_short_trip")) {
            return value.isFinite() && value > 0.0 && value <= 30.0
        }
        val expected = (first - last) / 100.0 * capacity
        return first != last && kotlin.math.abs(value - expected) <= 1e-9 * maxOf(1.0, kotlin.math.abs(expected))
    }
}

/** One method/quality mapping for persisted summaries, details and history cards. */
fun EnergyMetric?.driveEnergySource(): String? = when {
    this == null -> "api" // Legacy scalar compatibility is qualified by the caller.
    quality == "estimated" && method in setOf("drive_power_integral", "pack_power_integral") -> "power_samples"
    quality == "estimated" && method == "energy_remaining_delta" -> "energy_remaining_delta"
    quality == "estimated" && method == "soc_capacity_estimate" -> "soc_capacity_estimate"
    quality == "reported" && method == "api_reported_net" -> "api"
    else -> null
}

/**
 * The deployed bb09 API has no versioned counter/window contract. Its older
 * Fleet MQTT scalar may be AC/DC mixed or stale after reset, so do NOT
 * promote that numeric value to measured whole-session battery energy.
 * Historical TeslaMate and pre-source-tag legacy self-hosted values retain
 * their prior compatibility projection; neither is proof of a Fleet event.
 */
internal fun legacyScalarEnergyAllowed(source: String?): Boolean =
    source == null || source == "teslamate_archive"

/** An empty backend drive placeholder supplies no new claim; explicit invalidation still wins. */
internal fun EnergyContract?.forDriveEnergyResolution(source: String?, start: String?, end: String?): EnergyContract? {
    val contract = this ?: return null
    val metric = contract.netEnergy ?: return contract
    if (contract.version != 1 || metric.copy(source = null, startDate = null, endDate = null) !=
        EnergyMetric(reason = "no_verified_driving_net_energy")) return contract
    if (metric.source != null && metric.source != source) return contract
    fun matches(boundary: String?, expected: String?): Boolean = boundary == null ||
        (energyInstant(boundary) != null && energyInstant(boundary) == energyInstant(expected))
    return if (matches(metric.startDate, start) && matches(metric.endDate, end)) null else contract
}

private fun energyInstant(raw: String?): Instant? = com.matelink.util.parseIsoInstant(raw)

fun EnergyContract?.netValueForWindow(start: String?, end: String?): Double? =
    this?.takeIf { it.version == 1 }?.netEnergy?.takeIf { metric ->
        (metric.method == "api_reported_net" && metric.measurementPoint == "reported_net") ||
            (metric.method == "drive_power_integral" && metric.measurementPoint == "drive_power") ||
            (metric.method == "pack_power_integral" && metric.measurementPoint == "battery_terminal") ||
            (metric.method == "energy_remaining_delta" && metric.measurementPoint == "nominal_battery_remaining" &&
                metric.hasDrivingNominalEndpoints(start, end)) ||
            (metric.method == "soc_capacity_estimate" && metric.measurementPoint == "battery_soc")
    }?.valueForWindow(start, end)

private const val MIN_NOMINAL_DRIVE_COVERAGE = 0.9

private fun EnergyMetric.hasDrivingNominalEndpoints(start: String?, end: String?): Boolean =
    drivingNominalEndpointIssue(start, end) == null

private fun EnergyMetric.drivingNominalEndpointIssue(start: String?, end: String?): DriveEnergyIssue? {
    val invalid = DriveEnergyIssue.ENDPOINTS
    if (source != "telemetry_mqtt" || sourceField != "EnergyRemaining" || timeBasis != "collector_received_at" ||
        activityEvidence != "continuous_drive_no_charging_with_valid_endpoints") return invalid
    val from = energyInstant(start) ?: return invalid
    val to = energyInstant(end) ?: return invalid
    val first = energyInstant(observedStartAt) ?: return invalid
    val last = energyInstant(observedEndAt) ?: return invalid
    if (!to.isAfter(from) || !last.isAfter(first) || first.isBefore(from) || last.isAfter(to)) return invalid
    fun seconds(a: Instant, b: Instant): Double = Duration.between(a, b).let { it.seconds + it.nano / 1e9 }
    if (seconds(from, first) > 30.0 || seconds(last, to) > 30.0) return invalid
    return DriveEnergyIssue.COVERAGE.takeIf { seconds(first, last) < seconds(from, to) * MIN_NOMINAL_DRIVE_COVERAGE }
}

internal enum class DriveEnergyIssue {
    MISSING_SAMPLES, IDENTITY, CONTRACT_FORMAT, WINDOW, COVERAGE, ENDPOINTS, UNVERIFIED
}

internal fun DriveDetail.driveEnergyIssue(): DriveEnergyIssue? {
    if (sourceRecordIdentity.conflicted) return DriveEnergyIssue.IDENTITY
    if (netEnergyKwh != null) return null
    val receipt = energyContract
    val metric = receipt?.netEnergy
    if (metric?.valueKwh?.isFinite() != true) {
        val hasPower = positions.orEmpty().any { it.power?.isFinite() == true }
        val hasSoc = startBatteryLevel != null && endBatteryLevel != null
        return if (!hasPower && !hasSoc && metric?.coveredEnergyKwh?.isFinite() != true)
            DriveEnergyIssue.MISSING_SAMPLES else DriveEnergyIssue.UNVERIFIED
    }
    if (receipt?.version != 1 || metric.unit != "kWh" || metric.source.isNullOrBlank()) {
        return DriveEnergyIssue.CONTRACT_FORMAT
    }
    if (source != null && metric.source != source) return DriveEnergyIssue.IDENTITY
    if (!metric.matchesWindow(startDate, endDate)) return DriveEnergyIssue.WINDOW
    if (metric.method == "energy_remaining_delta" && metric.measurementPoint == "nominal_battery_remaining") {
        metric.drivingNominalEndpointIssue(startDate, endDate)?.let { return it }
        if (!metric.fullCoverage()) return DriveEnergyIssue.COVERAGE
    }
    if (((metric.method == "drive_power_integral" && metric.measurementPoint == "drive_power") ||
            (metric.method == "pack_power_integral" && metric.measurementPoint == "battery_terminal")) &&
        metric.coverageKind == "time" && !metric.validPowerCoverage()) return DriveEnergyIssue.COVERAGE
    return DriveEnergyIssue.UNVERIFIED
}

// The archive and Fleet producers use a separate signed kWh field for covered intervals.
fun DriveData.verifiedCoveredNetEnergy(): EnergyMetric? =
    coveredNetEnergy.verifiedDriveSubset(source, startDate, endDate, qualityState,
        sourceRecordIdentity.conflicted, netEnergyKwh,
        energyContract.forDriveEnergyResolution(source, startDate, endDate) != null)

fun DriveDetail.verifiedCoveredNetEnergy(): EnergyMetric? =
    coveredNetEnergy.verifiedDriveSubset(source, startDate, endDate, qualityState,
        sourceRecordIdentity.conflicted, netEnergyKwh,
        energyContract.forDriveEnergyResolution(source, startDate, endDate) != null)

private fun EnergyMetric?.verifiedDriveSubset(
    driveSource: String?, driveStart: String?, driveEnd: String?, driveQuality: String?,
    identityConflict: Boolean, fullEnergy: Double?, hasOtherEnergyContract: Boolean
): EnergyMetric? {
    val metric = this ?: return null
    if (identityConflict || driveQuality == "quarantined" || fullEnergy != null || hasOtherEnergyContract ||
        metric.unit != "kWh" || metric.source != driveSource) return null
    val validProducer = when (driveSource) {
        "telemetry_mqtt" -> metric.method == "pack_power_integral" && metric.measurementPoint == "battery_terminal"
        "teslamate_archive" -> metric.method == "drive_power_integral" && metric.measurementPoint == "drive_power"
        else -> false
    }
    if (!validProducer || metric.valueKwh?.let { it.isFinite() && abs(it) <= 200.0 } != true) return null
    val start = energyInstant(driveStart) ?: return null
    val end = energyInstant(driveEnd) ?: return null
    if (!end.isAfter(start) || start != energyInstant(metric.startDate) || end != energyInstant(metric.endDate)) return null
    val window = Duration.between(start, end).let { it.seconds + it.nano / 1e9 }
    val ratio = metric.coverageRatio?.takeIf { it.isFinite() && it > 0.0 && it < 0.85 } ?: return null
    val seconds = metric.coverageSeconds?.takeIf { it.isFinite() && it > 0.0 && it < window } ?: return null
    return metric.takeIf { abs(seconds - window * ratio) <= 0.05 }
}
