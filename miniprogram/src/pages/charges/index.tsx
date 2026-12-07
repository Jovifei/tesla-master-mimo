import InfoTip from '../../components/InfoTip'
import { calendarHistoryGroups, civilDay } from '../../domain/ui_presentation'
import { useAppearance } from '../../services/appearance'
import { CompactChargeHeatmap } from '../../components/PresentationControls'
import { Button, Map as TaroMap, Picker, ScrollView, Text, View } from '@tarojs/components'
import Taro, { useDidHide, useDidShow, usePageScroll, useUnload } from '@tarojs/taro'
import { useEffect, useRef, useState } from 'react'
import { formatParkedAddress, toChineseDisplayAddress } from '../../domain/address_display'
import { getAppNavGeometry } from '../../services/nav_geometry'
import { copy } from '../../i18n/copy'
import { historyRowKey, isHistoryIdentityAmbiguous, isHistoryQuarantined, mergeHistoryPages, pageCanContinue, sameHistoryIdentity, sortHistoryByStartDate } from '../../domain/history'
import { acceptHistoryDetail, acceptHistoryPage, collectHistoryInterval, enrichHistoryInterval, reconcileHistoryCache, type HistoryInterval } from '../../domain/history_controller'
import { defaultChargeHistoryQuery, emptyHistoryQuery, filterHistory, historyDateTime, historyDetailDateTime, historyEditorialDate, normalizeHistoryQuery, readHistoryQuery, selectHistoryDate, writeHistoryQuery, type HistoryQuery } from '../../domain/history_query'
import { readCarsCache } from '../../services/cars_cache'
import './index.scss'
import { createRequestScopeGate } from '../../domain/request_scope'
import { ApiError, ensureWechatSession, getApiOrigin, getApiSessionGeneration, matelinkApi } from '../../services/api'
import { carSelectionStorageKey, type Car, type Charge, type HistoryPage, type HistoryPageMeta } from '../../services/types'
import { readAppSession } from '../../services/session'
import { useSessionRecoveryReload } from '../../services/use_session_recovery'
import { historyCacheKey, readHistoryCache, writeHistoryCache } from '../../services/history_cache'
import LoadingIndicator from '../../components/LoadingIndicator'
import EvidenceCurve, { chargeCurveProvenance, initialChargeCurveIndex } from '../../components/EvidenceCurve'
import HistoryIntervalSummary from '../../components/HistoryIntervalSummary'
import { HistoryRangePicker } from '../../components/HistoryDateChips'
import MetricValue, { formatSocRange, formatSocRangeMetric } from '../../components/MetricValue'
import HistoryRecordAction from '../../components/HistoryRecordAction'
import VisualIcon from '../../components/VisualIcon'
import { resolveChargeEnergy, sameEnergyInstant } from '../../domain/drive_energy'
import { qualifiedAcEnergyBalance } from '../../domain/charge_energy_balance'
import { analysisApi } from '../../services/analysis_api'
import type { ChargeEvidence } from '../../services/analysis_types'
import { chargeEstimatePrice, clearChargeCostOverride, overlayChargeCosts, qualifiedPartialChargeInput, writeChargeCostOverride, type CostedCharge } from '../../services/charge_cost'
import { MOCK_FIXTURE_ENABLED } from '../../services/mock_fixture'
import { mapCoordinate } from '../../domain/map_coordinate'
import { appChargeListRows, appChargeStatisticsRows } from '../../domain/app_history_projection'

const PAGE_SIZE = 20
// App CurrentChargeViewModel cadence: 30s steady, 4s while waiting for a
// just-started charge session to materialize in the API.
const CURRENT_CHARGE_REFRESH_INTERVAL_MS = 30_000
const CHARGE_STARTING_REFRESH_INTERVAL_MS = 4_000

function errorMessage(reason: unknown): string {
  if (reason instanceof ApiError) return reason.message
  return '无法读取充电数据'
}

function battery(number: number | null): string { return number != null && Number.isFinite(number) && number >= 0 && number <= 100 ? `${number}%` : copy('common.noBattery') }

function verifiedEnergy(charge: Charge) {
  return charge.energy?.evidence ? resolveChargeEnergy({ source: charge.source, start_date: charge.startDate,
    end_date: charge.endDate, energy_contract: charge.energy.evidence }) : null
}
function inputLabel(charge: Charge): string { return charge.chargeModeConflict != null && charge.chargeModeConflict !== false ? '输入电量（模式未确认）' : verifiedEnergy(charge)?.acInputKwh != null ? 'AC 输入' : '输入电量（历史报告）' }
function inputNumber(charge: Charge): number | null {
  const verified = verifiedEnergy(charge)
  return verified ? verified.inputEnergyKwh : charge.energy ? charge.energy.inputEnergyKwh : charge.energyUsedKwh
}
// WeChat supports editable modal fields that Taro's declarations do not include.
async function askCostText(title: string, placeholderText: string, content = ''): Promise<string | null> {
  const options = { title, placeholderText, content, editable: true }
  const answer = await Taro.showModal(options)
  return answer.confirm && 'content' in answer && typeof answer.content === 'string' ? answer.content.trim() : null
}

function sameChargeWindow(a: Charge, b: Charge): boolean {
  return a.startDate != null && a.endDate != null && Date.parse(a.endDate) > Date.parse(a.startDate) &&
    sameEnergyInstant(a.startDate, b.startDate) && sameEnergyInstant(a.endDate, b.endDate)
}

function displayedChargeMode(charge: Charge): 'ac' | 'dc' | null {
  if (charge.chargeModeConflict != null && charge.chargeModeConflict !== false) return null
  return verifiedEnergy(charge)?.chargeMode ?? charge.chargeMode ?? null
}

function modeLabel(charge: Charge): string {
  const mode = displayedChargeMode(charge)
  if (mode === 'ac') return copy('charges.ac')
  if (mode === 'dc') return copy('charges.dc')
  return copy('charges.modeUnknown')
}
function displayAddress(address: string | null): string {
  if (!address || !address.trim()) return '位置未知'
  return formatParkedAddress(address, '位置未知')
}
function costLabel(charge: CostedCharge): { value: string | number | null; unit?: string } {
  if (charge.partialEstimatedCost != null) return charge.currencyCode === 'CNY'
    ? { value: `≈¥${charge.partialEstimatedCost.toFixed(2)}` }
    : { value: `≈${charge.partialEstimatedCost.toFixed(2)}`, unit: charge.currencyCode || '币种未知' }
  if (charge.costProvenance === 'free') return { value: '免费' }
  if (charge.costProvenance === 'estimate' && charge.cost != null) return charge.currencyCode === 'CNY'
    ? { value: `≈¥${charge.cost.toFixed(2)}` } : { value: `≈${charge.cost.toFixed(2)}`, unit: charge.currencyCode || '币种未知' }
  return { value: charge.cost, unit: charge.currencyCode || charge.currency || '币种未知' }
}
function estimateBasis(charge: CostedCharge): string {
  if (charge.costProvenance !== 'estimate' || charge.estimatedUnitPrice == null) return ''
  const price = charge.currencyCode === 'CNY' ? `¥${charge.estimatedUnitPrice}` : `${charge.estimatedUnitPrice} ${charge.currencyCode}`
  return `${charge.estimatePriceSource === 'saved_default' ? '已保存默认电价' : 'App 默认'} ${price}/kWh`
}
function oneDecimal(value: number | null): string | null {
  if (value == null || !Number.isFinite(value)) return null
  return Number(value.toFixed(1)) === 0 && value !== 0 ? String(value) : value.toFixed(1)
}

function value(value: string | number | null | undefined): string {
  return value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value)) ? copy('common.noData') : String(value)
}

const emptyMeta: HistoryPageMeta = {
  page: 1, show: PAGE_SIZE, total: null, totalPages: null, availability: null,
  source: null, qualityState: null, qualityReason: null, hasMore: false,
}

export default function ChargesPage() {
  const appearance = useAppearance()
  const [cars, setCars] = useState<Car[]>([])
  const [car, setCar] = useState<Car | null>(null)
  const [items, setItems] = useState<Charge[]>([])
  const [showShortCharges, setShowShortCharges] = useState(false)
  const [current, setCurrent] = useState<Charge | null>(null)
  // App CurrentChargeViewModel polls while visible; a fast loop covers the
  // window where the car reports charging but the session is not materialized.
  const [chargeStarting, setChargeStarting] = useState(false)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pollCarRef = useRef<Car | null>(null)
  const pollStartingRef = useRef(false)
  const [meta, setMeta] = useState<HistoryPageMeta | null>(null)
  const [selected, setSelectedState] = useState<Charge | null>(null)
  const detailContext = useRef<{ user: string; origin: string; uid: string; generation: number; row: Charge } | null>(null)
  const detailCacheBaseline = useRef<Map<string, string> | null>(null)
  const listScrollTop = useRef(0), detailScrollTop = useRef(0), pageVisible = useRef(false)
  const nativeTabBar = async (hidden: boolean) => {
    try {
      const action = hidden ? Taro.hideTabBar : Taro.showTabBar
      if (typeof action === 'function') await action({ animation: false })
    } catch { /* Non-tab hosts and unavailable native APIs keep the panel usable. */ }
  }
  const setSelected = (row: Charge | null) => {
    if (row) {
      const session = readAppSession(Taro)
      if (!session?.userId || !car) return Promise.resolve()
      if (!detailContext.current || historyRowKey(detailContext.current.row) !== historyRowKey(row)) detailScrollTop.current = 0
      detailContext.current = { user: session.userId, origin: getApiOrigin(), uid: car.stableId, generation: getApiSessionGeneration(), row }
    } else { detailContext.current = null; detailCacheBaseline.current = null }
    setSelectedState(row)
    return nativeTabBar(Boolean(row))
  }
  const [selectedEvidence, setSelectedEvidence] = useState<ChargeEvidence | null>(null)
  const [detailReadState, setDetailReadState] = useState<'loading' | 'loaded' | 'failed' | 'unavailable'>('unavailable')
  const [detailReturned, setDetailReturned] = useState(false)
  const displayedMapSource = useRef<Charge | null>(null)
  const [curveSampleIndex, setCurveSampleIndex] = useState(0)
  const curveSelectionVersion = useRef(0)
  const selectCurveSample = (index: number) => { curveSelectionVersion.current += 1; setCurveSampleIndex(index) }
  const [detailTab, setDetailTab] = useState<'battery' | 'power' | 'curves'>('battery')
  const selectedIdRef = useRef<string | null>(null)
  useEffect(() => {
    selectedIdRef.current = selected?.id ?? null
  }, [selected])
  const [chargeTypeFilter, setChargeTypeFilter] = useState<'all' | 'ac' | 'dc'>('all')
  const [costFilter, setCostFilter] = useState<'all' | 'has' | 'none'>('all')
  const [selectedLocation, setSelectedLocation] = useState<string | null>(null)
  const [mapFailed, setMapFailed] = useState(false)
  const [, setCostVersion] = useState(0)
  const selectedRef = useRef(selected), carRef = useRef(car)
  selectedRef.current = selected; carRef.current = car
  const [interval, setInterval] = useState<HistoryInterval<Charge> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQueryState] = useState<HistoryQuery>(defaultChargeHistoryQuery())
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const queryRef = useRef(query)
  const setQuery = (next: HistoryQuery) => { queryRef.current = next; setQueryState(next) }
  const [offline, setOffline] = useState(false)
  const verifiedCarRef = useRef(false)
  const queryScopeRef = useRef<string | null>(null)
  const [cacheWarning, setCacheWarning] = useState(false)
  const [loading, setLoading] = useState(() => Boolean(readAppSession(Taro)?.userId))
  const [loadingMore, setLoadingMore] = useState(false)
  const itemsRef = useRef<Charge[]>([])
  const pagesRef = useRef<HistoryPage<Charge>[]>([])
  const loadingMoreRef = useRef(false)
  const pageRef = useRef(0)
  const lifecycleEpoch = useRef(0)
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
    setSelectedEvidence(null); setMapFailed(false)
    setInterval(null)
    setCacheWarning(false)
    queryScopeRef.current = null
    setQuery(defaultChargeHistoryQuery())
  }

  const invalidatePage = (keepLoading = false) => {
    lifecycleEpoch.current += 1
    scopeGate.current.invalidate()
    loadingMoreRef.current = false
    setLoading(keepLoading)
    setLoadingMore(false)
  }

  const restoreCached = (nextCar: Car) => {
    const session = readAppSession(Taro)
    if (!session?.userId) return
    const key = historyCacheKey('charges', session.userId, nextCar.stableId, getApiOrigin())
    queryScopeRef.current = key
    setQuery(readHistoryQuery(Taro, key, defaultChargeHistoryQuery()))
    const cached = sortHistoryByStartDate(readHistoryCache<Charge>(Taro, key))
    itemsRef.current = cached
    pagesRef.current = []
    pageRef.current = 0
    setItems(cached)
    setInterval(cached.length ? { items: cached, complete: false, receivedPages: 0, reason: 'cached' } : null)
    setMeta({ ...emptyMeta, availability: 'cached', source: 'local_history', hasMore: false })
  }

  const updateQuery = (patch: Partial<HistoryQuery>) => {
    const next = normalizeHistoryQuery({ ...queryRef.current, ...patch })
    if (queryScopeRef.current) writeHistoryQuery(Taro, queryScopeRef.current, next)
    setQuery(next)
  }
  const closeDetail = () => {
    const scrollEpoch = lifecycleEpoch.current
    try { scopeGate.current.begin('detail') } catch { /* no bound remote scope */ }
    setSelectedEvidence(null)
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
    const cacheKey = historyCacheKey('charges', session.userId, nextCar.stableId, apiOrigin)
    queryScopeRef.current = cacheKey
    setQuery(readHistoryQuery(Taro, cacheKey, defaultChargeHistoryQuery()))

    if (!append) {
      setInterval(null)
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
      const cached = sortHistoryByStartDate(readHistoryCache<Charge>(Taro, cacheKey))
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
      const result = await matelinkApi.getCharges(nextCar.id, nextPage, PAGE_SIZE, nextCar)
      if (!ticket.isCurrent()) return
      const decision = acceptHistoryPage({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current }, result, nextPage, historyRowKey)
      if (!decision.accepted) {
        const reason = decision.errorReason ?? 'pagination_incomplete'
        setMeta(current => append && current
          ? { ...current, hasMore: true, qualityReason: current.qualityReason ?? reason }
          : { ...result.meta, hasMore: false, qualityReason: result.meta.qualityReason ?? reason })
        setError('充电分页响应不完整，请重新加载')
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
        void collectHistoryInterval(canonicalPage, async page => {
          const response = await matelinkApi.getCharges(nextCar.id, page, PAGE_SIZE, nextCar)
          return { ...response, items: enrichHistoryInterval(response.items, itemsRef.current) }
        }, intervalTicket.isCurrent).then(snapshot => {
          if (snapshot && intervalTicket.isCurrent()) {
            const items = snapshot.items.map(row => itemsRef.current.find(item => sameHistoryIdentity(item, row)) ?? row)
            setInterval({ ...snapshot, items })
            if (snapshot.receivedPages > 1) setCacheWarning(!writeHistoryCache(Taro, cacheKey, items))
          }
        })
      }
    } catch (reason) {
      if (!ticket.isCurrent()) return
      setError(errorMessage(reason))
      if (append && itemsRef.current.length > 0) setMeta(existing => existing ? { ...existing, hasMore: true } : existing)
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

  const loadCurrentCharge = async (nextCar: Car) => {
    if (!verifiedCarRef.current || nextCar.remoteVerified === false) return
    const ticket = scopeGate.current.begin('current')
    try {
      const result = await matelinkApi.getCurrentCharge(nextCar.id, nextCar)
      if (ticket.isCurrent()) {
        setCurrent(result?.isCharging !== false && result?.currentVehicleIdentityVerified !== false ? result : null)
        if (result && result.isCharging !== false && result.currentVehicleIdentityVerified === false) setError('当前充电的车辆身份未确认，请刷新重试。')
      }
    } catch (reason) {
      if (ticket.isCurrent()) setError(previous => previous ?? errorMessage(reason))
    }
  }

  const stopCurrentPolling = () => {
    if (pollTimer.current) { clearTimeout(pollTimer.current); pollTimer.current = null }
    pollCarRef.current = null
    setChargeStarting(false); pollStartingRef.current = false
  }
  const pollCurrentTick = async () => {
    const nextCar = pollCarRef.current
    if (!nextCar) return
    let ticket: { isCurrent(): boolean }
    try { ticket = scopeGate.current.begin('current') } catch { stopCurrentPolling(); return }
    try {
      const [chargeResult, statusResult] = await Promise.allSettled([
        matelinkApi.getCurrentCharge(nextCar.id, nextCar),
        matelinkApi.getCarSnapshot(nextCar.id, nextCar),
      ])
      if (!ticket.isCurrent() || pollCarRef.current !== nextCar) return
      const charge = chargeResult.status === 'fulfilled' ? chargeResult.value : null
      const status = statusResult.status === 'fulfilled' ? statusResult.value : null
      if (chargeResult.status === 'fulfilled') {
        setCurrent(charge && charge.isCharging !== false && charge.currentVehicleIdentityVerified !== false ? charge : null)
        if (charge && charge.isCharging !== false && charge.currentVehicleIdentityVerified === false) setError('当前充电的车辆身份未确认，请刷新重试。')
      } else {
        setCurrent(null)
        setError(previous => previous ?? errorMessage(chargeResult.reason))
      }
      // App: "car charging but TeslaMate has not materialized the session yet".
      // Also handles starting and charging_started provider states
      const state = status?.chargingState?.toLowerCase()
      const starting = chargeResult.status === 'fulfilled' && (charge == null || charge.isCharging === false) &&
        (state === 'charging' || state === 'starting' || state === 'charging_started')
      setChargeStarting(starting); pollStartingRef.current = starting
    } catch { /* App keeps the last data on screen and keeps polling. */ }
    if (pollTimer.current) clearTimeout(pollTimer.current)
    pollTimer.current = setTimeout(() => { void pollCurrentTick() },
      pollStartingRef.current ? CHARGE_STARTING_REFRESH_INTERVAL_MS : CURRENT_CHARGE_REFRESH_INTERVAL_MS)
  }
  const startCurrentPolling = (nextCar: Car | null) => {
    if (pollTimer.current) { clearTimeout(pollTimer.current); pollTimer.current = null }
    pollCarRef.current = nextCar
    if (nextCar) void pollCurrentTick()
  }

  const load = async () => {
    invalidatePage(Boolean(readAppSession(Taro)?.userId))
    verifiedCarRef.current = false
    setOffline(false)
    setCars([])
    setCar(null)
    resetHistoryState()
    setCurrent(null)
    const pageEpoch = lifecycleEpoch.current
    const sessionGeneration = getApiSessionGeneration()
    const session = readAppSession(Taro)
    if (!session?.userId) {
      displayOwner.current = null
      invalidatePage()
      setCars([])
      setCar(null)
      setCurrent(null)
      resetHistoryState()
      setError('请先在“更多”中登录特斯拉账号')
      return
    }
    displayOwner.current = currentOwner()
    setError(null)
    setLoading(true)
    try {
      const cachedCars = readCarsCache(Taro, session.userId, getApiOrigin())
      const stored = Taro.getStorageSync(carSelectionStorageKey(session.userId))
      const cachedCar = cachedCars.find(item => item.stableId === String(stored)) ?? cachedCars[0] ?? null
      if (cachedCar) { setCars(cachedCars); setCar(cachedCar); restoreCached(cachedCar) }
    } catch { /* Scoped cache is optional and never grants online vehicle authority. */ }
    try {
      const nextCars = await matelinkApi.getCars()
      const currentSession = readAppSession(Taro)
      if (pageEpoch !== lifecycleEpoch.current || sessionGeneration !== getApiSessionGeneration() || currentSession?.userId !== session.userId) return
      const stored = Taro.getStorageSync(carSelectionStorageKey(session.userId))
      const nextCar = nextCars.find(item => item.stableId === String(stored)) ?? nextCars[0] ?? null
      setCars(nextCars)
      verifiedCarRef.current = true
      if (!nextCar) {
        scopeGate.current.invalidate()
        setCar(null)
        setCurrent(null)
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
      loadingMoreRef.current = false
      await Promise.all([loadHistory(nextCar), loadCurrentCharge(nextCar)])
      startCurrentPolling(nextCar)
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
      invalidatePage(); stopCurrentPolling(); displayOwner.current = null
      setCars([]); setCar(null); setCurrent(null); resetHistoryState(); setError(null)
    }
    const showEpoch = ++lifecycleEpoch.current
    setLoading(true)
    await ensureWechatSession()
    if (!pageVisible.current || showEpoch !== lifecycleEpoch.current) return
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
      const cached = readHistoryCache<Charge>(Taro, historyCacheKey('charges', context.user, context.uid, context.origin))
        .filter(row => baseline !== null && baseline.get(historyRowKey(row)) !== JSON.stringify(row))
      const replay = (initial: { pages: HistoryPage<Charge>[]; items: Charge[]; page: number }) => reconcileHistoryCache(initial, cached)
      const state = replay({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current })
      itemsRef.current = state.items; pagesRef.current = state.pages
      setItems(state.items)
      setInterval(snapshot => snapshot ? { ...snapshot, items: replay({ pages: [], items: snapshot.items, page: 0 }).items } : snapshot)
      const row = state.items.find(item => sameHistoryIdentity(item, context.row))
      if (row && selectedEvidence?.charge && ['id', 'source', 'qualityState', 'startDate', 'endDate', 'chargerPowerKw', 'startBatteryLevel', 'endBatteryLevel', 'energy'].some(key =>
        JSON.stringify((row as unknown as Record<string, unknown>)[key] ?? null) !== JSON.stringify((selectedEvidence.charge as unknown as Record<string, unknown>)[key] ?? null))) { setSelectedEvidence(null); setDetailReadState('unavailable') }
      return row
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
      verifiedCarRef.current = false; setOffline(true)
      scopeGate.current.bind({ accountId: context.user, stableVehicleId: context.uid, apiOrigin: context.origin, sessionGeneration: context.generation })
      const row = reconcileCached()
      if (!row || isHistoryQuarantined(row)) { void setSelected(null); return }
      void setSelected(row)
      setError('在线车辆暂时无法重新验证；当前为本机已读取详情。')
    } finally { if (epoch === lifecycleEpoch.current) setLoading(false) }
  }
  useSessionRecoveryReload(() => { if (pageVisible.current) void showPage() })
  useDidShow(() => { void showPage(); if (car) startCurrentPolling(car) })
  useDidHide(() => { stopCurrentPolling()
    const context = detailContext.current
    detailCacheBaseline.current = null
    if (context) {
      try {
        const key = historyCacheKey('charges', context.user, context.uid, context.origin)
        Taro.getStorageSync(key) // An unreadable baseline cannot prove a later cache record is newer.
        detailCacheBaseline.current = new Map(readHistoryCache<Charge>(Taro, key).map(row => [historyRowKey(row), JSON.stringify(row)]))
      } catch { /* Fail closed: keep current memory rather than replay an unproven disk version. */ }
    }
    pageVisible.current = false; invalidatePage(); setSelectedState(null); void nativeTabBar(false)
  })
  useUnload(() => { pageVisible.current = false; detailContext.current = null; detailCacheBaseline.current = null; invalidatePage(); stopCurrentPolling(); void nativeTabBar(false) })
  usePageScroll(event => { if (pageVisible.current && !detailContext.current) listScrollTop.current = event.scrollTop })

  const selectCar = (event: { detail: { value: number | string } }) => {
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
    setCurrent(null)
    resetHistoryState()
    setError(null)
    if (!verifiedCarRef.current || next.remoteVerified === false) { restoreCached(next); stopCurrentPolling(); return }
    void Promise.all([loadHistory(next), loadCurrentCharge(next)])
    startCurrentPolling(next)
  }

  const loadMore = () => {
    if (!verifiedCarRef.current || !car || loadingMore || loadingMoreRef.current || !pageCanContinue({ items, meta: meta || emptyMeta })) return
    void loadHistory(car, true)
  }

  const openDetail = async (item: Charge) => {
    if (!car) return
    const canonical = itemsRef.current.find(row => sameHistoryIdentity(row, item))
    if (!canonical || canonical.id !== item.id || isHistoryQuarantined(canonical) || isHistoryQuarantined(item)) return
    let ticket: { isCurrent(): boolean }
    try { ticket = scopeGate.current.begin('detail') } catch { return }
    if (ticket.isCurrent()) { setSelected(canonical); setSelectedEvidence(null); setDetailReadState('loading'); setDetailReturned(false); setMapFailed(false); setCurveSampleIndex(0) }
    const selectionVersion = curveSelectionVersion.current
    try {
      if (!verifiedCarRef.current || car.remoteVerified === false) { if (ticket.isCurrent()) setDetailReadState('unavailable'); return }
      const evidence = await analysisApi.getChargeEvidence(car, item.id, { isCurrent: ticket.isCurrent })
      const detail = evidence.charge
      if (ticket.isCurrent()) { setDetailReturned(true); setMapFailed(false) }
      if (ticket.isCurrent()) setDetailReadState(detail && ['response_samples_only', 'ongoing_response_samples_only', 'charge_sample_limit'].includes(evidence.reason ?? '') ? 'loaded' : 'unavailable')
      if (ticket.isCurrent() && detail) {
        if (!sameHistoryIdentity(canonical, detail)) { setDetailReadState('failed'); setError('充电记录来源信息不一致，请刷新后重试。'); return }
        const displayed = itemsRef.current.find(row => row.id === canonical.id && sameHistoryIdentity(row, canonical))
        if (!displayed) return
        const sameWindow = sameChargeWindow(displayed, detail)
        if (!sameWindow && sameChargeWindow(displayed, displayed) && !isHistoryQuarantined(detail)) {
          setDetailReadState('failed'); setError('充电详情时间与列表不一致，请刷新后重试。')
          return
        }
        // Coordinates from the already verified online row stay in memory only.
        const retainedLocation = sameWindow && !isHistoryQuarantined(detail) && evidence.locationOmitted &&
          displayed.source && displayed.sourceInstanceId && displayed.sourceVehicleId && !isHistoryIdentityAmbiguous(displayed) &&
          mapCoordinate(displayed.latitude, displayed.longitude)
        const resolvedDetail = retainedLocation ? { ...detail, latitude: displayed.latitude, longitude: displayed.longitude,
          locationInferred: displayed.locationInferred } : detail
        const state = acceptHistoryDetail({ pages: pagesRef.current, items: itemsRef.current, page: pageRef.current }, displayed, resolvedDetail)
        if (state.items === itemsRef.current) return
        const finalEvidence = sameWindow && !isHistoryQuarantined(detail) ? { ...evidence, charge: resolvedDetail } : null
        setSelectedEvidence(finalEvidence)
        if (finalEvidence && selectionVersion === curveSelectionVersion.current) setCurveSampleIndex(initialChargeCurveIndex(finalEvidence.points))
        if (!sameWindow || isHistoryQuarantined(detail)) setDetailReadState('unavailable')
        itemsRef.current = state.items
        pagesRef.current = state.pages
        setItems(state.items)
        setInterval(snapshot => snapshot ? { ...snapshot, items: snapshot.items.map(row => state.items.find(item => sameHistoryIdentity(item, row)) ?? row) } : snapshot)
        const selectedRow = state.items.find(row => sameHistoryIdentity(row, detail))
        setSelected(selectedRow && !isHistoryQuarantined(selectedRow) ? selectedRow : null)
        const session = readAppSession(Taro)
        if (session?.userId) setCacheWarning(!writeHistoryCache(Taro, historyCacheKey('charges', session.userId, car.stableId, getApiOrigin()), state.items))
      }
    } catch (reason) {
      if (ticket.isCurrent()) {
        if (!(reason instanceof ApiError) || (reason.code !== 'network_error' && (reason.status == null || reason.status < 500))) setDetailReturned(true)
        setDetailReadState('failed'); setError(errorMessage(reason))
      }
    }
  }

  const session = readAppSession(Taro)
  const costScope = car && session?.userId ? { userId: session.userId, origin: getApiOrigin(), stableId: car.stableId } : null
  const costRows = (rows: readonly Charge[]): CostedCharge[] => costScope ? overlayChargeCosts(Taro, costScope, rows, chargeEstimatePrice(Taro, costScope)) : []
  const selectedView = selected ? costRows([selected])[0] : null
  const canEditCost = Boolean(costScope && selected?.source && !isHistoryIdentityAmbiguous(selected) && sameChargeWindow(selected, selected))
  const editCost = async (restore: boolean) => {
    const context = detailContext.current
    if (!canEditCost || !costScope || !context || !selected || context.row !== selected) return
    const isCurrent = () => pageVisible.current && detailContext.current === context &&
      getApiSessionGeneration() === context.generation && readAppSession(Taro)?.userId === context.user &&
      getApiOrigin() === context.origin && carRef.current?.stableId === context.uid

    const notifySaved = (saved: boolean) => {
      if (saved) setCostVersion(version => version + 1)
      void Taro.showToast({
        title: saved ? (restore ? '已恢复原始费用' : '已保存本机费用') : '本机费用未能保存',
        icon: saved ? 'success' : 'none',
      })
    }
    try {
      if (!isCurrent()) return
      if (restore) {
        const answer = await Taro.showModal({ title: '使用原始记录', content: '移除本次充电的本机费用，重新显示原始记录。' })
        if (answer.confirm && isCurrent()) notifySaved(clearChargeCostOverride(Taro, costScope, selected, isCurrent))
        return
      }

      let currency = selectedView?.costProvenance === 'manual' ? selectedView.currencyCode : selectedView?.reportedCurrency
      if (!currency) {
        const input = await askCostText('填写费用币种', '例如 CNY、EUR 或 USD')
        if (input == null || !isCurrent()) return
        currency = input.toUpperCase()
        if (!currency || !/^[A-Z]{3}$/.test(currency)) {
          void Taro.showToast({ title: '请输入有效的三字母币种', icon: 'none' })
          return
        }
      }
      const initialAmount = selectedView?.costProvenance === 'manual' && selectedView.cost != null ? String(selectedView.cost) : ''
      const amount = await askCostText('编辑本机费用', '输入本次充电总价（' + currency + '）', initialAmount)
      if (amount == null || !isCurrent()) return
      if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(amount) || Number(amount) > Number.MAX_SAFE_INTEGER / 100) {
        void Taro.showToast({ title: '请输入有效的非负费用', icon: 'none' })
        return
      }
      notifySaved(writeChargeCostOverride(Taro, costScope, selected, Number(amount), currency, isCurrent))
    } catch {
      if (isCurrent()) void Taro.showToast({ title: '本机费用未能保存', icon: 'none' })
    }
  }
  const statisticsRows = (rows: readonly Charge[]) => costRows(appChargeListRows(appChargeStatisticsRows(rows), showShortCharges))
  const countableRows = (rows: readonly Charge[]) => costRows(appChargeListRows(rows, showShortCharges))
  const clearSecondaryFilters = () => {
    setChargeTypeFilter('all')
    setCostFilter('all')
    setSelectedLocation(null)
  }
  const matchesSecondaryFilters = (row: CostedCharge) => {
    if (chargeTypeFilter !== 'all' && displayedChargeMode(row) !== chargeTypeFilter) return false
    if (costFilter !== 'all') {
      const hasDisplayedAmount = costLabel(row).value != null
      if (hasDisplayedAmount !== (costFilter === 'has')) return false
    }
    return !selectedLocation || displayAddress(row.address) === selectedLocation
  }
  const intervalView = interval ? { ...interval, items: statisticsRows(interval.items).filter(matchesSecondaryFilters) } : null
  const loadedSummaryItems = interval ? [] : mergeHistoryPages([], pagesRef.current, historyRowKey).items
  const summaryItems = loadedSummaryItems.length ? loadedSummaryItems : items
  const summaryInterval = interval ? { ...interval, items: countableRows(interval.items).filter(matchesSecondaryFilters) } : (summaryItems.length
    ? { items: countableRows(summaryItems).filter(matchesSecondaryFilters), complete: false, receivedPages: 0, reason: loadedSummaryItems.length ? 'collecting' : 'cached' }
    : null)
  const summaryStatus = summaryInterval?.reason === 'cached'
    ? (loading ? '本机缓存 · 更新中' : copy('history.localCache'))
    : summaryInterval && !summaryInterval.complete
      ? (summaryInterval.reason === 'collecting' ? '部分记录 · 汇总中' : '部分记录 · 未汇总完整')
      : null
  const costState = selectedView
  const acEfficiency = selected ? qualifiedAcEnergyBalance(selected)?.efficiencyPercent ?? null : null
  const selectedPartialEnergy = selected && selected.energyAddedKwh == null ? qualifiedPartialChargeInput(selected) : null
  const selectedMode = selected ? displayedChargeMode(selected) : null
  const trustedItems = costRows(appChargeListRows(filterHistory(items, emptyHistoryQuery()), showShortCharges))
  const visibleItems = filterHistory(trustedItems.filter(matchesSecondaryFilters), query)
  const chartCandidates = (intervalView?.items ?? statisticsRows(items)).filter(matchesSecondaryFilters)
  const chartItems = filterHistory(chartCandidates, query)
    const locationOptions = ['位置', ...new Set(items.map(item => displayAddress(item.address)).filter(value => value !== '位置未知'))]
  const heatmapCells = (() => {
    const totals = new Map<string, { energy: number; known: number; count: number }>()
    for (const row of chartCandidates) {
      const key = civilDay(row.startDate)
      if (!key) continue
      const day = totals.get(key) ?? { energy: 0, known: 0, count: 0 }
      day.count++
      if (row.energyAddedKwh != null && Number.isFinite(row.energyAddedKwh) && row.energyAddedKwh >= 0) {
        day.energy += row.energyAddedKwh
        day.known++
      }
      totals.set(key, day)
    }
    const today = new Date()
    const monthKeys = [...new Set([...totals.keys()].map(key => key.slice(0, 7)))]
    const currentMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`
    if (!monthKeys.includes(currentMonth)) monthKeys.push(currentMonth)
    monthKeys.sort()
    const cells: { key: string; label: string; value: number | null; approximate: boolean; display: string }[] = []
    for (const month of monthKeys.slice(-6)) {
      const [year, monthNumber] = month.split('-').map(Number)
      const monthEnd = new Date(year!, monthNumber!, 0)
      const end = month === currentMonth ? today : monthEnd
      for (const cursor = new Date(year!, monthNumber! - 1, 1); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
        const day = totals.get(key)
        cells.push({
          key,
          label: String(cursor.getDate()),
          value: day && day.known > 0 ? day.energy : null,
          approximate: Boolean(day && day.known < day.count),
          display: day ? `${day.known ? `${day.energy.toFixed(2)} kWh` : '电量待确认'} · 已知 ${day.known} / ${day.count} 条` : loading ? '正在读取' : '无记录',
        })
      }
    }
    return cells
  })()
  // List coordinates stay online only. Detail can carry over a verified omitted location.
  const mapSource = selectedEvidence?.charge ?? (!detailReturned ? selected : null)
  const mapContext = detailContext.current
  const detailCoordinate = mapSource ? mapCoordinate(mapSource.latitude, mapSource.longitude) : null
  displayedMapSource.current = mapFailed ? null : mapSource
  const failCurrentMap = () => {
    if (!pageVisible.current || !mapContext || detailContext.current !== mapContext || displayedMapSource.current !== mapSource) return
    try {
      if (mapContext.user !== readAppSession(Taro)?.userId || mapContext.generation !== getApiSessionGeneration() ||
          mapContext.origin !== getApiOrigin() || mapContext.uid !== carRef.current?.stableId) return
      displayedMapSource.current = null
      setMapFailed(true)
    } catch { /* A retired session cannot change the current native map. */ }
  }
  const sampleStats = (key: 'powerKw' | 'voltageV' | 'currentA' | 'temperatureC' | 'acInputCurrentA' | 'packVoltageV' | 'packCurrentA') => {
    const values = (selectedEvidence?.points ?? []).map(point => point[key]).filter((value): value is number => value != null && Number.isFinite(value))
    return { max: values.length ? Math.max(...values) : null, min: values.length ? Math.min(...values) : null,
      average: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null, count: values.length }
  }
  const detailMissing = detailReadState === 'loading' ? '正在读取' : detailReadState === 'failed' ? '详情读取失败' : detailReadState === 'unavailable' ? '未取得详情' : '本次未取得采样'
  const missingMetric = (label: string, value: number | string | null | undefined, missing = detailMissing) => ({ unavailableLabel: '—', ...(value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value)) ? { ariaLabel: `${label} ${missing}` } : {}) })
  const powerStats = sampleStats('powerKw'), voltageStats = sampleStats('voltageV'), currentStats = sampleStats('currentA'), temperatureStats = sampleStats('temperatureC')
  const acInputCurrentStats = sampleStats('acInputCurrentA'), packVoltageStats = sampleStats('packVoltageV'), packCurrentStats = sampleStats('packCurrentA')
  const currencySymbolFor = (code: string | null | undefined) => code === 'CNY' || !code ? '¥' : code === 'EUR' ? '€' : code === 'USD' ? '$' : code === 'GBP' ? '£' : code
  const chargeDuration = (minutes: number | null | undefined) => {
    if (minutes == null || !Number.isFinite(minutes) || minutes < 0) return null
    const whole = Math.round(minutes), pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}`
  }
  const groupHeader = (key: string) => {
    if (key === 'unknown') return '日期待确认'
    const date = new Date(`${key}T12:00:00`)
    if (Number.isNaN(date.getTime())) return '日期待确认'
    const today = new Date(), pad = (n: number) => String(n).padStart(2, '0')
    const todayKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
    const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayKey = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`
    if (key === todayKey) return '今天'
    if (key === yesterdayKey) return '昨天'
    const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()]
    const monthDay = date.getFullYear() === today.getFullYear() ? `${date.getMonth() + 1}月${date.getDate()}日` : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
    return `${monthDay} · ${weekday}`
  }
  const chargeGroups = (() => {
    const map = new Map<string, Charge[]>()
    for (const item of visibleItems) {
      const key = civilDay(item.startDate) ?? 'unknown'
      map.set(key, [...(map.get(key) ?? []), item])
    }
    return [...map.entries()].sort((a, b) => a[0] === 'unknown' ? 1 : b[0] === 'unknown' ? -1 : b[0].localeCompare(a[0]))
  })()
  const navGeo = getAppNavGeometry()
  const detailVisible = Boolean(selected && selectedView && !isHistoryQuarantined(selected))
  const detailRecordKey = detailVisible && selected ? historyRowKey(selected) : null
  const hasDetailRecord = detailVisible && chargeGroups.some(([, rows]) => rows.some(row => historyRowKey(row) === detailRecordKey))
  const energyExplanation = (() => {
    if (!selected) return ''
    const evidence = selected.energy?.evidence?.battery_input
    const partial = selectedPartialEnergy != null ? `已采集电量覆盖 ${historyDetailDateTime(evidence?.observed_start_at)} 至 ${historyDetailDateTime(evidence?.observed_end_at)}，全程电量未知。` : ''
    const mode = selectedMode === 'dc' ? '直流充电不适用 AC 输入效率。' : selectedMode == null ? '充电模式未确认，无法判断 AC 输入效率。' : acEfficiency == null ? 'AC 输入效率缺少合格的同窗输入和电池电量数据。' : ''
    const input = inputNumber(selected) != null ? '' : detailReadState === 'failed' ? '详情读取失败，请重试后查看输入电量。' : detailReadState === 'loading' ? '详情正在读取，请稍候。' : '本次未取得输入电量记录，不能推断充电模式或补造数值。'
    return `${partial}${mode}${input}`
  })()
  const lastReportedPower = selectedEvidence?.summary.chargerPowerKw ?? selected?.chargerPowerKw
  const electricalExplanation = `${selected?.endDate && selected.isCharging !== true && lastReportedPower != null ? `末次报告功率 ${lastReportedPower} kW，充电结束时可能为0。` : ''}本次充电有效采样：功率 ${powerStats.count} 点、电压 ${voltageStats.count} 点、电流 ${currentStats.count} 点、温度 ${temperatureStats.count} 点。${detailReadState === 'failed' ? '详情读取失败，请重试。' : detailReadState === 'loaded' && temperatureStats.count === 0 ? '本次详情没有返回有效环境温度采样。' : ''}均值为有效样本算术平均值，缺失不补0。`
  const costExplanation = costState?.costProvenance === 'manual' ? '本机手动设置' : costState?.costProvenance === 'free' ? '免费（免费超级充电 · DC）' : costState?.costProvenance === 'actual' ? selectedView?.cost === 0 ? '服务端报告0费用' : '服务端账单报告' : costState?.costProvenance === 'estimate' ? `按 ${estimateBasis(costState)} 与${costState.partialEstimatedCost != null ? '已采集部分电量' : '合格电池充入量'}估算，不是实际账单` : costState?.reportedCost === 0 && selected?.source === 'teslamate_archive' ? 'TeslaMate 原始0表示未填，当前无合格估算' : '未知'
  const showHistoryPanels = Boolean(car || loading && readAppSession(Taro)?.userId)
  return (
    <View className={`page history-page charges-page ${appearance.className}`}>
      <View className={detailVisible ? "history-list-under-detail" : undefined}>
      <View className="history-page-header compact-page-header" style={{ minHeight: `${navGeo.headerTotalHeight}px`, paddingTop: `${navGeo.navBarTop}px`, paddingRight: `${navGeo.capsuleRightPadding}px` }}>
        {cars.length > 1 ? (
          <Picker mode="selector" range={cars.map(item => item.displayName || item.name || `车辆 ${item.stableId}`)} value={Math.max(0, cars.findIndex(item => item.stableId === car?.stableId))} onChange={selectCar}>
            <View className="status"><Text className="status-label">车辆</Text><Text className="status-value">{car?.displayName || '请选择车辆'}</Text></View>
          </Picker>
        ) : null}

      </View>

      {error && readAppSession(Taro) ? <Text className="error">{error}</Text> : null}
      {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
      {showHistoryPanels ? <HistoryIntervalSummary
        interval={summaryInterval}
        query={query}
        kind="charges"
        firstMetricAction={<InfoTip title="汇总" content={[summaryStatus, cacheWarning ? "在线数据已读取，但尚未保存到本机。" : null].filter(Boolean).join("；")} />}
        headerAction={car ? <HistoryRangePicker query={query} onChange={updateQuery} /> : <Text className="history-range-picker">读取范围…</Text>}
      /> : null}
      {showHistoryPanels ? <View className="history-charge-filter-row">
        <Picker disabled={!car} mode="selector" range={['充电类型', 'AC', 'DC']} value={chargeTypeFilter === 'all' ? 0 : chargeTypeFilter === 'ac' ? 1 : 2} onChange={event => setChargeTypeFilter((['all', 'ac', 'dc'] as const)[Number(event.detail.value)] || 'all')}>
          <View className="history-filter-dropdown">{chargeTypeFilter === 'all' ? '充电类型' : chargeTypeFilter.toUpperCase()} <Text className="history-range-chevron">▼</Text></View>
        </Picker>
        <Picker disabled={!car} mode="selector" range={['费用', '有金额', '金额未知']} value={costFilter === 'all' ? 0 : costFilter === 'has' ? 1 : 2} onChange={event => setCostFilter((['all', 'has', 'none'] as const)[Number(event.detail.value)] || 'all')}>
          <View className="history-filter-dropdown">{costFilter === 'all' ? '费用' : costFilter === 'has' ? '有金额' : '金额未知'} <Text className="history-range-chevron">▼</Text></View>
        </Picker>
        <Picker disabled={!car} mode="selector" range={locationOptions} value={Math.max(0, locationOptions.indexOf(selectedLocation || '位置'))} onChange={event => setSelectedLocation(Number(event.detail.value) === 0 ? null : locationOptions[Number(event.detail.value)] || null)}>
          <View className="history-filter-dropdown">{selectedLocation || '全部地点'} <Text className="history-range-chevron">▼</Text></View>
        </Picker>
        <Button className="history-view-recent" disabled={!car} onClick={() => {
          clearSecondaryFilters()
          const { startDate, endDate, relativeDays } = defaultChargeHistoryQuery()
          updateQuery({ startDate, endDate, relativeDays })
        }}>最近30天</Button>
        <Button className="history-more-toggle" disabled={!car} onClick={() => setFiltersExpanded(value => !value)}>{filtersExpanded ? '收起筛选' : '筛选'}</Button>
      </View> : null}
      {car ? <View className="history-controls charge-secondary-controls">
        <View className={`history-actions${filtersExpanded ? '' : ' history-actions-hidden'}`}>
          <Button className="button-secondary charge-short-toggle" onClick={() => setShowShortCharges(value => !value)}>{showShortCharges ? copy('charges.hideShort') : copy('charges.showShort')}</Button>
          <Picker mode="date" value={query.startDate} onChange={event => updateQuery(selectHistoryDate({ ...queryRef.current, endDate: queryRef.current.endDate || event.detail.value }, 'startDate', event.detail.value))}><View>开始日期：{query.startDate || copy('common.unlimited')}</View></Picker>
          <Picker mode="date" value={query.endDate} onChange={event => updateQuery(selectHistoryDate(queryRef.current, 'endDate', event.detail.value))}><View>结束日期：{query.endDate || copy('common.unlimited')}</View></Picker>
          <Button className="button" onClick={() => {
            clearSecondaryFilters()
            updateQuery(emptyHistoryQuery())
          }}>{copy('common.clearFilters')}</Button>
          <Button className="button" loading={loading} onClick={() => { void load() }}>{copy('common.refresh')}</Button>
        </View>
      </View> : null}
      {showHistoryPanels && heatmapCells.length ? <View className="card charge-month-chart">
        <View className="charge-heatmap-heading">
          <View className="visual-heading">
            <VisualIcon name="battery" />
            <Text className="section-title">按日充电量</Text>
          </View>
          <View className="charge-heatmap-legend">
            <Text>0</Text><View className="charge-heatmap-dot level-1" /><View className="charge-heatmap-dot level-2" /><View className="charge-heatmap-dot level-3" /><Text>60+</Text>
          </View>
        </View>
        <Text className="charge-heatmap-unit">最多 6 个可用月份 · 单位：度</Text>
        <CompactChargeHeatmap cells={heatmapCells} />
      </View> : null}
            {chargeStarting && !current ? (
        <View className="history-list">
          <View className="visual-heading"><VisualIcon name="energy" /><Text className="section-title">充电即将开始</Text></View>
          <Text className="muted">车辆已报告充电，充电会话尚未在历史接口中生成；正在以 4 秒间隔确认。</Text>
        </View>
      ) : null}
      {current && !isHistoryQuarantined(current) ? (
        <View className="history-list">
          <View className="visual-heading"><VisualIcon name="energy" /><Text className="section-title">正在充电</Text></View>
          <Text className="muted">{current.currentIsSnapshot ? '状态观测' : '开始'}：{historyDateTime(current.currentIsSnapshot ? current.currentObservedAt : current.startDate)} · 地点：{displayAddress(current.address)}</Text>
          <View className="metric-grid">
            <MetricValue label="已充入" value={current.currentEnergyAddedKwh ?? current.energyAddedKwh} unit="kWh" icon="battery" />
            <MetricValue label="当前电量" value={current.currentBatteryLevel} unit="%" icon="battery" />
            <MetricValue label="功率" value={current.chargerPowerKw} unit="kW" icon="energy" />
          </View>
        </View>
      ) : null}

      {!readAppSession(Taro) && loading ? <LoadingIndicator label="正在恢复会话…" /> : !readAppSession(Taro) ? (
        <View className="card empty-state"><VisualIcon name="account" /><Text className="section-title">等待特斯拉账号登录</Text><Text className="muted">请先在“更多”中登录特斯拉账号。</Text><Button className="button" onClick={() => Taro.switchTab({ url: '/pages/me/index' })}>前往登录与授权</Button></View>
      ) : trustedItems.length === 0 && !loading ? (
        <View className="card empty-state"><VisualIcon name="energy" /><Text className="section-title">暂无可展示的充电记录</Text><Text className="muted">{items.some(item => !isHistoryQuarantined(item)) && !showShortCharges ? '当前记录均为短充；可选择“显示短充”查看。' : '当前没有可展示的充电记录，空响应不会生成示例数据。'}</Text>
          {!offline && meta?.hasMore ? <Button className="button" loading={loadingMore} onClick={loadMore}>{copy('common.loadMore')}</Button> : null}
        </View>
      ) : (
        <View className="history-list charge-history-list">
          <Text className="section-title charge-history-heading">充电历史</Text>
          {loading && trustedItems.length === 0 ? <LoadingIndicator label="正在读取充电记录…" compact /> : null}
          {visibleItems.length === 0 && trustedItems.length > 0 ? <Text className="muted">{copy('history.noMatchedCharges')}</Text> : null}
          {chargeGroups.map(([key, rows]) => <View key={key} className="charge-group">
            <Text className="charge-group-header">{groupHeader(key)}</Text>
            <View className="charge-group-card">
              {rows.map((item, index) => {
                const mode = modeLabel(item)
                const dc = mode === copy('charges.dc')
                const energy = item.energyAddedKwh
                const partialEnergy = energy == null ? qualifiedPartialChargeInput(item) : null
                const energyText = energy != null && Number.isFinite(energy) && energy >= 0
                  ? `${item.energy?.quality === 'reported' ? '+' : '≈'}${energy.toFixed(1)} 度` : partialEnergy != null ? `${partialEnergy.toFixed(1)} 度` : null
                const cost = costLabel(item as CostedCharge)
                const estimateText = estimateBasis(item as CostedCharge)
                const inputText = inputNumber(item) != null ? `${inputLabel(item)}：${inputNumber(item)} kWh` : null
                const unitCost = item.cost != null && energy != null && energy > 0.05 ? item.cost / energy : null
                const symbol = currencySymbolFor(item.currencyCode || item.currency)
                const costText = typeof cost.value === 'string' ? cost.value
                  : cost.value != null && Number.isFinite(cost.value) ? `${symbol}${cost.value.toFixed(2)}` : null
                const costAria = typeof cost.value === 'string' ? `充电费用 ${cost.value}${cost.unit ? ` ${cost.unit}` : ''}`
                  : cost.value != null ? `充电费用 ${cost.value} ${cost.unit || ''}`.trim() : '充电费用 暂无数据'
                const duration = chargeDuration(item.durationMinutes)
                const editorialDate = historyEditorialDate(item.startDate, false)
                const timeStart = editorialDate.lastIndexOf(' · ')
                const dateLabel = timeStart < 0 ? editorialDate : editorialDate.slice(0, timeStart)
                const timeLabel = timeStart < 0 ? '' : editorialDate.slice(timeStart)
                return <View key={historyRowKey(item)} className="history-record" onClick={() => { void openDetail(item) }}>
                  {index > 0 ? <View className="charge-row-divider" /> : null}
                  <View className={`charge-row-icon${dc ? ' is-dc' : ''}`}><VisualIcon name={dc ? 'chargeDc' : 'metricChargeCount'} /></View>
                  <View className="history-charge-location">
                    <Text className="charge-row-address">{displayAddress(item.address)}</Text>
                    <Text className="charge-row-meta">{dateLabel}{timeLabel || duration ? <Text className="charge-row-time">{timeLabel}{duration ? ` · ${duration}` : ''}</Text> : null}</Text>
                    <View className="charge-row-mode-line">
                      <Text className={`history-charge-mode${mode === copy('charges.modeUnknown') ? ' history-charge-mode-unknown' : dc ? ' history-charge-mode-dc' : ' history-charge-mode-ac'}`}>{mode}</Text>
                      {unitCost != null ? <Text className="charge-row-unitprice"> · {symbol}{unitCost.toFixed(2)}/度</Text> : null}
                    </View>
                    {estimateText ? <Text style={{ display: 'none' }}>{estimateText}</Text> : null}
                    {inputText ? <Text style={{ display: 'none' }}>{inputText}</Text> : null}
                  </View>
                  <View className="charge-row-right">
                    {energyText ? <View className="charge-row-energy-wrap" ariaLabel={partialEnergy != null ? `已采集电量 ${partialEnergy.toFixed(1)} kWh` : `充电量 ${energy!.toFixed(1)} kWh`}>{partialEnergy != null ? <Text className="charge-row-partial-label">已采集</Text> : null}<Text className="charge-row-energy">{energyText}</Text></View> : null}
                    <View className="charge-row-soc-wrap" ariaLabel={`电量 ${formatSocRangeMetric(item.startBatteryLevel, item.endBatteryLevel).value} %`}><Text className="charge-row-soc">{formatSocRange(item.startBatteryLevel, item.endBatteryLevel)}</Text></View>
                    <View className="charge-row-cost-wrap" ariaLabel={costAria}>{costText ? <Text className="charge-row-cost">{costText}</Text> : null}</View>
                  </View>
                  <Text className="history-chevron">›</Text>
                  <HistoryRecordAction label={`充电 ${historyDetailDateTime(item.startDate)}`} onOpen={() => { void openDetail(item) }}
                    onBack={hasDetailRecord && detailRecordKey === historyRowKey(item) ? closeDetail : undefined}
                    headerTop={navGeo.navBarTop} headerHeight={navGeo.headerTotalHeight} />
                </View>
              })}
            </View>
          </View>)}
          {!offline && meta?.hasMore ? <Button className="button" loading={loadingMore} onClick={loadMore}>{copy('common.loadMore')}</Button> : null}
        </View>
      )}

      </View>
      {selected && selectedView && detailVisible ? (
        <ScrollView className="history-detail-overlay" scrollY scrollTop={detailScrollTop.current} onScroll={event => { detailScrollTop.current = event.detail.scrollTop }} style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%' }} ariaLabel="充电详情">
        <View className="history-detail-surface">
          <View className="history-detail-heading" style={{ paddingTop: `${navGeo.navBarTop}px`, paddingRight: `${navGeo.capsuleRightPadding}px`, minHeight: `${navGeo.headerTotalHeight}px` }}>{hasDetailRecord ? <View className="detail-back history-back-space">‹ 返回</View> : <Button className="detail-back" onClick={closeDetail}>‹ 返回</Button>}</View>
          {error ? <Text className="error">{error}</Text> : null}
          {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
          <View className="card charge-detail-intro"><View className="charge-detail-intro-heading"><Text className="section-title">位置与费用</Text><Text className={`charge-detail-mode-badge${modeLabel(selected) === copy('charges.modeUnknown') ? ' is-unknown' : modeLabel(selected) === copy('charges.dc') ? ' is-dc' : ' is-ac'}`}>{modeLabel(selected)}</Text></View><Text className="charge-detail-address">{displayAddress(selected.address)}</Text>
            <InfoTip title="充电位置" content={selected.locationInferred ? "位置根据同车相邻行程推断，未由本次充电直接上报。" : null} />
            <Text className="muted">开始 {historyDetailDateTime(selected.startDate)} · 结束 {historyDetailDateTime(selected.endDate)}</Text>
            {(() => {
              const socDelta = selected.startBatteryLevel != null && selected.endBatteryLevel != null
                ? selected.endBatteryLevel - selected.startBatteryLevel : null
              const reportedPower = selectedEvidence?.summary.chargerPowerKw ?? selected.chargerPowerKw
              return <View className="telemetry-metric-strip charge-detail-summary">
                <MetricValue label="SOC 变化" value={socDelta} {...missingMetric('SOC 变化', socDelta, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="%" digits={0} />
                <MetricValue label="充电时长" value={selected.durationMinutes} {...missingMetric('充电时长', selected.durationMinutes, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="分钟" digits={0} />
                {selected.endDate && selected.isCharging !== true ? <>
                  <MetricValue label="样本峰值功率" value={powerStats.max} {...missingMetric('样本峰值功率', powerStats.max)} unit="kW" digits={0} />
                  <MetricValue label="样本平均功率" value={powerStats.average} {...missingMetric('样本平均功率', powerStats.average)} unit="kW" digits={0} />
                </> : <>
                  <MetricValue label="末次功率" value={reportedPower} {...missingMetric('末次功率', reportedPower)} unit="kW" digits={0} />
                  <MetricValue label="样本峰值功率" value={powerStats.max} {...missingMetric('样本峰值功率', powerStats.max)} unit="kW" digits={0} />
                </>}
                <MetricValue label="充电费用" {...costLabel(selectedView)} {...missingMetric('充电费用', costLabel(selectedView).value, '本次未取得记录')} />
              </View>
            })()}
            <InfoTip title="费用" content={costExplanation} />
            {canEditCost ? <View className="history-detail-actions">
              <Button className="button button-secondary" onClick={() => void editCost(false)}>编辑本机费用</Button>
              {costState?.costProvenance === 'manual' ? <Button className="button button-secondary" onClick={() => void editCost(true)}>使用原始记录</Button> : null}
            </View> : null}
          </View>
          {detailCoordinate ? <View className="card charge-detail-map-card"><Text className="section-title">充电地点</Text>
            {selectedEvidence?.locationOmitted ? <Text className="muted">上次已知位置</Text> : null}
            {mapFailed ? <Text className="muted">地图暂时无法载入</Text> : <TaroMap key={detailReturned ? 'detail-location' : 'list-location'} className="charge-detail-map" latitude={detailCoordinate.latitude} longitude={detailCoordinate.longitude} scale={15} showLocation={false} markers={[{ id: 1, ...detailCoordinate, iconPath: '/assets/tabs/energy-selected.png', width: 24, height: 24 }]} onError={failCurrentMap} />}
            </View> : null}
          <View className="card detail-panel">
            <View className="detail-tabs history-date-chips">
              {([['battery', '电量'], ['power', '功率'], ['curves', '曲线']] as const).map(([key, label]) => <Button key={key} className={`history-chip detail-tab detail-tab-${key} ${detailTab === key ? 'history-chip-selected' : ''}`} onClick={() => setDetailTab(key)}>{label}</Button>)}
            </View>
            {detailTab === 'battery' ? <View key="battery" className="detail-tab-panel detail-tab-panel-battery">
          <View className="section-header-row"><Text className="section-title">电量</Text></View>
          <View className="telemetry-metric-strip metric-grid">
            <MetricValue label={selectedPartialEnergy != null ? '电池充入（已采集）' : '电池充入'} value={selected.energyAddedKwh ?? selectedPartialEnergy} {...missingMetric(selectedPartialEnergy != null ? '电池充入（已采集）' : '电池充入', selected.energyAddedKwh ?? selectedPartialEnergy, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="kWh" icon="battery" />
            <MetricValue label={inputLabel(selected)} value={inputNumber(selected)} unit="kWh" icon="energy" {...missingMetric(inputLabel(selected), inputNumber(selected), detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} />
            {selectedMode === 'ac' || acEfficiency != null ? <MetricValue label="AC输入效率" value={acEfficiency} {...missingMetric('AC输入效率', acEfficiency, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="%" /> : null}
          </View>
          <InfoTip title="电量" content={energyExplanation} />
          <Text className="section-title">电池</Text>
          {selected.startBatteryLevel != null || selected.endBatteryLevel != null ? <View className="telemetry-metric-strip metric-grid">
            <MetricValue label="起始SOC" value={selected.startBatteryLevel} {...missingMetric('起始SOC', selected.startBatteryLevel, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="%" />
            <MetricValue label="结束SOC" value={selected.endBatteryLevel} {...missingMetric('结束SOC', selected.endBatteryLevel, detailReadState === 'loaded' ? '本次未取得记录' : detailMissing)} unit="%" />
          </View> : <Text className="muted detail-empty-line">本次记录未提供起止电量。</Text>}
            </View> : null}
            {detailTab === 'power' ? <View key="power" className="detail-tab-panel detail-tab-panel-power">
          <View className="section-header-row"><Text className="section-title">功率</Text></View>
          {(() => {
            const reportPower = selectedEvidence?.summary.chargerPowerKw ?? selected.chargerPowerKw ?? null
            return <View className="telemetry-metric-strip metric-grid">
              <MetricValue label="报告功率" value={reportPower} {...missingMetric('报告功率', reportPower)} unit="kW" />
              <MetricValue label="样本平均功率" value={powerStats.average} {...missingMetric('样本平均功率', powerStats.average)} unit="kW" />
              <MetricValue label="样本最高功率" value={powerStats.max} {...missingMetric('样本最高功率', powerStats.max)} unit="kW" />
              <MetricValue label="样本最低功率" value={powerStats.min} {...missingMetric('样本最低功率', powerStats.min)} unit="kW" />
            </View>
          })()}
          {(() => {
            const allowReported = selected.energy?.chargeMode === 'ac' && qualifiedAcEnergyBalance(selected) != null
            const reportVoltage = allowReported ? selectedEvidence?.summary.chargerVoltageV ?? null : null
            const reportCurrent = allowReported ? selectedEvidence?.summary.currentA ?? null : null
            const hasVoltage = reportVoltage != null || voltageStats.count > 0
            const hasCurrent = reportCurrent != null || currentStats.count > 0
            if (!hasVoltage && !hasCurrent && !(selectedMode === 'ac' && acInputCurrentStats.count) && !packVoltageStats.count && !packCurrentStats.count) return null
            return <>
              <Text className="section-title">电压与电流</Text>
              <View className="telemetry-metric-strip metric-grid">
                {hasVoltage ? <>
                  {reportVoltage != null ? <MetricValue label="报告电压" value={reportVoltage} unit="V" /> : null}
                  {voltageStats.count > 0 ? <MetricValue label="样本平均电压" value={voltageStats.average} unit="V" /> : null}
                </> : null}
                {hasCurrent ? <>
                  {reportCurrent != null ? <MetricValue label="报告电流" value={reportCurrent} unit="A" /> : null}
                  {currentStats.count > 0 ? <MetricValue label="样本平均电流" value={currentStats.average} unit="A" /> : null}
                </> : null}
                {selectedMode === 'ac' && acInputCurrentStats.count ? <MetricValue label="AC输入电流均值" value={acInputCurrentStats.average} unit="A" /> : null}
                {packVoltageStats.count ? <MetricValue label="电池包电压均值" value={packVoltageStats.average} unit="V" /> : null}
                {packCurrentStats.count ? <MetricValue label="电池包电流均值" value={packCurrentStats.average} unit="A" /> : null}
              </View>
            </>
          })()}
          {(() => {
            const reportTemp = selectedEvidence?.summary.outsideTempC ?? null
            return <>
              <Text className="section-title">温度</Text>
              <View className="telemetry-metric-strip metric-grid">
                <MetricValue label="报告环境温度" value={reportTemp} {...missingMetric('报告环境温度', reportTemp)} unavailableLabel="—" unit="°C" />
                <MetricValue label="样本平均温度" value={temperatureStats.average} {...missingMetric('样本平均温度', temperatureStats.average)} unavailableLabel="—" unit="°C" />
                <MetricValue label="样本最高温度" value={temperatureStats.max} {...missingMetric('样本最高温度', temperatureStats.max)} unavailableLabel="—" unit="°C" />
                <MetricValue label="样本最低温度" value={temperatureStats.min} {...missingMetric('样本最低温度', temperatureStats.min)} unavailableLabel="—" unit="°C" />
              </View>
            </>
          })()}
            <InfoTip title="采样" content={electricalExplanation} />
            </View> : null}
            {detailTab === 'curves' ? <View key="curves" className="detail-tab-panel detail-tab-panel-curves">
          <InfoTip title="曲线" content="曲线只绘制有有效采样的通道；缺失采样不补0，也不从功率或电压反推充入电量。" />
          {(() => {
            const points = selectedEvidence?.points ?? []
            const socPoints = points.filter(point => point.batteryLevel != null && Number.isFinite(point.batteryLevel))
            const curveCount = (socPoints.length > 0 ? 1 : 0) + (powerStats.count > 0 ? 1 : 0) +
              (voltageStats.count > 0 ? 1 : 0) + (currentStats.count > 0 ? 1 : 0) + (temperatureStats.count > 0 ? 1 : 0) +
              (selectedMode === 'ac' && acInputCurrentStats.count > 0 ? 1 : 0) + (packVoltageStats.count > 0 ? 1 : 0) + (packCurrentStats.count > 0 ? 1 : 0)
            const hasConflicts = points.some(point => point.sourceConflict)
            if (!selectedEvidence || curveCount === 0) return <>
              {hasConflicts ? <InfoTip title="采样" content="部分采样存在来源或数值冲突，已排除并断开曲线。" /> : null}
              <Text className="muted detail-empty-line">本次响应没有可绘制的曲线采样。</Text>
            </>
            return <>
              {hasConflicts ? <InfoTip title="采样" content="部分采样存在来源或数值冲突，已排除并断开曲线。" /> : null}
              {detailTab === 'curves' && socPoints.length > 0 ? <EvidenceCurve id="charge-detail-soc" title="充电电量变化" unit="%" points={selectedEvidence.points} valueOf={point => point.batteryLevel} provenanceOf={point => chargeCurveProvenance(point, 'batteryLevel')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && powerStats.count > 0 ? <EvidenceCurve id="charge-detail-power" title="充电功率" unit="kW" points={selectedEvidence.points} valueOf={point => point.powerKw} provenanceOf={point => chargeCurveProvenance(point, 'powerKw')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && voltageStats.count > 0 ? <EvidenceCurve id="charge-detail-voltage" title="充电电压" unit="V" points={selectedEvidence.points} valueOf={point => point.voltageV} provenanceOf={point => chargeCurveProvenance(point, 'voltageV')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && currentStats.count > 0 ? <EvidenceCurve id="charge-detail-current" title="充电电流" unit="A" points={selectedEvidence.points} valueOf={point => point.currentA} provenanceOf={point => chargeCurveProvenance(point, 'currentA')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && selectedMode === 'ac' && acInputCurrentStats.count > 0 ? <EvidenceCurve id="charge-detail-acInputCurrentA" title="AC输入电流" unit="A" points={selectedEvidence.points} valueOf={point => point.acInputCurrentA} provenanceOf={point => chargeCurveProvenance(point, 'acInputCurrentA')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && packVoltageStats.count > 0 ? <EvidenceCurve id="charge-detail-packVoltageV" title="电池包电压" unit="V" points={selectedEvidence.points} valueOf={point => point.packVoltageV} provenanceOf={point => chargeCurveProvenance(point, 'packVoltageV')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && packCurrentStats.count > 0 ? <EvidenceCurve id="charge-detail-packCurrentA" title="电池包电流" unit="A" points={selectedEvidence.points} valueOf={point => point.packCurrentA} provenanceOf={point => chargeCurveProvenance(point, 'packCurrentA')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
              {detailTab === 'curves' && temperatureStats.count > 0 ? <EvidenceCurve id="charge-detail-temperature" title="环境温度" unit="°C" points={selectedEvidence.points} valueOf={point => point.temperatureC} provenanceOf={point => chargeCurveProvenance(point, 'temperatureC')} forceDisconnected={selectedEvidence.hasUnplaceableSamples} selected={curveSampleIndex} onSelect={selectCurveSample} isCurrent={() => detailContext.current?.row === selected} /> : null}
            </>
          })()}
            </View> : null}
          </View>
        </View>
        </ScrollView>
      ) : null}
      {error && !readAppSession(Taro) ? <Text className="error">{error}</Text> : null}
    </View>
  )
}
