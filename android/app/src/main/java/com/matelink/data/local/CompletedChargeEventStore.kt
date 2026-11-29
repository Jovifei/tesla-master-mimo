package com.matelink.data.local

import android.content.Context
import androidx.datastore.preferences.preferencesDataStore
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.map
import javax.inject.Inject
import javax.inject.Singleton

private val Context.chargeEvents by preferencesDataStore("completed_charge_events")

/**
 * Durable independent system/app acknowledgements. v2 keys never reinterpret or
 * delete old unscoped JSON: an origin/account change establishes its own silent
 * full-sync baseline. No Room migration or history rewrite is involved.
 */
@Singleton
class CompletedChargeEventStore @Inject constructor(@ApplicationContext private val context: Context) {
    private fun key(carId: Int, kind: String, scopeKey: String) =
        stringPreferencesKey("completion_v2_${carId}_${kind}_$scopeKey")
    val changes get() = context.chargeEvents.data

    internal fun events(carId: Int, scopeKey: String, kind: String = "charge") = changes.map {
        CompletionJournalCodec.decode(it[key(carId, kind, scopeKey)], System.currentTimeMillis()).events
            .filter { e -> e.carId == carId && e.kind == kind && e.scopeKey == scopeKey }
    }

    internal fun appEvents(carId: Int, scopeKey: String) = changes.map { prefs ->
        listOf("charge", "drive").flatMap { kind ->
            CompletionJournalCodec.decode(prefs[key(carId, kind, scopeKey)], System.currentTimeMillis()).events
                .filter { it.carId == carId && it.kind == kind && it.scopeKey == scopeKey }
        }
    }

    internal suspend fun record(
        carId: Int, remoteCarId: Int, completed: List<CompletionReceipt>, scopeKey: String,
        kind: String = "charge"
    ) {
        context.chargeEvents.edit { prefs ->
            val key = key(carId, kind, scopeKey)
            prefs[key] = CompletionJournalCodec.record(prefs[key], carId, remoteCarId, kind,
                scopeKey, completed, System.currentTimeMillis())
        }
    }

    internal suspend fun consume(event: CompletedChargeEvent, system: Boolean) {
        consumeBatch(listOf(event), system)
    }

    internal suspend fun consumeBatch(events: List<CompletedChargeEvent>, system: Boolean) {
        val first = events.firstOrNull() ?: return
        val scopeKey = first.scopeKey ?: return
        require(events.all {
            it.carId == first.carId && it.remoteCarId == first.remoteCarId &&
                it.kind == first.kind && it.scopeKey == scopeKey
        })
        context.chargeEvents.edit { prefs ->
            val key = key(first.carId, first.kind, scopeKey)
            val raw = prefs[key] ?: return@edit
            prefs[key] = CompletionJournalCodec.consumeBatch(raw, events, system, System.currentTimeMillis())
        }
    }

    internal suspend fun consumeAppBatch(events: List<CompletedChargeEvent>, scopeStillCurrent: () -> Boolean) {
        val first = events.firstOrNull() ?: return
        val scopeKey = first.scopeKey ?: return
        require(events.all {
            it.carId == first.carId && it.remoteCarId == first.remoteCarId &&
                it.scopeKey == scopeKey && it.kind in setOf("charge", "drive")
        })
        context.chargeEvents.edit { prefs ->
            if (!scopeStillCurrent()) throw HistoryIdentityUnavailableException()
            events.groupBy { it.kind }.forEach { (kind, batch) ->
                val key = key(first.carId, kind, scopeKey)
                val raw = prefs[key] ?: return@forEach
                prefs[key] = CompletionJournalCodec.consumeBatch(raw, batch, false, System.currentTimeMillis())
            }
            if (!scopeStillCurrent()) throw HistoryIdentityUnavailableException()
        }
    }
}
