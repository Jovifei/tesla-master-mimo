package com.matelink.data.api.models

import com.squareup.moshi.Json
import com.squareup.moshi.JsonClass

@JsonClass(generateAdapter = true)
data class DrivesResponse(@Json(name = "data") val data: DrivesData? = null)

@JsonClass(generateAdapter = true)
data class DrivesData(
    @Json(name = "drives") val drives: List<DriveData>? = null,
    @Json(name = "meta") val meta: ApiDataMeta? = null,
    @Json(name = "units") val units: Units? = Units(unitOfLength = "km")
)

@JsonClass(generateAdapter = true)
data class DriveData(
    @Json(name = "drive_id") val driveId: Int,
    @Json(name = "start_date") val startDate: String? = null,
    @Json(name = "end_date") val endDate: String? = null,
    @Json(name = "start_address") val startAddress: String? = null,
    @Json(name = "end_address") val endAddress: String? = null,
    @Json(name = "odometer_details") val odometerDetails: DriveOdometerDetails? = null,
    @Json(name = "duration_min") val durationMin: Int? = null,
    @Json(name = "duration_str") val durationStr: String? = null,
    @Json(name = "speed_max") val speedMax: Int? = null,
    @Json(name = "speed_avg") val speedAvg: Double? = null,
    @Json(name = "power_max") val powerMax: Int? = null,
    @Json(name = "power_min") val powerMin: Int? = null,
    @Json(name = "battery_details") val batteryDetails: DriveBatteryDetails? = null,
    @Json(name = "range_ideal") val rangeIdeal: DriveRange? = null,
    @Json(name = "range_rated") val rangeRated: DriveRange? = null,
    @Json(name = "outside_temp_avg") val outsideTempAvg: Double? = null,
    @Json(name = "inside_temp_avg") val insideTempAvg: Double? = null,
    @Json(name = "energy_consumed_net") val energyConsumedNet: Double? = null,
    @Json(name = "consumption_net") val consumptionNet: Double? = null,
    @Json(name = "source") val source: String? = null,
    @Json(name = "quality_state") val qualityState: String? = null,
    @Json(name = "quality_reason") val qualityReason: String? = null,
    @Json(name = "start_latitude") val startLatitude: Double? = null,
    @Json(name = "start_longitude") val startLongitude: Double? = null,
    @Json(name = "end_latitude") val endLatitude: Double? = null,
    @Json(name = "end_longitude") val endLongitude: Double? = null,
    @Json(name = "energy_contract") val energyContract: EnergyContract? = null,
    @Json(name = "source_instance_id") val sourceInstanceId: String? = null,
    @Json(name = "source_id") val sourceId: String? = null,
    /** Same-response metadata, persisted separately from the raw receipt. */
    @Json(ignore = true) val lengthUnit: String? = null,
    @Json(name = "source_record_id") val sourceRecordId: String? = null,
    /** Captured at the response boundary; retained in local receipts, never today's preference. */
    @Json(name = "_matelink_received_temperature_unit") val temperatureUnit: String? = null,
    @Json(name = "speed_metrics_source") val speedMetricsSource: String? = null,
    @Json(name = "speed_sample_count") val speedSampleCount: Int? = null,
    @Json(name = "covered_net_energy") val coveredNetEnergy: EnergyMetric? = null
) {
    val sourceRecordIdentity: SourceRecordIdentity get() = resolveSourceRecordIdentity(sourceId, sourceRecordId)
    val id: Int get() = driveId
    val hasKnownLengthUnit: Boolean get() = knownDriveLengthUnit(lengthUnit)
    val distance: Double? get() = odometerDetails?.distance?.takeIf { hasKnownLengthUnit }
    val distanceKm: Double? get() = driveDistanceKm(odometerDetails?.distance, lengthUnit)
    val speedMaxKmh: Double? get() = driveDistanceKm(speedMax?.toDouble(), lengthUnit)
    val speedAvgKmh: Double? get() = driveDistanceKm(speedAvg, lengthUnit)
    val startBatteryLevel: Int? get() = batteryDetails?.startBatteryLevel
    val endBatteryLevel: Int? get() = batteryDetails?.endBatteryLevel
    val startRatedRangeKm: Double? get() = driveDistanceKm(rangeRated?.startRange, lengthUnit)
    val endRatedRangeKm: Double? get() = driveDistanceKm(rangeRated?.endRange, lengthUnit)
    val outsideTempC: Double? get() = driveTemperatureC(outsideTempAvg, temperatureUnit, source)
    val insideTempC: Double? get() = driveTemperatureC(insideTempAvg, temperatureUnit, source)
    // Explicit unknown/unsupported contracts must not fall back to an old scalar.
    val netEnergyKwh: Double? get() = if (sourceRecordIdentity.conflicted) null else if (energyContract != null)
        energyContract.netValueForWindow(startDate, endDate)
            ?.takeIf { source == null || energyContract.netEnergy?.source == source }
        else energyConsumedNet?.takeIf { it.isFinite() && legacyScalarEnergyAllowed(source) }
    val efficiencyWhKm: Double?
        get() {
            if (sourceRecordIdentity.conflicted) return null
            val dist = distanceKm?.takeIf { it.isFinite() && it > 0.0 } ?: return null
            val consumed = netEnergyKwh
            if (consumed != null) return (consumed / dist * 1000.0).takeIf(Double::isFinite)
            // Upstream legacy imperial consumption scalars are not a reliable
            // Wh/km contract. A known kWh and distance above can be recomputed.
            return if (lengthUnit != "mi" && energyContract == null && legacyScalarEnergyAllowed(source)) consumptionNet?.takeIf(Double::isFinite) else null
        }
}

@JsonClass(generateAdapter = true)
data class DriveOdometerDetails(
    @Json(name = "odometer_start") val odometerStart: Double? = null,
    @Json(name = "odometer_end") val odometerEnd: Double? = null,
    @Json(name = "odometer_distance") val distance: Double? = null
)

@JsonClass(generateAdapter = true)
data class DriveBatteryDetails(
    @Json(name = "start_battery_level") val startBatteryLevel: Int? = null,
    @Json(name = "end_battery_level") val endBatteryLevel: Int? = null,
    @Json(name = "is_range_ideal") val isRangeIdeal: Boolean? = null
)

@JsonClass(generateAdapter = true)
data class DriveRange(
    @Json(name = "start_range") val startRange: Double? = null,
    @Json(name = "end_range") val endRange: Double? = null,
    @Json(name = "range_diff") val rangeDiff: Double? = null
)

@JsonClass(generateAdapter = true)
data class DriveDetailResponse(@Json(name = "data") val data: DriveDetailData? = null)

@JsonClass(generateAdapter = true)
data class DriveDetailData(
    @Json(name = "car") val car: DriveDetailCar? = null,
    @Json(name = "drive") val drive: DriveDetail? = null,
    @Json(name = "units") val units: Units? = Units(unitOfLength = "km")
)

@JsonClass(generateAdapter = true)
data class DriveDetailCar(
    @Json(name = "car_id") val carId: Int? = null,
    @Json(name = "car_name") val carName: String? = null
)

@JsonClass(generateAdapter = true)
data class DriveDetail(
    @Json(name = "drive_id") val driveId: Int,
    @Json(name = "start_date") val startDate: String? = null,
    @Json(name = "end_date") val endDate: String? = null,
    @Json(name = "start_address") val startAddress: String? = null,
    @Json(name = "end_address") val endAddress: String? = null,
    @Json(name = "odometer_details") val odometerDetails: DriveOdometerDetails? = null,
    @Json(name = "duration_min") val durationMin: Int? = null,
    @Json(name = "duration_str") val durationStr: String? = null,
    @Json(name = "speed_max") val speedMax: Int? = null,
    @Json(name = "speed_avg") val speedAvg: Double? = null,
    @Json(name = "power_max") val powerMax: Int? = null,
    @Json(name = "power_min") val powerMin: Int? = null,
    @Json(name = "battery_details") val batteryDetails: DriveBatteryDetails? = null,
    @Json(name = "range_ideal") val rangeIdeal: DriveRange? = null,
    @Json(name = "range_rated") val rangeRated: DriveRange? = null,
    @Json(name = "outside_temp_avg") val outsideTempAvg: Double? = null,
    @Json(name = "inside_temp_avg") val insideTempAvg: Double? = null,
    @Json(name = "energy_consumed_net") val energyConsumedNet: Double? = null,
    @Json(name = "consumption_net") val consumptionNet: Double? = null,
    @Json(name = "drive_details") val positions: List<DrivePosition>? = null,
    @Json(name = "source") val source: String? = null,
    @Json(name = "quality_state") val qualityState: String? = null,
    @Json(name = "quality_reason") val qualityReason: String? = null,
    @Json(name = "start_latitude") val startLatitude: Double? = null,
    @Json(name = "start_longitude") val startLongitude: Double? = null,
    @Json(name = "end_latitude") val endLatitude: Double? = null,
    @Json(name = "end_longitude") val endLongitude: Double? = null,
    @Json(name = "energy_contract") val energyContract: EnergyContract? = null,
    @Json(name = "source_instance_id") val sourceInstanceId: String? = null,
    @Json(name = "source_id") val sourceId: String? = null,
    @Json(ignore = true) val lengthUnit: String? = null,
    @Json(name = "source_record_id") val sourceRecordId: String? = null,
    @Json(name = "_matelink_received_temperature_unit") val temperatureUnit: String? = null,
    @Json(name = "speed_metrics_source") val speedMetricsSource: String? = null,
    @Json(name = "speed_sample_count") val speedSampleCount: Int? = null,
    @Json(name = "covered_net_energy") val coveredNetEnergy: EnergyMetric? = null
) {
    val sourceRecordIdentity: SourceRecordIdentity get() = resolveSourceRecordIdentity(sourceId, sourceRecordId)
    val id: Int get() = driveId
    val hasKnownLengthUnit: Boolean get() = knownDriveLengthUnit(lengthUnit)
    val distance: Double? get() = odometerDetails?.distance?.takeIf { hasKnownLengthUnit }
    val distanceKm: Double? get() = driveDistanceKm(odometerDetails?.distance, lengthUnit)
    val speedMaxKmh: Double? get() = driveDistanceKm(speedMax?.toDouble(), lengthUnit)
    val speedAvgKmh: Double? get() = driveDistanceKm(speedAvg, lengthUnit)
    val startBatteryLevel: Int? get() = batteryDetails?.startBatteryLevel
    val endBatteryLevel: Int? get() = batteryDetails?.endBatteryLevel
    val startRatedRangeKm: Double? get() = driveDistanceKm(rangeRated?.startRange, lengthUnit)
    val endRatedRangeKm: Double? get() = driveDistanceKm(rangeRated?.endRange, lengthUnit)
    val outsideTempC: Double? get() = driveTemperatureC(outsideTempAvg, temperatureUnit, source)
    val insideTempC: Double? get() = driveTemperatureC(insideTempAvg, temperatureUnit, source)
    val netEnergyKwh: Double? get() = if (sourceRecordIdentity.conflicted) null else if (energyContract != null)
        energyContract.netValueForWindow(startDate, endDate)
            ?.takeIf { source == null || energyContract.netEnergy?.source == source }
        else energyConsumedNet?.takeIf { it.isFinite() && legacyScalarEnergyAllowed(source) }
}

@JsonClass(generateAdapter = true)
data class DrivePosition(
    @Json(name = "date") val date: String? = null,
    @Json(name = "latitude") val latitude: Double? = null,
    @Json(name = "longitude") val longitude: Double? = null,
    @Json(name = "speed") val speed: Double? = null,
    @Json(name = "power") val power: Double? = null,
    @Json(name = "battery_level") val batteryLevel: Int? = null,
    @Json(name = "elevation") val elevation: Int? = null,
    @Json(name = "climate_info") val climateInfo: DriveClimateInfo? = null,
    @Json(name = "battery_info") val batteryInfo: DriveBatteryInfo? = null
) {
    val insideTemp: Double? get() = climateInfo?.insideTemp
    val outsideTemp: Double? get() = climateInfo?.outsideTemp
    val isClimateOn: Boolean get() = climateInfo?.isClimateOn == true
    val isBatteryHeaterOn: Boolean get() = batteryInfo?.batteryHeater == true
}

@JsonClass(generateAdapter = true)
data class DriveBatteryInfo(
    @Json(name = "battery_heater") val batteryHeater: Boolean? = null,
    @Json(name = "battery_heater_on") val batteryHeaterOn: Boolean? = null,
    @Json(name = "battery_heater_no_power") val batteryHeaterNoPower: Boolean? = null
)

@JsonClass(generateAdapter = true)
data class DriveClimateInfo(
    @Json(name = "inside_temp") val insideTemp: Double? = null,
    @Json(name = "outside_temp") val outsideTemp: Double? = null,
    @Json(name = "is_climate_on") val isClimateOn: Boolean? = null,
    @Json(name = "fan_status") val fanStatus: Int? = null,
    @Json(name = "driver_temp_setting") val driverTempSetting: Double? = null,
    @Json(name = "passenger_temp_setting") val passengerTempSetting: Double? = null
)
