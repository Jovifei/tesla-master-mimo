package com.matelink.ui.screens.dashboard

/** Format the source observation in the device's date/time formats, never as a raw UTC label. */
internal fun formatVehicleObservationTime(
    raw: String, dateFormat: java.text.DateFormat, timeFormat: java.text.DateFormat
): String? {
    val instant = com.matelink.util.parseIsoInstant(raw) ?: return null
    return runCatching {
        val date = java.util.Date.from(instant)
        "${dateFormat.format(date)} ${timeFormat.format(date)}"
    }.getOrNull()
}
