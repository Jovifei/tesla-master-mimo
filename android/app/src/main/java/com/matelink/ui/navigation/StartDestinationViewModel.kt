package com.matelink.ui.navigation

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.matelink.data.local.ConnectionModeStore
import com.matelink.data.local.ConnectionMode
import com.matelink.data.local.InstanceDataStore
import com.matelink.data.local.JourVoltSessionStore
import com.matelink.data.local.SettingsDataStore
import com.matelink.data.local.TeslaOnboardingPhase
import com.matelink.data.local.TeslaOnboardingStateStore
import com.matelink.data.repository.SettingsRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class StartDestinationViewModel @Inject constructor(
    private val settingsDataStore: SettingsDataStore,
    private val settingsRepository: SettingsRepository,
    private val jourVoltSessionStore: JourVoltSessionStore,
    private val instanceDataStore: InstanceDataStore,
    private val connectionModeStore: ConnectionModeStore,
    private val teslaOnboardingStateStore: TeslaOnboardingStateStore
) : ViewModel() {

    private val _startDestination = MutableStateFlow<Screen?>(null)
    val startDestination: StateFlow<Screen?> = _startDestination.asStateFlow()

    private val _connectionMode = MutableStateFlow<ConnectionMode?>(null)
    val connectionMode: StateFlow<ConnectionMode?> = _connectionMode.asStateFlow()

    private val _notificationPermissionAsked = MutableStateFlow(true) // default true to avoid flash
    val notificationPermissionAsked: StateFlow<Boolean> = _notificationPermissionAsked.asStateFlow()

    /**
     * The currently selected car id. The bottom navigation shell needs this to
     * resolve the Drives / Charges / More tabs (their routes require a carId),
     * mirroring how [com.matelink.ui.screens.dashboard.DashboardViewModel] picks
     * the active car. Defaults to 1 to match [SettingsRepository.currentCarId].
     */
    val currentCarId: StateFlow<Int> = settingsRepository.currentCarId
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), 1)

    init {
        viewModelScope.launch {
            val settings = settingsDataStore.settings.first()
            val instances = instanceDataStore.instances.first()
            val initialSession = jourVoltSessionStore.current()
            val resolvedMode = connectionModeStore.resolveInitial(
                settings = settings,
                instances = instances,
                hasJourVoltSession = initialSession != null
            )
            val (bindingMode, bindingModeGeneration) = connectionModeStore.identitySnapshot()
            val mode = bindingMode ?: resolvedMode
            val (bindingSession, bindingLoginEpoch) = jourVoltSessionStore.loginIdentitySnapshot()
            val bindingModeEpoch = connectionModeStore.persistentIdentityEpoch()
            fun bindingCurrent(): Boolean {
                val (current, epoch) = jourVoltSessionStore.loginIdentitySnapshot()
                return current?.userId == bindingSession?.userId && epoch == bindingLoginEpoch &&
                    connectionModeStore.currentIdentityGeneration() == bindingModeGeneration
            }
            val beforeBinding = teslaOnboardingStateStore.state.first()
            if (mode == ConnectionMode.TESLA_CLOUD && bindingSession != null &&
                beforeBinding.phase == TeslaOnboardingPhase.PENDING && beforeBinding.accountId == bindingSession.userId &&
                beforeBinding.loginEpoch == null && beforeBinding.modeEpoch == null
            ) {
                teslaOnboardingStateStore.bindLegacyPending(bindingSession.userId, bindingLoginEpoch,
                    bindingModeEpoch, ::bindingCurrent)
            }
            val onboarding = teslaOnboardingStateStore.state.first()
            val (session, loginEpoch) = jourVoltSessionStore.loginIdentitySnapshot()
            val (routingMode, modeGeneration) = connectionModeStore.identitySnapshot()
            val modeEpoch = connectionModeStore.persistentIdentityEpoch()
            val (latestSession, latestLoginEpoch) = jourVoltSessionStore.loginIdentitySnapshot()
            val stableScope = routingMode != null && latestSession?.userId == session?.userId && latestLoginEpoch == loginEpoch &&
                connectionModeStore.currentIdentityGeneration() == modeGeneration
            val scoped = onboarding.loginEpoch == loginEpoch && onboarding.modeEpoch == modeEpoch
            val legacy = onboarding.loginEpoch == null && onboarding.modeEpoch == null
            val sameAccount = session != null && onboarding.accountId == session.userId
            val refreshRequired = sameAccount && ((!scoped && !legacy) ||
                (onboarding.phase == TeslaOnboardingPhase.PENDING && legacy))
            val hasPendingOnboarding = session != null &&
                onboarding.accountId == session.userId &&
                (scoped || legacy) &&
                when (onboarding.phase) {
                    TeslaOnboardingPhase.PAIRING_REQUIRED,
                    TeslaOnboardingPhase.PERMISSION_REQUIRED -> true
                    TeslaOnboardingPhase.CHECKING -> !onboarding.dashboardAllowed || !scoped
                    TeslaOnboardingPhase.BLOCKED -> !onboarding.dashboardAllowed || !scoped ||
                        onboarding.reason != "telemetry_error"
                    TeslaOnboardingPhase.PENDING -> !onboarding.dashboardAllowed || !scoped
                    else -> false
                }
            _connectionMode.value = routingMode ?: mode
            _startDestination.value = when {
                !stableScope -> Screen.TeslaLogin
                routingMode == ConnectionMode.SELF_HOSTED -> Screen.Dashboard
                refreshRequired -> Screen.TeslaLogin
                hasPendingOnboarding -> Screen.TeslaLogin
                session != null -> Screen.Dashboard
                else -> Screen.TeslaLogin
            }
            // Route changes must reach the shell without restarting or logging in again.
            connectionModeStore.mode.collect { updatedMode ->
                if (updatedMode != null) _connectionMode.value = updatedMode
            }
        }
        viewModelScope.launch {
            settingsDataStore.notificationPermissionAsked.collect {
                _notificationPermissionAsked.value = it
            }
        }
    }

    suspend fun markNotificationPermissionAsked() {
        settingsDataStore.saveNotificationPermissionAsked()
    }
}
