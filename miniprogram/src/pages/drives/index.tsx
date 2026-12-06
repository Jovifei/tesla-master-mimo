import { driveConsumptionPoints, driveEnergyReading, energyMetricValue } from '../../domain/drive_consumption'
import InfoTip from '../../components/InfoTip'
import { VerticalDayStack } from '../../components/PresentationControls'
import { calendarHistoryGroups, civilDay, historyDayGroups } from '../../domain/ui_presentation'
import { useAppearance } from '../../services/appearance'
import { MOCK_FIXTURE_ENABLED } from '../../services/mock_fixture'
import { Button, Map as TaroMap, Picker, ScrollView, Text, View } from '@tarojs/components'
import Taro, { useDidHide, useDidShow, usePageScroll, useUnload } from '@tarojs/taro'
import { useEffect, useMemo, useRef, useState } from 'react'
import { historyRowKey, isHistoryQuarantined, mergeHistoryPages, pageCanContinue, sameHistoryIdentity, sortHistoryByStartDate } from '../../domain/history'
import { buildDriveHistoryItems, parkedAddressLabel, verifiedParkedPairs, type DriveHistoryItem } from '../../domain/drive_history'
import { speedColoredRoute, ROUTE_SPEED_BANDS, UNKNOWN_ROUTE_SPEED_COLOR } from '../../domain/drive_route'
import { formatParkedAddress, formatRouteAddresses, toChineseDisplayAddress } from '../../domain/address_display'
import { getAppNavGeometry } from '../../services/nav_geometry'
import { copy } from '../../i18n/copy'
import { acceptHistoryDetail, acceptHistoryPage, collectHistoryInterval, enrichHistoryInterval, reconcileHistoryCache, type HistoryInterval } from '../../domain/history_controller'
import { defaultDriveHistoryQuery, emptyHistoryQuery, filterHistory, historyDateTime, historyDetailDateTime, historyEditorialDate, normalizeHistoryQuery, readHistoryQuery, selectHistoryDate, writeHistoryQuery, type HistoryQuery } from '../../domain/history_query'
import { readCarsCache } from '../../services/cars_cache'
import './index.scss'
import { createRequestScopeGate } from '../../domain/request_scope'
import { ApiError, ensureWechatSession, getApiOrigin, getApiSessionGeneration, matelinkApi } from '../../services/api'
import { analysisApi, driveSensorPoints } from '../../services/analysis_api'
import { sameEnergyInstant } from '../../domain/drive_energy'
import type { ParkedDetail } from '../../services/analysis_types'
import { createParkedProofVerifier, parkedProofKey, type ParkedCandidate } from '../../services/parked_proof'
import { carSelectionStorageKey, type Car, type Drive, type HistoryPage, type HistoryPageMeta } from '../../services/types'
import { readAppSession } from '../../services/session'
import { clearDriveDetail, consumeDriveDetail, currentDriveDetailIntent, matchesDriveDetailTarget, type DriveDetailIntent } from '../../services/drive_detail_intent'
import { useSessionRecoveryReload } from '../../services/use_session_recovery'
import { historyCacheKey, readHistoryCache, writeHistoryCache } from '../../services/history_cache'
import LoadingIndicator from '../../components/LoadingIndicator'
import HistoryIntervalSummary from '../../components/HistoryIntervalSummary'
import { HistoryRangePicker } from '../../components/HistoryDateChips'
import EvidenceCurve from '../../components/EvidenceCurve'
import MetricValue, { displayNumber, formatSocRange, peakSpeedKmh } from '../../components/MetricValue'
import HistoryRecordAction from '../../components/HistoryRecordAction'
import VisualIcon from '../../components/VisualIcon'
import DriveChartsPager from './DriveChartsPager'
import { isAppRouteDrive, isAppStatisticsDrive } from './drive_parity'

const PAGE_SIZE = 20

function errorMessage(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return '无法读取行程数据'
}

function battery(number: number | null): string { return number != null && Number.isFinite(number) && number >= 0 && number <= 100 ? `${number}%` : copy('common.noBattery') }

function value(value: string | number | null | undefined): string {
  return value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value)) ? copy('common.noData') : String(value)
}

function energyValue(item: Drive): number | null {
  return driveEnergyReading(item).totalKwh
}
function metric(number: number | null | undefined, unit: string): string {
  return number == null || !Number.isFinite(number) ? copy('common.noData') : `${displayNumber(number)} ${unit}`
}
function efficiency(item: Drive): number | null {
  return driveEnergyReading(item).averageKwh100Km
}
function listEnergyReading(item: Drive) {
  return { label: copy('drives.energyUse'), value: energyMetricValue(efficiency(item), item.energy?.quality === 'estimated', 1), unit: 'kWh/100km', digits: 1 }
}
function duration(minutes: number | null) {
  return { value: minutes != null && Number.isFinite(minutes) && minutes >= 0 ? minutes : null, unit: '分钟' }
}

const emptyMeta: HistoryPageMeta = {
  page: 1, show: PAGE_SIZE, total: null, totalPages: null, availability: null,
  source: null, qualityState: null, qualityReason: null, hasMore: false,
}

export default function DrivesPage() {
  const appearance = useAppearance()
  const [curveSampleIndex, setCurveSampleIndex] = useState(0)
  const [detailTab, setDetailTab] = useState<'speed' | 'power' | 'consumption' | 'battery'>('speed')
  const daySelection = useRef<{ owner: string; scope: string; key: string } | null>(null)
  const initialDaySelection = useRef<{ scope: string; key: string; authoritative: boolean } | null>(null)
  const [dashboardSelectionEpoch, setDashboardSelectionEpoch] = useState(0)
  const [cars, setCars] = useState<Car[]>([])
  const [car, setCar] = useState<Car | null>(null)
  const [items, setItems] = useState<Drive[]>([])
  const [meta, setMeta] = useState<HistoryPageMeta | null>(null)
  const [selected, setSelectedState] = useState<Drive | null>(null)
  const [evidenceCandidate, setSelectedEvidence] = useState<import('../../services/analysis_types').DriveEvidence | null>(null)
  const evidenceDrive = evidenceCandidate?.drive
  const selectedEvidence = selected && evidenceDrive && selected.id === evidenceDrive.id && sameHistoryIdentity(selected, evidenceDrive) &&
    selected.qualityState === evidenceDrive.qualityState &&
    !isHistoryQuarantined(selected) && !isHistoryQuarantined(evidenceDrive) &&
    sameEnergyInstant(selected.startDate, evidenceDrive.startDate) && sameEnergyInstant(selected.endDate, evidenceDrive.endDate) &&
    Date.parse(selected.endDate ?? '') > Date.parse(selected.startDate ?? '') ? evidenceCandidate : null
  const [mapFailed, setMapFailed] = useState(false)
  const selectedRoute = useMemo(() => speedColoredRoute(selectedEvidence?.points ?? []), [selectedEvidence])
  const displayedMapEvidence = useRef<typeof evidenceCandidate>(null)
  const fittedMapEvidence = useRef<typeof evidenceCandidate>(null)
  const fittingMapAttempt = useRef<{ evidence: NonNullable<typeof evidenceCandidate> } | null>(null)
  displayedMapEvidence.current = mapFailed ? null : selectedEvidence
  const [routeStatus, setRouteStatus] = useState<'loading' | 'ready' | 'failed' | 'unavailable'>('unavailable')
  // Parked window detail: local facts render instantly, cloud enrichment
  // (temperatures, power, linked charge) fills in from the exact endpoint.
  const [parkedOpen, setParkedOpen] = useState<DriveHistoryItem | null>(null)
  const [parkedCloud, setParkedCloud] = useState<ParkedDetail | null>(null)
  const detailContext = useRef<{ user: string; origin: string; uid: string; generation: number; row: Drive } | null>(null)
  const detailCacheBaseline = useRef<Map<string, string> | null>(null)
  const listScrollTop = useRef(0), detailScrollTop = useRef(0), pageVisible = useRef(false)
  const nativeTabBar = async (hidden: boolean) => {
    try {
      const action = hidden ? Taro.hideTabBar : Taro.showTabBar
      if (typeof action === 'function') await action({ animation: false })
    } catch { /* Non-tab hosts and unavailable native APIs keep the panel usable. */ }
  }
  const setSelected = (row: Drive | null) => {
    if (row) {
      const session = readAppSession(Taro)
      if (!session?.userId || !car) return Promise.resolve()
      if (!detailContext.current || historyRowKey(detailContext.current.row) !== historyRowKey(row)) detailScrollTop.current = 0
      detailContext.current = { user: session.userId, origin: getApiOrigin(), uid: car.stableId, generation: getApiSessionGeneration(), row }
    } else { detailContext.current = null; detailCacheBaseline.current = null; displayedMapEvidence.current = null; fittedMapEvidence.current = null; fittingMapAttempt.current = null }
    setCurveSampleIndex(0)
    setSelectedState(row)
    return nativeTabBar(Boolean(row))
  }
  const isCurrentDriveMap = (row: Drive, evidence: typeof evidenceCandidate) => {
    const context = detailContext.current
    if (!evidence || !pageVisible.current || !context || context.row !== row || displayedMapEvidence.current !== evidence || context.uid !== car?.stableId) return false
    try {
      return context.user === readAppSession(Taro)?.userId && context.generation === getApiSessionGeneration() && context.origin === getApiOrigin()
    } catch { return false }
  }
  const fitDriveMap = (row: Drive, evidence: typeof evidenceCandidate) => {
    if (!evidence || !isCurrentDriveMap(row, evidence) || fittedMapEvidence.current === evidence || fittingMapAttempt.current?.evidence === evidence || selectedRoute.allValidPoints.length < 2 || typeof Taro.createMapContext !== 'function') return
    const attempt = { evidence }
    fittingMapAttempt.current = attempt
    let settled = false
    const finish = (success: boolean) => {
      if (settled) return
      settled = true
      if (fittingMapAttempt.current !== attempt) return
      fittingMapAttempt.current = null
      if (success && isCurrentDriveMap(row, evidence)) fittedMapEvidence.current = evidence
    }
    try {
      const map = Taro.createMapContext('drive-detail-map')
      // Android uses the first padding value for every edge; keep both endpoints visible.
      const pending = map.includePoints({ points: selectedRoute.allValidPoints, padding: [12, 12, 12, 12], success: () => finish(true), fail: () => finish(false) })
      if (pending && typeof pending.then === 'function') void pending.then(() => finish(true), () => finish(false))
    } catch { finish(false) }
  }
  const [interval, setInterval] = useState<HistoryInterval<Drive> | null>(null)
  const [parkingPairs, setParkingPairs] = useState<Set<string>>(() => new Set())
  const [confirmedParking, setConfirmedParking] = useState<Set<string>>(() => new Set())
  const [parkingProofEpoch, setParkingProofEpoch] = useState(0)
  const parkingVerifier = useRef<ReturnType<typeof createParkedProofVerifier> | null>(null)
  const parkingSource = useRef<Drive[]>([])
  const [error, setError] = useState<string | null>(null)
  const [query, setQueryState] = useState<HistoryQuery>(defaultDriveHistoryQuery())
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const queryRef = useRef(query)
  const setQuery = (next: HistoryQuery) => { queryRef.current = next; setQueryState(next) }
  const [offline, setOffline] = useState(false)
  const verifiedCarRef = useRef(false)
  const queryScopeRef = useRef<string | null>(null)
  const [cacheWarning, setCacheWarning] = useState(false)
  const [loading, setLoading] = useState(() => Boolean(readAppSession(Taro)?.userId))
  const [loadingMore, setLoadingMore] = useState(false)
  const itemsRef = useRef<Drive[]>([])
  const pagesRef = useRef<HistoryPage<Drive>[]>([])
  const loadingMoreRef = useRef(false)
  const pageRef = useRef(0)
  const lifecycleEpoch = useRef(0)
  const dashboardIntent = useRef<{ intent: DriveDetailIntent; epoch: number } | null>(null)
  const displayOwner = useRef<string | null>(null)
  const scopeGate = useRef(createRequestScopeGate())
  const currentOwner = () => {
    try { const current = readAppSession(Taro); return current?.userId ? JSON.stringify([getApiOrigin(), current.userId, getApiSessionGeneration()]) : null }
    catch { return null }
  }

  const resetHistoryState = () => {
    itemsRef.current = []
    pagesRef.current = []
    pageRef.current = 0
    setItems([])
    setMeta(null)
    void setSelected(null)
    setInterval(null)
    setParkingPairs(new Set())
    parkingSource.current = []
    setCacheWarning(false)
    queryScopeRef.current = null
    setQuery(defaultDriveHistoryQuery())
  }

  const invalidatePage = () => {
    lifecycleEpoch.current += 1
    scopeGate.current.invalidate()
    parkingVerifier.current = null
    setConfirmedParking(new Set()); setParkingProofEpoch(value => value + 1)
    loadingMoreRef.current = false
    setLoading(false)
    setLoadingMore(false)
  }

  const restoreCached = (nextCar: Car) => {
    const session = readAppSession(Taro)
    if (!session?.userId) return
    const key = historyCacheKey('drives', session.userId, nextCar.stableId, getApiOrigin())
    queryScopeRef.current = key
    setQuery(readHistoryQuery(Taro, key, defaultDriveHistoryQuery()))
    const cached = sortHistoryByStartDate(readHistoryCache<Drive>(Taro, key))
    itemsRef.current = cached
    pagesRef.current = []
    pageRef.current = 0
    setItems(cached)
    setInterval({ items: cached, complete: false, receivedPages: 0, reason: 'cached' })
    setParkingPairs(new Set())
    parkingSource.current = []
    setMeta({ ...emptyMeta, availability: 'cached', source: 'local_history', hasMore: false })
  }

  const updateQuery = (patch: Partial<HistoryQuery>) => {
    const next = normalizeHistoryQuery({ ...queryRef.current, ...patch })
    if (JSON.stringify(next) !== JSON.stringify(queryRef.current)) daySelection.current = null
    if (queryScopeRef.current) writeHistoryQuery(Taro, queryScopeRef.current, next)
    setQuery(next)
  }
  const closeDetail = () => {
    const scrollEpoch = lifecycleEpoch.current
    try { scopeGate.current.begin('detail') } catch { /* no bound remote scope */ }
    void setSelected(null).then(() => {
      if (scrollEpoch !== lifecycleEpoch.current || !pageVisible.current || detailContext.current || typeof Taro.pageScrollTo !== 'function') return
      try { void Taro.pageScrollTo({ scrollTop: listScrollTop.current, duration: 0 }).catch(() => {}) } catch { /* optional native scroll restoration */ }
    })
  }

  const loadHistory = async (nextCar: Car, append = false) => {
    const session = readAppSession(Taro)
    if (!session?.userId) {
      setError('会话缺少账号标识，请重新登录')
      setLoading(false)
      return
    }
    if (!verifiedCarRef.current || nextCar.remoteVerified === false) return
    if (append && loadingMoreRef.current) return
    const nextPage = append ? pageRef.current + 1 : 1
    let apiOrigin: string
    let ticket: { isCurrent: () => boolean }
    try {
      apiOrigin = getApiOrigin()
      ticket = scopeGate.current.begin('history')
    } catch (reason) {
      setError(errorMessage(reason))
      return
    }
    const cacheKey = historyCacheKey('drives', session.userId, nextCar.stableId, apiOrigin)
    queryScopeRef.current = cacheKey
    setQuery(readHistoryQuery(Taro, cacheKey, defaultDriveHistoryQuery()))

    if (!append) {
      if (initialDaySelection.current) initialDaySelection.current.authoritative = false
      setInterval(null)
      setParkingPairs(new Set())
      parkingSource.current = []
      scopeGate.current.begin('interval')
      loadingMoreRef.current = false
      itemsRef.current = []
      pagesRef.current = []
      pageRef.current = 0
      if (ticket.isCurrent()) {
        setItems([])
        setMeta(null)
        setSelected(null)
        setCacheWarning(false)
        setLoadingMore(false)
      }
      const cached = sortHistoryByStartDate(readHistoryCache<Drive>(Taro, cacheKey))
      if (ticket.isCurrent() && cached.length > 0) {
        itemsRef.current = cached
        setItems(cached)
        setMeta({ ...emptyMeta, availability: 'cached', source: 'local_history', hasMore: false })
      }
    }

    if (append) {
      loadingMoreRef.current = true
      setLoadingMore(true)
    } else {
      setLoading(true)
    }

    try {
      const result = await matelinkApi.getDrives(nextCar.id, nextPage, PAGE_SIZE, nextCar)
      if (!ticket.isCurrent()) return
      const decision = acceptHistoryPage({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current }, result, nextPage, historyRowKey)
      if (!decision.accepted) {
        const reason = decision.errorReason ?? 'pagination_incomplete'
        setMeta(current => append && current
          ? { ...current, hasMore: true, qualityReason: current.qualityReason ?? reason }
          : { ...result.meta, hasMore: false, qualityReason: result.meta.qualityReason ?? reason })
        setError('行程分页响应不完整，请重新加载')
        return
      }
      itemsRef.current = decision.state.items
      pagesRef.current = decision.state.pages
      pageRef.current = decision.state.page
      setItems(decision.state.items)
      setInterval(snapshot => snapshot ? { ...snapshot, items: snapshot.items.map(row => decision.state.items.find(item => sameHistoryIdentity(item, row)) ?? row) } : snapshot)
      const saved = writeHistoryCache(Taro, cacheKey, decision.state.items)
      setCacheWarning(!saved)
      setMeta({ ...result.meta, hasMore: decision.hasMore })
      setError(null)
      if (!append) {
        const intervalTicket = scopeGate.current.begin('interval')
        const canonicalPage = { ...result, items: enrichHistoryInterval(result.items, decision.state.items) }
        const rawItems = [...result.items]
        void collectHistoryInterval(canonicalPage, async page => {
          const response = await matelinkApi.getDrives(nextCar.id, page, PAGE_SIZE, nextCar)
          rawItems.push(...response.items)
          return { ...response, items: enrichHistoryInterval(response.items, itemsRef.current) }
        }, intervalTicket.isCurrent).then(snapshot => {
          if (snapshot && intervalTicket.isCurrent()) {
            const items = snapshot.items.map(row => itemsRef.current.find(item => sameHistoryIdentity(item, row)) ?? row)
            setInterval({ ...snapshot, items })
            if (snapshot.receivedPages > 1) setCacheWarning(!writeHistoryCache(Taro, cacheKey, items))
            const unique = new Set(rawItems.map(historyRowKey)).size === rawItems.length
            parkingSource.current = snapshot.complete && unique ? rawItems : []
            setParkingPairs(snapshot.complete && unique ? verifiedParkedPairs(rawItems) : new Set())
          }
        })
      }
    } catch (reason) {
      if (!ticket.isCurrent()) return
      setError(errorMessage(reason))
      if (append && itemsRef.current.length > 0) setMeta(current => current ? { ...current, hasMore: true } : current)
    } finally {
      if (ticket.isCurrent()) {
        setLoading(false)
        if (append) {
          loadingMoreRef.current = false
          setLoadingMore(false)
        }
      }
    }
  }

  const load = async (intent: DriveDetailIntent | null = null) => {
    dashboardIntent.current = null
    invalidatePage()
    verifiedCarRef.current = false
    setOffline(false)
    setCars([])
    setCar(null)
    resetHistoryState()
    const pageEpoch = lifecycleEpoch.current
    const sessionGeneration = getApiSessionGeneration()
    const session = readAppSession(Taro)
    if (!session?.userId) {
      displayOwner.current = null
      invalidatePage()
      setCars([])
      setCar(null)
      resetHistoryState()
      setError('请先在“更多”中完成特斯拉账号登录')
      return
    }
    displayOwner.current = currentOwner()
    setError(null)
    setLoading(true)
    dashboardIntent.current = intent ? { intent, epoch: pageEpoch } : null
    try {
      const cachedCars = readCarsCache(Taro, session.userId, getApiOrigin())
      const stored = Taro.getStorageSync(carSelectionStorageKey(session.userId))
      const cachedCar = cachedCars.find(item => item.stableId === String(stored)) ?? cachedCars[0] ?? null
      if (cachedCar) { setCars(cachedCars); setCar(cachedCar); restoreCached(cachedCar) }
    } catch { /* Scoped cache is optional and never grants online vehicle authority. */ }
    try {
      const nextCars = await matelinkApi.getCars()
      const current = readAppSession(Taro)
      if (pageEpoch !== lifecycleEpoch.current || sessionGeneration !== getApiSessionGeneration() || current?.userId !== session.userId) return
      const stored = Taro.getStorageSync(carSelectionStorageKey(session.userId))
      const nextCar = nextCars.find(item => item.stableId === String(stored)) ?? nextCars[0] ?? null
      setCars(nextCars)
      verifiedCarRef.current = true
      if (!nextCar) {
        scopeGate.current.invalidate()
        setCar(null)
        resetHistoryState()
        setError('当前账号尚未绑定车辆')
        setLoading(false)
        return
      }
      scopeGate.current.bind({
        accountId: session.userId,
        stableVehicleId: nextCar.stableId,
        apiOrigin: getApiOrigin(),
        sessionGeneration,
      })
      try { Taro.setStorageSync(carSelectionStorageKey(session.userId), nextCar.stableId) } catch { /* selection remains usable online */ }
      setCar(nextCar)
      await loadHistory(nextCar)
    } catch (reason) {
      if (pageEpoch !== lifecycleEpoch.current || sessionGeneration !== getApiSessionGeneration() || readAppSession(Taro)?.userId !== session.userId) return
      verifiedCarRef.current = false
      setLoading(false)
      setOffline(true)
      try {
        const cachedCars = readCarsCache(Taro, session.userId, getApiOrigin())
        const stored = Taro.getStorageSync(carSelectionStorageKey(session.userId))
        const cachedCar = cachedCars.find(item => item.stableId === String(stored)) ?? cachedCars[0] ?? null
        setCars(cachedCars)
        setCar(cachedCar)
        if (cachedCar) {
          scopeGate.current.bind({ accountId: session.userId, stableVehicleId: cachedCar.stableId, apiOrigin: getApiOrigin(), sessionGeneration })
          restoreCached(cachedCar)
        }
      } catch { resetHistoryState() }
      setError('车辆暂时无法验证；可查看本机历史，刷新验证后才能读取在线详情或更多记录。')
    }
  }

  const showPage = async () => {
    pageVisible.current = true
    if (displayOwner.current && displayOwner.current !== currentOwner()) {
      invalidatePage(); displayOwner.current = null
      setCars([]); setCar(null); resetHistoryState(); setSelectedEvidence(null); closeParked(); setError(null)
    }
    const showEpoch = ++lifecycleEpoch.current
    setLoading(true)
    await ensureWechatSession()
    if (!pageVisible.current || showEpoch !== lifecycleEpoch.current) return
    const session = readAppSession(Taro)
    let intent: DriveDetailIntent | 'rejected' | null = null
    try {
      const origin = session?.userId ? getApiOrigin() : ''
      intent = consumeDriveDetail(Taro, { userId: session?.userId ?? '', origin, sessionGeneration: getApiSessionGeneration() })
    } catch {
      try { clearDriveDetail(Taro) } catch { /* unavailable storage cannot authorize a target */ }
    }
    if (intent) {
      void setSelected(null)
      const owner = currentOwner(), loadingPage = load(intent === 'rejected' ? null : intent), epoch = lifecycleEpoch.current
      await loadingPage
      if (intent === 'rejected' && pageVisible.current && epoch === lifecycleEpoch.current && owner === currentOwner()) setError('最近行程定位已失效，请从当前列表选择记录。')
      return
    }
    const context = detailContext.current
    const sameOwner = () => {
      try {
        const session = readAppSession(Taro), stored = session?.userId ? Taro.getStorageSync(carSelectionStorageKey(session.userId)) : null
        return Boolean(context && session?.userId === context.user && getApiOrigin() === context.origin &&
          getApiSessionGeneration() === context.generation && (!stored || String(stored) === context.uid))
      } catch { return false }
    }
    if (!context || !sameOwner()) { void setSelected(null); await load(); return }
    const baseline = detailCacheBaseline.current
    const reconcileCached = () => {
      const cached = readHistoryCache<Drive>(Taro, historyCacheKey('drives', context.user, context.uid, context.origin))
        .filter(row => baseline !== null && baseline.get(historyRowKey(row)) !== JSON.stringify(row))
      const replay = (initial: { pages: HistoryPage<Drive>[]; items: Drive[]; page: number }) => reconcileHistoryCache(initial, cached)
      const state = replay({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current })
      itemsRef.current = state.items; pagesRef.current = state.pages
      setItems(state.items)
      setInterval(snapshot => snapshot ? { ...snapshot, items: replay({ pages: [], items: snapshot.items, page: 0 }).items } : snapshot)
      return state.items.find(item => sameHistoryIdentity(item, context.row))
    }
    invalidatePage()
    const epoch = lifecycleEpoch.current
    setLoading(true)
    try {
      const nextCars = await matelinkApi.getCars()
      if (epoch !== lifecycleEpoch.current || context !== detailContext.current) return
      const nextCar = nextCars.find(item => item.stableId === context.uid)
      if (!sameOwner() || !nextCar) { void setSelected(null); await load(); return }
      scopeGate.current.bind({ accountId: context.user, stableVehicleId: nextCar.stableId, apiOrigin: context.origin, sessionGeneration: context.generation })
      setCars(nextCars); setCar(nextCar); verifiedCarRef.current = true; setOffline(false)
      const row = reconcileCached()
      if (!row || isHistoryQuarantined(row)) { void setSelected(null); return }
      void setSelected(row)
    } catch {
      if (epoch !== lifecycleEpoch.current) return
      if (!sameOwner()) { void setSelected(null); await load(); return }
      verifiedCarRef.current = false; setOffline(true); setParkingPairs(new Set())
      scopeGate.current.bind({ accountId: context.user, stableVehicleId: context.uid, apiOrigin: context.origin, sessionGeneration: context.generation })
      const row = reconcileCached()
      if (!row || isHistoryQuarantined(row)) { void setSelected(null); return }
      void setSelected(row)
      setError('在线车辆暂时无法重新验证；当前为本机已读取详情。')
    } finally { if (epoch === lifecycleEpoch.current) setLoading(false) }
  }
  useSessionRecoveryReload(() => { if (pageVisible.current) void showPage() })
  useDidShow(() => { void showPage() })
  useDidHide(() => {
    dashboardIntent.current = null
    const context = detailContext.current
    detailCacheBaseline.current = null
    if (context) {
      try {
        const key = historyCacheKey('drives', context.user, context.uid, context.origin)
        Taro.getStorageSync(key) // An unreadable baseline cannot prove a later cache record is newer.
        detailCacheBaseline.current = new Map(readHistoryCache<Drive>(Taro, key).map(row => [historyRowKey(row), JSON.stringify(row)]))
      } catch { /* Fail closed: keep current memory rather than replay an unproven disk version. */ }
    }
    pageVisible.current = false; displayedMapEvidence.current = null; fittedMapEvidence.current = null; fittingMapAttempt.current = null; invalidatePage(); setSelectedState(null); closeParked(); void nativeTabBar(false)
  })
  useUnload(() => { dashboardIntent.current = null; pageVisible.current = false; detailContext.current = null; detailCacheBaseline.current = null; fittingMapAttempt.current = null; invalidatePage(); closeParked(); void nativeTabBar(false) })
  usePageScroll(event => { if (pageVisible.current && !detailContext.current) listScrollTop.current = event.scrollTop })

  const selectCar = (event: { detail: { value: number | string } }) => {
    dashboardIntent.current = null
    const next = cars[Number(event.detail.value)]
    const session = readAppSession(Taro)
    if (!next || !session?.userId) return
    invalidatePage()
    try {
      scopeGate.current.bind({ accountId: session.userId, stableVehicleId: next.stableId, apiOrigin: getApiOrigin(), sessionGeneration: getApiSessionGeneration() })
    } catch (reason) {
      setError(errorMessage(reason))
      return
    }
    try { Taro.setStorageSync(carSelectionStorageKey(session.userId), next.stableId) } catch { /* optional persistence */ }
    setCar(next)
    resetHistoryState()
    setError(null)
    if (!verifiedCarRef.current || next.remoteVerified === false) { restoreCached(next); return }
    void loadHistory(next)
  }

  const loadMore = () => {
    if (!verifiedCarRef.current || !car || loadingMore || loadingMoreRef.current || !pageCanContinue({ items, meta: meta || emptyMeta })) return
    void loadHistory(car, true)
  }

  const parkedCandidate = (item: DriveHistoryItem & { kind: 'parked' }): ParkedCandidate => ({ olderId: item.older.id,
    newerId: item.newer.id, startDate: item.startDate, endDate: item.endDate, source: item.older.source! })
  const parkedSoc = (item: DriveHistoryItem & { kind: 'parked' }): string | null => {
    const proof = parkingVerifier.current?.get(parkedCandidate(item))
    return proof?.startBatteryLevel != null && proof.endBatteryLevel != null ? `${proof.startBatteryLevel}% → ${proof.endBatteryLevel}%` : null
  }
  const parkedAddress = (item: DriveHistoryItem & { kind: 'parked' }): string | null => {
    const detail = parkingVerifier.current?.get(parkedCandidate(item))
    const older = parkingSource.current.find(row => sameHistoryIdentity(row, item.older) && row.endDate === item.startDate)
    const newer = parkingSource.current.find(row => sameHistoryIdentity(row, item.newer) && row.startDate === item.endDate)
    return detail?.address ?? parkedAddressLabel(older?.endAddress, newer?.startAddress)
  }
  const openParked = (item: DriveHistoryItem & { kind: 'parked' }) => {
    const detail = parkingVerifier.current?.get(parkedCandidate(item))
    if (!detail) return
    setParkedOpen(item); setParkedCloud(detail)
    void nativeTabBar(true)
  }
  const closeParked = () => { setParkedOpen(null); setParkedCloud(null); void nativeTabBar(false) }

  const openDetail = async (item: Drive, fromDashboard = false) => {
    if (!car) return
    const canonical = itemsRef.current.find(row => sameHistoryIdentity(row, item) && (!fromDashboard || row.id === item.id &&
      sameEnergyInstant(row.startDate, item.startDate) && sameEnergyInstant(row.endDate, item.endDate)))
    if (!canonical || canonical.id !== item.id || isHistoryQuarantined(canonical) || isHistoryQuarantined(item)) return
    let ticket: { isCurrent(): boolean }
    try { ticket = scopeGate.current.begin('detail') } catch { return }
    const owner = currentOwner()
    const isCurrent = () => {
      if (!ticket.isCurrent()) return false
      if (!fromDashboard) return true
      try {
        const userId = readAppSession(Taro)?.userId, stored = userId ? Taro.getStorageSync(carSelectionStorageKey(userId)) : null
        return pageVisible.current && owner === currentOwner() && (!stored || String(stored) === car.stableId)
      } catch { return false }
    }
    if (isCurrent()) { if (!fromDashboard) void setSelected(canonical); setSelectedEvidence(null); setMapFailed(false); setRouteStatus('unavailable') }
    try {
      if (!verifiedCarRef.current || car.remoteVerified === false) return
      setRouteStatus('loading')
      const evidence = await analysisApi.getDriveEvidence(car, item.id, { isCurrent })
      if (!isCurrent()) return
      const detail = evidence.drive
      if (detail && sameHistoryIdentity(canonical, detail) && (!fromDashboard || detail.id === canonical.id &&
          sameEnergyInstant(canonical.startDate, detail.startDate) && sameEnergyInstant(canonical.endDate, detail.endDate))) {
        const state = acceptHistoryDetail({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current }, canonical, detail)
        if (state.items === itemsRef.current) { setRouteStatus('unavailable'); if (fromDashboard) setError('最近行程详情无法验证，请从当前列表选择记录。'); return }
        itemsRef.current = state.items
        pagesRef.current = state.pages
        setItems(state.items)
        setInterval(snapshot => snapshot ? { ...snapshot, items: snapshot.items.map(row => state.items.find(item => sameHistoryIdentity(item, row)) ?? row) } : snapshot)
        const selectedRow = state.items.find(row => sameHistoryIdentity(row, detail))
        setSelected(selectedRow && !isHistoryQuarantined(selectedRow) ? selectedRow : null)
        const acceptedEvidence = selectedRow && !isHistoryQuarantined(selectedRow) && selectedRow.qualityState === detail.qualityState ? evidence : null
        setSelectedEvidence(acceptedEvidence)
        setRouteStatus(acceptedEvidence ? 'ready' : 'unavailable')
        setError(null)
        const session = readAppSession(Taro)
        if (session?.userId) setCacheWarning(!writeHistoryCache(Taro, historyCacheKey('drives', session.userId, car.stableId, getApiOrigin()), state.items))
      } else { setRouteStatus('unavailable'); if (fromDashboard) setError('最近行程详情身份或时间窗已变化，请从当前列表选择记录。') }
    } catch (reason) {
      if (isCurrent()) { setRouteStatus('failed'); setError(errorMessage(reason)) }
    }
  }

  const trustedItems = filterHistory(items.filter(isAppRouteDrive), emptyHistoryQuery())
  const visibleItems = filterHistory(trustedItems, query)
  // Derive parking only from a complete, unfiltered snapshot. Visible cards can
  // include cache rows, but cached/partial history cannot prove adjacency.
  const candidates = buildDriveHistoryItems(visibleItems, parkingPairs)
  const parkedCandidates = candidates.flatMap(item => item.kind === 'parked' ? [parkedCandidate(item)] : [])
  const parkedSignature = JSON.stringify(parkedCandidates.map(parkedProofKey))
  useEffect(() => {
    let cancelled = false
    if (!car || offline || !pageVisible.current || parkedCandidates.length === 0) { setConfirmedParking(new Set()); return }
    if (!parkingVerifier.current) {
      try {
        const ticket = scopeGate.current.begin('parked-proof')
        parkingVerifier.current = createParkedProofVerifier(car, () => ticket.isCurrent() && pageVisible.current)
      } catch { setConfirmedParking(new Set()); return }
    }
    const verifier = parkingVerifier.current
    void verifier.verify(parkedCandidates, key => {
      if (!cancelled && parkingVerifier.current === verifier) setConfirmedParking(previous => new Set([...previous, key]))
    }).then(keys => { if (!cancelled && parkingVerifier.current === verifier) setConfirmedParking(keys) })
    return () => { cancelled = true }
  }, [car?.stableId, offline, parkedSignature, parkingProofEpoch])
  const historyItems = candidates.filter(item => item.kind === 'drive' || confirmedParking.has(parkedProofKey(parkedCandidate(item))))
  const today = civilDay(new Date().toISOString())
  const containsToday = today != null && (!query.startDate || query.startDate <= today) && (!query.endDate || query.endDate >= today)
  const dayGroups = calendarHistoryGroups(historyDayGroups(historyItems, item => item.kind === 'drive' ? item.drive.startDate : item.endDate), query.startDate, query.endDate)
  if (containsToday && !dayGroups.some(group => group.key === today)) dayGroups.push({ key: today, label: today, items: [] })
  dayGroups.sort((a, b) => a.key === 'unknown' ? 1 : b.key === 'unknown' ? -1 : b.key.localeCompare(a.key))
  const daySession = readAppSession(Taro)
  const dayOwner = (() => {
    if (!car?.stableId || !daySession?.userId) return null
    try { return JSON.stringify([getApiOrigin(), daySession.userId, getApiSessionGeneration(), car.stableId]) } catch { return null }
  })()
  const dayScope = dayOwner ? JSON.stringify([dayOwner, query]) : null
  useEffect(() => {
    const pending = dashboardIntent.current
    if (!pending || loading || !pageVisible.current) return
    if (pending.epoch !== lifecycleEpoch.current) { dashboardIntent.current = null; return }
    const session = readAppSession(Taro)
    if (!session?.userId || !car || !verifiedCarRef.current || car.remoteVerified === false || !currentDriveDetailIntent(pending.intent,
      { userId: session.userId, origin: getApiOrigin(), stableVehicleId: car.stableId, sessionGeneration: getApiSessionGeneration() })) {
      dashboardIntent.current = null
      setError('最近行程作用域无法验证，请从当前列表选择记录。')
      return
    }
    const matches = (interval?.items ?? items).filter(row => matchesDriveDetailTarget(pending.intent, row))
    if (matches.length === 0 && !interval && !error) return
    dashboardIntent.current = null
    const target = matches.length === 1 ? matches[0] : null
    const day = target ? civilDay(target.startDate) : null
    if (!target || !day || !dayOwner) { setError('未找到唯一匹配的最近行程，请从当前列表选择记录。'); return }
    // A dashboard target may bypass saved filters once; normal tab visits keep their saved range.
    const nextQuery = filterHistory([target], queryRef.current).length ? queryRef.current : normalizeHistoryQuery({ ...emptyHistoryQuery(), startDate: day, endDate: day })
    setQuery(nextQuery)
    daySelection.current = { owner: dayOwner, scope: JSON.stringify([dayOwner, nextQuery]), key: day }
    setDashboardSelectionEpoch(epoch => epoch + 1)
    if (!itemsRef.current.some(row => matchesDriveDetailTarget(pending.intent, row))) {
      itemsRef.current = sortHistoryByStartDate([...itemsRef.current, target]); setItems(itemsRef.current)
    }
    void openDetail(target, true)
  }, [car, items, interval, loading, error, dayOwner])
  useEffect(() => {
    if (dayOwner && daySelection.current && (daySelection.current.owner !== dayOwner || !loading && daySelection.current.scope !== dayScope)) daySelection.current = null
  }, [dayOwner, dayScope, loading])
  const statisticsInterval = interval ? { ...interval, items: interval.items.filter(isAppStatisticsDrive) } : null
  const loadedSummaryItems = interval ? [] : mergeHistoryPages([], pagesRef.current, historyRowKey).items
  const summaryItems = loadedSummaryItems.length ? loadedSummaryItems : items
  const summaryInterval = statisticsInterval ?? (summaryItems.length
    ? { items: summaryItems.filter(isAppStatisticsDrive), complete: false, receivedPages: 0, reason: loadedSummaryItems.length ? 'collecting' : 'cached' }
    : null)
  const summaryStatus = summaryInterval?.reason === 'cached'
    ? (loading ? '本机缓存 · 更新中' : copy('history.localCache'))
    : summaryInterval && !summaryInterval.complete
      ? (summaryInterval.reason === 'collecting' ? '部分记录 · 汇总中' : '部分记录 · 未汇总完整')
      : null
  const chartRows = summaryInterval ? filterHistory(summaryInterval.items, query) : []
  const distanceLabels = ['行程类型', '通勤 (< 10km)', '日游 (10–100km)', '公路旅行 (100km+)', '至少 1 km', '至少 5 km', '至少 10 km']
  const distanceChoice = query.minDistanceKm === 0 && query.maxDistanceKm === 10 ? 1
    : query.minDistanceKm === 10 && query.maxDistanceKm === 100 ? 2
    : query.minDistanceKm === 100 && query.maxDistanceKm === undefined ? 3
    : query.minDistanceKm === 1 && query.maxDistanceKm === undefined ? 4
    : query.minDistanceKm === 5 && query.maxDistanceKm === undefined ? 5
    : query.minDistanceKm === 10 && query.maxDistanceKm === undefined ? 6 : 0
  const sensorNotice = selectedEvidence?.sensorReason ? '独立传感采样校验失败，相关曲线暂不可用。'
    : selectedEvidence?.sensorMeta?.conflictCount || selectedEvidence?.sensorMeta?.reason === 'conflicting_observations' ? '存在冲突采样，已排除并断开曲线。'
      : selectedEvidence?.sensorMeta?.rejectedCount || selectedEvidence?.sensorMeta?.reason === 'invalid_observations' ? '存在无效采样，已排除并断开曲线。' : null
  const navGeo = getAppNavGeometry()
  const driveDetailVisible = Boolean(selected && !isHistoryQuarantined(selected))
  const detailVisible = driveDetailVisible || parkedOpen?.kind === 'parked'
  const detailRecordKey = driveDetailVisible && selected ? `drive-${historyRowKey(selected)}` : parkedOpen?.key
  const todayHasRecords = dayGroups.some(group => group.key === today && group.items.length > 0)
  const mostRecentDay = dayGroups.find(group => group.items.length > 0 && group.key !== 'unknown' && (!today || group.key <= today))?.key
  const proposedInitialDay = containsToday && todayHasRecords ? today : mostRecentDay ?? (containsToday ? today : dayGroups.find(group => group.items.length > 0)?.key)
  const authoritativeDays = !loading && pagesRef.current.length > 0
  const needsInitialDay = initialDaySelection.current?.scope !== dayScope || !initialDaySelection.current?.authoritative && authoritativeDays
  // A cache default remains provisional until this history read accepts its first page.
  if (dayScope && proposedInitialDay && needsInitialDay && (trustedItems.length > 0 || !loading)) {
    initialDaySelection.current = { scope: dayScope, key: proposedInitialDay, authoritative: authoritativeDays }
  }
  const initialDay = initialDaySelection.current?.scope === dayScope ? initialDaySelection.current.key : proposedInitialDay
  const rememberedDay = dayScope && daySelection.current?.scope === dayScope ? daySelection.current.key : null
  const activeGroup = dayGroups.find(group => group.key === rememberedDay)
    ?? dayGroups.find(group => group.key === initialDay)
    ?? dayGroups[0]
  const hasDetailRecord = detailVisible && activeGroup?.items.some(item => item.key === detailRecordKey)
  const showHistoryPanels = Boolean(car || loading && readAppSession(Taro))
  return (
    <View className={`page history-page drives-page ${appearance.className}`}>
      <View className={detailVisible ? "history-list-under-detail" : undefined}>
      <View className="history-page-header compact-page-header" style={{ minHeight: `${navGeo.headerTotalHeight}px`, paddingTop: `${navGeo.navBarTop}px`, paddingRight: `${navGeo.capsuleRightPadding}px` }}>
        {cars.length > 1 ? (
          <Picker mode="selector" range={cars.map(item => item.displayName || item.name || `车辆 ${item.stableId}`)} value={Math.max(0, cars.findIndex(item => item.stableId === car?.stableId))} onChange={selectCar}>
            <View className="status"><Text className="status-label">车辆</Text><Text className="status-value">{car?.displayName || '请选择车辆'}</Text></View>
          </Picker>
        ) : null}
      </View>

      {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
      {showHistoryPanels ? <HistoryIntervalSummary interval={summaryInterval} query={query} kind="drives"
        headerAction={car ? <HistoryRangePicker query={query} onChange={updateQuery} /> : <Text className="history-range-picker">读取范围…</Text>}
        firstMetricAction={<InfoTip title="汇总" content={[summaryStatus, cacheWarning ? "在线数据已读取，但尚未保存到本机。" : null].filter(Boolean).join("；")} />}
        footerAction={<View className="history-summary-filter-row">
          {car ? <Picker mode="selector" range={distanceLabels} value={distanceChoice} onChange={event => {
            const choice = Number(event.detail.value)
            if (choice === 1) updateQuery({ minDistanceKm: 0, maxDistanceKm: 10 })
            else if (choice === 2) updateQuery({ minDistanceKm: 10, maxDistanceKm: 100 })
            else if (choice === 3) updateQuery({ minDistanceKm: 100, maxDistanceKm: undefined })
            else if (choice === 4) updateQuery({ minDistanceKm: 1, maxDistanceKm: undefined })
            else if (choice === 5) updateQuery({ minDistanceKm: 5, maxDistanceKm: undefined })
            else if (choice === 6) updateQuery({ minDistanceKm: 10, maxDistanceKm: undefined })
            else updateQuery({ minDistanceKm: 0, maxDistanceKm: undefined })
          }}><View className="history-filter-dropdown">{distanceLabels[distanceChoice]} <Text className="history-range-chevron">▼</Text></View></Picker> : <Text className="history-filter-dropdown">行程类型</Text>}
          <Button className="history-more-toggle" disabled={!car} onClick={() => setFiltersExpanded(value => !value)}>{filtersExpanded ? '收起筛选' : '筛选'}</Button>
        </View>}
      /> : null}
      {car ? <View className={`history-actions${filtersExpanded ? '' : ' history-actions-hidden'}`}>
        <Picker mode="date" value={query.startDate} onChange={event => updateQuery(selectHistoryDate({ ...queryRef.current, endDate: queryRef.current.endDate || event.detail.value }, 'startDate', event.detail.value))}><View>开始日期：{query.startDate || copy('common.unlimited')}</View></Picker>
        <Picker mode="date" value={query.endDate} onChange={event => updateQuery(selectHistoryDate(queryRef.current, 'endDate', event.detail.value))}><View>结束日期：{query.endDate || copy('common.unlimited')}</View></Picker>
        <Button className="button" onClick={() => updateQuery(emptyHistoryQuery())}>{copy('common.clearFilters')}</Button>
        <Button className="button" loading={loading} onClick={() => { void load() }}>{copy('common.refresh')}</Button>
      </View> : null}

      {showHistoryPanels ? <DriveChartsPager rows={chartRows} query={query} partial={!summaryInterval?.complete} loading={loading || !car || summaryInterval?.reason === 'collecting'} /> : null}

      {!readAppSession(Taro) && loading ? <LoadingIndicator label="正在恢复会话…" /> : !readAppSession(Taro) ? (
        <View className="card empty-state"><VisualIcon name="account" /><Text className="section-title">等待特斯拉账号登录</Text><Text className="muted">请先在“更多”中建立会话。</Text><Button className="button" onClick={() => Taro.switchTab({ url: '/pages/me/index' })}>前往登录与授权</Button></View>
      ) : trustedItems.length === 0 && !loading ? (
        <View className="card empty-state"><VisualIcon name="route" /><Text className="section-title">暂无可展示的行程</Text><Text className="muted">当前没有可展示的行程记录，空响应不会生成示例数据。</Text>
          {!offline && meta?.hasMore ? <Button className="button" loading={loadingMore} onClick={loadMore}>{copy('common.loadMore')}</Button> : null}
        </View>
      ) : (
        <View className="history-list">
          <Text className="section-title">行程历史</Text>
          {historyItems.length === 0 && visibleItems.length === 0 && trustedItems.length > 0 ? <Text className="muted">{copy('history.noMatchedDrives')}</Text> : null}
          {loading && trustedItems.length === 0 ? <View className="history-day-placeholder"><LoadingIndicator label="正在读取行程与日期…" compact /></View> : <VerticalDayStack groups={dayGroups} initialKey={initialDay}
            scopeKey={JSON.stringify([dayScope, dashboardSelectionEpoch])} loading={loading} rememberedKey={rememberedDay}
            onSelection={key => { if (dayOwner && dayScope) daySelection.current = key ? { owner: dayOwner, scope: dayScope, key } : null }}>
          {group => group.items.map(item => item.kind === 'parked' ? (
            <View key={item.key} className="history-record history-parked" onClick={() => { void openParked(item) }}>
              <View className="parked-heading">
                <View className="parked-icon"><Text>P</Text></View>
                <View className="parked-main"><Text className="parked-title">驻车于 {formatParkedAddress(parkedAddress(item), '未知')}</Text>
                  <Text className="parked-date">{historyEditorialDate(item.startDate)}</Text></View>
                <View className="parked-end"><Text className="parked-duration">{item.minutes >= 60 ? `${Math.floor(item.minutes / 60)}h ${item.minutes % 60}m` : `${item.minutes}m`}</Text>
                  {parkedSoc(item) ? <Text className="parked-soc">{parkedSoc(item)}</Text> : null}</View>
              </View>
              <HistoryRecordAction label={`驻车 ${historyDetailDateTime(item.startDate)}`} onOpen={() => openParked(item)}
                onBack={hasDetailRecord && detailRecordKey === item.key ? closeParked : undefined}
                headerTop={navGeo.navBarTop} headerHeight={navGeo.headerTotalHeight} />
            </View>
          ) : (
            <View key={item.key} className="history-record" onClick={() => { void openDetail(item.drive) }}>
              <View className="history-drive-top">
                <View className="history-drive-icon"><VisualIcon name="route" /></View>
                <View className="history-drive-main">
                  <View className="history-route">
                    <View className="route-indicator-dots" ariaLabel="行程方向"><View className="dot-start" /><View className="line-connector" /><View className="dot-end" /></View>
                    {(() => {
                      const [dispStart, dispEnd] = formatRouteAddresses(item.drive.startAddress, item.drive.endAddress, '未知地点')
                      return (
                        <View className="history-route-stops">
                          <Text className="history-route-start">{value(dispStart)}</Text>
                          <Text className="history-route-end">{value(dispEnd)}</Text>
                        </View>
                      )
                    })()}
                  </View>
                  <Text className="history-record-date">{historyEditorialDate(item.drive.startDate, false)}</Text>
                </View>
                <View className="history-drive-end">
                  <Text className="history-drive-distance">{item.drive.distanceKm != null ? `${displayNumber(item.drive.distanceKm, 1)} km` : '—'}</Text>
                  {(() => {
                    const socRange = formatSocRange(item.drive.startBatteryLevel, item.drive.endBatteryLevel, '')
                    return socRange ? <Text className="history-drive-soc">{socRange}</Text> : null
                  })()}
                </View>
                <Text className="history-chevron">›</Text>
              </View>
              <View className="history-record-metrics">
                {(() => {
                  const reading = listEnergyReading(item.drive)
                  return <MetricValue presentation="telemetry" {...reading} icon="metricEnergy" negative={(efficiency(item.drive) ?? 0) < 0} />
                })()}
                <MetricValue presentation="telemetry" label="最高速度" value={peakSpeedKmh(item.drive)} unit="km/h" icon="metricSpeed" digits={Number.isInteger(peakSpeedKmh(item.drive)) ? 0 : 1} />
                <MetricValue presentation="telemetry" label="里程" value={item.drive.distanceKm} unit="km" icon="metricDistance" digits={1} />
                <MetricValue presentation="telemetry" label={copy('history.duration')} value={duration(item.drive.durationMinutes).value} unit={duration(item.drive.durationMinutes).unit} icon="metricTime" digits={Number.isInteger(item.drive.durationMinutes) ? 0 : 1} />
              </View>
              <InfoTip title="行程能耗" content={driveEnergyReading(item.drive).note} />
              <HistoryRecordAction label={`行程 ${historyDetailDateTime(item.drive.startDate)}`} onOpen={() => { void openDetail(item.drive) }}
                onBack={hasDetailRecord && detailRecordKey === item.key ? closeDetail : undefined}
                headerTop={navGeo.navBarTop} headerHeight={navGeo.headerTotalHeight} />
            </View>
          ))}
          </VerticalDayStack>}
          {!offline && meta?.hasMore ? <Button className="button" loading={loadingMore} onClick={loadMore}>{copy('common.loadMore')}</Button> : null}
        </View>
      )}

      </View>
      {selected && driveDetailVisible ? (
        <ScrollView className="history-detail-overlay" scrollY scrollTop={detailScrollTop.current} onScroll={event => { detailScrollTop.current = event.detail.scrollTop }} style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%' }} ariaLabel="行程详情">
        <View className="history-detail-surface">
          <View className="history-detail-heading" style={{ paddingTop: `${navGeo.navBarTop}px`, paddingRight: `${navGeo.capsuleRightPadding}px`, minHeight: `${navGeo.headerTotalHeight}px` }}>
            {hasDetailRecord ? <View className="detail-back history-back-space">‹ 返回</View> : <Button className="detail-back" onClick={closeDetail}>‹ 返回</Button>}
          </View>

          {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
          {/* 行程摘要位置不随路线异步加载变化。 */}
          <View className="card route-header-card">
            <View className="route-header-top">
              <VisualIcon name="route" />
              <Text>路线</Text>
            </View>
            <View className="history-route">
              <View className="route-indicator-dots" ariaLabel="行程方向"><View className="dot-start" /><View className="line-connector" /><View className="dot-end" /></View>
              {(() => {
                const [modalStart, modalEnd] = formatRouteAddresses(selected.startAddress, selected.endAddress, '未知地点')
                return (
                  <View className="history-route-stops">
                    <Text className="history-route-start">{value(modalStart)}</Text>
                    <Text className="history-route-end">{value(modalEnd)}</Text>
                  </View>
                )
              })()}
            </View>
            <View className="route-time-row">
              <View className="route-time-col"><Text className="time-label">开始时间</Text><Text className="time-val">{historyDetailDateTime(selected.startDate)}</Text></View>
              <View className="route-time-col"><Text className="time-label">结束时间</Text><Text className="time-val">{historyDetailDateTime(selected.endDate)}</Text></View>
            </View>
            {(() => {
              const usedSoc = selected.startBatteryLevel != null && selected.endBatteryLevel != null
                ? selected.startBatteryLevel - selected.endBatteryLevel : null
              return <View className="telemetry-metric-strip route-summary-strip">
                <MetricValue label="距离" value={selected.distanceKm} unit="km" digits={1} unavailableLabel="—" />
                <MetricValue label="时长" value={duration(selected.durationMinutes).value} unit={duration(selected.durationMinutes).unit} digits={Number.isInteger(selected.durationMinutes) ? 0 : 1} unavailableLabel="—" />
                <MetricValue label="SOC 变化" value={usedSoc} unit="%" digits={0} unavailableLabel="—" />
              </View>
            })()}
            <View className="telemetry-metric-strip route-summary-strip">
              <MetricValue label="行程总电耗" value={energyMetricValue(energyValue(selected), selected.energy?.quality === 'estimated', 2)} unit="kWh" digits={2} negative={(energyValue(selected) ?? 0) < 0} unavailableLabel="—" />
              <MetricValue label="平均能耗" value={energyMetricValue(efficiency(selected), selected.energy?.quality === 'estimated', 1)} unit="kWh/100km" digits={1} negative={(efficiency(selected) ?? 0) < 0} unavailableLabel="—" />
            </View>
            {energyValue(selected) === null && selected.coveredEnergy ? <View className="telemetry-metric-strip route-summary-strip">
              <MetricValue label="片段净电耗（估算）" value={selected.coveredEnergy.energyKwh} unit="kWh" digits={2} negative={selected.coveredEnergy.energyKwh < 0} />
            </View> : null}
            <InfoTip title="行程能耗" content={'总电耗是本次行程消耗的电能；平均能耗表示每行驶100公里消耗多少电能。' +
              (selected.energy?.evidence?.method === 'pack_power_integral' ? '本次由同车标定后的电池电压、电流估算，按接收时间对齐；正值耗电，负值为净回收。' : '') +
              (selected.energy?.evidence?.gap_fill_method === 'last_valid_sample' ? '缺采样时段沿用该行程上一有效功率。' : '') +
              (selected.coveredEnergy ? driveEnergyReading(selected).note : '') +
              (efficiency(selected) == null ? energyValue(selected) == null ? '当前记录尚无合格的整程电耗结果，暂不计算平均值。'
                : selected.distanceKm === 0 ? '行程里程为零，无法计算每百公里能耗。' : '缺少有效行程里程，无法计算每百公里能耗。' : '')} />
          </View>
          {/* 路线地图 */}
          {(() => {
            const { polylines, allValidPoints } = selectedRoute
            const startMarker = allValidPoints.length > 0 ? { id: 1, latitude: allValidPoints[0].latitude, longitude: allValidPoints[0].longitude, title: '起点', iconPath: '/assets/tabs/route-selected.png', width: 14, height: 14 } : null
            const endMarker = allValidPoints.length > 1 ? { id: 2, latitude: allValidPoints[allValidPoints.length - 1].latitude, longitude: allValidPoints[allValidPoints.length - 1].longitude, title: '终点', iconPath: '/assets/tabs/route-selected.png', width: 14, height: 14 } : null
            const markers = [startMarker, endMarker].filter((m): m is NonNullable<typeof m> => Boolean(m))

            return <View className="card drive-map-card">
              <Text className="drive-map-title">路线图</Text>
              {allValidPoints.length >= 2 && !mapFailed ? (
                <TaroMap id="drive-detail-map" className="drive-detail-map" latitude={allValidPoints[0].latitude} longitude={allValidPoints[0].longitude} scale={13} showLocation={false} includePoints={allValidPoints} markers={markers} polyline={polylines}
                  onUpdated={() => fitDriveMap(selected, selectedEvidence)}
                  onError={() => { if (isCurrentDriveMap(selected, selectedEvidence)) { displayedMapEvidence.current = null; fittedMapEvidence.current = null; fittingMapAttempt.current = null; setMapFailed(true) } }} />
              ) : (
                <View className="drive-map-insufficient">
                  <VisualIcon name="map" />
                  <Text className="muted drive-map-status">{mapFailed ? '地图暂时无法显示' : routeStatus === 'loading' ? '正在读取路线…' : routeStatus === 'failed' ? '路线读取失败' : '暂无完整路线'}</Text>
                  {mapFailed || routeStatus === 'failed' ? <Button className="drive-source-button" ariaLabel="重试路线地图" onClick={() => { if (mapFailed) setMapFailed(false); else void openDetail(selected) }}>重试</Button> : null}
                </View>
              )}
              {selectedEvidence && !selectedEvidence.pointsComplete ? <InfoTip title="路线" content="路线仅包含已保存的采样。" /> : null}
              {polylines.length > 0 && !mapFailed ? <View className="drive-speed-legend" ariaLabel="路段速度图例，单位公里每小时">
                {ROUTE_SPEED_BANDS.map(band => <View key={band.color} className="drive-speed-key"><View className="drive-speed-swatch" style={{ backgroundColor: band.color }} /><Text>{band.label}</Text></View>)}
                <View className="drive-speed-key"><View className="drive-speed-swatch" style={{ backgroundColor: UNKNOWN_ROUTE_SPEED_COLOR }} /><Text>速度未知</Text></View>
                <Text className="drive-speed-unit">km/h</Text><InfoTip title="路段速度" content="颜色表示相邻采样之间的平均速度；缺少速度时显示未知。" />
              </View> : null}
            </View>
          })()}



          {/* 4. 单面板：速度 / 功率 / 电量 */}
          <View className="card detail-panel">
            <View className="detail-tabs history-date-chips">
              {([['speed', '速度'], ['power', '功率'], ['consumption', '能耗'], ['battery', '电量']] as const).map(([key, label]) => <Button key={key} className={`history-chip detail-tab detail-tab-${key} ${detailTab === key ? 'history-chip-selected' : ''}`} onClick={() => setDetailTab(key)}>{label}</Button>)}
            </View>
            {detailTab === 'speed' ? <View key="speed" className="detail-tab-panel detail-tab-panel-speed">
              {(() => {
                const avgDistSpeed = (selected.distanceKm != null && selected.durationMinutes != null && selected.durationMinutes > 0)
                  ? Number((selected.distanceKm / (selected.durationMinutes / 60)).toFixed(0)) : null
                const speedPoints = selectedEvidence?.points.filter(point => point.speedKmh != null && Number.isFinite(point.speedKmh)) ?? []
                return <>
                  <View className="telemetry-metric-strip">
                    <MetricValue label="最高速度" value={peakSpeedKmh(selected)} unit="km/h" digits={0} unavailableLabel="—" />
                    <MetricValue label="报告均速" value={selected.speedAvgKmh} unit="km/h" digits={0} unavailableLabel="—" />
                    <MetricValue label="距离均速" value={avgDistSpeed} unit="km/h" digits={0} unavailableLabel="—" />
                  </View>
                  {detailTab === 'speed' && speedPoints.length > 0 ? <EvidenceCurve id="drive-inline-speed" title="速度曲线" unit="km/h" points={selectedEvidence!.points} valueOf={point => point.speedKmh} selected={curveSampleIndex} onSelect={setCurveSampleIndex} isCurrent={() => pageVisible.current && detailContext.current?.row === selected && detailContext.current?.generation === getApiSessionGeneration()} /> : null}
                </>
              })()}
            </View> : null}
            {detailTab === 'power' ? <View key="power" className="detail-tab-panel detail-tab-panel-power">
              {(() => {
                const points = selectedEvidence?.points ?? []
                const powers = points.map(p => p.powerKw).filter((p): p is number => p != null && Number.isFinite(p))
                const outputPowers = powers.filter(p => p > 0)
                const regenPowers = powers.filter(p => p < 0)
                const maxOutput = outputPowers.length ? Math.max(...outputPowers) : null
                const maxRegen = regenPowers.length ? Math.abs(Math.min(...regenPowers)) : null
                const avgPower = powers.length ? Number((powers.reduce((a, b) => a + b, 0) / powers.length).toFixed(1)) : null
                return <>
                  <View className="telemetry-metric-strip">
                    <MetricValue label="峰值输出" value={maxOutput} unit="kW" digits={0} unavailableLabel="—" />
                    <MetricValue label="峰值回收" value={maxRegen} unit="kW" digits={0} unavailableLabel="—" />
                    <MetricValue label="平均功率 (样本)" value={avgPower} unit="kW" digits={1} unavailableLabel="—" />
                  </View>
                  {detailTab === 'power' && powers.length > 0 ? <EvidenceCurve id="drive-inline-power" title={selectedEvidence?.powerMeasurementPoint === 'battery_terminal' ? '电池功率（估算）' : '功率曲线'} unit="kW" points={points} valueOf={point => point.powerKw} selected={curveSampleIndex} onSelect={setCurveSampleIndex} isCurrent={() => pageVisible.current && detailContext.current?.row === selected && detailContext.current?.generation === getApiSessionGeneration()} /> : null}
                  {detailTab === 'power' ? ([['PackVoltage', '电池侧电压', 'V'], ['PackCurrent', '电池侧原始电流', 'A']] as const).map(([field, title, unit]) => <EvidenceCurve key={field} id={`drive-inline-${field}`} title={title} unit={unit} points={driveSensorPoints(selectedEvidence, field)} valueOf={point => point.value} selected={curveSampleIndex} onSelect={setCurveSampleIndex} rangeMode="observed" isCurrent={() => pageVisible.current && detailContext.current?.row === selected && detailContext.current?.generation === getApiSessionGeneration()} />) : null}
                  {sensorNotice ? <InfoTip title="采样" content={sensorNotice} /> : null}
                  <InfoTip title="电池侧采样" content={selectedEvidence?.powerMeasurementPoint === 'battery_terminal' ? '电池端功率为标定后估算，按采集接收时间与路线采样对齐；电流曲线保留原始符号。' : '电压、电流按各自采样时间绘制。电池侧电流保留原符号，尚未标定，不用于推算功率或全程电耗。'} />
                </>
              })()}
            </View> : null}
            {detailTab === 'consumption' ? <View key="consumption" className="detail-tab-panel detail-tab-panel-consumption">
              {(() => {
                const points = driveConsumptionPoints(selectedEvidence?.points ?? [])
                return points.some(point => point.value != null) ? <EvidenceCurve id="drive-inline-consumption" title={selectedEvidence?.powerMeasurementPoint === 'battery_terminal' ? '瞬时能耗（估算）' : '瞬时能耗'} unit="kWh/100km" points={points} valueOf={point => point.value} selected={curveSampleIndex} onSelect={setCurveSampleIndex} isCurrent={() => pageVisible.current && detailContext.current?.row === selected && detailContext.current?.generation === getApiSessionGeneration()} /> : <Text className="muted">暂无可用能耗采样</Text>
              })()}
              <InfoTip title="瞬时能耗" content={selectedEvidence?.powerMeasurementPoint === 'battery_terminal' ? '电池端功率为标定后估算，按采集接收时间与路线采样对齐；每点为瞬时值，不是整次行程平均能耗。' : '每点根据同次采样的功率和速度计算，不是整次行程平均能耗；缺少合格数据或速度为零时不计算。'} />
            </View> : null}
            {detailTab === 'battery' ? <View key="battery" className="detail-tab-panel detail-tab-panel-battery">
              {(() => {
                const usedSoc = (selected.startBatteryLevel != null && selected.endBatteryLevel != null)
                  ? selected.startBatteryLevel - selected.endBatteryLevel : null
                const totalEnergy = energyValue(selected)
                return <View className="telemetry-metric-strip">
                  <MetricValue label="起始电量" value={selected.startBatteryLevel} unit="%" digits={0} unavailableLabel="—" />
                  <MetricValue label="结束电量" value={selected.endBatteryLevel} unit="%" digits={0} unavailableLabel="—" />
                  <MetricValue label="已用电量" value={usedSoc} unit="%" digits={0} unavailableLabel="—" />
                  <MetricValue label="总电耗" value={energyMetricValue(totalEnergy, selected.energy?.quality === 'estimated', 2)} unit="kWh" negative={(totalEnergy ?? 0) < 0} unavailableLabel="—" />
                </View>
              })()}
              {(() => {
                const samples = (selectedEvidence?.sensorSamples ?? []).filter(sample => sample.field === 'Soc' && sample.quality === 'observed' && sample.value != null && Number.isFinite(sample.value))
                if (!samples.length) return null
                const first = samples[0].value!, last = samples[samples.length - 1].value!
                return <View className="telemetry-metric-strip drive-soc-samples">
                  <MetricValue label="首次采样电量" value={first} unit="%" />
                  <MetricValue label="末次采样电量" value={last} unit="%" />
                  <MetricValue label="采样电量变化" value={samples.length > 1 ? last - first : null} unit="百分点" unavailableLabel="—" />
                  <InfoTip title="采样电量" content="首次与末次为行程窗口内的独立采样，不代表完整行程起止电量，也不据此推算总电耗。" />
                </View>
              })()}
              {detailTab === 'battery' ? <EvidenceCurve id="drive-inline-soc" title="电量曲线" unit="%" points={driveSensorPoints(selectedEvidence, 'Soc')} valueOf={point => point.value} selected={curveSampleIndex} onSelect={setCurveSampleIndex} isCurrent={() => pageVisible.current && detailContext.current?.row === selected && detailContext.current?.generation === getApiSessionGeneration()} /> : null}
              {sensorNotice ? <InfoTip title="采样" content={sensorNotice} /> : null}
            </View> : null}
          </View>

          {error ? <Text className="error">{error}</Text> : null}
        </View>
        </ScrollView>
      ) : null}
      {parkedOpen && parkedOpen.kind === 'parked' ? (
        <ScrollView className="history-detail-overlay" scrollY style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%' }} ariaLabel="驻车详情">
        <View className="history-detail-surface">
          <View className="history-detail-heading" style={{ paddingTop: `${navGeo.navBarTop}px`, paddingRight: `${navGeo.capsuleRightPadding}px`, minHeight: `${navGeo.headerTotalHeight}px` }}>{hasDetailRecord ? <View className="detail-back history-back-space">‹ 返回</View> : <Button className="detail-back" onClick={closeParked}>‹ 返回</Button>}</View>
          {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
          {(() => {
            // App build70 layered design: hero (address/time/duration/badge) →
            // battery boundaries → cloud detail that shows one honest pending
            // line instead of a wall of per-cell "no data".
            const startSoc = parkedCloud?.startBatteryLevel ?? null, endSoc = parkedCloud?.endBatteryLevel ?? null
            const delta = startSoc != null && endSoc != null ? endSoc - startSoc : parkedCloud?.batteryDelta ?? null
            const duration = parkedOpen.minutes >= 60 ? `${Math.floor(parkedOpen.minutes / 60)}h ${parkedOpen.minutes % 60}m` : `${parkedOpen.minutes}m`
            const standbyWatts = parkedCloud?.averagePowerW ?? null
            const socPointsPerHour = delta != null && parkedOpen.minutes > 0 ? delta / (parkedOpen.minutes / 60) : null
            const heroMetrics = [
              parkedCloud?.energyKwh != null ? `已记录 ${parkedCloud.energyKwh.toFixed(2)} kWh` : null,
              standbyWatts != null ? `平均功率 ${Math.round(standbyWatts)} W` : null,
            ].filter((metric): metric is string => metric != null)
            const cloudDetail = parkedCloud != null && (parkedCloud.energyKwh != null || parkedCloud.averagePowerW != null ||
              parkedCloud.insideTempC != null || parkedCloud.outsideTempC != null || (parkedCloud.sampleCount ?? 0) > 0)
            return <>
              <View className="card parked-detail-summary">
                <Text className="parked-detail-hero-title">驻车于 {formatParkedAddress(parkedAddress(parkedOpen), '未知位置')}</Text>
                <Text className="parked-detail-timeline">{historyDetailDateTime(parkedOpen.startDate)} → {historyDetailDateTime(parkedOpen.endDate)}</Text>
                <Text className="parked-detail-note">共驻车 {duration}{delta != null ? ' ' : ''}{delta != null ? (delta > 0
                  ? <Text className="parked-detail-badge charge">电量 +{delta}%</Text>
                  : <Text className="parked-detail-badge drain">{delta === 0 ? '电量未变化' : `电量 −${Math.abs(delta)}%`}</Text>) : null}</Text>
                {heroMetrics.length > 0 ? (
                  <Text className="parked-hero-metrics">{heroMetrics.join(' · ')}</Text>
                ) : null}
              </View>
              <View className="section-card">
                <View className="section-card-header">
                  <View className="section-card-title"><VisualIcon name="battery" /><Text>起止电量</Text></View>
                </View>
                <View className="telemetry-metric-strip">
                  <MetricValue label="起始电量" value={startSoc} unit="%" icon="battery" digits={0} />
                  <MetricValue label="结束电量" value={endSoc} unit="%" icon="battery" digits={0} />
                  <MetricValue label="电量变化" value={delta} unit="%" icon="battery" digits={0} />
                  <MetricValue label="平均功率" value={standbyWatts} unit="W" icon="energy" digits={0} />
                </View>
                {socPointsPerHour != null ? (
                  <Text className="muted" style={{ display: 'block', fontSize: '22rpx', marginTop: '10rpx' }}>
                    驻车净电量变化 {socPointsPerHour.toFixed(1)} 百分点/小时；不能据此判定休眠或哨兵状态。
                  </Text>
                ) : null}
              </View>
              <View className="section-card">
                <View className="section-card-header">
                  <View className="section-card-title"><VisualIcon name="cloud" /><Text>能耗与环境</Text></View>
                </View>
                {cloudDetail && parkedCloud ? <View className="telemetry-metric-strip">
                  <MetricValue label="已记录能量" value={parkedCloud.energyKwh} unit="kWh" icon="energy" digits={2} />
                  <MetricValue label="平均功率" value={parkedCloud.averagePowerW} unit="W" icon="energy" digits={0} />
                  <MetricValue label="车内温度" value={parkedCloud.insideTempC} unit="°C" icon="cloud" digits={1} />
                  <MetricValue label="车外温度" value={parkedCloud.outsideTempC} unit="°C" icon="cloud" digits={1} />
                </View> : <Text className="parked-detail-cloud-pending">当前数据源未提供可验证的温度、功率或采样明细。</Text>}
              </View>
              <Text className="muted parked-analysis-note">电量变化包含驻车期间可能的充电；休眠、哨兵状态与续航损失需要各自的记录。缺少能量或功率证据时保持未知，不使用猜测的电池容量换算。</Text>
            </>
          })()}
          {error ? <Text className="error">{error}</Text> : null}
        </View>
        </ScrollView>
      ) : null}
      {error && readAppSession(Taro) ? <Text className="error">{error}</Text> : null}
    </View>
  )
}
