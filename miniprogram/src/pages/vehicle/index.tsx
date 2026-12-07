import { useAppearance } from '../../services/appearance'
import { Button, Picker, Text, View } from '@tarojs/components'
import Taro, { useDidHide, useDidShow, usePageScroll, useUnload } from '@tarojs/taro'
import { useEffect, useMemo, useRef, useState } from 'react'
import VisualIcon from '../../components/VisualIcon'
import ReadinessChecklist from '../../components/ReadinessChecklist'
import MetricValue from '../../components/MetricValue'
import { DashboardVehicleArt, DashboardHero, DashboardHud, DashboardInfoCard, DashboardTpms, DashboardCurrentCharge, DashboardRecentDrive } from '../../components/dashboard/DashboardParts'
import DashboardIcon from '../../components/dashboard/DashboardIcon'
import { dashboardMetric, dashboardSource, dashboardTemperature, dashboardVehicleSubtitle } from '../../components/dashboard/presentation'
import { mapCoordinate } from '../../domain/map_coordinate'
import { mergeVehicleVisualConfig, resolveVehicleVisual } from '../../domain/vehicle_visual'
import { ensureVehicleAsset } from '../../services/vehicle_assets'
import AppearanceSelector from '../../components/dashboard/AppearanceSelector'
import VehicleRemoteSections, { NearbyChargingCard, type CommandOutcome } from '../../components/dashboard/VehicleRemoteSections'
import DailySocTrend from '../../components/dashboard/DailySocTrend'
import type { ChargingSite, Drive, NearbyChargingData, VehiclePlace } from '../../services/types'
import { qualifyNearbyReference, type NearbyCacheScope } from '../../services/nearby_cache'
import { locationDisplayText } from '../../domain/recent_drive'
import { isHistoryQuarantined } from '../../domain/history'
import { DEFAULT_VEHICLE_APPEARANCE, clearVehicleAppearance, readVehicleAppearance, writeVehicleAppearance, type VehicleAppearanceScope } from '../../services/vehicle_appearance'
import './index.scss'
import { observeTpmsCache, readTpmsCache } from '../../services/tpms_cache'
import LoadingIndicator from '../../components/LoadingIndicator'
import { findReadinessItem, readinessViewFor, toReadinessView } from '../../domain/readiness'
import { ApiError, ensureWechatSession, getApiOrigin, getApiSessionGeneration, matelinkApi } from '../../services/api'
import { carSelectionStorageKey, type Car, type CarStatus, type ReadinessItem, type TelemetryPairing } from '../../services/types'
import { readAppSession } from '../../services/session'
import { useSessionRecoveryReload } from '../../services/use_session_recovery'
import { consumeDataStatus } from '../../services/data_status_intent'
import { clearDriveDetail, requestDriveDetail } from '../../services/drive_detail_intent'
import { createRequestScopeGate } from '../../domain/request_scope'
import { readCarsCache } from '../../services/cars_cache'
import { displayVehicleStatus, mergeVehicleStatus, previousStatusNotice, readVehicleCache, writeVehicleCache } from '../../services/vehicle_cache'
import { mergeLastObservations, readLastObservations, requestLastObservations, writeLastObservations } from '../../services/last_observations'
import { lastObservationNumber as oldNumber, type LastObservations, type ObservationField } from '../../domain/last_observations'
import { historyCacheKey, inspectHistoryCache, readHistoryCache, type HistoryCacheEvidence } from '../../services/history_cache'
import { readTpmsProfile } from '../../services/tpms_profile'
import { evaluateTpmsAlerts } from '../../domain/tpms_alerts'
import { commandErrorMessage, commandLabel, needsCommandReauthorization, offeredCommands } from '../../domain/vehicle_commands'
import { vehicleSnapshotDelay } from '../../domain/vehicle_polling'
import { socDailyTrend } from '../../domain/soc_daily_trend'
import { observationSocTrend, readSocHistory, requestSocHistory, writeSocHistory, type SocHistory } from '../../services/soc_history'
import { frequentPlaces, type FrequentPlace } from '../../domain/frequent_places'
import { observeForegroundEvents, type ForegroundNotice } from '../../services/foreground_events'

function messageFor(error: unknown): string {
  if (error instanceof ApiError) return error.message
  return '无法读取 MateLink 服务，请稍后重试'
}

function diagnosticFailure(reason: unknown): string {
  const code = reason instanceof ApiError && /^[a-z_]{1,64}$/.test(reason.code) ? reason.code : 'api_error'
  return `${messageFor(reason)}${reason instanceof ApiError && reason.status ? `（HTTP ${reason.status}）` : ''} · ${code}`
}

function booleanLabel(value: boolean | null, yes: string, no: string): string | null {
  return value == null ? null : value ? yes : no
}

function dashboardHeaderGeometry(): { top: number; toolbarOffset: number; coverHeight: number; capsuleCover: { top: number; left: number; height: number } | null } {
  try {
    const menu = Taro.getMenuButtonBoundingClientRect?.()
    const bottom = menu?.bottom
    const top = menu?.top
    if (typeof top === 'number' && Number.isFinite(top) && top > 0 && typeof bottom === 'number' && Number.isFinite(bottom) && bottom > top) {
      const contentTop = Math.ceil(top) + 8
      const left = menu?.left
      const capsuleCover = typeof left === 'number' && Number.isFinite(left) && left > 0
        ? { top: Math.floor(top), left: Math.max(0, Math.floor(left) - 24), height: Math.ceil(bottom - top) + 4 } : null
      return { top: contentTop, toolbarOffset: Math.max(0, Math.ceil(bottom) - contentTop + 8), coverHeight: Math.ceil(top), capsuleCover }
    }
    if (typeof bottom === 'number' && Number.isFinite(bottom) && bottom > 0) return { top: Math.ceil(bottom) + 4, toolbarOffset: 0, coverHeight: Math.min(44, Math.ceil(bottom)), capsuleCover: null }
  } catch { /* fallback for hosts without a WeChat capsule */ }
  return { top: 88, toolbarOffset: 0, coverHeight: 44, capsuleCover: null }
}

export default function VehiclePage() {
  const uiAppearance = useAppearance()
  const [coverSystemBar, setCoverSystemBar] = useState(false)
  usePageScroll(event => setCoverSystemBar(event.scrollTop > 4))
  const [cars, setCars] = useState<Car[]>([])
  const [car, setCar] = useState<Car | null>(null)
  const [status, setStatus] = useState<CarStatus | null>(null)
  const [readinessItems, setReadinessItems] = useState<ReadinessItem[]>([])
  const [diagnosticFaults, setDiagnosticFaults] = useState<{ key: string; lanes: Partial<Record<'status' | 'readiness' | 'pairing', string>> } | null>(null)
  const [pairing, setPairing] = useState<TelemetryPairing | null>(null)
  const [recentDrive, setRecentDrive] = useState<Drive | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [cached, setCached] = useState(false)
  const [visible, setVisible] = useState(false)
    const foreground = useRef(false)
  const statusRef = useRef(status)
  statusRef.current = status
  const statusCarRef = useRef<string | null>(null)
  const pollBusy = useRef(false)
  const [hudDismissed, setHudDismissed] = useState(false)
  const [imageSrc, setImageSrc] = useState<string | null>(null)
  const [imageLoading, setImageLoading] = useState(false)
  const [imageError, setImageError] = useState(false)
  const [imageRetry, setImageRetry] = useState(0)
  const [appearanceRevision, setAppearanceRevision] = useState(0)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const appearanceTicket = useRef<{ version: number; generation: number; owner: string | null } | null>(null)
  const imageEpoch = useRef(0)
  const loadedAssetRef = useRef<string | null>(null)
  const clearNativeImage = () => {
    try { const component = Taro.getCurrentInstance?.().page?.selectComponent?.('#matelink-vehicle-asset') as { clearAsset?: () => void } | null; component?.clearAsset?.() } catch { /* native host may be absent in a non-WeChat renderer */ }
  }
  const clearImage = () => { imageEpoch.current += 1; loadedAssetRef.current = null; clearNativeImage(); setImageSrc(null); setImageLoading(false); setImageError(false) }
  const [tpmsCacheReason, setTpmsCacheReason] = useState<string | null>(null)
  const [busyCommand, setBusyCommand] = useState<string | null>(null)
  const [commandOutcome, setCommandOutcome] = useState<CommandOutcome | null>(null)
  const [nearbySites, setNearbySites] = useState<ChargingSite[] | null>(null)
  const [nearbySource, setNearbySource] = useState<string | null>(null)
  const [nearbyMeta, setNearbyMeta] = useState<NearbyChargingData['meta']>(null)
  const [nearbyReason, setNearbyReason] = useState<string | null>(null)
  const [nearbyLoading, setNearbyLoading] = useState(false)
  const [nearbyError, setNearbyError] = useState(false)
  const [lastState, setLastState] = useState<{ key: string; observations: LastObservations | null; cached: boolean; unsaved: boolean } | null>(null)
  const lastStateRef = useRef(lastState)
  lastStateRef.current = lastState
  const nearbyReferenceRetry = useRef<{ key: string; retryUsed: boolean; failedWithoutLocation: boolean } | null>(null)
  const [socDrives, setSocDrives] = useState<Drive[]>([])
  const [socWindow, setSocWindow] = useState<7 | 30>(7)
  const [socLoading, setSocLoading] = useState(false)
  const [socExpanded, setSocExpanded] = useState(false)
  const [socRetry, setSocRetry] = useState(0)
  const [socHistoryState, setSocHistoryState] = useState<{ key: string; history: SocHistory | null; cached: boolean; unsaved: boolean; error: string | null } | null>(null)
  const [newTrip, setNewTrip] = useState<ForegroundNotice | null>(null)
  const secondaryLoadedFor = useRef<string | null>(null)
  const [places, setPlaces] = useState<VehiclePlace[] | null>(null)
  const [placesLoading, setPlacesLoading] = useState(false)
  const [placesError, setPlacesError] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [diagnosticFocus, setDiagnosticFocus] = useState(0)
  const focusedDiagnostics = useRef(0)
  const [historyEvidence, setHistoryEvidence] = useState<HistoryCacheEvidence | null>(null)
  const requestVersion = useRef(0)
  const scopeGate = useRef(createRequestScopeGate())
  const nearbyGate = useRef(createRequestScopeGate())
  const nearbyPending = useRef(false)
  const pageOwner = useRef<string | null>(null)
  const pageOrigin = useRef<string | null>(null)
  const selectedStableId = useRef<string | null>(null)
  const readSelection = (userId: string) => {
    try { return String(Taro.getStorageSync(carSelectionStorageKey(userId)) ?? '') } catch { return '' }
  }
  const saveSelection = (userId: string, stableId: string) => {
    selectedStableId.current = stableId
    try { Taro.setStorageSync(carSelectionStorageKey(userId), stableId) } catch { /* optional preference */ }
  }

  const handleExecuteCommand = async (command: string, params?: Record<string, unknown>, confirm = false) => {
    if (!car) return
    const selected = car, session = readAppSession(Taro), generation = getApiSessionGeneration(), version = requestVersion.current
    let origin: string
    try { origin = getApiOrigin() } catch { return }
    if (!session?.userId || pageOwner.current !== `${session.userId}:${generation}` || pageOrigin.current !== origin || selectedStableId.current !== selected.stableId) return
    let ticket: { isCurrent(): boolean }
    try { ticket = scopeGate.current.begin('command') } catch { return }
    const current = () => {
      try { return foreground.current && version === requestVersion.current && generation === getApiSessionGeneration() &&
        session.userId === readAppSession(Taro)?.userId && origin === getApiOrigin() &&
        selectedStableId.current === selected.stableId && ticket.isCurrent() } catch { return false }
    }
    setBusyCommand(command)
    setCommandOutcome(null)
    let refresh = false
    try {
      const res = await matelinkApi.executeVehicleCommand(selected.id, command, params, confirm, selected)
      if (!current()) return
      setCommandOutcome({ status: res.result === 'accepted' ? 'accepted' : 'unconfirmed', command, verified: res.verified === true })
      refresh = true
    } catch (err) {
      if (!current()) return
      const errorClass = err instanceof ApiError ? (err.code || err.message) : 'error'
      setCommandOutcome({ status: 'failed', command, errorClass })
    } finally {
      if (current()) setBusyCommand(null)
    }
    if (refresh && current()) void load()
  }

  // The App puts the four control chips inside the vehicle card; a tap opens
  // the same confirmation dialog before any remote command is sent.
  const handleHeroCommand = async (command: string) => {
    if (!status || busyCommand) return
    const copyByCommand: Record<string, { title: string; content: string }> = {
      unlock: { title: '确认解锁车辆？', content: '解锁是高敏感操作。请确认车辆处于安全环境后再执行。' },
      lock: { title: '确认锁闭车辆', content: '确定要锁闭车辆门锁吗？' },
      charge_port_open: { title: '打开充电口', content: '确定要开启车辆充电接口吗？' },
      charge_port_close: { title: '关闭充电口', content: '确定要关闭车辆充电接口吗？' },
      climate_on: { title: '开启空调', content: `将以 ${status.driverTempSetting ?? 22}°C 开启空调。` },
      climate_off: { title: '关闭空调', content: '确定要关闭车辆空调吗？' },
      sentry_on: { title: '开启哨兵模式', content: '确定要开启哨兵防盗监控模式吗？' },
      sentry_off: { title: '关闭哨兵模式', content: '确定要关闭哨兵模式吗？' },
    }
    const dialog = copyByCommand[command]
    if (dialog) {
      try {
        const answer = await Taro.showModal({ ...dialog, confirmText: '确认执行', cancelText: '取消' })
        if (!answer.confirm) return
      } catch { return }
    }
    const params = command === 'climate_on' ? { driver_temp: status.driverTempSetting ?? 22 } : undefined
    void handleExecuteCommand(command, params, true)
  }

  const nearbyReferenceFor = (selected: Car, scope: NearbyCacheScope, generation: number) => {
    const key = JSON.stringify([scope.origin, scope.userId, generation, scope.stableId]), saved = lastStateRef.current
    const observations = saved?.key === key ? saved.observations : readLastObservations(Taro, selected, scope.userId, scope.origin)
    const observation = observations?.fields.location
    if (observations?.conflicts?.location || !observation || typeof observation.value !== 'object') return null
    return qualifyNearbyReference({ kind: 'last_observed_location', scope, ...observation.value, unit: observation.unit,
      observed_at: observation.observed_at, source: observation.source, time_basis: observation.time_basis, quality: observation.quality }, scope)
  }
  const handleLoadNearby = async (selected: Car | null = car, currentStatus: CarStatus | null = status) => {
    if (!selected) return
    const session = readAppSession(Taro), generation = getApiSessionGeneration(), version = requestVersion.current
    let origin: string
    try { origin = getApiOrigin() } catch { return }
    if (!foreground.current || !session?.userId || pageOwner.current !== `${session.userId}:${generation}` || pageOrigin.current !== origin || selectedStableId.current !== selected.stableId) return
    const scope = { origin, userId: session.userId, carId: selected.id, stableId: selected.stableId }
    const retryKey = JSON.stringify([origin, session.userId, generation, selected.id, selected.stableId])
    if (nearbyReferenceRetry.current?.key !== retryKey) nearbyReferenceRetry.current = { key: retryKey, retryUsed: false, failedWithoutLocation: false }
    const attempt = nearbyReferenceRetry.current
    nearbyGate.current.bind({ accountId: session.userId, stableVehicleId: selected.stableId, apiOrigin: origin, sessionGeneration: generation })
    const ticket = nearbyGate.current.begin('nearby')
    const current = () => {
      try { return foreground.current && version === requestVersion.current && generation === getApiSessionGeneration() &&
        session.userId === readAppSession(Taro)?.userId && origin === getApiOrigin() &&
        selectedStableId.current === selected.stableId && ticket.isCurrent() } catch { return false }
    }
    nearbyPending.current = true
    setNearbyLoading(true)
    setNearbyError(false)
    setNearbyReason(null)
    let requestedWithoutLocation = false
    try {
      // Amap requires GCJ-02 coordinates; the display map conversion already
      // produces exactly that. Without a location the server answers with a
      // reason instead of a silent empty list.
      const statusLocation = currentStatus?.location ? mapCoordinate(currentStatus.location.latitude, currentStatus.location.longitude) : null
      const reference = statusLocation ? null : nearbyReferenceFor(selected, scope, generation)
      const location = statusLocation ?? (reference ? mapCoordinate(reference.latitude, reference.longitude) : null)
      requestedWithoutLocation = !location
      attempt.failedWithoutLocation = false
      const data = await matelinkApi.getNearbyChargingSites(selected.id, selected, location, { isCurrent: current, ...(reference ? { reference } : {}) })
      if (!current()) return
      attempt.failedWithoutLocation = !location && Boolean(data.meta?.reason || data.meta?.refresh_error)
      setNearbySites(data.sites)
      setNearbySource(data.meta?.source ?? null)
      setNearbyMeta(data.meta ?? null)
      setNearbyReason(data.meta?.reason ?? null)
    } catch (reason) {
      if (current()) {
        attempt.failedWithoutLocation = requestedWithoutLocation && !(reason instanceof ApiError && ([401, 403, 404].includes(reason.status ?? 0) || ['session_changed', 'vehicle_not_found'].includes(reason.code ?? '')))
        setNearbyReason(reason instanceof ApiError ? reason.code : null); setNearbyError(true)
      }
    } finally {
      if (current()) { nearbyPending.current = false; setNearbyLoading(false) }
    }
  }

  const handleNavigateSite = (site: ChargingSite) => {
    if (site.latitude == null || site.longitude == null) {
      Taro.showToast({ title: '该充电站暂无位置信息', icon: 'none' })
      return
    }
    void Taro.openLocation({
      latitude: site.latitude,
      longitude: site.longitude,
      name: site.name || '充电站',
      scale: 16,
    }).catch(() => {
      Taro.showToast({ title: '打开地图失败，请稍后重试', icon: 'none' })
    })
  }

  const handleLoadPlaces = async (selected: Car | null = car) => {
    if (!selected) return
    setPlacesLoading(true)
    setPlacesError(false)
    try {
      const data = await matelinkApi.getVehiclePlaces(selected.id, selected)
      setPlaces(data)
    } catch {
      setPlacesError(true)
    } finally {
      setPlacesLoading(false)
    }
  }

  const handleSaveFrequentPlace = async (place: FrequentPlace) => {
    if (!car || place.latitude == null || place.longitude == null) return
    try {
      await matelinkApi.createVehiclePlace(car.id, {
        name: place.name,
        latitude: place.latitude,
        longitude: place.longitude,
        radius_m: 200,
      }, car)
      void handleLoadPlaces(car)
    } catch {
      /* The current location action remains available as a fallback. */
    }
  }

  const handleCreatePlace = async (name: string, radiusM: number) => {
    if (!car || !status?.location) return
    try {
      await matelinkApi.createVehiclePlace(car.id, {
        name,
        latitude: status.location.latitude,
        longitude: status.location.longitude,
        radius_m: radiusM,
      }, car)
      void handleLoadPlaces()
    } catch {
      /* ignore */
    }
  }

  const handleDeletePlace = async (id: number) => {
    if (!car) return
    try {
      await matelinkApi.deleteVehiclePlace(car.id, id, car)
      void handleLoadPlaces()
    } catch {
      /* ignore */
    }
  }

  const invalidateNearby = () => {
    nearbyGate.current.invalidate()
    if (nearbyPending.current) {
      nearbyPending.current = false
      secondaryLoadedFor.current = null
      setNearbyLoading(false)
    }
  }

  const resetNearby = () => {
    invalidateNearby()
    secondaryLoadedFor.current = null
    nearbyReferenceRetry.current = null
    setNearbySites(null); setNearbySource(null); setNearbyMeta(null); setNearbyReason(null); setNearbyError(false); setNearbyLoading(false)
  }

  const invalidatePage = () => {
    invalidateNearby()
    setAppearanceOpen(false)
    setBusyCommand(null)
    setCommandOutcome(null)
    requestVersion.current += 1
    scopeGate.current.invalidate()
    setLoading(false)
  }

  const load = async (consumeIntent = false) => {
    invalidateNearby()
    setBusyCommand(null)
    setAppearanceOpen(false)
    const version = ++requestVersion.current
    const current = readAppSession(Taro)
    const incomingOwner = `${current?.userId ?? ''}:${getApiSessionGeneration()}`
    let incomingOrigin: string | null = null
    try { incomingOrigin = getApiOrigin() } catch { /* A changed or invalid origin cannot own the old display. */ }
    if (pageOwner.current && (pageOwner.current !== incomingOwner || (pageOrigin.current && pageOrigin.current !== incomingOrigin))) {
      scopeGate.current.invalidate(); pageOwner.current = null; pageOrigin.current = null; selectedStableId.current = null
      setCommandOutcome(null)
      clearImage()
      setCars([]); setCar(null); setStatus(null); setHistoryEvidence(null); setReadinessItems([]); setPairing(null); setRecentDrive(null); setCached(false)
      setSocDrives([]); setNewTrip(null); resetNearby(); setPlaces(null)
    }
    setLoading(true)
    await ensureWechatSession()
    if (!foreground.current || version !== requestVersion.current) return
    if (consumeIntent) {
      try {
        const owner = readAppSession(Taro)?.userId
        if (owner && consumeDataStatus(Taro, owner, getApiOrigin())) {
          openDataSource()
        }
      } catch { /* Invalid origin or unavailable storage cannot authorize a navigation hint. */ }
    }
    const sessionGeneration = getApiSessionGeneration()
    try { getApiOrigin() } catch (reason) {
      scopeGate.current.invalidate()
      resetNearby()
      setCars([]); setCar(null); setStatus(null); setHistoryEvidence(null); setReadinessItems([]); setPairing(null)
      setRecentDrive(null)
      setLoading(false); setError(messageFor(reason))
      return
    }
    const session = readAppSession(Taro)
    const owner = `${session?.userId ?? ''}:${sessionGeneration}`
    if (pageOwner.current !== owner) {
      pageOwner.current = owner
      selectedStableId.current = null
      setCars([])
      setCar(null)
    }
    scopeGate.current.invalidate()
    pageOrigin.current = null
    setHudDismissed(false)
    if (!session?.userId) {
      scopeGate.current.invalidate()
      clearImage()
      setCars([])
      setCar(null)
      setStatus(null)
      setHistoryEvidence(null)
      setReadinessItems([])
      setPairing(null)
      setRecentDrive(null)
      setSocDrives([])
      setNewTrip(null)
      resetNearby(); setPlaces(null)
      setCached(false)
      setError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    let origin: string | null = null
    const ownerIsCurrent = () => {
      try { return foreground.current && version === requestVersion.current && sessionGeneration === getApiSessionGeneration() &&
        readAppSession(Taro)?.userId === session.userId && origin === getApiOrigin() } catch { return false }
    }
    let acceptOptional = true
    try {
      origin = getApiOrigin()
      pageOrigin.current = origin
      const storedStableId = selectedStableId.current ?? readSelection(session.userId)
      // Hydrate the last known display before the network answers. Re-entering
      // the mini-program then shows the same car, status and battery history
      // immediately; the refresh only replaces what changed.
      if (cars.length === 0) {
        const cachedCars = readCarsCache(Taro, session.userId, origin)
        const cachedCar = cachedCars.find(item => item.stableId === String(storedStableId)) ?? cachedCars[0] ?? null
        if (cachedCars.length > 0) {
          setCars(cachedCars)
          if (cachedCar) { selectedStableId.current = cachedCar.stableId; setCar(cachedCar) }
        }
        const cachedStatus = cachedCar ? readVehicleCache(Taro, session.userId, origin, cachedCar.stableId) : null
        if (statusRef.current == null && cachedStatus) {
          statusRef.current = cachedStatus
          statusCarRef.current = cachedCar!.stableId
          setStatus(cachedStatus)
          setCached(true)
        }
        if (socDrives.length === 0 && cachedCar) {
          const cachedDrives = readHistoryCache<Drive>(Taro, historyCacheKey('drives', session.userId, cachedCar.stableId, origin))
          if (cachedDrives.length > 0) setSocDrives(cachedDrives)
        }
      }
      const nextCars = await matelinkApi.getCars()
      if (!ownerIsCurrent()) return
      setCars(nextCars)
      const selected = nextCars.find(item => item.stableId === String(storedStableId)) ?? nextCars[0] ?? null
      if (selectedStableId.current && selectedStableId.current !== selected?.stableId) resetNearby()
      if (statusCarRef.current && statusCarRef.current !== selected?.stableId) {
        statusRef.current = null
        setStatus(null)
        setCached(false)
        setSocDrives([])
        setNewTrip(null)
      }
      statusCarRef.current = selected?.stableId ?? null
      if (selected) saveSelection(session.userId, selected.stableId)
      setCar(selected)
      if (!selected) {
        scopeGate.current.invalidate()
        setStatus(null)
        setReadinessItems([])
        setPairing(null)
        setRecentDrive(null)
        return
      }
      if (socDrives.length === 0) {
        const cachedDrives = readHistoryCache<Drive>(Taro, historyCacheKey('drives', session.userId, selected.stableId, origin))
        if (cachedDrives.length > 0) setSocDrives(cachedDrives)
      }
      if (statusRef.current == null) {
        const cachedStatus = readVehicleCache(Taro, session.userId, origin, selected.stableId)
        if (cachedStatus) {
          statusRef.current = cachedStatus
          setStatus(cachedStatus)
          setCached(true)
        }
      }
      scopeGate.current.bind({
        accountId: session.userId,
        stableVehicleId: selected.stableId,
        apiOrigin: origin,
        sessionGeneration,
      })
      setHistoryEvidence(inspectHistoryCache(Taro, session.userId, selected.stableId, origin))
      const failureKey = JSON.stringify([origin, `${session.userId}:${sessionGeneration}`, selected.stableId])
      setDiagnosticFaults(null)
      const reportFailure = (lane: 'status' | 'readiness' | 'pairing', reason: unknown) => {
        setDiagnosticFaults(previous => ({ key: failureKey, lanes: { ...(previous?.key === failureKey ? previous.lanes : {}), [lane]: diagnosticFailure(reason) } }))
        // Optional capability/pairing failure is not evidence that the snapshot failed.
        if (lane === 'status') setError(messageFor(reason))
      }
      const current = (ticket: { isCurrent(): boolean }) => acceptOptional && ownerIsCurrent() &&
        selectedStableId.current === selected.stableId && ticket.isCurrent()
      const statusTicket = scopeGate.current.begin('status')
      const statusPromise = matelinkApi.getCarSnapshot(selected.id, selected).then(
        value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }),
      )
      const readinessTicket = scopeGate.current.begin('readiness')
      void matelinkApi.getReadiness(selected.id, selected).then(value => {
        if (current(readinessTicket)) setReadinessItems(value.items)
      }).catch(reason => {
        if (current(readinessTicket)) { setReadinessItems([]); reportFailure('readiness', reason) }
      })
      const pairingTicket = scopeGate.current.begin('pairing')
      void matelinkApi.getTelemetryPairing(selected.id, selected).then(value => {
        if (current(pairingTicket)) setPairing(value)
      }).catch(reason => {
        if (current(pairingTicket)) { setPairing(null); reportFailure('pairing', reason) }
      })
      const recentDriveTicket = scopeGate.current.begin('recent-drive')
      void matelinkApi.getDrives(selected.id, 1, 100, selected).then(value => {
        if (!current(recentDriveTicket)) return
        setSocDrives(value.items)
        setRecentDrive(value.items.find(drive => !isHistoryQuarantined(drive)) ?? null)
        // The new-trip notice belongs to the dashboard. Observing here marks
        // the rows as seen, so the drives page itself stays a quiet summary.
        const notices = observeForegroundEvents(Taro, { origin: origin!, userId: session.userId!, stableId: selected.stableId }, 'drives', value.items)
        setNewTrip(notices[0] ?? null)
      }).catch(() => { /* The recent-drive lane does not own the independent SOC request. */ })
      const statusResult = await statusPromise
      if (!current(statusTicket)) return
      if (statusResult.status === 'fulfilled') {
        const nextStatus = mergeVehicleStatus(statusCarRef.current === selected.stableId ? statusRef.current : readVehicleCache(Taro, session.userId, origin, selected.stableId), statusResult.value)
        if (nextStatus.tpms) {
          const observed = observeTpmsCache(Taro, session.userId, origin!, selected.stableId, nextStatus.tpms)
          setTpmsCacheReason(observed.reason)
        } else setTpmsCacheReason(null)
        statusRef.current = nextStatus
        statusCarRef.current = selected.stableId
        setCached(false)
        setStatus(nextStatus)
        writeVehicleCache(Taro, session.userId, origin, selected.stableId, nextStatus)
        setCar(current => current ? {
          ...current,
          model: nextStatus.model ?? current.model,
          trim: nextStatus.trim ?? current.trim,
          exteriorColor: nextStatus.exteriorColor ?? current.exteriorColor,
          wheelType: nextStatus.wheelType ?? current.wheelType,
        } : current)
        // Load nearby charging once per vehicle; later refreshes keep the list.
        const secondaryKey = `${origin}:${selected.stableId}`
        if (secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, nextStatus)
        }
      } else {
        const cachedStatus = readVehicleCache(Taro, session.userId, origin, selected.stableId)
        statusRef.current = cachedStatus
        statusCarRef.current = selected.stableId
        setStatus(cachedStatus)
        setCached(true)
        reportFailure('status', statusResult.reason)
        const secondaryKey = `${origin}:${selected.stableId}`
        if (secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, cachedStatus)
        }
      }
    } catch (reason) {
      acceptOptional = false
      if (ownerIsCurrent() || (origin === null && version === requestVersion.current && sessionGeneration === getApiSessionGeneration() && readAppSession(Taro)?.userId === session.userId)) {
        setError(messageFor(reason))
        const offlineCars = origin ? readCarsCache(Taro, session.userId, origin) : []
        const stored = selectedStableId.current ?? readSelection(session.userId)
        const selected = offlineCars.find(item => item.stableId === String(stored)) ?? offlineCars[0] ?? null
        if (selectedStableId.current && selectedStableId.current !== selected?.stableId) resetNearby()
        pageOrigin.current = origin
        setCars(offlineCars)
        setCar(selected)
        selectedStableId.current = selected?.stableId ?? null
        statusCarRef.current = selected?.stableId ?? null
        const cachedStatus = selected && origin ? readVehicleCache(Taro, session.userId, origin, selected.stableId) : null
        statusRef.current = cachedStatus
        setStatus(cachedStatus)
        setHistoryEvidence(selected && origin ? inspectHistoryCache(Taro, session.userId, selected.stableId, origin) : null)
        setReadinessItems([])
        setPairing(null)
        if (selected && origin) {
          const cachedDrives = readHistoryCache<Drive>(Taro, historyCacheKey('drives', session.userId, selected.stableId, origin))
          if (cachedDrives.length > 0) {
            setSocDrives(cachedDrives)
            setRecentDrive(cachedDrives.find(drive => !isHistoryQuarantined(drive)) ?? null)
          } else setRecentDrive(null)
        } else setRecentDrive(null)
        setCached(true)
        const secondaryKey = selected && origin ? `${origin}:${selected.stableId}` : null
        if (cachedStatus && secondaryKey && secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, cachedStatus)
        }
      }
    } finally {
      if (version === requestVersion.current && sessionGeneration === getApiSessionGeneration()) setLoading(false)
    }
  }

  useSessionRecoveryReload(() => { if (foreground.current) void load(true) })
  useDidShow(() => {
    foreground.current = true; setVisible(true)
    void load(true)
  })
  useEffect(() => {
    if (!visible || !showDiagnostics || diagnosticFocus === focusedDiagnostics.current) return
    focusedDiagnostics.current = diagnosticFocus
    const version = requestVersion.current, owner = readAppSession(Taro)?.userId, generation = getApiSessionGeneration(), stableId = selectedStableId.current
    let origin: string
    try { origin = getApiOrigin() } catch { return }
    let cancelled = false
    Taro.nextTick(() => {
      if (cancelled || !foreground.current || version !== requestVersion.current || owner !== readAppSession(Taro)?.userId || generation !== getApiSessionGeneration() || stableId !== null && stableId !== selectedStableId.current) return
      try {
        if (origin !== getApiOrigin()) return
        const geometry = dashboardHeaderGeometry()
        void Taro.pageScrollTo({ selector: '.dashboard-readiness-panel', offsetTop: -(geometry.top + geometry.toolbarOffset), duration: 250 }).catch(() => {})
      } catch { /* An unavailable host or changed origin cannot authorize a delayed scroll. */ }
    })
    return () => { cancelled = true }
  }, [visible, showDiagnostics, diagnosticFocus])
  const leavePage = () => { foreground.current = false; setVisible(false); invalidatePage() }
  useDidHide(leavePage)
  useUnload(leavePage)

  // This clock is independent of network completion, so a changed session or
  // API origin still invalidates the visible page even when a request hangs.
  useEffect(() => {
    if (!visible) return
    const timer = setInterval(() => {
      let originChanged = false
      try { originChanged = Boolean(pageOrigin.current && pageOrigin.current !== getApiOrigin()) } catch { originChanged = true }
      if (pageOwner.current && (originChanged || pageOwner.current !== `${readAppSession(Taro)?.userId ?? ''}:${getApiSessionGeneration()}`)) {
        invalidatePage(); clearImage(); setCars([]); setCar(null); statusRef.current = null; statusCarRef.current = null
        setStatus(null); setReadinessItems([]); setPairing(null); setHistoryEvidence(null)
        setRecentDrive(null); setSocDrives([]); setNewTrip(null); resetNearby(); setPlaces(null)
        pageOwner.current = null
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [visible])

  useEffect(() => {
    if (!visible || !socExpanded || loading || !car) return
    const selected = car, user = readAppSession(Taro)?.userId, origin = pageOrigin.current, generation = getApiSessionGeneration()
    if (!user || !origin) return
    const key = JSON.stringify([origin, `${user}:${generation}`, selected.stableId, socWindow])
    const cachedHistory = readSocHistory(Taro, selected, user, origin, socWindow)
    setSocHistoryState({ key, history: cachedHistory, cached: Boolean(cachedHistory), unsaved: false, error: null })
    if (selected.remoteVerified === false) { setSocLoading(false); return }
    let stopped = false, ticket: { isCurrent(): boolean }
    try { ticket = scopeGate.current.begin('soc-history') } catch { setSocLoading(false); return }
    const current = () => {
      try { return !stopped && foreground.current && ticket.isCurrent() && generation === getApiSessionGeneration() &&
        user === readAppSession(Taro)?.userId && origin === getApiOrigin() && selectedStableId.current === selected.stableId } catch { return false }
    }
    setSocLoading(true)
    void requestSocHistory(selected, socWindow).then(history => {
      if (!current()) return
      const saved = writeSocHistory(Taro, selected, user, origin, history)
      setSocHistoryState({ key, history, cached: false, unsaved: !saved, error: null })
    }).catch(reason => {
      if (!current()) return
      const code = reason instanceof ApiError && /^[a-z_]{1,64}$/.test(reason.code) ? reason.code : 'soc_history_unavailable'
      const detail = `电量历史读取失败${reason instanceof ApiError && reason.status ? `（HTTP ${reason.status}）` : ''}：${code}。`
      setSocHistoryState(previous => previous?.key === key ? { ...previous, error: detail } : { key, history: null, cached: false, unsaved: false, error: detail })
    }).finally(() => { if (current()) setSocLoading(false) })
    return () => { stopped = true }
  }, [visible, socExpanded, socWindow, car?.id, car?.stableId, loading, socRetry])

  // Historical observations live in their own lane and never enter CarStatus or commands.
  useEffect(() => {
    if (!visible || !car) return
    const selected = car, user = readAppSession(Taro)?.userId, origin = pageOrigin.current, generation = getApiSessionGeneration(), version = requestVersion.current
    if (!user || !origin || pageOwner.current !== `${user}:${generation}` || selectedStableId.current !== selected.stableId) return
    const key = JSON.stringify([origin, user, generation, selected.stableId])
    const saved = readLastObservations(Taro, selected, user, origin)
    setLastState({ key, observations: saved, cached: Boolean(saved), unsaved: false })
    if (selected.remoteVerified !== true) return
    let stopped = false
    const current = () => {
      try { return !stopped && foreground.current && version === requestVersion.current && generation === getApiSessionGeneration() && user === readAppSession(Taro)?.userId && origin === getApiOrigin() && selectedStableId.current === selected.stableId } catch { return false }
    }
    void requestLastObservations(selected).then(fetched => {
      if (!current()) return
      const merged = mergeLastObservations(saved, fetched)
      const written = writeLastObservations(Taro, selected, user, origin, merged)
      if (current()) setLastState({ key, observations: merged, cached: false, unsaved: !written })
    }).catch(reason => {
      if (current() && reason instanceof ApiError && [401, 403, 404].includes(reason.status ?? 0)) setLastState({ key, observations: null, cached: false, unsaved: false })
    })
    return () => { stopped = true }
  }, [visible, loading, car?.id, car?.stableId, car?.remoteVerified])

  useEffect(() => {
    if (!visible || !car || car.remoteVerified !== true || nearbyPending.current) return
    const session = readAppSession(Taro), generation = getApiSessionGeneration(), origin = pageOrigin.current
    if (!session?.userId || !origin || pageOwner.current !== `${session.userId}:${generation}` || selectedStableId.current !== car.stableId) return
    const key = JSON.stringify([origin, session.userId, generation, car.id, car.stableId]), attempt = nearbyReferenceRetry.current
    if (attempt?.key !== key || !attempt.failedWithoutLocation || attempt.retryUsed || !nearbyReferenceFor(car, { origin, userId: session.userId, carId: car.id, stableId: car.stableId }, generation)) return
    attempt.retryUsed = true; attempt.failedWithoutLocation = false
    void handleLoadNearby(car, statusRef.current)
  }, [visible, car?.id, car?.stableId, car?.remoteVerified, lastState, nearbyLoading, nearbyReason, nearbyError, nearbyMeta?.refresh_error])

  // Poll only the snapshot. Preserve image, HUD, selected car, readiness and the user's open editor.
  useEffect(() => {
    if (!visible || loading || !car || car.remoteVerified === false) return
    const selected = car, version = requestVersion.current, generation = getApiSessionGeneration()
    const owner = readAppSession(Taro)?.userId, origin = pageOrigin.current
    if (!owner || !origin) return
    const failureKey = JSON.stringify([origin, `${owner}:${generation}`, selected.stableId])
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    const current = () => {
      try { return !stopped && foreground.current && version === requestVersion.current && generation === getApiSessionGeneration() &&
        owner === readAppSession(Taro)?.userId && origin === getApiOrigin() && selectedStableId.current === selected.stableId } catch { return false }
    }
    const schedule = () => { if (current()) timer = setTimeout(() => { void refreshSnapshot() }, vehicleSnapshotDelay(statusRef.current)) }
    const refreshSnapshot = async () => {
      if (!current()) return
      if (pollBusy.current) { schedule(); return }
      pollBusy.current = true
      try {
        const ticket = scopeGate.current.begin('status'), response = await matelinkApi.getCarSnapshot(selected.id, selected)
        if (!current() || !ticket.isCurrent()) return
        const nextStatus = mergeVehicleStatus(statusRef.current, response)
        statusRef.current = nextStatus
        setStatus(nextStatus); setCached(false); setError(null)
        setDiagnosticFaults(previous => {
          if (previous?.key !== failureKey || !previous.lanes.status) return previous
          const { status: _status, ...lanes } = previous.lanes
          return Object.keys(lanes).length ? { key: failureKey, lanes } : null
        })
        writeVehicleCache(Taro, owner, origin, selected.stableId, nextStatus)
        setTpmsCacheReason(nextStatus.tpms ? observeTpmsCache(Taro, owner, origin, selected.stableId, nextStatus.tpms).reason : null)
        setCar(value => value?.stableId === selected.stableId ? { ...value, model: nextStatus.model ?? value.model,
          trim: nextStatus.trim ?? value.trim, exteriorColor: nextStatus.exteriorColor ?? value.exteriorColor,
          wheelType: nextStatus.wheelType ?? value.wheelType } : value)
      } catch (reason) {
        if (current()) {
          setError(messageFor(reason))
          setDiagnosticFaults(previous => ({ key: failureKey, lanes: { ...(previous?.key === failureKey ? previous.lanes : {}), status: diagnosticFailure(reason) } }))
        }
      }
      finally { pollBusy.current = false; schedule() }
    }
    schedule()
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer) }
  }, [visible, loading, car?.id, car?.stableId, car?.remoteVerified])

  const selectCar = (event: { detail: { value: number | string } }) => {
    const index = Number(event.detail.value)
    const next = cars[index]
    const session = readAppSession(Taro)
    if (!next || !session?.userId) return
    let currentOrigin: string | null = null
    try { currentOrigin = getApiOrigin() } catch { /* invalid origin cannot own a vehicle selection */ }
    if (pageOwner.current !== `${session.userId}:${getApiSessionGeneration()}` || !currentOrigin || pageOrigin.current !== currentOrigin) {
      invalidatePage()
      clearImage()
      setCars([])
      setCar(null)
      statusRef.current = null
      statusCarRef.current = null
      setStatus(null)
      setHistoryEvidence(null)
      setReadinessItems([])
      setPairing(null)
      setRecentDrive(null)
      setSocDrives([]); setNewTrip(null); resetNearby(); setPlaces(null)
      return
    }
    if (next.stableId === selectedStableId.current) return
    resetNearby()
    scopeGate.current.invalidate()
    clearImage()
    setBusyCommand(null)
    setCommandOutcome(null)
    saveSelection(session.userId!, next.stableId)
    setCar(next)
    statusRef.current = null
    statusCarRef.current = next.stableId
    setStatus(null)
    setHistoryEvidence(null)
    setReadinessItems([])
    setPairing(null)
    setRecentDrive(null)
    setSocDrives([]); setNewTrip(null); setPlaces(null)
    if (next.remoteVerified === false) {
      requestVersion.current += 1
      setLoading(false)
      setCached(true)
      try {
        const origin = getApiOrigin()
        const cachedStatus = readVehicleCache(Taro, session.userId!, origin, next.stableId)
        statusRef.current = cachedStatus
        setStatus(cachedStatus)
        setHistoryEvidence(inspectHistoryCache(Taro, session.userId!, next.stableId, origin))
        const cachedDrives = readHistoryCache<Drive>(Taro, historyCacheKey('drives', session.userId!, next.stableId, origin))
        if (cachedDrives.length > 0) {
          setSocDrives(cachedDrives)
          setRecentDrive(cachedDrives.find(drive => !isHistoryQuarantined(drive)) ?? null)
        }
      }
      catch { setStatus(null) }
      return
    }
    void load()
  }

  const copyOfficialLink = () => {
    const url = pairing?.virtual_key_url
    if (!url) {
      Taro.showToast({ title: '请在“更多”中重新授权 Tesla', icon: 'none' })
      void Taro.switchTab({ url: '/pages/me/index' })
      return
    }
    Taro.setClipboardData({ data: url })
    Taro.showToast({ title: '官方入口已复制，请在浏览器打开', icon: 'none' })
  }

  const retryTelemetry = async () => {
    if (!car) return
    const operation = ++requestVersion.current
    setLoading(true)
    setError(null)
    try {
      await matelinkApi.configureTelemetry(car.id, car)
      if (operation !== requestVersion.current) return
      await load()
    } catch (reason) {
      if (operation === requestVersion.current) setError(messageFor(reason))
    } finally {
      if (operation === requestVersion.current) setLoading(false)
    }
  }

  const currentSession = readAppSession(Taro)
  const lastKey = car && currentSession?.userId && pageOrigin.current ? JSON.stringify([pageOrigin.current, currentSession.userId, getApiSessionGeneration(), car.stableId]) : null
  const lastFields = lastKey && lastState?.key === lastKey ? lastState.observations?.fields : undefined
  const last = lastFields ? { ...lastFields } : undefined
  if (last && status?.missingFields) {
    const fields = { battery_level: 'batteryLevel', estimated_range_km: 'estimatedRange', rated_range_km: 'ratedRange', odometer_km: 'odometer', inside_temp_c: 'insideTemp', outside_temp_c: 'outsideTemp' } as const
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      if (status[fields[field]] == null && !status.missingFields.includes(fields[field])) delete last[field]
    }
    if (status.locationCleared) delete last.location
  }

  let appearanceOrigin: string | null = null
  try { appearanceOrigin = getApiOrigin() } catch { /* Invalid configuration already has a page error. */ }
  const appearanceScope: VehicleAppearanceScope | null = appearanceOrigin && (!car || currentSession?.userId && pageOwner.current === `${currentSession.userId}:${getApiSessionGeneration()}` && selectedStableId.current === car.stableId)
    ? { origin: appearanceOrigin, userId: car ? currentSession!.userId : null, stableId: car?.stableId ?? null } : null
  const manualAppearance = appearanceScope ? readVehicleAppearance(Taro, appearanceScope) : null
  const detectedAppearance = mergeVehicleVisualConfig(car, status)
  const defaultAppearance = !manualAppearance && !detectedAppearance.model && !detectedAppearance.exteriorColor
  const appearance = manualAppearance ?? (defaultAppearance ? DEFAULT_VEHICLE_APPEARANCE : detectedAppearance)
  const matchedVisual = resolveVehicleVisual(appearance)
  const modelIllustration = !manualAppearance && matchedVisual.quality === 'unknown' && appearance.model
    ? resolveVehicleVisual({ model: appearance.model, exteriorColor: 'PPSW' })
    : null
  const showIllustration = Boolean(modelIllustration?.assetKey)
  const visual = showIllustration ? modelIllustration! : matchedVisual
  const appearanceLabel = manualAppearance ? `手动外观${manualAppearance.modelYear ? ` · ${manualAppearance.modelYear}款` : ''}`
    : defaultAppearance ? '默认外观 · 黑色 Model Y 焕新版'
      : showIllustration ? '车型示意 · 外观待确认'
        : visual.quality === 'fallback_wheel' ? '轮毂示意' : null
  const openAppearance = () => {
    appearanceTicket.current = { version: requestVersion.current, generation: getApiSessionGeneration(), owner: readAppSession(Taro)?.userId ?? null }
    setAppearanceOpen(true)
  }
  const appearanceEditorIsCurrent = () => {
    const ticket = appearanceTicket.current
    try { return Boolean(appearanceScope && ticket && ticket.version === requestVersion.current && ticket.generation === getApiSessionGeneration() && ticket.owner === (readAppSession(Taro)?.userId ?? null) && getApiOrigin() === appearanceScope.origin && (!car || selectedStableId.current === car.stableId)) } catch { return false }
  }
  const vehicleArtHost = car && status ? 'hero' : car ? 'partial' : loading ? 'absent' : 'preview'
  const imageOwner = appearanceScope?.userId ?? null
  const imageScopeOrigin = appearanceScope?.origin ?? null
  const imageSessionGeneration = getApiSessionGeneration()
  useEffect(() => {
    if (!visible || vehicleArtHost === 'absent') return
    const assetEpoch = ++imageEpoch.current, generation = getApiSessionGeneration()
    const owner = readAppSession(Taro)?.userId ?? null, origin = appearanceOrigin, stableId = car?.stableId ?? null
    if (!visual.assetKey || !origin || !appearanceScope) return
    // Same asset across a routine refresh: keep the loaded image instead of
    // blanking it and fetching the identical file again.
    if (loadedAssetRef.current === visual.assetKey) return
    clearNativeImage(); setImageSrc(null); setImageError(false); setImageLoading(false)
    // A routine refresh must not invalidate an image load that is still in
    // flight; only a changed owner, origin, generation or car can.
    const isCurrent = () => {
      try { return foreground.current && imageEpoch.current === assetEpoch && getApiSessionGeneration() === generation && (readAppSession(Taro)?.userId ?? null) === owner && getApiOrigin() === origin && (!stableId || selectedStableId.current === stableId) } catch { return false }
    }
    setImageLoading(true)
    void ensureVehicleAsset(visual, { isCurrent }).then(src => { if (isCurrent()) { loadedAssetRef.current = visual.assetKey; setImageSrc(src); setImageLoading(false) } }).catch(() => { if (isCurrent()) { clearNativeImage(); setImageError(true); setImageLoading(false) } })
    return () => { if (imageEpoch.current === assetEpoch) { imageEpoch.current += 1; loadedAssetRef.current = null; clearNativeImage() } }
  }, [visual.assetKey, car?.stableId, imageRetry, appearanceRevision, vehicleArtHost, visible, imageOwner, imageScopeOrigin, imageSessionGeneration])

  const readiness = readinessViewFor(readinessItems)
  // Per-wheel readiness wording mirrors App readinessDashboardValue: a missing
  // "tpms" item reads as 等待车辆, while an existing unknown item stays 暂不可用.
  const tpmsReadiness = (() => {
    const item = findReadinessItem(readinessItems, 'tpms')
    if (!item) return { status: 'waiting_vehicle', lastObservedAt: null }
    const view = toReadinessView(item.status, item)
    return { status: view.status, lastObservedAt: view.lastObservedAt }
  })()
  const tpmsHistory = car && currentSession?.userId && pageOrigin.current &&
    pageOwner.current === `${currentSession.userId}:${getApiSessionGeneration()}`
    ? readTpmsCache(Taro, currentSession.userId, pageOrigin.current, car.stableId) : null
  const tpmsProfile = car && currentSession?.userId && pageOrigin.current && pageOwner.current === `${currentSession.userId}:${getApiSessionGeneration()}`
    ? readTpmsProfile(Taro, { origin: pageOrigin.current, userId: currentSession.userId, stableId: car.stableId }) : null
  const tpmsAlerts = evaluateTpmsAlerts(tpmsProfile, status?.tpms, tpmsHistory?.points).warnings
  const model = car?.model?.toUpperCase().replace(/^MODEL\s*/, '')
  const activeDriving = status?.state?.toLowerCase() === 'driving' || (status?.speed ?? 0) > 0
  const activeCharging = status?.chargingState?.toLowerCase() === 'charging'
  const heroCommandsReady = Boolean(status) && !needsCommandReauthorization(status) && offeredCommands(status).length > 0
    const map = !cached && status?.location ? mapCoordinate(status.location.latitude, status.location.longitude) : null
  const navigate = (url: string) => { void Taro.navigateTo({ url }) }
  const settings = () => navigate('/pages/tools/index?kind=settings')
  const openBattery = () => navigate('/pages/insights/index?kind=battery')
  const openRecentDrive = () => {
    let requested = false
    try {
      clearDriveDetail(Taro)
      const session = readAppSession(Taro), origin = getApiOrigin(), generation = getApiSessionGeneration()
      if (foreground.current && session?.userId && car && recentDrive && pageOwner.current === `${session.userId}:${generation}` &&
          pageOrigin.current === origin && selectedStableId.current === car.stableId) {
        requested = requestDriveDetail(Taro, { userId: session.userId, origin, stableVehicleId: car.stableId, sessionGeneration: generation }, recentDrive)
      }
    } catch { /* Unavailable session/storage cannot authorize a record target. */ }
    if (!requested) {
      void Taro.showModal({ title: '无法定位最近行程', content: '记录身份暂不可验证，可从底栏进入行程列表。', showCancel: false })
      return
    }
    void Taro.switchTab({ url: '/pages/drives/index' })
  }
  const locationText = locationDisplayText({ geofence: status?.geofence, location: status?.location, recentDrive })
  const coordinates = status?.location ? `${status.location.latitude.toFixed(4)}, ${status.location.longitude.toFixed(4)}` : null
  const location = locationText && locationText === coordinates ? '已获取位置 · 点击查看地图' : locationText ?? '暂无数据'
  const socOwnerCurrent = pageOwner.current === `${readAppSession(Taro)?.userId}:${getApiSessionGeneration()}`
  const socKey = car && socOwnerCurrent ? JSON.stringify([pageOrigin.current, pageOwner.current, car.stableId, socWindow]) : null
  const currentSocHistory = socHistoryState?.key === socKey ? socHistoryState : null
  const diagnosticKey = car && socOwnerCurrent ? JSON.stringify([pageOrigin.current, pageOwner.current, car.stableId]) : null
  const currentDiagnosticFaults = diagnosticFaults?.key === diagnosticKey ? diagnosticFaults.lanes : undefined
  const displayStatus = status ? displayVehicleStatus(status) : null
  const previousReadingsNotice = previousStatusNotice(status)
  const fieldLabels: Record<ObservationField, string> = { battery_level: '电量', estimated_range_km: '预计续航', rated_range_km: '额定续航', odometer_km: '里程', location: '位置', inside_temp_c: '车内', outside_temp_c: '车外', tpms_pressure_fl: '左前轮', tpms_pressure_fr: '右前轮', tpms_pressure_rl: '左后轮', tpms_pressure_rr: '右后轮' }
  const reportFields = { battery_level: status?.batteryLevel, estimated_range_km: status?.estimatedRange, rated_range_km: status?.ratedRange, odometer_km: status?.odometer, location: status?.location, inside_temp_c: status?.insideTemp, outside_temp_c: status?.outsideTemp, tpms_pressure_fl: status?.tpms?.wheels.fl.pressureBar ?? status?.tpmsReport?.fl, tpms_pressure_fr: status?.tpms?.wheels.fr.pressureBar ?? status?.tpmsReport?.fr, tpms_pressure_rl: status?.tpms?.wheels.rl.pressureBar ?? status?.tpmsReport?.rl, tpms_pressure_rr: status?.tpms?.wheels.rr.pressureBar ?? status?.tpmsReport?.rr }
  const hasFallback = (Object.keys(fieldLabels) as ObservationField[]).some(field => reportFields[field] == null && last?.[field] != null)
  const sourceSummary = currentDiagnosticFaults?.status ? '状态读取失败' : nearbyError || nearbyMeta?.refresh_error || currentSocHistory?.error ? '部分数据读取失败' : cached ? '本机缓存' : !status ? '等待状态' : hasFallback || previousReadingsNotice || nearbyMeta?.source === 'cache' ? '含上次观测' : status.state?.toLowerCase() === 'offline' ? '车辆离线' : '状态报告'
  const openDataSource = () => { setShowDiagnostics(true); setDiagnosticFocus(value => value + 1) }
  const observedSocTrend = useMemo(() => currentSocHistory?.history ? observationSocTrend(currentSocHistory.history) : null, [currentSocHistory])
  const socTrend = useMemo(() => {
    if (observedSocTrend?.points.length) return observedSocTrend
    const fallback = socDailyTrend(socOwnerCurrent ? socDrives : [], socWindow, Date.now())
    return fallback.points.length || !currentSocHistory ? fallback : { ...fallback, resolution: 'hour' as const }
  }, [observedSocTrend, currentSocHistory, socDrives, socWindow, socOwnerCurrent])
  const socNotice = [
    observedSocTrend?.points.length ? '每小时展示最后通过校验的SOC观测；缺小时和冲突不补点、不连线。时间为采集器接收时间，历史充电点保留原有整数精度，不冒称车辆原始采样时间。' : '独立SOC历史尚无合格观测。已有行程边界仅为备用来源，不能证明整段时间完整。',
    currentSocHistory?.cached ? `当前展示本机缓存，记录截至 ${currentSocHistory.history?.meta.window_end ?? '未确认'}。` : '',
    currentSocHistory?.unsaved ? '数据读取成功，本次本机缓存写入失败，原有缓存保留。' : '',
    currentSocHistory?.history?.meta.partial ? '部分历史采样未通过校验，已拒绝异常采样。' : '',
    currentSocHistory?.error ?? '',
  ].filter(Boolean).join('\n')
  const frequent = useMemo(() => frequentPlaces(socDrives, 5), [socDrives])
  const headerGeometry = dashboardHeaderGeometry()
  return (
    <View className={`page vehicle-page ${uiAppearance.className}`} style={{ paddingTop: `${headerGeometry.top}px` }}>
      {coverSystemBar ? <View className="dashboard-system-bar-cover" style={{ height: `${headerGeometry.coverHeight}px` }} /> : null}
      {coverSystemBar && headerGeometry.capsuleCover ? <View className="dashboard-capsule-cover" style={{ top: `${headerGeometry.capsuleCover.top}px`, left: `${headerGeometry.capsuleCover.left}px`, height: `${headerGeometry.capsuleCover.height}px` }} /> : null}
      <View className="dashboard-toolbar">
        <View className="dashboard-title"><Text>{car?.displayName || car?.name || 'My Tesla'}</Text></View>
      </View>
      {car ? <Button className="dashboard-source-entry" ariaLabel={`查看数据来源：${sourceSummary}`} onClick={openDataSource}><Text>数据来源 · {sourceSummary}</Text><Text>›</Text></Button> : null}
      {cars.length > 1 ? <Picker mode="selector" range={cars.map(item => item.displayName || item.name || '车辆')} value={Math.max(0, cars.findIndex(item => item.stableId === car?.stableId))} onChange={selectCar}><View className="vehicle-selector"><Text>当前车辆 · {car?.displayName || car?.name || '请选择车辆'}</Text><Text>切换⌄</Text></View></Picker> : null}
      {car && status ? <>
        <DashboardHud status={displayStatus!} dismissed={hudDismissed} onDismiss={() => setHudDismissed(true)} onExpand={() => setHudDismissed(false)} onOpen={() => { void Taro.switchTab({ url: activeDriving ? '/pages/drives/index' : '/pages/charges/index' }) }} />
        <View className="dashboard-instrument">
          <DashboardHero car={car} status={displayStatus!} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onOpenBattery={openBattery} onOpenRange={() => navigate('/pages/insights/index?kind=range')} onRefresh={() => { void load() }} refreshing={loading} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} onCommand={handleHeroCommand} commandBusy={busyCommand} commandReady={heroCommandsReady} last={last} />
        </View>
        {commandOutcome ? <View className={`command-outcome-pill outcome-${commandOutcome.status}`}>
          <Text className="outcome-text">
            {commandOutcome.status === 'accepted'
              ? `${commandLabel(commandOutcome.command)}：${commandOutcome.verified ? '已执行并确认。' : '车辆已接受指令，但状态回读未确认，请以车辆实际状态为准。'}`
              : commandOutcome.status === 'unconfirmed'
                ? `${commandLabel(commandOutcome.command)}：指令结果未确认，请以车辆实际状态为准。`
                : `${commandLabel(commandOutcome.command)}：${commandErrorMessage(commandOutcome.errorClass)}`}
          </Text>
          <Button className="outcome-dismiss" onClick={() => setCommandOutcome(null)}>✕</Button>
        </View> : null}
        <View className="dashboard-location-row"><DashboardInfoCard label="里程" value={dashboardMetric(displayStatus?.odometer ?? oldNumber(last?.odometer_km), 'km', 0)} icon="speed" onClick={() => navigate('/pages/analysis/index?kind=mileage')} /><DashboardInfoCard label="位置" value={status.location == null && last?.location && typeof last.location.value === 'object' ? `${last.location.value.latitude.toFixed(4)}, ${last.location.value.longitude.toFixed(4)}` : location} icon="location" onClick={() => { if (map) navigate('/pages/tools/index?kind=location'); else openDataSource() }} /></View>
        <View className="dashboard-battery-trend" onClick={() => { if (!socExpanded && car.remoteVerified !== false && socKey) setSocLoading(true); setSocExpanded(value => !value) }}>
          <View className="dashboard-battery-trend-main">
            <DashboardIcon name="bolt" tone="primary" />
            <View>
              <Text className="dashboard-battery-trend-title">电量趋势</Text>
              <Text className="dashboard-battery-trend-note">近7天或30天的已记录电量</Text>
            </View>
          </View>
          <Text className="dashboard-battery-trend-arrow">{socExpanded ? '⌃' : '⌄'}</Text>
        </View>
        {socExpanded ? <View className="dashboard-soc-content">
          {currentSocHistory?.error ? <View className="dashboard-soc-failure"><Text>电量历史读取失败</Text><Button className="dashboard-text-button" ariaLabel="重试电量历史" disabled={socLoading} onClick={() => { setSocLoading(true); setSocRetry(value => value + 1) }}>重试</Button></View> : null}
          <DailySocTrend trend={socTrend} windowDays={socWindow} notice={socNotice} timeWindow={observedSocTrend?.points.length && currentSocHistory?.history ? { start: currentSocHistory.history.meta.window_start, end: currentSocHistory.history.meta.window_end } : undefined} loading={socLoading} onWindowChange={days => { if (days !== socWindow && car.remoteVerified !== false && socKey) setSocLoading(true); setSocWindow(days) }} />
        </View> : null}
        {recentDrive ? <DashboardRecentDrive drive={recentDrive} onOpen={openRecentDrive} /> : null}
        {newTrip ? <View className="dashboard-new-trip">
          <View className="dashboard-new-trip-main">
            <DashboardIcon name="car" tone="primary" />
            <View>
              <Text className="dashboard-new-trip-title">新行程已完成</Text>
            </View>
          </View>
          <View className="dashboard-new-trip-actions">
            <Button className="button" onClick={() => {
              setNewTrip(null)
              void Taro.switchTab({ url: '/pages/drives/index' })
            }}>查看行程</Button>
            <Button className="button button-secondary" onClick={() => setNewTrip(null)}>关闭</Button>
          </View>
        </View> : null}
        <View className="dashboard-temperature-row"><DashboardInfoCard label="车内" value={dashboardTemperature(displayStatus?.insideTemp ?? oldNumber(last?.inside_temp_c))} icon="thermostat" onClick={() => navigate('/pages/tools/index?kind=temperature')} /><DashboardInfoCard label="车外" value={dashboardTemperature(displayStatus?.outsideTemp ?? oldNumber(last?.outside_temp_c))} icon="thermostat" onClick={() => navigate('/pages/tools/index?kind=temperature')} /></View>
        <DashboardTpms last={last} snapshot={status.tpms} report={status.tpmsReport} warnings={tpmsAlerts} readiness={tpmsReadiness} onOpen={() => navigate('/pages/tools/index?kind=tpms')} />
        {activeCharging ? <DashboardCurrentCharge status={displayStatus!} onOpen={() => navigate('/pages/insights/index?kind=currentCharge')} /> : null}
        <VehicleRemoteSections
          carId={car.id}
          status={status}
          onReauthorize={copyOfficialLink}
          onExecuteCommand={handleExecuteCommand}
          busyCommand={busyCommand}
          commandOutcome={commandOutcome}
          onDismissOutcome={() => setCommandOutcome(null)}
          nearbySites={nearbySites}
          nearbySource={nearbySource}
          nearbyMeta={nearbyMeta}
          nearbyReason={nearbyReason}
          nearbyLoading={nearbyLoading}
          nearbyError={nearbyError}
          onLoadNearby={() => void handleLoadNearby()}
          onNavigateSite={handleNavigateSite}
          places={places}
          placesLoading={placesLoading}
          placesError={placesError}
          frequentPlaces={frequent}
          onLoadPlaces={() => void handleLoadPlaces()}
          onCreatePlace={handleCreatePlace}
          onSaveFrequentPlace={handleSaveFrequentPlace}
          onDeletePlace={handleDeletePlace}
          showControlCard={false}
          showPlaces={false}
        />
      </> : car ? <View className="dashboard-partial">
        {last ? <View className="card"><Text className="section-title">上次观测</Text>{(['battery_level', 'estimated_range_km', 'rated_range_km', 'odometer_km', 'inside_temp_c', 'outside_temp_c', 'tpms_pressure_fl', 'tpms_pressure_fr', 'tpms_pressure_rl', 'tpms_pressure_rr'] as const).map(field => {
          const observation = last[field], value = oldNumber(observation)
          const labels = { battery_level: '电量', estimated_range_km: '预计续航', rated_range_km: '额定续航', odometer_km: '里程', inside_temp_c: '车内', outside_temp_c: '车外', tpms_pressure_fl: '左前轮', tpms_pressure_fr: '右前轮', tpms_pressure_rl: '左后轮', tpms_pressure_rr: '右后轮' }
          return value == null ? null : <View key={field}><Text>{labels[field]} {value}{observation?.unit}</Text></View>
        })}{last.location && typeof last.location.value === 'object' ? <View><Text>位置 {last.location.value.latitude.toFixed(4)}, {last.location.value.longitude.toFixed(4)}</Text></View> : null}</View> : null}
        <View className="dashboard-partial-hero"><DashboardVehicleArt car={car} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} /><Text className="dashboard-section-title">车辆状态暂不可用</Text><Text>当前仅显示已确认的车辆资料，状态数据尚未返回。</Text></View>
        <View className="dashboard-location-row"><DashboardInfoCard label="车型" value={car.model ? `Model ${model}${dashboardVehicleSubtitle(null, car.trim) ? ` · ${dashboardVehicleSubtitle(null, car.trim)}` : ''}` : '暂无数据'} icon="car" /><DashboardInfoCard label="外观" value={car.exteriorColor || '暂无数据'} /></View>
        <View className="dashboard-partial-actions"><Button className="button" ariaLabel="刷新车辆" disabled={loading} onClick={() => { void load() }}>刷新车辆</Button><Button className="button button-secondary" onClick={settings}>设置</Button></View>
      </View> : loading ? <View className="card"><LoadingIndicator label="正在恢复会话并读取车辆…" /></View> : <View className="card empty-state"><Text className="section-title">车辆外观预览</Text><DashboardVehicleArt car={{ model: appearance.model ?? null }} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} /><Text className="section-title">尚未绑定车辆</Text><Text className="muted">请先登录特斯拉账号并完成 Tesla 官方授权。外观预览不代表已绑定车辆，没有真实响应时不显示车辆数据。</Text><Button className="button" onClick={() => Taro.switchTab({ url: '/pages/me/index' })}>去完成登录与授权</Button></View>}
      {car && !status ? <NearbyChargingCard nearbySites={nearbySites} nearbySource={nearbySource} nearbyMeta={nearbyMeta} nearbyReason={nearbyReason} nearbyLoading={nearbyLoading} nearbyError={nearbyError} onLoadNearby={() => void handleLoadNearby()} onNavigateSite={handleNavigateSite} /> : null}
      {appearanceOpen && appearanceScope ? <AppearanceSelector key={`${appearanceScope.userId ?? 'preview'}:${appearanceScope.stableId ?? ''}`} initial={appearance} preview={!car} onClose={() => setAppearanceOpen(false)} onSave={value => {
        if (!appearanceEditorIsCurrent() || !writeVehicleAppearance(Taro, appearanceScope, value)) return false
        setAppearanceRevision(value => value + 1); return true
      }} onAutomatic={() => {
        if (!appearanceEditorIsCurrent() || !clearVehicleAppearance(Taro, appearanceScope)) return false
        setAppearanceRevision(value => value + 1); return true
      }} /> : null}

      {readiness.status === 'pairing_required' || readiness.status === 'permission_required' ? <Button className="button" onClick={copyOfficialLink}>打开 Tesla 官方授权入口</Button> : null}
      {readiness.status === 'telemetry_not_configured' ? <Text className="muted">持续采集需要服务端先完成配置，请联系管理员。</Text> : null}
      {readiness.status === 'telemetry_error' ? <Button className="button" loading={loading} onClick={retryTelemetry}>重新配置持续采集</Button> : null}
      {error ? <Text className="error">{error}</Text> : null}
      {showDiagnostics ? <View className="dashboard-readiness-panel">
        <Button className="button button-secondary" onClick={() => setShowDiagnostics(false)}>收起数据状态</Button>
        <View className="dashboard-evidence"><Text>{dashboardSource(status?.source)}</Text><Text>{status?.observedAt ? `状态报告时间：${status.observedAt}（未提供逐字段更新时间）` : '状态报告时间未提供，不能确认字段是否最新。'}</Text>{tpmsCacheReason ? <Text>{tpmsCacheReason}</Text> : null}</View>
        <View className="dashboard-source-details">
          <Text className="dashboard-section-title">字段来源与观测</Text>
          {previousReadingsNotice ? <Text className="metric-source">{previousReadingsNotice}</Text> : null}
          <Text>优先显示本次状态报告；缺失时仅使用同账户、车辆与服务地址的上次观测。上次观测不代表实时状态，也不参与车辆控制或胎压告警。</Text>
          {cached ? <Text>当前状态来自本机缓存，不能确认字段是否最新。</Text> : null}
          {lastKey && lastState?.key === lastKey && lastState.cached ? <Text>上次观测来自同范围本机缓存，尚未取得本次观测响应。</Text> : null}
          <Text>状态来源标识：{status?.source ?? '未提供'}</Text>
          {Object.entries(status?.fieldSources ?? {}).map(([field, source]) => <Text key={field}>状态字段 {field}：{source}</Text>)}
          {currentDiagnosticFaults?.status ? <Text>状态请求失败：{currentDiagnosticFaults.status}</Text> : null}
          {lastKey && lastState?.key === lastKey && lastState.unsaved ? <Text>本次上次观测未能保存到本机，已有本地记录仍保留。</Text> : null}
          {(Object.keys(fieldLabels) as ObservationField[]).map(field => {
            const observation = last?.[field]
            return <View className="dashboard-source-field" key={field}>
              <Text>{fieldLabels[field]} · {reportFields[field] != null ? cached ? '缓存状态报告' : '本次状态报告' : observation ? '上次观测' : '暂无数据'}</Text>
              {status?.fieldSources?.[field] ? <Text>状态字段来源：{status.fieldSources[field]}</Text> : null}
              {observation ? <><Text>上次值：{typeof observation.value === 'number' ? observation.value : `${observation.value.latitude}, ${observation.value.longitude}`} {observation.unit}</Text><Text>采集器接收时间：{observation.observed_at}</Text><Text>来源：{observation.source} · 时间依据：{observation.time_basis} · 质量：{observation.quality}</Text></> : null}
              {lastKey && lastState?.key === lastKey && lastState.observations?.conflicts?.[field] ? <Text>观测冲突：{lastState.observations.conflicts[field]}</Text> : null}
            </View>
          })}
          {socExpanded ? <Text>{socNotice}</Text> : null}
          <Text>附近充电：{nearbyLoading ? '正在读取' : nearbyError ? '请求失败' : nearbySites == null ? '尚未读取' : `返回 ${nearbySites.length} 个站点`}；来源：{nearbySource ?? '未提供'}；原因：{nearbyReason ?? '未提供'}</Text>
          {nearbyMeta?.source === 'cache' ? <Text>附近站点原来源：{nearbyMeta.original_source === 'fleet_api' ? 'Tesla 附近站点' : nearbyMeta.original_source === 'amap' ? '高德地图' : '云端缓存'}；上次实际取得：{nearbyMeta.fetched_at ?? '未提供'}。取得时间为请求成功时间，不能证明站点当前状态；缓存不包含实时空闲桩、关闭状态、距离或价格。</Text> : null}
          {nearbyMeta?.cache_kind === 'cloud' ? <Text>云端缓存充电站：原取得时间与查询位置未提供，仅供站点参考；不表示当前位置附近的实时结果。</Text> : null}
          {nearbyMeta?.location_reference ? <Text>附近查询参考：上次观测位置；观测时间 {nearbyMeta.location_reference.observed_at}；来源 {nearbyMeta.location_reference.source}；时间依据 {nearbyMeta.location_reference.time_basis}；质量 {nearbyMeta.location_reference.quality}。仅使用24小时内的上次位置作为查询参考，这不是当前位置。参考结果不表示当前距离、空闲桩或实时价格。</Text> : null}
          {nearbyMeta?.refresh_error ? <Text>附近站点本次刷新失败：{nearbyMeta.refresh_error}；显示同账户与车辆 24 小时内已取得的站点。</Text> : null}
        </View>
        <ReadinessChecklist items={readinessItems} pairing={pairing} sessionReady={Boolean(currentSession)} diagnostics={{ car, status, cached, onlineError: Boolean(error), history: historyEvidence }} requestFailures={currentDiagnosticFaults} />
        {status ? <View className="card"><Text className="section-title">状态报告详情</Text><View className="metric-grid"><MetricValue label="速度" value={status.speed} unit="km/h" /><MetricValue label="功率" value={status.power} unit="kW" negative={(status.power ?? 0) < 0} /><MetricValue label="空调" value={booleanLabel(status.isClimateOn, '开启', '关闭')} /></View></View> : null}
      </View> : null}
    </View>
  )
}
