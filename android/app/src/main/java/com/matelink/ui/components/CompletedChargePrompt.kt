package com.matelink.ui.components

import androidx.compose.runtime.*
import androidx.compose.material3.*
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.hilt.navigation.compose.hiltViewModel
import com.matelink.R
import androidx.compose.ui.res.stringResource
import com.matelink.data.local.*
import com.matelink.data.local.dao.DriveSummaryDao
import com.matelink.data.local.dao.ChargeSummaryDao
import com.matelink.data.sync.canPublishCompletion
import com.matelink.data.sync.matchesDrive
import com.matelink.data.sync.matchesCharge
import com.matelink.data.sync.resolvePendingCompletion
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.update
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject

internal data class CompletionPromptSnapshot(
    val scope: HistoryReadScope,
    val scopeKey: String,
    val events: List<CompletedChargeEvent>,
    val epoch: Long
) {
    val latest: CompletedChargeEvent get() = events.maxBy { Instant.parse(it.endDate) }
}

@HiltViewModel
class CompletedChargePromptViewModel @Inject constructor(
    private val store: CompletedChargeEventStore,
    private val vehicles: VehicleContextRepository,
    private val settings: SettingsDataStore,
    private val sessions: JourVoltSessionStore,
    private val modes: ConnectionModeStore,
    private val drives: DriveSummaryDao,
    private val charges: ChargeSummaryDao
) : ViewModel() {
    private val epoch = MutableStateFlow(0L)
    private val dismissing = AtomicBoolean(false)

    private suspend fun currentScope(): HistoryReadScope? = try {
        vehicles.captureReadScope()
    } catch (e: CancellationException) { throw e } catch (_: Exception) { null }

    private suspend fun qualified(event: CompletedChargeEvent, remoteId: Int, scope: HistoryReadScope): Boolean {
        val context = vehicles.cachedContextForRemote(remoteId, scope) ?: return false
        val localId = context.localHistoryCarId
        val key = completionScopeKey(scope, localId, remoteId)
        return when (event.kind) {
            "drive" -> resolvePendingCompletion(event, localId, remoteId, key,
                { vehicles.isHistoryContextCurrent(scope, context) }, { drives.get(localId, event.chargeId) },
                { it.canPublishCompletion(scope.source) && event.matchesDrive(it) }) != null
            "charge" -> resolvePendingCompletion(event, localId, remoteId, key,
                { vehicles.isHistoryContextCurrent(scope, context) }, { charges.get(localId, event.chargeId) },
                { it.canPublishCompletion(scope.source) && event.matchesCharge(it) }) != null
            else -> false
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    internal fun pending(remoteId: Int) = combine(store.changes, settings.settings, sessions.session, modes.mode, epoch) {
        _, _, _, _, generation -> generation
    }.mapLatest { generation ->
        try {
            if (dismissing.get()) return@mapLatest null
            val scope = currentScope() ?: return@mapLatest null
            val context = vehicles.cachedContextForRemote(remoteId, scope) ?: return@mapLatest null
            val key = completionScopeKey(scope, context.localHistoryCarId, remoteId)
            val events = store.appEvents(context.localHistoryCarId, key).first()
                .filter { !it.appConsumed && qualified(it, remoteId, scope) }
            if (events.isEmpty() || dismissing.get() || epoch.value != generation ||
                !vehicles.isHistoryContextCurrent(scope, context)) null
            else CompletionPromptSnapshot(scope, key, events, generation)
        } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
    }

    internal fun isCurrent(snapshot: CompletionPromptSnapshot) = !dismissing.get() && snapshot.epoch == epoch.value

    internal fun dismiss(snapshot: CompletionPromptSnapshot, remoteId: Int, onOpen: (() -> Unit)? = null): Job? {
        if (!isCurrent(snapshot) || !dismissing.compareAndSet(false, true)) return null
        epoch.update { it + 1 }
        return viewModelScope.launch {
            try {
                val scope = currentScope() ?: return@launch
                if (scope != snapshot.scope) return@launch
                val context = vehicles.cachedContextForRemote(remoteId, scope) ?: return@launch
                val key = completionScopeKey(scope, context.localHistoryCarId, remoteId)
                if (key != snapshot.scopeKey) return@launch
                val eligible = snapshot.events.filter { qualified(it, remoteId, scope) }
                if (eligible.isEmpty() || !vehicles.isHistoryContextCurrent(scope, context)) return@launch
                store.consumeAppBatch(eligible) { vehicles.isHistoryContextCurrentNow(scope, context) }
                if (snapshot.latest in eligible && vehicles.isHistoryContextCurrent(scope, context) &&
                    qualified(snapshot.latest, remoteId, scope)) onOpen?.invoke()
            } catch (e: CancellationException) { throw e } catch (_: Exception) { /* Retain uncommitted events. */ }
            finally {
                dismissing.set(false)
                epoch.update { it + 1 }
            }
        }
    }
}

@Composable
fun CompletedChargePrompt(remoteCarId: Int, identityKey: String, onDetail: (String, Int) -> Unit,
    model: CompletedChargePromptViewModel = hiltViewModel()) {
    var snapshot by remember(remoteCarId, identityKey) { mutableStateOf<CompletionPromptSnapshot?>(null) }
    LaunchedEffect(remoteCarId, identityKey) {
        model.pending(remoteCarId).collect { next ->
            val current = snapshot
            snapshot = when {
                next == null -> null
                !model.isCurrent(next) -> current?.takeIf { model.isCurrent(it) }
                current == null || !model.isCurrent(current) || current.scope != next.scope -> next
                current.events.none { old -> next.events.any { sameCompletionReceipt(old, it) } } -> next
                else -> current
            }
        }
    }
    snapshot?.let { shown ->
        val latest = shown.latest
        val multiple = shown.events.size > 1
        val latestKind = stringResource(if (latest.kind == "drive") R.string.completed_events_latest_drive else R.string.completed_events_latest_charge)
        fun dismiss(open: Boolean) {
            model.dismiss(shown, remoteCarId, if (open) ({ onDetail(latest.kind, latest.chargeId) }) else null)
            snapshot = null
        }
        AlertDialog(
            onDismissRequest = { dismiss(false) },
            title = { Text(stringResource(if (multiple) R.string.completed_events_batch_title else if (latest.kind == "drive") R.string.trip_notification_title else R.string.completed_charge_title)) },
            text = { Text(if (multiple) stringResource(R.string.completed_events_batch_body,
                shown.events.count { it.kind == "charge" }, shown.events.count { it.kind == "drive" }, latestKind)
                else stringResource(if (latest.kind == "drive") R.string.completed_drive_body else R.string.completed_charge_body)) },
            confirmButton = { TextButton(onClick = { dismiss(true) }) { Text(stringResource(if (multiple) R.string.completed_events_open_latest else R.string.completed_charge_open)) } },
            dismissButton = { TextButton(onClick = { dismiss(false) }) { Text(stringResource(android.R.string.cancel)) } }
        )
    }
}
