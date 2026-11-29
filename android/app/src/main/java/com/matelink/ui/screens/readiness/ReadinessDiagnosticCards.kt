package com.matelink.ui.screens.readiness

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.clickable
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.matelink.R

@Composable
fun ReadinessDiagnosticCards(facts: List<DiagnosticFact>, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(stringResource(R.string.diagnostic_title), style = MaterialTheme.typography.titleLarge)
        Text(stringResource(R.string.ui_diagnostic_overview), style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        facts.forEach { fact -> DiagnosticCard(fact) }
    }
}

@Composable
private fun DiagnosticCard(fact: DiagnosticFact) {
    var expanded by remember(fact.step) { mutableStateOf(false) }
    val title = when (fact.step) {
        DiagnosticStep.AUTHORIZATION -> R.string.diagnostic_authorization
        DiagnosticStep.VEHICLE -> R.string.diagnostic_vehicle
        DiagnosticStep.RECEIVE -> R.string.diagnostic_receive
        DiagnosticStep.QUALIFICATION -> R.string.diagnostic_qualification
        DiagnosticStep.HISTORY -> R.string.diagnostic_history
        DiagnosticStep.DISPLAY -> R.string.diagnostic_display
    }
    val icon = when (fact.step) {
        DiagnosticStep.AUTHORIZATION -> Icons.Filled.VerifiedUser
        DiagnosticStep.VEHICLE -> Icons.Filled.DirectionsCar
        DiagnosticStep.RECEIVE -> Icons.Filled.CloudDownload
        DiagnosticStep.QUALIFICATION -> Icons.Filled.FactCheck
        DiagnosticStep.HISTORY -> Icons.Filled.History
        DiagnosticStep.DISPLAY -> Icons.Filled.Notifications
    }
    Card(modifier = Modifier.fillMaxWidth().testTag("diagnostic_${fact.step}"),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth().clickable { expanded = !expanded }.heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
                Text(stringResource(title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                Text(stringResource(when (fact.result) {
                DiagnosticResult.UNKNOWN -> R.string.ui_not_checked
                DiagnosticResult.PASS -> when {
                    fact.step == DiagnosticStep.DISPLAY -> R.string.diagnostic_handled
                    fact.step == DiagnosticStep.RECEIVE && fact.olderReceipt -> R.string.diagnostic_older_receipt
                    fact.step == DiagnosticStep.RECEIVE -> R.string.diagnostic_recorded_receipt
                    fact.step == DiagnosticStep.QUALIFICATION -> R.string.diagnostic_stored_qualification
                    else -> R.string.diagnostic_observed
                }
                DiagnosticResult.WAITING -> when (fact.step) {
                    DiagnosticStep.AUTHORIZATION -> R.string.telemetry_setup_permission_required
                    DiagnosticStep.RECEIVE -> R.string.data_readiness_status_waiting_vehicle
                    else -> R.string.diagnostic_empty
                }
            }), style = MaterialTheme.typography.labelLarge, color = if (fact.olderReceipt)
                MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary)
                Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                    contentDescription = stringResource(if (expanded) R.string.diagnostic_hide else R.string.diagnostic_details))
            }
            AnimatedVisibility(expanded) { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(diagnosticDetail(fact), style = MaterialTheme.typography.bodyMedium)
            Text(stringResource(R.string.data_readiness_source, stringResource(when (fact.source) {
                "scoped_response" -> R.string.diagnostic_source_response
                "verified_identity" -> R.string.diagnostic_source_identity
                "telemetry_mqtt" -> R.string.diagnostic_source_telemetry_mqtt
                "fleet_api" -> R.string.diagnostic_source_fleet_api
                "room_verified", "room_qualified" -> R.string.diagnostic_source_room
                "room_projection" -> R.string.diagnostic_source_projection
                "notification_journal" -> R.string.diagnostic_source_journal
                else -> R.string.visual_status_unknown
            })), style = MaterialTheme.typography.bodySmall)
            Text(stringResource(R.string.data_readiness_last_observed,
                fact.observedAt ?: stringResource(R.string.visual_status_unknown)), style = MaterialTheme.typography.bodySmall)
            } }
        }
    }
}

@Composable
private fun diagnosticDetail(fact: DiagnosticFact): String {
    val parts = fact.detail.split(':')
    val existing = when (parts.first()) {
        "scoped_authorization" -> stringResource(R.string.diagnostic_authorization_detail)
        "scoped_identity" -> stringResource(R.string.diagnostic_vehicle_detail)
        "cached_identity" -> stringResource(R.string.diagnostic_cached_vehicle_detail)
        "collector_receipt" -> stringResource(R.string.diagnostic_receive_tpms_detail)
        "source_observation", "waiting_vehicle" -> stringResource(R.string.diagnostic_receive_detail)
        "qualified" -> stringResource(R.string.diagnostic_projection_detail,
            parts.getOrNull(1)?.toIntOrNull() ?: 0, parts.getOrNull(2)?.toIntOrNull() ?: 0, parts.getOrNull(3)?.toIntOrNull() ?: 0)
        "history" -> stringResource(R.string.diagnostic_history_detail,
            parts.getOrNull(1)?.toIntOrNull() ?: 0, parts.getOrNull(2)?.toIntOrNull() ?: 0, parts.getOrNull(3)?.toIntOrNull() ?: 0)
        "permission_required" -> stringResource(R.string.diagnostic_permission_detail)
        "delivery" -> stringResource(R.string.diagnostic_delivery_detail,
            stringResource(when (parts.getOrNull(1)) {
                "true" -> R.string.diagnostic_enabled
                "false" -> R.string.diagnostic_disabled
                else -> R.string.visual_status_unknown
            }), parts.getOrNull(2)?.toIntOrNull() ?: 0, parts.getOrNull(3)?.toIntOrNull() ?: 0, parts.getOrNull(4)?.toIntOrNull() ?: 0)
        else -> stringResource(R.string.diagnostic_unknown_detail)
    }
    val official = fact.officialFleet ?: return existing
    val detail = when (fact.step) {
        DiagnosticStep.AUTHORIZATION -> stringResource(R.string.diagnostic_fleet_summary,
            stringResource(when (official.availability) {
                FleetDiagnosticAvailability.AVAILABLE -> R.string.diagnostic_fleet_available
                FleetDiagnosticAvailability.PARTIAL -> R.string.diagnostic_fleet_partial
                FleetDiagnosticAvailability.UNAVAILABLE -> R.string.data_readiness_status_unavailable
                FleetDiagnosticAvailability.UNKNOWN -> R.string.visual_status_unknown
            }),
            fleetRequestText(official.statusRead), fleetRequestText(official.configRead), fleetRequestText(official.errorsRead))
        DiagnosticStep.VEHICLE -> stringResource(R.string.diagnostic_fleet_vehicle,
            fleetBooleanText(official.paired), fleetBooleanText(official.streamingEnabled))
        DiagnosticStep.RECEIVE -> stringResource(R.string.diagnostic_fleet_config,
            fleetBooleanText(official.configSynced), fleetMatchText(official.serviceTargetMatches),
            fleetMatchText(official.fieldsMatch), fleetMatchText(official.caMatches),
            stringResource(when {
                official.recentErrorCount == null -> R.string.visual_status_unknown
                official.recentErrorCount > 0 -> R.string.diagnostic_fleet_errors_present
                else -> R.string.diagnostic_fleet_no_errors
            }))
        else -> return existing
    }
    return "$existing\n\n$detail"
}

@Composable
private fun fleetBooleanText(value: Boolean?): String = stringResource(when (value) {
    true -> R.string.diagnostic_fleet_yes
    false -> R.string.diagnostic_fleet_no
    null -> R.string.visual_status_unknown
})

@Composable
private fun fleetRequestText(read: FleetDiagnosticRead): String {
    return stringResource(when (read.state) {
        FleetDiagnosticRequestState.OK -> R.string.diagnostic_fleet_read_ok
        FleetDiagnosticRequestState.ERROR -> R.string.diagnostic_fleet_read_error
        FleetDiagnosticRequestState.NOT_ATTEMPTED -> R.string.diagnostic_fleet_not_attempted
        FleetDiagnosticRequestState.UNKNOWN -> R.string.visual_status_unknown
    })
}

@Composable
private fun fleetMatchText(matches: Boolean?): String = stringResource(when (matches) {
    true -> R.string.diagnostic_fleet_matches
    false -> R.string.diagnostic_fleet_mismatch
    null -> R.string.visual_status_unknown
})
