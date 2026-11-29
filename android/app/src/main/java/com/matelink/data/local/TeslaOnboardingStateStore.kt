package com.matelink.data.local

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import javax.inject.Inject
import javax.inject.Singleton

enum class TeslaOnboardingPhase {
    IDLE,
    CHECKING,
    PAIRING_REQUIRED,
    PERMISSION_REQUIRED,
    BLOCKED,
    PENDING,
    READY
}

data class TeslaOnboardingSnapshot(
    val phase: TeslaOnboardingPhase = TeslaOnboardingPhase.IDLE,
    val accountId: String? = null,
    val vehicleId: Int? = null,
    val virtualKeyUrl: String? = null,
    val launchPending: Boolean = false,
    val retryUsed: Boolean = false,
    val reason: String? = null,
    val dashboardAllowed: Boolean = false,
    val loginEpoch: Long? = null,
    val modeEpoch: Long? = null
)

private val Context.teslaOnboardingDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "tesla_onboarding_state"
)

@Singleton
class TeslaOnboardingStateStore internal constructor(private val dataStore: DataStore<Preferences>) {
    @Inject constructor(@ApplicationContext context: Context) : this(context.teslaOnboardingDataStore)
    private val phaseKey = stringPreferencesKey("phase")
    private val accountIdKey = stringPreferencesKey("account_id")
    private val vehicleIdKey = intPreferencesKey("vehicle_id")
    private val virtualKeyUrlKey = stringPreferencesKey("virtual_key_url")
    private val launchPendingKey = booleanPreferencesKey("launch_pending")
    private val reasonKey = stringPreferencesKey("reason")
    private val retryUsedKey = booleanPreferencesKey("retry_used")
    private val dashboardAllowedKey = booleanPreferencesKey("dashboard_allowed")
    private val loginEpochKey = longPreferencesKey("dashboard_login_epoch")
    private val modeEpochKey = longPreferencesKey("dashboard_mode_epoch")

    val state: Flow<TeslaOnboardingSnapshot> = dataStore.data.map { preferences ->
        TeslaOnboardingSnapshot(
            phase = runCatching {
                TeslaOnboardingPhase.valueOf(preferences[phaseKey].orEmpty())
            }.getOrDefault(TeslaOnboardingPhase.IDLE),
            accountId = preferences[accountIdKey],
            vehicleId = preferences[vehicleIdKey],
            virtualKeyUrl = preferences[virtualKeyUrlKey],
            launchPending = preferences[launchPendingKey] ?: false,
            retryUsed = preferences[retryUsedKey] ?: false,
            reason = preferences[reasonKey],
            dashboardAllowed = preferences[dashboardAllowedKey] ?: false,
            loginEpoch = preferences[loginEpochKey],
            modeEpoch = preferences[modeEpochKey]
        )
    }

    suspend fun save(snapshot: TeslaOnboardingSnapshot, isCurrent: () -> Boolean = { true }) {
        dataStore.edit { preferences ->
            if (!isCurrent()) return@edit
            if (snapshot.phase == TeslaOnboardingPhase.IDLE) {
                preferences.clear()
            } else {
                preferences[phaseKey] = snapshot.phase.name
                snapshot.accountId?.let { preferences[accountIdKey] = it }
                    ?: preferences.remove(accountIdKey)
                snapshot.vehicleId?.let { preferences[vehicleIdKey] = it }
                    ?: preferences.remove(vehicleIdKey)
                snapshot.virtualKeyUrl?.let { preferences[virtualKeyUrlKey] = it }
                    ?: preferences.remove(virtualKeyUrlKey)
                preferences[launchPendingKey] = snapshot.launchPending
                preferences[retryUsedKey] = snapshot.retryUsed
                preferences[dashboardAllowedKey] = snapshot.dashboardAllowed
                snapshot.loginEpoch?.let { preferences[loginEpochKey] = it } ?: preferences.remove(loginEpochKey)
                snapshot.modeEpoch?.let { preferences[modeEpochKey] = it } ?: preferences.remove(modeEpochKey)
                snapshot.reason?.let { preferences[reasonKey] = it } ?: preferences.remove(reasonKey)
            }
        }
    }

    suspend fun bindLegacyPending(accountId: String, loginEpoch: Long, modeEpoch: Long, isCurrent: () -> Boolean) {
        dataStore.edit { preferences ->
            if (preferences[phaseKey] == TeslaOnboardingPhase.PENDING.name &&
                preferences[accountIdKey] == accountId &&
                preferences[loginEpochKey] == null && preferences[modeEpochKey] == null
            ) {
                preferences[dashboardAllowedKey] = isCurrent()
                preferences[loginEpochKey] = loginEpoch
                preferences[modeEpochKey] = modeEpoch
            }
        }
    }
}
