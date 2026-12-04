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
import { showShowroomCredits } from '../../services/showroom_credits'
import AppearanceSelector from '../../components/dashboard/AppearanceSelector'
import VehicleRemoteSections, { type CommandOutcome } from '../../components/dashboard/VehicleRemoteSections'
import DailySocTrend from '../../components/dashboard/DailySocTrend'
import type { ChargingSite, Drive, VehiclePlace } from '../../services/types'
import { locationDisplayText } from '../../domain/recent_drive'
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
import { createRequestScopeGate } from '../../domain/request_scope'
import { readCarsCache } from '../../services/cars_cache'
import { readVehicleCache, writeVehicleCache } from '../../services/vehicle_cache'
import { historyCacheKey, inspectHistoryCache, readHistoryCache, type HistoryCacheEvidence } from '../../services/history_cache'
import { readTpmsProfile } from '../../services/tpms_profile'
import { evaluateTpmsAlerts } from '../../domain/tpms_alerts'
import { commandErrorMessage, commandLabel, needsCommandReauthorization, offeredCommands } from '../../domain/vehicle_commands'
import { vehicleSnapshotDelay } from '../../domain/vehicle_polling'
import { socDailyTrend } from '../../domain/soc_daily_trend'
import { frequentPlaces, type FrequentPlace } from '../../domain/frequent_places'
import { observeForegroundEvents, type ForegroundNotice } from '../../services/foreground_events'

function messageFor(error: unknown): string {
  if (error instanceof ApiError) return error.message
  return '无法读取 MateLink 服务，请稍后重试'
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
  const [imageMode, setImageMode] = useState<'showroom' | 'reference' | 'original'>('showroom')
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
  const [nearbyReason, setNearbyReason] = useState<string | null>(null)
  const [nearbyLoading, setNearbyLoading] = useState(false)
  const [nearbyError, setNearbyError] = useState(false)
  const [socDrives, setSocDrives] = useState<Drive[]>([])
  const [socWindow, setSocWindow] = useState<7 | 30>(7)
  const [socLoading, setSocLoading] = useState(false)
  const [socExpanded, setSocExpanded] = useState(false)
  const [newTrip, setNewTrip] = useState<ForegroundNotice | null>(null)
  const secondaryLoadedFor = useRef<string | null>(null)
  const [places, setPlaces] = useState<VehiclePlace[] | null>(null)
  const [placesLoading, setPlacesLoading] = useState(false)
  const [placesError, setPlacesError] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const focusDiagnostics = useRef(false)
  const [historyEvidence, setHistoryEvidence] = useState<HistoryCacheEvidence | null>(null)
  const requestVersion = useRef(0)
  const scopeGate = useRef(createRequestScopeGate())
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

  const handleLoadNearby = async (selected: Car | null = car, currentStatus: CarStatus | null = status) => {
    if (!selected) return
    setNearbyLoading(true)
    setNearbyError(false)
    try {
      // Amap requires GCJ-02 coordinates; the display map conversion already
      // produces exactly that. Without a location the server answers with a
      // reason instead of a silent empty list.
      const location = currentStatus?.location ? mapCoordinate(currentStatus.location.latitude, currentStatus.location.longitude) : null
      const data = await matelinkApi.getNearbyChargingSites(selected.id, selected, location)
      setNearbySites(data.sites)
      setNearbySource(data.meta?.source ?? null)
      setNearbyReason(data.meta?.reason ?? null)
    } catch {
      setNearbyError(true)
    } finally {
      setNearbyLoading(false)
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

  const invalidatePage = () => {
    setAppearanceOpen(false)
    setBusyCommand(null)
    setCommandOutcome(null)
    requestVersion.current += 1
    scopeGate.current.invalidate()
    setLoading(false)
  }

  const load = async (consumeIntent = false) => {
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
      setSocDrives([]); setNewTrip(null); setNearbySites(null); setNearbyReason(null); setPlaces(null); secondaryLoadedFor.current = null
    }
    setLoading(true)
    await ensureWechatSession()
    if (!foreground.current || version !== requestVersion.current) return
    if (consumeIntent) {
      try {
        const owner = readAppSession(Taro)?.userId
        if (owner && consumeDataStatus(Taro, owner, getApiOrigin())) {
          focusDiagnostics.current = true
          setShowDiagnostics(true)
        }
      } catch { /* Invalid origin or unavailable storage cannot authorize a navigation hint. */ }
    }
    const sessionGeneration = getApiSessionGeneration()
    try { getApiOrigin() } catch (reason) {
      scopeGate.current.invalidate()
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
      setNearbySites(null); setNearbyReason(null); setPlaces(null); secondaryLoadedFor.current = null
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
          if (cachedCar) setCar(cachedCar)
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
      if (statusCarRef.current && statusCarRef.current !== selected?.stableId) {
        statusRef.current = null
        setStatus(null)
        setCached(false)
        setSocDrives([])
        setNewTrip(null)
      }
      statusCarRef.current = selected?.stableId ?? null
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
      saveSelection(session.userId, selected.stableId)
      setHistoryEvidence(inspectHistoryCache(Taro, session.userId, selected.stableId, origin))
      const failures: Partial<Record<'status' | 'readiness' | 'pairing', string>> = {}
      const reportFailure = (lane: 'status' | 'readiness' | 'pairing', reason: unknown) => {
        failures[lane] = messageFor(reason)
        setError(failures.status ?? failures.readiness ?? failures.pairing ?? null)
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
      setSocLoading(true)
      void matelinkApi.getDrives(selected.id, 1, 100, selected).then(value => {
        if (!current(recentDriveTicket)) return
        setSocDrives(value.items)
        setRecentDrive(value.items[0] ?? null)
        // The new-trip notice belongs to the dashboard. Observing here marks
        // the rows as seen, so the drives page itself stays a quiet summary.
        const notices = observeForegroundEvents(Taro, { origin: origin!, userId: session.userId!, stableId: selected.stableId }, 'drives', value.items)
        setNewTrip(notices[0] ?? null)
      }).catch(() => { /* Recent drive and the battery curve are optional. */ })
        .finally(() => { if (current(recentDriveTicket)) setSocLoading(false) })
      const statusResult = await statusPromise
      if (!current(statusTicket)) return
      if (statusResult.status === 'fulfilled') {
        const nextStatus = statusResult.value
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
        // First arrival for this car loads nearby charging and saved places
        // without a second tap. Later refreshes keep the rendered lists.
        const secondaryKey = `${origin}:${selected.stableId}`
        if (secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, nextStatus)
          void handleLoadPlaces(selected)
        }
      } else {
        const cachedStatus = readVehicleCache(Taro, session.userId, origin, selected.stableId)
        statusRef.current = cachedStatus
        statusCarRef.current = selected.stableId
        setStatus(cachedStatus)
        setCached(true)
        reportFailure('status', statusResult.reason)
        const secondaryKey = `${origin}:${selected.stableId}`
        if (cachedStatus && secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, cachedStatus)
          void handleLoadPlaces(selected)
        }
      }
    } catch (reason) {
      acceptOptional = false
      if (ownerIsCurrent() || (origin === null && version === requestVersion.current && sessionGeneration === getApiSessionGeneration() && readAppSession(Taro)?.userId === session.userId)) {
        setError(messageFor(reason))
        const offlineCars = origin ? readCarsCache(Taro, session.userId, origin) : []
        const stored = selectedStableId.current ?? readSelection(session.userId)
        const selected = offlineCars.find(item => item.stableId === String(stored)) ?? offlineCars[0] ?? null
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
            setRecentDrive(cachedDrives[0] ?? null)
          } else setRecentDrive(null)
        } else setRecentDrive(null)
        setCached(true)
        const secondaryKey = selected && origin ? `${origin}:${selected.stableId}` : null
        if (cachedStatus && secondaryKey && secondaryLoadedFor.current !== secondaryKey) {
          secondaryLoadedFor.current = secondaryKey
          void handleLoadNearby(selected, cachedStatus)
          void handleLoadPlaces(selected)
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
    if (!visible || !showDiagnostics || !focusDiagnostics.current) return
    focusDiagnostics.current = false
    void Taro.pageScrollTo({ selector: '.dashboard-readiness-panel', duration: 250 }).catch(() => {})
  }, [visible, showDiagnostics])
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
        setRecentDrive(null); setSocDrives([]); setNewTrip(null); setNearbySites(null); setNearbyReason(null); setPlaces(null); secondaryLoadedFor.current = null
        pageOwner.current = null
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [visible])

  // Poll only the snapshot. Preserve image, HUD, selected car, readiness and the user's open editor.
  useEffect(() => {
    if (!visible || loading || !car || car.remoteVerified === false) return
    const selected = car, version = requestVersion.current, generation = getApiSessionGeneration()
    const owner = readAppSession(Taro)?.userId, origin = pageOrigin.current
    if (!owner || !origin) return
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
        const ticket = scopeGate.current.begin('status'), nextStatus = await matelinkApi.getCarSnapshot(selected.id, selected)
        if (!current() || !ticket.isCurrent()) return
        statusRef.current = nextStatus
        setStatus(nextStatus); setCached(false); setError(null)
        writeVehicleCache(Taro, owner, origin, selected.stableId, nextStatus)
        setTpmsCacheReason(nextStatus.tpms ? observeTpmsCache(Taro, owner, origin, selected.stableId, nextStatus.tpms).reason : null)
        setCar(value => value?.stableId === selected.stableId ? { ...value, model: nextStatus.model ?? value.model,
          trim: nextStatus.trim ?? value.trim, exteriorColor: nextStatus.exteriorColor ?? value.exteriorColor,
          wheelType: nextStatus.wheelType ?? value.wheelType } : value)
      } catch (reason) { if (current()) setError(messageFor(reason)) }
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
      setSocDrives([]); setNewTrip(null); setNearbySites(null); setNearbyReason(null); setPlaces(null); secondaryLoadedFor.current = null
      return
    }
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
    setSocDrives([]); setNewTrip(null); setNearbySites(null); setNearbyReason(null); setPlaces(null); secondaryLoadedFor.current = null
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
          setRecentDrive(cachedDrives[0] ?? null)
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
  let appearanceOrigin: string | null = null
  try { appearanceOrigin = getApiOrigin() } catch { /* Invalid configuration already has a page error. */ }
  const appearanceScope: VehicleAppearanceScope | null = appearanceOrigin && (!car || currentSession?.userId && pageOwner.current === `${currentSession.userId}:${getApiSessionGeneration()}` && selectedStableId.current === car.stableId)
    ? { origin: appearanceOrigin, userId: car ? currentSession!.userId : null, stableId: car?.stableId ?? null } : null
  const manualAppearance = appearanceScope ? readVehicleAppearance(Taro, appearanceScope) : null
  const detectedAppearance = mergeVehicleVisualConfig(car, status)
  const defaultAppearance = !manualAppearance && !detectedAppearance.model && !detectedAppearance.exteriorColor
  const appearance = manualAppearance ?? (defaultAppearance ? DEFAULT_VEHICLE_APPEARANCE : detectedAppearance)
  const visual = resolveVehicleVisual(appearance)
  const names: Record<string, string> = { m3: 'Model 3 经典款', m3h: 'Model 3 焕新版', m3hp: 'Model 3 焕新版高性能', my: 'Model Y 经典款', myj: 'Model Y 焕新版', myjs: 'Model Y 焕新版标准续航', myjp: 'Model Y 焕新版高性能', ms: 'Model S 经典款', mx: 'Model X 经典款', msr: 'Model S 焕新版', mxr: 'Model X 焕新版', myl: 'Model Y L', ct: 'Cybertruck' }
  const visualName = visual.assetKey ? names[visual.assetKey.split('_')[0]] : null
  const configuredLabel = manualAppearance ? `手动外观${manualAppearance.modelYear ? ` · ${manualAppearance.modelYear}款` : ''}` : defaultAppearance ? '默认外观 · 黑色 Model Y 焕新版' : null
  const appearanceLabel = imageSrc?.includes('/references/') ? `${visualName} · 实拍示意，车漆和轮毂可能不同` : imageSrc?.endsWith('.webp') ? `${visualName} · 车型示意，车漆和轮毂可能不同` : imageSrc && visualName ? `${configuredLabel ? `${configuredLabel} · ` : ''}${visualName} · 配置原图` : configuredLabel
  const mode = imageMode === 'original' && visual.quality === 'illustrative' ? 'showroom' : imageMode
  const toggleImage = visual.assetKey ? () => {
    const target = imageSrc?.includes('/images/') && imageSrc.endsWith('.webp') ? 'reference' : 'showroom'
    if (target === mode) { loadedAssetRef.current = null; setImageRetry(value => value + 1) }
    else setImageMode(target)
  } : undefined
  const showConfigurationImage = visual.assetKey && visual.quality !== 'illustrative' ? () => setImageMode('original') : undefined
  const openAppearance = () => {
    appearanceTicket.current = { version: requestVersion.current, generation: getApiSessionGeneration(), owner: readAppSession(Taro)?.userId ?? null }
    setAppearanceOpen(true)
  }
  const appearanceEditorIsCurrent = () => {
    const ticket = appearanceTicket.current
    try { return Boolean(appearanceScope && ticket && ticket.version === requestVersion.current && ticket.generation === getApiSessionGeneration() && ticket.owner === (readAppSession(Taro)?.userId ?? null) && getApiOrigin() === appearanceScope.origin && (!car || selectedStableId.current === car.stableId)) } catch { return false }
  }
  useEffect(() => {
    const assetEpoch = ++imageEpoch.current, generation = getApiSessionGeneration()
    const owner = readAppSession(Taro)?.userId ?? null, origin = appearanceOrigin, stableId = car?.stableId ?? null
    if (!visual.assetKey || !origin || !appearanceScope) { clearImage(); return }
    // Same asset across a routine refresh: keep the loaded image instead of
    // blanking it and fetching the identical file again.
    const loadKey = `${visual.assetKey}:${mode}`
    if (loadedAssetRef.current === loadKey) return
    clearNativeImage(); setImageSrc(null); setImageError(false); setImageLoading(false)
    // A routine refresh must not invalidate an image load that is still in
    // flight; only a changed owner, origin, generation or car can.
    const isCurrent = () => {
      try { return imageEpoch.current === assetEpoch && getApiSessionGeneration() === generation && (readAppSession(Taro)?.userId ?? null) === owner && getApiOrigin() === origin && (!stableId || selectedStableId.current === stableId) } catch { return false }
    }
    setImageLoading(true)
    void ensureVehicleAsset(visual, { isCurrent, mode }).then(src => { if (isCurrent()) { loadedAssetRef.current = loadKey; setImageSrc(src); setImageLoading(false) } }).catch(() => { if (isCurrent()) { clearNativeImage(); setImageError(true); setImageLoading(false) } })
    return () => { if (imageEpoch.current === assetEpoch) { imageEpoch.current += 1; clearNativeImage() } }
  }, [visual.assetKey, car?.stableId, imageRetry, appearanceRevision, loading, mode])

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
  const locationText = locationDisplayText({ geofence: status?.geofence, location: status?.location, recentDrive })
  const coordinates = status?.location ? `${status.location.latitude.toFixed(4)}, ${status.location.longitude.toFixed(4)}` : null
  const location = locationText && locationText === coordinates ? '已获取位置 · 点击查看地图' : locationText ?? '暂无数据'
  const socTrend = useMemo(() => socDailyTrend(socDrives, socWindow, Date.now()), [socDrives, socWindow])
  const frequent = useMemo(() => frequentPlaces(socDrives, 5), [socDrives])
  const headerGeometry = dashboardHeaderGeometry()
  return (
    <View className={`page vehicle-page ${uiAppearance.className}`} style={{ paddingTop: `${headerGeometry.top}px` }}>
      {coverSystemBar ? <View className="dashboard-system-bar-cover" style={{ height: `${headerGeometry.coverHeight}px` }} /> : null}
      {coverSystemBar && headerGeometry.capsuleCover ? <View className="dashboard-capsule-cover" style={{ top: `${headerGeometry.capsuleCover.top}px`, left: `${headerGeometry.capsuleCover.left}px`, height: `${headerGeometry.capsuleCover.height}px` }} /> : null}
      <View className="dashboard-toolbar">
        <View className="dashboard-title"><Text>{car?.displayName || car?.name || 'My Tesla'}</Text></View>
        <View className="dashboard-toolbar-right" style={{ paddingTop: `${headerGeometry.toolbarOffset}px` }}><View className="dashboard-toolbar-actions"><Button className="dashboard-icon-button" ariaLabel="刷新车辆" loading={loading} onClick={() => { void load() }}><DashboardIcon name="refresh" tone="muted" /></Button><Button className="dashboard-icon-button" ariaLabel="设置" onClick={settings}><DashboardIcon name="settings" tone="muted" /></Button></View></View>
      </View>
      {cars.length > 1 ? <Picker mode="selector" range={cars.map(item => item.displayName || item.name || '车辆')} value={Math.max(0, cars.findIndex(item => item.stableId === car?.stableId))} onChange={selectCar}><View className="vehicle-selector"><Text>当前车辆 · {car?.displayName || car?.name || '请选择车辆'}</Text><Text>切换⌄</Text></View></Picker> : null}
      {car && status ? <>
        <DashboardHud status={status} dismissed={hudDismissed} onDismiss={() => setHudDismissed(true)} onExpand={() => setHudDismissed(false)} onOpen={() => { void Taro.switchTab({ url: activeDriving ? '/pages/drives/index' : '/pages/charges/index' }) }} />
        <View className="dashboard-instrument">
          <DashboardHero car={car} status={status} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onOpenBattery={openBattery} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} onToggleImage={toggleImage} onShowOriginal={showConfigurationImage} onShowCredits={visual.assetKey ? () => showShowroomCredits(visual.assetKey!.split('_')[0]) : undefined} onCommand={handleHeroCommand} commandBusy={busyCommand} commandReady={heroCommandsReady} />
        </View>
        {loading ? <LoadingIndicator label="正在读取最新数据…" compact /> : null}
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
        <View className="dashboard-location-row"><DashboardInfoCard label="里程" value={dashboardMetric(status.odometer, 'km', 0)} icon="speed" onClick={() => navigate('/pages/analysis/index?kind=mileage')} /><DashboardInfoCard label="位置" value={location} icon="location" onClick={() => { if (map) navigate('/pages/tools/index?kind=location'); else { focusDiagnostics.current = true; setShowDiagnostics(true) } }} /></View>
        {recentDrive ? <DashboardRecentDrive drive={recentDrive} onOpen={() => { void Taro.switchTab({ url: '/pages/drives/index' }) }} /> : null}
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
        <View className="dashboard-temperature-row"><DashboardInfoCard label="车内" value={dashboardTemperature(status.insideTemp)} icon="thermostat" onClick={() => navigate('/pages/tools/index?kind=temperature')} /><DashboardInfoCard label="车外" value={dashboardTemperature(status.outsideTemp)} icon="thermostat" onClick={() => navigate('/pages/tools/index?kind=temperature')} /></View>
        <DashboardTpms snapshot={status.tpms} report={status.tpmsReport} warnings={tpmsAlerts} readiness={tpmsReadiness} onOpen={() => navigate('/pages/tools/index?kind=tpms')} />
        {activeCharging ? <DashboardCurrentCharge status={status} onOpen={() => navigate('/pages/insights/index?kind=currentCharge')} /> : null}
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
        />
        <View className="dashboard-battery-trend" onClick={() => setSocExpanded(value => !value)}>
          <View className="dashboard-battery-trend-main">
            <DashboardIcon name="bolt" tone="primary" />
            <View>
              <Text className="dashboard-battery-trend-title">7天电量趋势</Text>
              <Text className="dashboard-battery-trend-note">点开查看本机小时级电量记录</Text>
            </View>
          </View>
          <Text className="dashboard-battery-trend-arrow">{socExpanded ? '⌃' : '⌄'}</Text>
        </View>
        {socExpanded ? <DailySocTrend trend={socTrend} windowDays={socWindow} loading={socLoading} onWindowChange={setSocWindow} /> : null}
      </> : car ? <View className="dashboard-partial">
        <View className="dashboard-partial-hero"><DashboardVehicleArt car={car} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} onToggleImage={toggleImage} onShowOriginal={showConfigurationImage} onShowCredits={visual.assetKey ? () => showShowroomCredits(visual.assetKey!.split('_')[0]) : undefined} /><Text className="dashboard-section-title">车辆状态暂不可用</Text><Text>当前仅显示已确认的车辆资料，状态数据尚未返回。</Text></View>
        <View className="dashboard-location-row"><DashboardInfoCard label="车型" value={car.model ? `Model ${model}${dashboardVehicleSubtitle(null, car.trim) ? ` · ${dashboardVehicleSubtitle(null, car.trim)}` : ''}` : '暂无数据'} icon="car" /><DashboardInfoCard label="外观" value={car.exteriorColor || '暂无数据'} /></View>
        <DashboardInfoCard label="数据来源" value={cached ? '缓存车辆资料' : '已关联车辆资料'} />
        <View className="dashboard-partial-actions"><Button className="button" onClick={() => { void load() }}>刷新车辆</Button><Button className="button button-secondary" onClick={settings}>设置</Button></View>
      </View> : loading ? <View className="card"><LoadingIndicator label="正在恢复会话并读取车辆…" /></View> : <View className="card empty-state"><Text className="section-title">车辆外观预览</Text><DashboardVehicleArt car={{ model: appearance.model ?? null }} imageSrc={imageSrc} imageLoading={imageLoading} imageError={imageError} onRetryImage={() => setImageRetry(value => value + 1)} onManagePhoto={appearanceScope ? openAppearance : undefined} appearanceLabel={appearanceLabel} onToggleImage={toggleImage} onShowOriginal={showConfigurationImage} onShowCredits={visual.assetKey ? () => showShowroomCredits(visual.assetKey!.split('_')[0]) : undefined} /><Text className="section-title">尚未绑定车辆</Text><Text className="muted">请先登录特斯拉账号并完成 Tesla 官方授权。外观预览不代表已绑定车辆，没有真实响应时不显示车辆数据。</Text><Button className="button" onClick={() => Taro.switchTab({ url: '/pages/me/index' })}>去完成登录与授权</Button></View>}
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
        <ReadinessChecklist items={readinessItems} pairing={pairing} sessionReady={Boolean(currentSession)} diagnostics={{ car, status, cached, onlineError: Boolean(error), history: historyEvidence }} />
        {status ? <View className="card"><Text className="section-title">状态报告详情</Text><View className="metric-grid"><MetricValue label="速度" value={status.speed} unit="km/h" /><MetricValue label="功率" value={status.power} unit="kW" negative={(status.power ?? 0) < 0} /><MetricValue label="空调" value={booleanLabel(status.isClimateOn, '开启', '关闭')} /></View></View> : null}
      </View> : null}
    </View>
  )
}
