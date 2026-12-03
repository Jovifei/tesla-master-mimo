import { driveConsumptionPoints } from '../../domain/drive_consumption'
import InfoTip from '../../components/InfoTip'
import { useAppearance } from '../../services/appearance'
import { Button, Canvas, Picker, Slider, Text, View } from '@tarojs/components'
import Taro, { useDidHide, useDidShow, useRouter, useUnload } from '@tarojs/taro'
import { useEffect, useRef, useState } from 'react'
import MetricValue, { displayNumber, peakSpeedKmh } from '../../components/MetricValue'
import HistoryDateChips from '../../components/HistoryDateChips'
import LoadingIndicator from '../../components/LoadingIndicator'
import EvidenceCurve, { chargeCurveProvenance, initialChargeCurveIndex } from '../../components/EvidenceCurve'
import SectionHeading from '../../components/SectionHeading'
import SubpageHeader from '../../components/SubpageHeader'
import { analysisDay, analysisGroups, analysisKind, analysisTitles, buildParkedWindows, calendarCells, distanceCurveEstimates, efficiencyDistribution, efficiencySpeedGroups, selectCurveSamples } from '../../domain/analysis'
import { isAppDriveAnalysisEligible } from '../../domain/app_history_projection'
import { aggregateDriveHistory, coveredTotal, historyRowKey, isHistoryIdentityAmbiguous, isHistoryQuarantined, mergeHistoryByKey, sameHistoryIdentity, sortHistoryByStartDate } from '../../domain/history'
import { acceptHistoryDetail } from '../../domain/history_controller'
import { emptyHistoryQuery, filterHistory, historyDateTime, historyDetailDateTime, normalizeHistoryQuery, selectHistoryDate, type HistoryQuery } from '../../domain/history_query'
import { sourceLabel } from '../../domain/data_labels'
import { toChineseDisplayAddress } from '../../domain/address_display'
import { analysisApi, driveSensorPoints } from '../../services/analysis_api'
import { createParkedProofVerifier, parkedProofKey } from '../../services/parked_proof'
import type { ChargeEvidence, DriveEvidence, ParkedDetail } from '../../services/analysis_types'
import { ApiError, ensureWechatSession, getApiOrigin, getApiSessionGeneration, matelinkApi } from '../../services/api'
import { readAppSession } from '../../services/session'
import { MOCK_FIXTURE_ENABLED } from '../../services/mock_fixture'
import { useSessionRecoveryReload } from '../../services/use_session_recovery'
import { readCarsCache } from '../../services/cars_cache'
import { historyCacheKey, readHistoryCache, writeHistoryCache } from '../../services/history_cache'
import { chargeEstimatePrice, overlayChargeCosts, type CostedCharge } from '../../services/charge_cost'
import { carSelectionStorageKey, type Car, type Charge, type Drive } from '../../services/types'
import './index.scss'

type HistoryStatus = { drivesComplete: boolean; chargesComplete: boolean; offline: boolean; cached: boolean; reason: string | null }
const initialStatus: HistoryStatus = { drivesComplete: false, chargesComplete: false, offline: false, cached: false, reason: null }
const known = (value: number | null | undefined) => value != null && Number.isFinite(value) ? value : null
const shown = (value: number | null | undefined, unit = '') => known(value) == null ? '暂无数据' : `${displayNumber(value!, 2)}${unit ? ` ${unit}` : ''}`
const parkedDelta = (detail: ParkedDetail | null | undefined) => detail?.startBatteryLevel != null && detail.endBatteryLevel != null
  ? detail.endBatteryLevel - detail.startBatteryLevel : detail?.batteryDelta ?? null
const costSource = (row: CostedCharge) => row.costProvenance === 'manual' ? '本机手动金额' : row.costProvenance === 'actual' ? '上游实际金额' : row.costProvenance === 'estimate' ? '按默认电价估算' : '费用未知'
const costValue = (row: CostedCharge) => row.costProvenance === 'estimate' && row.cost != null ? `≈${row.cost.toFixed(2)}` : row.cost
const displayPlace = (value: string | null | undefined) => (value ? toChineseDisplayAddress(value) : null) || '区域未识别'

function GroupBars({ title, groups, metric = 'distance' }: { title: string; groups: ReturnType<typeof analysisGroups>; metric?: 'distance' | 'efficiency' }) {
  const shownGroups = groups.slice(-31), unit = metric === 'distance' ? 'km' : 'kWh/100km'
  const max = Math.max(0, ...shownGroups.map(group => Math.abs(group[metric].value ?? 0)))
  return <View className="card analysis-bars"><Text className="section-title">{title}</Text>
    <Text className="muted">当前读取范围内最近 {shownGroups.length} 个有记录区间；未知日期不放入图表。</Text>
    {shownGroups.length ? shownGroups.map(group => <View key={group.key} className="analysis-bar-row">
      <Text>{group.key}</Text><View className="analysis-bar-track">{group[metric].value == null ? null : <View className={`analysis-bar ${group[metric].value! < 0 ? 'analysis-bar-negative' : ''}`} style={{ width: max ? `${Math.abs(group[metric].value!) / max * 100}%` : '0%' }} />}</View>
      <Text>{shown(group[metric].value, unit)}</Text>
    </View>) : <Text className="muted">暂无带合格日期的数据。</Text>}
  </View>
}

export default function AnalysisPage() {
  const appearance = useAppearance()
  const params = useRouter().params, kind = analysisKind(params.kind)
  const needsDrives = kind !== 'chargeCurves'
  const needsCharges = !['efficiency', 'curves'].includes(kind)
  const targetDay = normalizeHistoryQuery({ startDate: params.day }).startDate
  const [cars, setCars] = useState<Car[]>([]), [car, setCar] = useState<Car | null>(null)
  const [drives, setDrives] = useState<Drive[]>([]), [charges, setCharges] = useState<Charge[]>([])
  const [parkingDrives, setParkingDrives] = useState<Drive[]>([])
  const [parkingProofs, setParkingProofs] = useState<Set<string>>(() => new Set()), [parkingLimit, setParkingLimit] = useState(30), [checkingParking, setCheckingParking] = useState(false)
  const [status, setStatus] = useState<HistoryStatus>(initialStatus), [loading, setLoading] = useState(false), [error, setError] = useState<string | null>(null)
  const [cacheSaveFailed, setCacheSaveFailed] = useState(false)
  const [query, setQuery] = useState<HistoryQuery>(emptyHistoryQuery())
  const [year, setYear] = useState<string | null>(targetDay ? targetDay.slice(0, 4) : null), [month, setMonth] = useState<string | null>(targetDay ? targetDay.slice(0, 7) : null), [day, setDay] = useState<string | null>(targetDay || null)
  const [eventKind, setEventKind] = useState<'all' | 'drive' | 'charge' | 'parked'>('all')
  const [evidence, setEvidence] = useState<DriveEvidence | null>(null), [parked, setParked] = useState<ParkedDetail | null>(null), [standby, setStandby] = useState<ParkedDetail[]>([])
  const [chargeEvidence, setChargeEvidence] = useState<ChargeEvidence | null>(null)
  const [chargeDetail, setChargeDetail] = useState<Charge | null>(null), [detailLoading, setDetailLoading] = useState(false)
  const [detailQuarantined, setDetailQuarantined] = useState(false)
  const [sampleIndex, setSampleIndex] = useState(0), [recordCategory, setRecordCategory] = useState<'distance' | 'duration' | 'energy' | 'charge'>('distance')
  const [curveTab, setCurveTab] = useState<'speed' | 'distance' | 'power' | 'consumption' | 'soc' | 'elevation'>('speed')
  const [chargeCurveTab, setChargeCurveTab] = useState<'soc' | 'power' | 'voltage' | 'current' | 'temperature'>('soc')
  useEffect(() => {
    const points = evidence?.points ?? []
    if (!points.length) return
    const has = (value: (point: (typeof points)[number]) => number | null | undefined) =>
      points.some(point => { const current = value(point); return current != null && Number.isFinite(current) })
    setCurveTab(has(point => point.speedKmh) ? 'speed' : has(point => point.powerKw) ? 'power' : has(point => point.batteryLevel) ? 'soc' : has(point => point.elevationM) ? 'elevation' : 'speed')
  }, [evidence])
  const [efficiencyShown, setEfficiencyShown] = useState(10)
  const [efficiencyTab, setEfficiencyTab] = useState<'overview' | 'distribution' | 'records'>('overview')
  const evidenceEpoch = useRef<number | null>(null)
  const requestEpoch = useRef(0), detailEpoch = useRef(0), selectedStable = useRef<string | null>(null), pageVisible = useRef(false)
  const owner = useRef<{ user: string; origin: string; generation: number; epoch: number } | null>(null)
  const drivesRef = useRef<Drive[]>([]), chargesRef = useRef<Charge[]>([])
  const parkingVerifier = useRef<ReturnType<typeof createParkedProofVerifier> | null>(null)
  const current = () => {
    try { const token = owner.current; return Boolean(token && token.epoch === requestEpoch.current && token.generation === getApiSessionGeneration() && token.origin === getApiOrigin() && token.user === readAppSession(Taro)?.userId) } catch { return false }
  }
  const invalidate = () => { requestEpoch.current++; detailEpoch.current++; owner.current = null; setLoading(false); setDetailLoading(false) }
  const clear = () => { setCars([]); setCar(null); setDrives([]); setCharges([]); setParkingDrives([]); setParkingProofs(new Set()); setParkingLimit(30); setCheckingParking(false); parkingVerifier.current = null; drivesRef.current = []; chargesRef.current = []; setEvidence(null); setChargeEvidence(null); setDetailQuarantined(false); evidenceEpoch.current = null; setSampleIndex(0); setParked(null); setStandby([]); setChargeDetail(null); setStatus(initialStatus) }
  const updateQuery = (patch: Partial<HistoryQuery>) => setQuery(previous => normalizeHistoryQuery({ ...previous, ...patch }))
  const load = async () => {
    invalidate(); clear(); setError(null); setCacheSaveFailed(false)
    const epoch = requestEpoch.current
    setLoading(true)
    await ensureWechatSession()
    if (epoch !== requestEpoch.current) return
    const session = readAppSession(Taro)
    if (!session?.userId) { setLoading(false); setError('请先在“更多”中完成特斯拉账号登录'); return }
    let origin: string
    try { origin = getApiOrigin() } catch { setLoading(false); setError('无法验证当前服务地址'); return }
    owner.current = { user: session.userId, origin, generation: getApiSessionGeneration(), epoch }
    const active = () => requestEpoch.current === epoch && current()
    setLoading(true)
    setDetailLoading(Boolean(kind === 'curves' && params.id || kind === 'chargeCurves' && params.chargeId))
    const restore = (vehicle: Car) => {
      const driveRows = needsDrives ? readHistoryCache<Drive>(Taro, historyCacheKey('drives', session.userId!, vehicle.stableId, origin)) : []
      const chargeRows = needsCharges ? readHistoryCache<Charge>(Taro, historyCacheKey('charges', session.userId!, vehicle.stableId, origin)) : []
      drivesRef.current = driveRows; chargesRef.current = chargeRows; setDrives(driveRows); setCharges(chargeRows)
      setStatus({ ...initialStatus, offline: true, cached: true, reason: 'cached' })
      if (driveRows.length || chargeRows.length) setLoading(false)
    }
    try {
      const cachedCars = readCarsCache(Taro, session.userId, origin)
      const stored = selectedStable.current ?? String(Taro.getStorageSync(carSelectionStorageKey(session.userId)) ?? '')
      const cachedCar = cachedCars.find(item => item.stableId === stored) ?? cachedCars[0]
      if (cachedCar && active()) { setCars(cachedCars); setCar(cachedCar); restore(cachedCar) }
    } catch { /* Scoped cached data remains optional and grants no online vehicle authority. */ }
    try {
      const vehicles = await matelinkApi.getCars()
      if (!active()) return
      setCars(vehicles)
      const stored = selectedStable.current ?? String(Taro.getStorageSync(carSelectionStorageKey(session.userId)) ?? '')
      const selected = vehicles.find(item => item.stableId === stored) ?? vehicles[0]
      if (!selected) { clear(); setDetailLoading(false); setError('当前账号尚未绑定车辆'); return }
      setCar(selected); selectedStable.current = selected.stableId
      parkingVerifier.current = createParkedProofVerifier(selected, active)
      try { Taro.setStorageSync(carSelectionStorageKey(session.userId), selected.stableId) } catch { /* online use remains available */ }
      restore(selected)
      if (kind === 'curves' && params.id) {
        setDetailLoading(true)
        void analysisApi.getDriveEvidence(selected, params.id, { isCurrent: active }).then(detail => {
          if (!active()) return
          if (isHistoryQuarantined(detail.drive)) { setEvidence(null); setDetailQuarantined(true); setError('该行程当前被隔离，未展示采样或统计。') }
          else { setDetailQuarantined(false); evidenceEpoch.current = epoch; setEvidence(detail) }
        }).catch(reason => { if (active()) setError(reason instanceof ApiError ? reason.message : '无法读取当前行程曲线') })
          .finally(() => { if (active()) setDetailLoading(false) })
      }
      if (kind === 'chargeCurves' && params.chargeId) {
        setDetailLoading(true)
        void analysisApi.getChargeEvidence(selected, params.chargeId, { isCurrent: active }).then(detail => {
          if (!active()) return
          if (isHistoryQuarantined(detail.charge)) { setChargeEvidence(null); setError('该充电记录当前被隔离，未展示采样或统计。') }
          else { evidenceEpoch.current = epoch; setChargeEvidence(detail); setSampleIndex(initialChargeCurveIndex(detail.points)) }
        }).catch(reason => { if (active()) setError(reason instanceof ApiError ? reason.message : '当前充电采样暂时不可用。') })
          .finally(() => { if (active()) setDetailLoading(false) })
      }
      const results = await Promise.allSettled([
        needsDrives ? analysisApi.getHistory(selected, 'drives', { isCurrent: active }) : Promise.resolve(null),
        needsCharges ? analysisApi.getHistory(selected, 'charges', { isCurrent: active }) : Promise.resolve(null),
      ])
      if (!active()) return
      const remoteDrives = results[0], remoteCharges = results[1]
      const dkey = historyCacheKey('drives', session.userId, selected.stableId, origin), ckey = historyCacheKey('charges', session.userId, selected.stableId, origin)
      const oldDrives = needsDrives ? readHistoryCache<Drive>(Taro, dkey) : []
      const oldCharges = needsCharges ? readHistoryCache<Charge>(Taro, ckey) : []
      const remoteD = remoteDrives.status === 'fulfilled' ? remoteDrives.value : null
      const remoteC = remoteCharges.status === 'fulfilled' ? remoteCharges.value : null
      const currentDrives = oldDrives.filter(old => !remoteD?.items.some(row => row.id === old.id && !sameHistoryIdentity(old, row)))
      const dr = remoteD ? mergeHistoryByKey(currentDrives, remoteD.items, historyRowKey).items : oldDrives
      const currentCharges = oldCharges.filter(old => !remoteC?.items.some(row => row.id === old.id && !sameHistoryIdentity(old, row)))
      const ch = remoteC ? mergeHistoryByKey(currentCharges, remoteC.items, historyRowKey).items : oldCharges
      const retainedD = oldDrives.some(old => !remoteD?.items.some(row => sameHistoryIdentity(old, row)))
      const retainedC = oldCharges.some(old => !remoteC?.items.some(row => sameHistoryIdentity(old, row)))
      drivesRef.current = dr; chargesRef.current = ch; setDrives(dr); setCharges(ch)
      setParkingDrives(remoteD?.complete ? remoteD.items : [])
      let saved = true
      if (remoteD) saved = writeHistoryCache(Taro, dkey, dr) && saved
      if (remoteC) saved = writeHistoryCache(Taro, ckey, ch) && saved
      setStatus({ drivesComplete: !needsDrives || Boolean(remoteD?.complete && !retainedD),
        chargesComplete: !needsCharges || Boolean(remoteC?.complete && !retainedC),
        offline: false, cached: retainedD || retainedC || remoteDrives.status === 'rejected' || remoteCharges.status === 'rejected',
        reason: remoteDrives.status === 'rejected' || remoteCharges.status === 'rejected' ? 'request_failed'
          : retainedD || retainedC ? 'cached' : remoteD?.reason ?? remoteC?.reason ?? null })
      setCacheSaveFailed(!saved)
      if (kind === 'timeline' && params.chargeId) {
        try {
          const detail = await matelinkApi.getChargeDetail(selected.id, params.chargeId, selected)
          if (active()) {
            if (detail && !isHistoryQuarantined(detail)) {
              setChargeDetail(detail)
              writeHistoryCache(Taro, ckey, mergeHistoryByKey(mergeHistoryByKey(oldCharges, ch, historyRowKey).items, [detail], historyRowKey).items)
            } else setError('当前充电详情尚无可验证记录。')
          }
        } catch (reason) { if (active()) setError(reason instanceof ApiError ? reason.message : '当前充电详情暂时不可用。') }
      }
      if (kind === 'parked' && params.olderId && params.newerId) {
        const candidate = remoteD?.complete
          ? buildParkedWindows(remoteD.items, ch, Boolean(remoteC?.complete && !retainedC))
            .find(row => row.olderId === params.olderId && row.newerId === params.newerId) : undefined
        const verifier = parkingVerifier.current
        if (candidate && verifier) {
          const confirmed = await verifier.verify([candidate])
          if (active()) {
            const detail = confirmed.has(parkedProofKey(candidate)) ? verifier.get(candidate) : null
            setParked(detail)
            if (!detail) setError('驻车边界未能核验，暂不展示详情。')
          }
        } else if (active()) setError('驻车边界未能核验，暂不展示详情。')
      }
      if (kind === 'vampire') {
        try { const result = await analysisApi.getStandby(selected, { isCurrent: active }); if (active()) setStandby(result.windows) }
        catch { if (active()) setError('服务端驻车采样暂时不可用；相邻行程窗口不代表合格损耗。') }
      }
    } catch (reason) {
      if (!active()) return
      setDetailLoading(false)
      const cachedCars = readCarsCache(Taro, session.userId, origin)
      setCars(cachedCars)
      const stored = selectedStable.current ?? String(Taro.getStorageSync(carSelectionStorageKey(session.userId)) ?? '')
      const selected = cachedCars.find(item => item.stableId === stored) ?? cachedCars[0] ?? null
      setCar(selected)
      if (selected) restore(selected)
      setError(reason instanceof ApiError ? reason.message : '在线车辆验证失败，仅可查看当前账号本机缓存。')
    } finally {
      if (active()) setLoading(false)
      else if (requestEpoch.current === epoch) { setLoading(false); clear(); setError('会话或服务地址已变化，请重新验证登录。') }
    }
  }
  useSessionRecoveryReload(() => { if (pageVisible.current) void load() })
  useDidShow(() => { pageVisible.current = true; void load() })
  useDidHide(() => { pageVisible.current = false; invalidate() })
  useUnload(() => { pageVisible.current = false; invalidate() })
  const navigateDrive = (row: Drive) => { void Taro.navigateTo({ url: `/pages/analysis/index?kind=curves&id=${encodeURIComponent(row.id)}` }) }
  const navigateParked = (olderId: string, newerId: string) => { void Taro.navigateTo({ url: `/pages/analysis/index?kind=parked&olderId=${encodeURIComponent(olderId)}&newerId=${encodeURIComponent(newerId)}` }) }
  const openCharge = async (row: Charge) => {
    const canonical = chargesRef.current.find(item => item.id === row.id && sameHistoryIdentity(item, row))
    if (!canonical) return
    setChargeDetail(canonical)
    if (status.offline || !car || car.remoteVerified === false || !current()) return
    const sequence = ++detailEpoch.current
    try {
      const result = await matelinkApi.getChargeDetail(car.id, row.id, car)
      if (!current() || sequence !== detailEpoch.current || !result) return
      const state = acceptHistoryDetail({ pages: [], items: chargesRef.current, page: 0 }, canonical, result)
      if (state.items === chargesRef.current) return
      chargesRef.current = state.items; setCharges(state.items); setChargeDetail(state.items.find(item => sameHistoryIdentity(item, result)) ?? null)
      const token = owner.current
      if (token) writeHistoryCache(Taro, historyCacheKey('charges', token.user, car.stableId, token.origin), state.items)
    } catch (reason) { if (current() && sequence === detailEpoch.current) setError(reason instanceof ApiError ? reason.message : '充电详情暂时不可用') }
    finally { if (sequence === detailEpoch.current && !current()) { invalidate(); clear(); setError('会话或服务地址已变化，请重新验证登录。') } }
  }
  const costScope = owner.current && car ? { userId: owner.current.user, origin: owner.current.origin, stableId: car.stableId } : null
  const displayCharges = costScope ? overlayChargeCosts(Taro, costScope, charges, chargeEstimatePrice(Taro, costScope)) : []
  const displayedChargeDetail = chargeDetail && costScope ? overlayChargeCosts(Taro, costScope, [chargeDetail], chargeEstimatePrice(Taro, costScope))[0] : null
  const displayedCurveCharge = chargeEvidence?.charge && costScope ? overlayChargeCosts(Taro, costScope, [chargeEvidence.charge], chargeEstimatePrice(Taro, costScope))[0] : null
  const visibleDrives = filterHistory(drives, query), visibleCharges = filterHistory(displayCharges, query)
  // The App's efficiency consumer uses qualified history; its mileage and timeline consumers use their own projections.
  const efficiencyDrives = visibleDrives.filter(isAppDriveAnalysisEligible)
  const driveCount = status.drivesComplete || drives.length ? visibleDrives.length : null
  const chargeCount = status.chargesComplete || charges.length ? visibleCharges.length : null
  const totals = aggregateDriveHistory(visibleDrives), efficiencyTotals = aggregateDriveHistory(efficiencyDrives)
  const distribution = efficiencyDistribution(efficiencyDrives)
  const yearly = analysisGroups(visibleDrives, 'year'), monthly = analysisGroups(visibleDrives, 'month')
  const yearsWithDistance = yearly.filter(group => group.distance.known > 0)
  const averageAnnualDistance = yearsWithDistance.length ? known(yearsWithDistance.reduce((sum, group) => sum + group.distance.value!, 0) / yearsWithDistance.length) : null
  const efficiencyMonthly = analysisGroups(efficiencyDrives, 'month')
  const parkingCandidates = buildParkedWindows(parkingDrives, charges, status.chargesComplete).filter(window => filterHistory([{ startDate: window.startDate }], { ...query, minDistanceKm: 0 }).length > 0)
  const parkingSignature = JSON.stringify(parkingCandidates)
  useEffect(() => {
    let cancelled = false
    const verifier = parkingVerifier.current
    const candidates = ['timeline', 'vampire', 'parked'].includes(kind) ? parkingCandidates.slice(0, parkingLimit) : []
    setParkingProofs(new Set()); setCheckingParking(Boolean(verifier && candidates.length))
    if (!verifier || !candidates.length) return
    void verifier.verify(candidates, key => {
      if (!cancelled && parkingVerifier.current === verifier) setParkingProofs(previous => new Set([...previous, key]))
    }).then(keys => { if (!cancelled && parkingVerifier.current === verifier) setParkingProofs(keys) })
      .finally(() => { if (!cancelled && parkingVerifier.current === verifier) setCheckingParking(false) })
    return () => { cancelled = true }
  }, [kind, car?.stableId, parkingSignature, parkingLimit])
  const windows = parkingCandidates.filter(window => parkingProofs.has(parkedProofKey(window))).map(window => {
    const detail = parkingVerifier.current?.get(window)
    return { ...window, startSoc: detail?.startBatteryLevel ?? null, endSoc: detail?.endBatteryLevel ?? null, socDelta: parkedDelta(detail),
      chargeOverlap: window.chargeOverlap || Boolean(detail?.linkedChargeId), chargeCoverageComplete: window.chargeTimesValid && detail?.chargeSessionsComplete === true }
  })
  const eligibleWindows = windows.filter(window => !window.chargeOverlap && window.chargeCoverageComplete)
  const selectedWindow = windows.find(window => window.olderId === params.olderId && window.newerId === params.newerId)
  const events = sortHistoryByStartDate([...visibleDrives.map(row => ({ kind: 'drive' as const, startDate: row.startDate, row })), ...visibleCharges.map(row => ({ kind: 'charge' as const, startDate: row.startDate, row })),
    ...windows.map(row => ({ kind: 'parked' as const, startDate: row.startDate, row }))])
    .filter(event => eventKind === 'all' || event.kind === eventKind)
  const moneyCurrencies = [...new Set(visibleCharges.filter(row => known(row.cost) != null && row.currency).map(row => row.currency!))]
  const sources = [...new Set([...visibleDrives, ...visibleCharges].map(row => sourceLabel(row.source)))]
  const chargeEnergy = coveredTotal(visibleCharges, row => row.energyAddedKwh != null && row.energyAddedKwh >= 0 ? row.energyAddedKwh : null)
  const standbyEligible = standby.filter(row => row.linkedChargeId == null && row.startDate && row.endDate && filterHistory([{ startDate: row.startDate }], { ...query, minDistanceKm: 0 }).length)
  const standbyEnergy = coveredTotal(standbyEligible, row => row.energyKwh)
  const standbySoc = coveredTotal(standbyEligible, row => row.batteryDelta)
  const qualifiedHours = standbyEligible.filter(row => row.energyKwh != null && row.startDate && row.endDate && Date.parse(row.endDate) > Date.parse(row.startDate))
    .reduce((sum, row) => sum + (Date.parse(row.endDate!) - Date.parse(row.startDate!)) / 3600000, 0)
  const estimatedDistances = distanceCurveEstimates(evidence?.points ?? [], evidence?.drive?.distanceKm)
  const distanceByPoint = new Map((evidence?.points ?? []).map((point, index) => [point, estimatedDistances[index]]))
  const curveProps = { selected: sampleIndex, onSelect: setSampleIndex, isCurrent: () => evidenceEpoch.current === requestEpoch.current && current() }
  const cachedCurveMatches = kind === 'curves' && params.id ? drives.filter(row => row.id === params.id && !isHistoryQuarantined(row) && !isHistoryIdentityAmbiguous(row)) : []
  const curveDrive = detailQuarantined ? null : evidence ? evidence.drive : (cachedCurveMatches.length === 1 ? cachedCurveMatches[0] : null)
  const curveSoc = (value: number | null | undefined) => value != null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
  const curveSocAt = (boundary: string | null | undefined) => {
    const at = Date.parse(boundary ?? ''), start = Date.parse(curveDrive?.startDate ?? ''), end = Date.parse(curveDrive?.endDate ?? '')
    if (!Number.isFinite(at)) return null
    const samples = driveSensorPoints(evidence, 'Soc').map(point => ({ at: Date.parse(point.date), value: curveSoc(point.value) }))
      .filter((point): point is { at: number; value: number } => Number.isFinite(point.at) && point.value != null)
    const exact = samples.filter(point => point.at === at).map(point => point.value)
    if (exact.length) return new Set(exact).size === 1 ? exact[0] : null
    const window = Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : 0
    const tolerance = Math.min(5 * 60_000, Math.max(30_000, window / 10))
    const nearest = samples.map(point => ({ ...point, distance: Math.abs(point.at - at) })).filter(point => point.distance <= tolerance)
    const distance = Math.min(...nearest.map(point => point.distance)), values = nearest.filter(point => point.distance === distance).map(point => point.value)
    return values.length && new Set(values).size === 1 ? values[0] : null
  }
  const curveStartSoc = curveSoc(curveDrive?.startBatteryLevel) ?? curveSocAt(curveDrive?.startDate)
  const curveEndSoc = curveSoc(curveDrive?.endBatteryLevel) ?? curveSocAt(curveDrive?.endDate)
  const curvePowers = (evidence?.points ?? []).map(point => known(point.powerKw))
  const curvePowerKnown = curvePowers.filter((value): value is number => value != null)
  const curveSpeeds = (evidence?.points ?? []).map(point => known(point.speedKmh)).filter((value): value is number => value != null && value >= 0)
  const curveUsed = curveStartSoc != null && curveEndSoc != null && curveStartSoc >= curveEndSoc ? { value: curveStartSoc - curveEndSoc, unit: '%' } :
    curveDrive?.energy && curveDrive.energy.quality !== 'unknown' && known(curveDrive.energy.energyKwh) != null ? { value: curveDrive.energy.energyKwh!, unit: 'kWh' } : null
  const curveKpis = [
    { label: '距离', value: known(curveDrive?.distanceKm), unit: 'km' },
    { label: '最大值', value: curveSpeeds.length ? Math.max(...curveSpeeds) : curveDrive ? peakSpeedKmh(curveDrive) : null, unit: 'km/h' },
    { label: '已用', value: curveUsed?.value ?? null, unit: curveUsed?.unit ?? '' },
    { label: '采样均值', value: curvePowerKnown.length ? curvePowerKnown.reduce((sum, value) => sum + value, 0) / curvePowerKnown.length : null, unit: 'kW' },
  ]
  const curvePlace = (value: string | null | undefined) => value && !value.includes('°N') && value !== '30.27°N, 120.15°E' ? toChineseDisplayAddress(value) : ''
  const curveStart = curvePlace(curveDrive?.startAddress) || curvePlace(curveDrive?.endAddress) || '未知位置'
  const curveEnd = curvePlace(curveDrive?.endAddress) || curvePlace(curveDrive?.startAddress) || '未知位置'
  const recordValue = (row: Drive) => recordCategory === 'duration' ? known(row.durationMinutes) : recordCategory === 'energy' ? row.energy?.quality !== 'unknown' ? known(row.energy?.energyKwh) : null : known(row.distanceKm)
  const recordDrive = [...visibleDrives].filter(row => recordValue(row) != null).sort((a, b) => recordValue(b)! - recordValue(a)!)[0]
  const recordCharge = [...visibleCharges].filter(row => known(row.energyAddedKwh) != null).sort((a, b) => b.energyAddedKwh! - a.energyAddedKwh!)[0]
  const temperatureGroups = [{ label: '< 10 °C', min: -Infinity, max: 10 }, { label: '10–25 °C', min: 10, max: 25 }, { label: '≥ 25 °C', min: 25, max: Infinity }].map(group => {
    const rows = efficiencyDrives.filter(row => known(row.outsideTempC) != null && row.outsideTempC! >= group.min && row.outsideTempC! < group.max)
    return { ...group, ...aggregateDriveHistory(rows).efficiency }
  })
  const driveRows = (rows: readonly Drive[]) => rows.map(row => <View className="analysis-record" key={historyRowKey(row)}>
    <Text>{historyDateTime(row.startDate)}</Text><Text className="muted">{displayPlace(row.startAddress)} → {displayPlace(row.endAddress)}</Text>
    <Text className="muted">{shown(row.distanceKm, 'km')} · {shown(row.energy?.energyKwh, 'kWh')} · {sourceLabel(row.source)}{row.energy?.quality === 'estimated' ? ' · 估算' : ''}</Text>
    <Button className="button-secondary" onClick={() => navigateDrive(row)}>查看行程 {row.id}</Button>
  </View>)
  return <View className={`page analysis-page subpage-page ${appearance.className}`}>
    <SubpageHeader title={analysisTitles[kind]} subtitle={car?.displayName || car?.name || '所选车辆'} />
    {MOCK_FIXTURE_ENABLED ? <View className="card fixture-data-notice" style={{ backgroundColor: '#fff7ed', borderColor: '#c2410c' }}><Text className="section-title" style={{ color: '#9a3412', marginBottom: 0 }}>合成测试数据，未连接真实车辆</Text></View> : null}
    {cars.length > 1 ? <Picker mode="selector" range={cars.map(row => row.displayName || row.name || '车辆')} onChange={event => { selectedStable.current = cars[Number(event.detail.value)]?.stableId ?? null; void load() }}><View className="analysis-car">{car?.displayName || car?.name || '选择车辆'}</View></Picker> : null}
    {car ? <View className="analysis-controls"><HistoryDateChips kind="drives" query={query} onChange={updateQuery} /><View className="analysis-date-range">
      <Picker mode="date" value={query.startDate} onChange={event => { const value = event.detail.value; setQuery(previous => selectHistoryDate(previous, 'startDate', value)) }}><View>开始：{query.startDate || '不限'}</View></Picker>
      <Picker mode="date" value={query.endDate} onChange={event => { const value = event.detail.value; setQuery(previous => selectHistoryDate(previous, 'endDate', value)) }}><View>结束：{query.endDate || '不限'}</View></Picker>
      <Button className="button-secondary" loading={loading} onClick={() => { void load() }}>刷新</Button>
    </View></View> : null}
    {loading ? <LoadingIndicator label="正在读取当前车辆分析…" compact /> : null}
    {car && status.reason === 'request_failed' ? <Text className="error">部分数据读取失败，请重试。</Text> : null}
    {car && (status.offline || status.cached || !status.drivesComplete || !status.chargesComplete) ? <InfoTip title="数据范围" content={status.offline ? '当前使用本机缓存。' : status.cached ? '当前包含缓存数据。' : '数据尚未全部读取，统计仅覆盖已读取的记录。'} /> : null}
    {[...drives, ...charges].some(isHistoryIdentityAmbiguous) ? <InfoTip title="历史记录" content="来源身份未确认的历史记录已保留，但未计入当前展示或统计。" /> : null}
    {error ? <Text className="error">{error}</Text> : null}
    {cacheSaveFailed ? <InfoTip title="离线记录" content="本次数据已正常显示，但未完整写入离线记录；可刷新重试或在设置中检查本机存储。" /> : null}
    {car && ['timeline', 'vampire', 'parked'].includes(kind) && parkingCandidates.length ? <View className="card">
      <Text className="muted">{checkingParking ? '正在核验驻车窗口…' : `已核验 ${windows.length}/${Math.min(parkingLimit, parkingCandidates.length)} 个驻车窗口；未确认的窗口不显示。`}</Text>
      {parkingLimit < parkingCandidates.length ? <Button className="button-secondary" onClick={() => setParkingLimit(previous => previous + 30)}>核验更多驻车窗口</Button> : null}
    </View> : null}
    {car && kind === 'stats' ? <>
      <View className="card"><SectionHeading icon="chart" title="综合分析" /><View className="subpage-summary-strip metric-grid">
        <MetricValue label="总距离" value={totals.distance.value} unit="km" icon="distance" /><MetricValue label="平均能耗" value={totals.efficiency.value} unit="kWh/100km" icon="energy" />
        <MetricValue label="合格净能量" value={totals.energy.value} unit="kWh" icon="battery" /><MetricValue label="电池充入" value={chargeEnergy.value} unit="kWh" icon="battery" />
      </View></View>
      <View className="card"><SectionHeading icon="clock" title="记录" /><Text className="muted">{MOCK_FIXTURE_ENABLED ? '当前范围的合成记录，可进入对应行程。' : '当前范围的真实记录，可进入对应行程。'}</Text>
        <View className="history-date-chips">{[{ key: 'distance', label: '最长距离' }, { key: 'duration', label: '最长时间' }, { key: 'energy', label: '最多净能量' }, { key: 'charge', label: '最多充电量' }].map(choice => <Button className="history-chip" key={choice.key} onClick={() => setRecordCategory(choice.key as typeof recordCategory)}>{choice.label}</Button>)}</View>
        {recordCategory === 'charge' ? recordCharge ? <View className="analysis-record"><Text>{historyDateTime(recordCharge.startDate)} · {shown(recordCharge.energyAddedKwh, 'kWh')}</Text><Button className="button-secondary" onClick={() => { void openCharge(recordCharge) }}>查看充电 {recordCharge.id}</Button></View> : <Text className="muted">暂无合格充电量记录。</Text>
          : recordDrive ? <><Text>{shown(recordValue(recordDrive), recordCategory === 'duration' ? '分钟' : recordCategory === 'energy' ? 'kWh' : 'km')}</Text>{driveRows([recordDrive])}</> : <Text className="muted">暂无该指标的合格记录。</Text>}
      </View>
      <View className="card"><SectionHeading icon="route" title="行程概览" /><View className="metric-grid"><MetricValue label="行程次数" value={driveCount} unit="次" icon="route" /><MetricValue label="总时间" value={totals.duration.value} unit="分钟" icon="clock" /><MetricValue label="平均行程距离" value={totals.distance.value != null && totals.distance.known ? totals.distance.value / totals.distance.known : null} unit="km" icon="distance" /></View></View>
      <View className="card"><SectionHeading icon="energy" title="充电概览" /><View className="metric-grid"><MetricValue label="充电次数" value={chargeCount} unit="次" icon="energy" /><MetricValue label="电池充入" value={chargeEnergy.value} unit="kWh" icon="battery" /></View>
        {moneyCurrencies.map(currency => { const total = coveredTotal(visibleCharges, row => row.currency === currency ? row.cost : null), estimated = visibleCharges.some(row => row.currency === currency && row.costProvenance === 'estimate'); return <MetricValue key={currency} label="已知费用" value={estimated && total.value != null ? `≈${total.value.toFixed(2)}` : total.value} unit={currency} icon="account" /> })}
        <Text className="muted">未知币种不折合人民币；多币种分别显示，不自动换汇。</Text>
              </View>
      <View className="card"><SectionHeading icon="battery" title="AC / DC 充电" /><View className="metric-grid">{(['ac', 'dc', 'unknown'] as const).map(mode => {
        const rows = visibleCharges.filter(row => (row.chargeModeConflict != null && row.chargeModeConflict !== false ? 'unknown' : row.energy?.chargeMode ?? row.chargeMode ?? 'unknown') === mode)
        const energy = coveredTotal(rows, row => row.energyAddedKwh)
        return <View key={mode}><MetricValue label={mode === 'unknown' ? '模式未知' : mode.toUpperCase()} value={chargeCount == null ? null : rows.length} unit="次" icon="energy" /><Text className="muted">{shown(energy.value, 'kWh')}</Text></View>
      })}</View><Text className="muted">按合格合同或上游报告的充电模式统计；其他记录单列未知。</Text></View>
      <View className="card"><SectionHeading icon="cloud" title="温度与能耗" /><View className="metric-grid">{temperatureGroups.map(group => <MetricValue key={group.label} label={group.label} value={group.value} unit="kWh/100km" />)}</View></View>
      <GroupBars title="里程趋势" groups={monthly} />
    </> : null}
    {car && kind === 'mileage' ? <>
      <View className="card"><SectionHeading icon="distance" title="年度里程" /><View className="subpage-summary-strip metric-grid"><MetricValue label="已知总里程" value={totals.distance.value} unit="km" icon="distance" /><MetricValue label="年均里程" value={averageAnnualDistance} unit="km" icon="distance" /><MetricValue label="行程次数" value={driveCount} unit="次" icon="route" /><MetricValue label="合格净能量" value={totals.energy.value} unit="kWh" icon="battery" /></View><Text className="muted">年均仅含日期可确认的记录，不等于车辆终身里程表。</Text></View>
      {!year ? <><GroupBars title="年度对比" groups={yearly} />{[...yearly].reverse().map(group => <View className="card" key={group.key}><Button className="button-secondary" onClick={() => setYear(group.key)}>{group.key} 年</Button><Text>{shown(group.distance.value, 'km')} · {group.count} 次</Text></View>)}</> : null}
      {year && !month ? <View className="card"><Button className="button-secondary" onClick={() => setYear(null)}>返回年度</Button><Text className="section-title">{year} 月度里程</Text>{monthly.filter(group => group.key.startsWith(year)).map(group => <View key={group.key} className="analysis-record"><Button className="button-secondary" onClick={() => setMonth(group.key)}>{group.key}</Button><Text>{shown(group.distance.value, 'km')} · {group.count} 次</Text></View>)}</View> : null}
      {month && !day ? <View className="card"><View className="analysis-date-range"><Button className="button-secondary" onClick={() => setMonth(null)}>返回月份</Button><Picker mode="date" fields="month" value={month} onChange={event => setMonth(event.detail.value.slice(0, 7))}><View>{month} ▾</View></Picker></View>
        <View className="calendar-week">{['日', '一', '二', '三', '四', '五', '六'].map(label => <Text key={label}>{label}</Text>)}</View>
        <View className="analysis-calendar">{calendarCells(month, visibleDrives).map((cell, index) => cell.day ? <Button key={cell.day} className="calendar-day" ariaLabel={`${cell.day} ${cell.count}条 ${shown(cell.distance.value, 'km')}`} onClick={() => setDay(cell.day)}><Text>{cell.day.slice(-2)}</Text><Text className="calendar-distance">{cell.count ? shown(cell.distance.value, 'km') : '未记录'}</Text></Button> : <View key={`empty-${index}`} />)}</View>
      </View> : null}
      {day ? <View className="card"><Button className="button-secondary" onClick={() => setDay(null)}>返回日历</Button><Text className="section-title">{day} 行程</Text>{driveRows(visibleDrives.filter(row => analysisDay(row.startDate) === day))}{visibleDrives.every(row => analysisDay(row.startDate) !== day) ? <Text className="muted">当日暂无已加载行程，不代表车辆未行驶。</Text> : null}</View> : null}
    </> : null}
    {car && kind === 'efficiency' ? <>
      <View className="card analysis-headline"><SectionHeading icon="energy" title="平均能耗" /><MetricValue label="平均能耗" value={efficiencyTotals.efficiency.value} unit="kWh/100km" icon="energy" negative={(efficiencyTotals.efficiency.value ?? 0) < 0} /></View>
      <View className="card"><View className="subpage-summary-strip metric-grid"><MetricValue label="合格行程" value={driveCount == null ? null : efficiencyTotals.efficiency.known} unit="次" icon="route" /><MetricValue label="已知距离" value={efficiencyTotals.distance.value} unit="km" icon="distance" /></View></View>
      <GroupBars title="能耗趋势" groups={efficiencyMonthly} metric="efficiency" />
      <View className="detail-tabs history-date-chips">
        {([['overview', '概览'], ['distribution', '分布'], ['records', '记录']] as const).map(([key, label]) => <Button key={key} className={`history-chip detail-tab ${efficiencyTab === key ? 'history-chip-selected' : ''}`} onClick={() => setEfficiencyTab(key)}>{label}</Button>)}
      </View>
      <View className={`efficiency-panel efficiency-panel-overview${efficiencyTab === 'overview' ? '' : ' is-panel-hidden'}`}>
      <View className="card"><SectionHeading icon="clock" title="时间窗口" /><View className="metric-grid">{[{ label: '近90天', rows: efficiencyDrives.filter(row => { const at = Date.parse(row.startDate ?? ''), now = Date.now(); return at >= now - 90 * 86400000 && at <= now }) },
        { label: '夏季（6–8月）', rows: efficiencyDrives.filter(row => [6, 7, 8].includes(new Date(row.startDate ?? '').getMonth() + 1)) }, { label: '冬季（12–2月）', rows: efficiencyDrives.filter(row => [12, 1, 2].includes(new Date(row.startDate ?? '').getMonth() + 1)) }].map(window => <MetricValue key={window.label} label={window.label} value={aggregateDriveHistory(window.rows).efficiency.value} unit="kWh/100km" icon="energy" />)}</View></View>
      </View>
      <View className={`efficiency-panel efficiency-panel-distribution${efficiencyTab === 'distribution' ? '' : ' is-panel-hidden'}`}>
      <View className="card"><SectionHeading icon="chart" title="个人历史位置" /><View className="metric-grid"><MetricValue label="最低能耗" value={distribution.min} unit="kWh/100km" /><MetricValue label="中位数" value={distribution.median} unit="kWh/100km" /><MetricValue label="最高能耗" value={distribution.max} unit="kWh/100km" /></View></View>
      <View className="card"><SectionHeading icon="speed" title="按行程平均速度" />{efficiencySpeedGroups(efficiencyDrives).map(group => <MetricValue key={group.label} label={group.label} value={group.value} unit="kWh/100km" />)}</View>
      </View>
      <View className={`efficiency-panel efficiency-panel-records${efficiencyTab === 'records' ? '' : ' is-panel-hidden'}`}>
      <View className="card"><SectionHeading icon="route" title="个人行程记录" />{distribution.trips.slice(0, efficiencyShown).map(trip => <View key={historyRowKey(trip.row)}><Text className="muted">P{trip.percentile} · {shown(trip.value, 'kWh/100km')}</Text><View className="analysis-percentile-track"><View style={{ width: `${trip.percentile}%` }} /></View>{driveRows([trip.row])}</View>)}</View>
{distribution.trips.length > efficiencyShown ? <Button className="button-secondary" onClick={() => setEfficiencyShown(previous => previous + 10)}>查看更多行程</Button> : null}
      </View>
    </> : null}
    {car && kind === 'timeline' ? <View className="analysis-timeline"><SectionHeading icon="timeline" title="行程与充电" /><View className="history-date-chips">{[{ key: 'all', label: '全部' }, { key: 'drive', label: '行程' }, { key: 'charge', label: '充电' }, { key: 'parked', label: '驻车窗口' }].map(choice => <Button key={choice.key} className="history-chip" onClick={() => setEventKind(choice.key as typeof eventKind)}>{choice.label}</Button>)}</View>
      {events.map((event, index) => <View key={`${event.kind}:${event.kind === 'parked' ? `${event.row.olderId}:${event.row.newerId}` : event.row.id}`} className="timeline-group">
        {index === 0 || analysisDay(event.startDate) !== analysisDay(events[index - 1].startDate) ? <View className="timeline-day"><Text>{analysisDay(event.startDate) ?? '日期未知'}</Text>{analysisDay(event.startDate) ? <Button className="button-secondary" onClick={() => { void Taro.navigateTo({ url: `/pages/analysis/index?kind=mileage&day=${analysisDay(event.startDate)}` }) }}>查看当日里程</Button> : null}</View> : null}
        <View className="card timeline-event"><Text className="timeline-date">{historyDateTime(event.startDate)}</Text>
        {event.kind === 'drive' ? <><Text className="section-title">行程</Text><Text>{displayPlace(event.row.startAddress)} → {displayPlace(event.row.endAddress)}</Text><Text>{shown(event.row.distanceKm, 'km')} · {sourceLabel(event.row.source)}</Text><Button className="button-secondary" onClick={() => navigateDrive(event.row)}>查看行程 {event.row.id}</Button></>
          : event.kind === 'charge' ? <><Text className="section-title">充电</Text><Text>{event.row.address || '地点未知'}</Text><Text>{shown(event.row.energyAddedKwh, 'kWh')} · {event.row.costProvenance === 'estimate' ? '≈' : ''}{shown(event.row.cost, event.row.currency || '币种未知')}</Text><Text className="muted">{costSource(event.row)}</Text><Button className="button-secondary" onClick={() => { void openCharge(event.row) }}>查看充电 {event.row.id}</Button></>
            : <><Text className="section-title">{event.row.chargeOverlap ? '含充电的驻车窗口' : '驻车窗口'}</Text><Text>{shown(event.row.minutes, '分钟')} · SOC变化 {shown(event.row.socDelta, '%')}</Text><Button className="button-secondary" onClick={() => navigateParked(event.row.olderId, event.row.newerId)}>查看驻车详情</Button></>}
      </View></View>)}{events.length === 0 ? <View className="card"><Text className="muted">当前读取范围没有对应事件；未生成示例记录。</Text></View> : null}
    </View> : null}
    {car && kind === 'vampire' ? <>
      <View className="card"><SectionHeading icon="shield" title="观测证据" /><Text>服务端 {standby.length} 个采样窗口 · 相邻行程 {windows.length} 个窗口</Text><Text className="muted">合格能量 {standbyEnergy.known}/{standbyEnergy.total} 个，{shown(qualifiedHours, '小时')}。{standbyEnergy.known < 3 ? '样本尚不足以形成稳定结论。' : '结论仅限当前合格观测范围。'}</Text></View>
      <View className="card"><SectionHeading icon="battery" title="检测到的停车电量下降" /><MetricValue label="已知SOC变化" value={standbySoc.value} unit="%" icon="battery" /><Text className="muted">SOC变化不等于能量；缺少合格储能证据时不猜电池容量。</Text></View>
      <View className="card"><View className="subpage-summary-strip metric-grid"><MetricValue label="平均功率" value={standbyEnergy.value != null && qualifiedHours > 0 ? standbyEnergy.value * 1000 / qualifiedHours : null} unit="W" icon="energy" /><MetricValue label="合格窗口" value={standbyEnergy.known} unit="个" /><MetricValue label="合格能量变化" value={standbyEnergy.value} unit="kWh" icon="battery" /></View></View>
      <View className="card"><SectionHeading icon="clock" title="近期待机时段" />{standbyEligible.map((row, index) => <View className="analysis-record" key={`${row.startDate}:${index}`}><Text>{historyDateTime(row.startDate)} → {historyDateTime(row.endDate)}</Text><Text>{shown(row.batteryDelta, '%')} · {shown(row.energyKwh, 'kWh')} · {sourceLabel(row.source)}</Text>{row.olderDriveId && row.newerDriveId ? <Button className="button-secondary" onClick={() => navigateParked(row.olderDriveId!, row.newerDriveId!)}>查看驻车详情</Button> : null}</View>)}
        {eligibleWindows.map(window => <View key={`${window.olderId}:${window.newerId}`} className="analysis-record"><Text>{historyDateTime(window.startDate)} → {historyDateTime(window.endDate)}</Text><Text>SOC变化 {shown(window.socDelta, '%')} · 净能量暂无数据</Text><Text className="muted">相邻行程观测窗口；未证明持续休眠，不纳入合格损耗合计。</Text><Button className="button-secondary" onClick={() => navigateParked(window.olderId, window.newerId)}>查看驻车详情</Button></View>)}
        {windows.some(window => window.chargeOverlap) ? <Text className="muted">含充电重叠的窗口已排除损耗计算。</Text> : null}{!status.chargesComplete || windows.some(window => !window.chargeCoverageComplete) ? <Text className="muted">充电历史覆盖未完整，不能确认窗口没有充电；未纳入损耗计算。</Text> : null}
        {!standbyEligible.length && !eligibleWindows.length ? <Text className="muted">尚无可确认的驻车损耗观测，暂无数据。</Text> : null}
      </View>
      <View className="card"><SectionHeading icon="info" title="工作原理" /><Text className="muted">当前响应未提供完整空调、哨兵和持续休眠证据；不归因为具体耗电功能。计算只采用合格储能变化与同窗口时长。</Text></View>
    </> : null}
    {car && kind === 'curves' ? <>
      {!params.id ? <View className="card"><Text className="section-title">选择行程</Text>{driveRows(visibleDrives)}</View> : null}
      {detailLoading ? <LoadingIndicator label="正在读取行程采样…" compact /> : null}
      {curveDrive ? <View className="card analysis-curve-summary">
        <Text className="analysis-curve-route">{curveStart} → {curveEnd}</Text>
        <View className="analysis-curve-kpis">{curveKpis.map(item => <View className="analysis-curve-kpi" key={item.label} ariaLabel={`${item.label} ${item.value == null ? '暂无数据' : `${displayNumber(item.value, 1)}${item.unit ? `${item.unit === '%' ? '' : ' '}${item.unit}` : ''}`}`}>
          <Text className="analysis-curve-kpi-label">{item.label}</Text><Text className="analysis-curve-kpi-value">{item.value == null ? '暂无数据' : displayNumber(item.value, 1)}{item.value != null && item.unit ? <Text className="analysis-curve-kpi-unit">{`${item.unit === '%' ? '' : ' '}${item.unit}`}</Text> : null}</Text>
        </View>)}</View>
      </View> : null}
      {evidence ? <>
        <View className="analysis-curve-tabs history-date-chips">
          {([['speed', '速度'], ['distance', '距离'], ['power', '功率'], ['consumption', '能耗'], ['soc', '电量'], ['elevation', '海拔']] as const).map(([key, label]) => <Button key={key} className={`history-chip analysis-curve-tab ${curveTab === key ? 'history-chip-selected' : ''}`} onClick={() => setCurveTab(key)}>{label}</Button>)}
        </View>
        {curveTab === 'speed' ? <EvidenceCurve {...curveProps} id="analysis-speed" title="速度曲线" unit="km/h" points={evidence.points} valueOf={point => point.speedKmh} /> : null}
        {curveTab === 'distance' ? <><EvidenceCurve {...curveProps} id="analysis-distance" title="行程距离曲线 · 预估" unit="km" points={evidence.points} valueOf={point => distanceByPoint.get(point) ?? null} /><InfoTip title="距离估算" content="距离分布按实际时间间隔积分速度，并以合格总距离归一；属于估算，缺失速度不作均匀分配。" /></> : null}
        {curveTab === 'power' ? <><EvidenceCurve {...curveProps} id="analysis-power" title={evidence.powerMeasurementPoint === 'battery_terminal' ? '电池功率（估算）' : '功率曲线'} unit="kW" points={evidence.points} valueOf={point => point.powerKw} />
          {evidence.sensorMeta || evidence.sensorReason ? <><EvidenceCurve {...curveProps} id="analysis-pack-voltage" title="电池侧电压" unit="V" points={driveSensorPoints(evidence, 'PackVoltage')} valueOf={point => point.value} rangeMode="observed" />
          <EvidenceCurve {...curveProps} id="analysis-pack-current" title="电池侧原始电流" unit="A" points={driveSensorPoints(evidence, 'PackCurrent')} valueOf={point => point.value} rangeMode="observed" /></> : null}</> : null}
        {curveTab === 'consumption' ? <>{(() => { const points = driveConsumptionPoints(evidence.points); return points.some(point => point.value != null) ? <EvidenceCurve {...curveProps} id="analysis-consumption" title={evidence.powerMeasurementPoint === 'battery_terminal' ? '瞬时能耗（估算）' : '瞬时能耗'} unit="kWh/100km" points={points} valueOf={point => point.value} /> : <Text className="muted">暂无可用能耗采样</Text> })()}<InfoTip title="瞬时能耗" content={evidence.powerMeasurementPoint === 'battery_terminal' ? '电池端功率为标定后估算，按采集接收时间与路线采样对齐；每点为瞬时值，不是整次行程平均能耗。' : '每点根据同次采样的功率和速度计算，不是整次行程平均能耗；缺少合格数据或速度为零时不计算。'} /></> : null}
        {curveTab === 'soc' ? <EvidenceCurve {...curveProps} id="analysis-soc" title="电量" unit="%" points={driveSensorPoints(evidence, 'Soc')} valueOf={point => point.value} /> : null}
        {curveTab === 'elevation' ? <EvidenceCurve {...curveProps} id="analysis-elevation" title="海拔曲线" unit="m" points={evidence.points} valueOf={point => point.elevationM} /> : null}
        {curveTab === 'soc' || curveTab === 'power' ? <InfoTip title="传感采样" content={[
          evidence.sensorReason ? '独立传感采样校验失败，未绘制。' : '',
          evidence.sensorMeta?.rejectedCount || evidence.sensorMeta?.reason === 'invalid_observations' ? '存在无效采样，已排除并断开曲线。' : '',
          evidence.sensorMeta?.conflictCount || evidence.sensorMeta?.reason === 'conflicting_observations' ? '存在冲突采样，已排除并断开曲线。' : '',
          evidence.powerMeasurementPoint === 'battery_terminal' ? '电池端功率为标定后估算，按采集接收时间与路线采样对齐；电流曲线保留原始符号。' : '各通道按各自采样时间绘制，间隔内采样未知。电池侧电流保留原符号，尚未标定，不用于推算功率或全程电耗。',
        ].filter(Boolean).join('\n')} /> : null}
      </> : params.id && !detailLoading ? <View className="card"><Text className="muted">暂无可验证的行程采样；离线缓存不保存精确位置或轨迹。</Text></View> : null}
    </> : null}
    {car && kind === 'parked' ? <>
      {!params.olderId || !params.newerId ? <View className="card"><Text className="section-title">选择驻车窗口</Text>{windows.map(window => <View key={`${window.olderId}:${window.newerId}`} className="analysis-record"><Text>{historyDateTime(window.startDate)} → {historyDateTime(window.endDate)}</Text><Button className="button-secondary" onClick={() => navigateParked(window.olderId, window.newerId)}>查看驻车详情</Button></View>)}</View> : null}
      <View className="card"><Text className="section-title">{parked?.address || selectedWindow?.address || '地点未知'}</Text><Text>{historyDateTime(parked?.startDate ?? selectedWindow?.startDate)} → {historyDateTime(parked?.endDate ?? selectedWindow?.endDate)}</Text>
        {parked?.linkedChargeId || selectedWindow?.chargeOverlap ? <Text className="muted">该驻车窗口与充电记录重叠，不作为纯驻车损耗。</Text> : null}
        {parked?.linkedChargeId ? <Button className="button-secondary" onClick={() => { void Taro.navigateTo({ url: `/pages/analysis/index?kind=timeline&chargeId=${encodeURIComponent(parked.linkedChargeId!)}` }) }}>查看关联充电</Button> : null}
      </View>
      <View className="card"><SectionHeading icon="battery" title="驻车时间与电量" /><View className="metric-grid"><MetricValue label="开始电量" value={parked ? parked.startBatteryLevel : selectedWindow?.startSoc} unit="%" /><MetricValue label="结束电量" value={parked ? parked.endBatteryLevel : selectedWindow?.endSoc} unit="%" /><MetricValue label="电量变化" value={parked ? parkedDelta(parked) : selectedWindow?.socDelta} unit="%" /><MetricValue label="合格储能变化" value={parked?.energyKwh} unit="kWh" /><MetricValue label="平均功率" value={parked?.averagePowerW} unit="W" /><MetricValue label="峰值功率" value={parked?.peakPowerW != null ? parked.peakPowerW / 1000 : null} unit="kW" /></View></View>
      <View className="card"><SectionHeading icon="cloud" title="环境与数据" /><View className="metric-grid"><MetricValue label="车内温度" value={parked?.insideTempC} unit="°C" /><MetricValue label="车外温度" value={parked?.outsideTempC} unit="°C" /><MetricValue label="采样数" value={parked?.sampleCount} unit="个" /><MetricValue label="覆盖率" value={parked?.coverageRatio != null ? parked.coverageRatio * 100 : null} unit="%" /></View><InfoTip title="驻车数据" content={`数据来源：${sourceLabel(parked?.source ?? selectedWindow?.source)}。${parked?.energyKwh == null ? '缺少合格储能证据；不由SOC变化猜容量或能量。' : '储能变化只适用于已验证采样窗口。'}`} /></View>
    </> : null}
    {car && kind === 'chargeCurves' ? <>
      {!params.chargeId ? <View className="card"><Text className="section-title">选择充电记录</Text>{visibleCharges.map(row => <View className="analysis-record" key={historyRowKey(row)}><Text>{historyDateTime(row.startDate)} · {row.address || '地点未知'}</Text><Button className="button-secondary" onClick={() => { void Taro.navigateTo({ url: `/pages/analysis/index?kind=chargeCurves&chargeId=${encodeURIComponent(row.id)}` }) }}>查看充电曲线 {row.id}</Button></View>)}</View> : null}
      {detailLoading ? <LoadingIndicator label="正在读取充电采样…" compact /> : null}
      {chargeEvidence?.charge && displayedCurveCharge ? <View className="card"><SectionHeading icon="energy" title="充电概览" /><Text>开始 {historyDetailDateTime(chargeEvidence.charge.startDate)} · 结束 {historyDetailDateTime(chargeEvidence.charge.endDate)}</Text><Text>{chargeEvidence.charge.address || '地点未知'}</Text><View className="metric-grid"><MetricValue label="电池充入" value={chargeEvidence.charge.energyAddedKwh} unit="kWh" /><MetricValue label="时长" value={chargeEvidence.charge.durationMinutes} unit="分钟" /><MetricValue label="费用" value={costValue(displayedCurveCharge)} unit={displayedCurveCharge.currency || '币种未知'} /></View><InfoTip title="充电概览" content={`${sourceLabel(chargeEvidence.source)} · ${costSource(displayedCurveCharge)} · 响应采样部分覆盖；不把功率、电压或电流冒充充入电量。`} /></View> : null}
      {chargeEvidence ? <>
        <View className="analysis-curve-tabs history-date-chips">
          {([['soc', '电量'], ['power', '功率'], ['voltage', '电压'], ['current', '电流'], ['temperature', '温度']] as const).map(([key, label]) => <Button key={key} className={`history-chip analysis-curve-tab ${chargeCurveTab === key ? 'history-chip-selected' : ''}`} onClick={() => setChargeCurveTab(key)}>{label}</Button>)}
        </View>
        {chargeCurveTab === 'soc' ? <EvidenceCurve {...curveProps} id="charge-soc" provenanceOf={point => chargeCurveProvenance(point, 'batteryLevel')} forceDisconnected={chargeEvidence.hasUnplaceableSamples} title="充电电量变化" unit="%" points={chargeEvidence.points} valueOf={point => point.batteryLevel} /> : null}
        {chargeCurveTab === 'power' ? <EvidenceCurve {...curveProps} id="charge-power" provenanceOf={point => chargeCurveProvenance(point, 'powerKw')} forceDisconnected={chargeEvidence.hasUnplaceableSamples} title="充电功率" unit="kW" points={chargeEvidence.points} valueOf={point => point.powerKw} /> : null}
        {chargeCurveTab === 'voltage' ? <EvidenceCurve {...curveProps} id="charge-voltage" provenanceOf={point => chargeCurveProvenance(point, 'voltageV')} forceDisconnected={chargeEvidence.hasUnplaceableSamples} title="充电电压" unit="V" points={chargeEvidence.points} valueOf={point => point.voltageV} /> : null}
        {chargeCurveTab === 'current' ? <EvidenceCurve {...curveProps} id="charge-current" provenanceOf={point => chargeCurveProvenance(point, 'currentA')} forceDisconnected={chargeEvidence.hasUnplaceableSamples} title="充电电流" unit="A" points={chargeEvidence.points} valueOf={point => point.currentA} /> : null}
        {chargeCurveTab === 'temperature' ? <EvidenceCurve {...curveProps} id="charge-temperature" provenanceOf={point => chargeCurveProvenance(point, 'temperatureC')} forceDisconnected={chargeEvidence.hasUnplaceableSamples} title="环境温度" unit="°C" points={chargeEvidence.points} valueOf={point => point.temperatureC} /> : null}
      </> : params.chargeId && !detailLoading ? <View className="card"><Text className="muted">暂无可验证的充电采样；离线缓存不保存充电原始曲线。</Text></View> : null}
    </> : null}
    {displayedChargeDetail ? <View className="card analysis-charge-detail"><Text className="section-title">充电详情</Text><Button className="button-secondary" onClick={() => { detailEpoch.current++; setChargeDetail(null) }}>关闭充电详情</Button><Text>{displayedChargeDetail.address || '地点未知'} · {historyDateTime(displayedChargeDetail.startDate)}</Text><View className="metric-grid"><MetricValue label="电池充入" value={displayedChargeDetail.energyAddedKwh} unit="kWh" /><MetricValue label="输入电量" value={displayedChargeDetail.energyUsedKwh} unit="kWh" /><MetricValue label="费用" value={costValue(displayedChargeDetail)} unit={displayedChargeDetail.currency || '币种未知'} /><MetricValue label="功率" value={displayedChargeDetail.chargerPowerKw} unit="kW" /></View><Text className="muted">{costSource(displayedChargeDetail)} · 原始上游账单 {shown(displayedChargeDetail.reportedCost, displayedChargeDetail.reportedCurrency || '币种未知')}</Text></View> : null}
  </View>
}
