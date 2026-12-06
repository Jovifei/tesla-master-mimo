import InfoTip from '../../components/InfoTip'
import { PresentationPreferences } from '../../components/PresentationControls'
import { useAppearance } from '../../services/appearance'
import { Button, Input, Map, Picker, Slider, Switch, Text, View } from '@tarojs/components'
const APP_MINIPROGRAM_VERSION: string = process.env.TARO_APP_MINIPROGRAM_VERSION ?? '未确认'
const APP_BUILD_ID: string = process.env.TARO_APP_BUILD_ID ?? ''
const APP_BUILD_LABEL = APP_BUILD_ID.length === 64 && /^[0-9a-f]{64}$/i.test(APP_BUILD_ID) ? APP_BUILD_ID.slice(0, 12) : ''
import Taro, { useDidHide, useDidShow, useRouter, useUnload } from '@tarojs/taro'
import { useRef, useState } from 'react'
import MetricValue from '../../components/MetricValue'
import SectionHeading from '../../components/SectionHeading'
import VisualIcon from '../../components/VisualIcon'
import TpmsPanel from '../../components/TpmsPanel'
import EvidenceCurve from '../../components/EvidenceCurve'
import { temperatureTrendPoints } from '../../domain/temperature_trend'
import SubpageHeader from '../../components/SubpageHeader'
import { ApiError, ensureWechatSession, getApiOrigin, getApiSessionGeneration, matelinkApi } from '../../services/api'
import { analysisApi } from '../../services/analysis_api'
import type { SoftwareUpdate } from '../../services/analysis_types'
import { readAppSession } from '../../services/session'
import { useSessionRecoveryReload } from '../../services/use_session_recovery'
import { carSelectionStorageKey, type Car, type CarStatus, type Charge, type ClimateSample, type Drive } from '../../services/types'
import { observeTpmsCache, readTpmsCache } from '../../services/tpms_cache'
import { readCarsCache } from '../../services/cars_cache'
import { displayVehicleStatus, mergeVehicleStatus, previousStatusNotice, readVehicleCache, writeVehicleCache } from '../../services/vehicle_cache'
import { mergeLastObservations, readLastObservations, requestLastObservations } from '../../services/last_observations'
import type { LastObservation } from '../../domain/last_observations'
import { readTpmsProfile } from '../../services/tpms_profile'
import { canStoreCache, localStorageUsage } from '../../services/cache_budget'
import { annualReport, historyCsv, historyJson, reportPdf } from '../../domain/reports'
import { historyDateTime } from '../../domain/history_query'
import { mapCoordinate } from '../../domain/map_coordinate'
import { DEFAULT_TARIFF_PERIODS, parseTariffPeriods, validTariffPeriods, readTariff, tariffKey } from '../../domain/tariff'
import { chargeEstimatePrice, overlayChargeCosts } from '../../services/charge_cost'
import { emptyHistoryQuery, filterHistory, selectHistoryDate } from '../../domain/history_query'
import { isHistoryQuarantined, sameHistoryIdentity } from '../../domain/history'
import { buildParkedWindows } from '../../domain/analysis'
import { createParkedProofVerifier, parkedProofKey } from '../../services/parked_proof'
import TpmsSettingsPanel from '../../components/TpmsSettingsPanel'
import AccountManagementPanel from '../../components/AccountManagementPanel'
import './index.scss'

// Previous notes are retained for traceability; the page uses concise summaries.
const ABOUT_VERSION_HISTORY = [
  { version: "0.7.30", summary: "改进电量历史和行程、充电详情。", previousNotes: "完善曲线显示、历史记录和详情操作。" },
  { version: "0.7.29", summary: "改进行程电耗证据的保存与刷新。", previousNotes: "保留已核验的行程电耗，并按行程来源与时间核对片段值。" },
  { version: "0.7.28", summary: "修复历史卡片的数字断行，显示可用的片段电耗。", previousNotes: "行程列表在没有平均能耗时显示已核验的整程或片段电耗，能耗数值和单位保持完整。" },
  { version: "0.7.27", summary: "扩大行程路线地图，保留完整地点名称。", previousNotes: "增加地图可用面积，行程和驻车详情保留小区、社区等具体地点名称。" },
  { version: "0.7.26", summary: "改进电量历史、充电功率和行程地图。", previousNotes: "电量历史的读取说明放在图表帮助入口，已结束充电优先展示采样功率，行程地图加高并在适配失败后重试。由 App 打开时支持返回原 App。" },
  { version: "0.7.25", summary: "显示可恢复的片段电耗，并加快行程历史打开。", previousNotes: "保存已读取的历史摘要，进入后优先显示本机记录。覆盖不足的行程单列可估算片段及其时间覆盖，不补入整程统计。" },
  { version: "0.7.24", summary: "恢复有电池采样的行程能耗估算及功率曲线。", previousNotes: "修复实时电压、电流未进入能耗计算的问题；同车充电数据核验方向与量级，保留时间覆盖与估算标识，列表和详情使用一致合同。" },
  { version: "0.7.23", summary: "重画曲线与坐标，支持点图读数，改进行程地点、充电与返回。", previousNotes: "修复电量历史读取异常；调整本机历史保存、地点补全、地图标记及充电功率显示；说明改为按需查看。历史缺采样的行程能耗继续追踪。" },
  { version: "0.7.22", summary: "优化深色界面、充电热力图与行程地点展示。", previousNotes: "深色主题与信息密度修正：深色 token 统一（页面头/详情/卡片/列表/输入框）、字号与间距提升、删除覆盖/配对计数与长说明；P1 ①④ 充电热力图改紧凑多月（月份分组、点格看数值）、时间线中文区域优先地址。1213 测试通过。" },
  { version: "0.7.21", summary: "优化行程和充电摘要、日期与历史记录。", previousNotes: "行程/充电页对齐 App 2.1.91：摘要四指标与范围下拉、行程数/天渐变柱图与四点分页、扇形日期卡；充电按日分组卡片、电量/费用/SOC 右侧聚合与按日充电量热力图。" },
  { version: "0.7.20", summary: "修复小程序启动空白。", previousNotes: "修复启动空白：补齐 darkmode 必需的 theme.json，重新构建上传。" },
  { version: "0.7.19", summary: "优化首页、行程和充电页面。", previousNotes: "对齐安卓 2.1.90：首页控制芯片回到车辆卡内并移除混合来源/预约出发，电量趋势改为折叠卡，最近行程四指标胶囊、胎压四列；行程页新增摘要筛选与四图分页；充电页新增按日充电量热力图与筛选；深色图标对比度修正。" },
  { version: "0.7.18", summary: "调整行程、充电与分析详情分组。", previousNotes: "P1 剩余：行程/充电详情改为单面板标签，分析能耗与洞察费用按概览/明细标签分组。" },
  { version: "0.7.17", summary: "优化首页车辆、电量与胎压展示。", previousNotes: "首页 P0：车辆与每日电量趋势合并为主仪表，移除首屏地图，最近行程改为单行，里程/位置/温度合并读数面板，胎压改为 2×2。" },
  { version: "0.7.16", summary: "优化微信账号绑定入口。", previousNotes: "细节收尾：微信已绑定时只保留解绑操作，不再显示重复绑定入口；本版作为体验版发布。" },
  { version: "0.7.15", summary: "优化深色界面和筛选操作。", previousNotes: "暗色与触控续修：首页车辆控制/附近充电/我的地点与详情卡改用主题变量，日期/距离筛选胶囊加大，账号卡暗色适配。" },
  { version: "0.7.14", summary: "优化深色主题及页面触控。", previousNotes: "细节优化：新增组件改用主题变量并补齐暗色语义色，法律目录/授权步骤/电量切换等触控尺寸提升到 40–44px。" },
  { version: "0.7.13", summary: "优化授权、法律、更新及车辆预览页面。", previousNotes: "优化剩余小页：授权页增加三步状态与主次按钮，法律页增加目录跳转，软件更新显示页码/条数，车辆预览增加视角与示意分组。" },
  { version: "0.7.12", summary: "优化行程和充电曲线切换。", previousNotes: "优化曲线页：行程与充电曲线改为标签切换，一次只显示一张图，并自动选中第一个有采样的通道。" },
  { version: "0.7.11", summary: "优化年度报告、导出及电价设置。", previousNotes: "优化工具页：年度报告拆为范围/摘要，导出拆为范围/文件；分时电价按价格、默认估算、时段分组，价格输入改为两列。" },
  { version: "0.7.10", summary: "调整首页电量趋势、最近行程和快捷入口。", previousNotes: "优化首页仪表盘：每日电量趋势与最近行程前移，新增车辆控制/附近充电/我的地点快捷跳转。" },
  { version: "0.7.9", summary: "优化设置、本机数据与数据状态页面。", previousNotes: "优化设置与数据状态：设置目录分组并加图标，移除重复退出入口；本机数据说明改为分组短句，关于页历史更新可折叠，数据状态顶部新增证据汇总。" },
  { version: "0.7.8", summary: "优化电池、费用、分析和洞察页面。", previousNotes: "优化分析与洞察页：电池容量/健康合并为两张卡、费用估算合并，刷新按钮紧凑化；分析页标题统一图标并限制长列表，可展开更多。" },
  { version: "0.7.7", summary: "优化行程和充电详情摘要与曲线。", previousNotes: "优化行程与充电详情：顶部新增关键指标摘要，无数据的指标分组收敛为一行说明，只为有采样的通道绘制曲线。" },
  { version: "0.7.6", summary: "整理“更多”页面和账号入口。", previousNotes: "重构「更多」页为导航中心：账号摘要、两列分析磁贴、系统列表；账号管理、微信绑定与退出移至「账号与授权」二级页。" },
  { version: "0.7.5", summary: "优化首页电量趋势、附近充电与行程筛选。", previousNotes: "数据页对齐安卓端：首页内联每日电量趋势、附近充电与常用地点自动加载，新行程提示移至首页；行程距离筛选改为通勤/日游/公路旅行（10/100km），温度趋势新增车内历史记录。" },
  { version: "0.7.3", summary: "优化“更多”页面和账号管理布局。", previousNotes: "重构「更多」页面与账号管理布局：移除已登录态顶部冗余条款，底部重构为紧凑横排按钮组与微信快捷进入面板，彻底缩短页面并优化交互。" },
  { version: "0.7.2", summary: "修复“更多”磁贴样式与箭头。", previousNotes: "修复「更多」磁贴样式与箭头。" },
  { version: "0.7.1", summary: "完善行程、充电与数据状态展示。", previousNotes: "完善行程、充电与数据状态展示。" },
  { version: "0.6.7", summary: "更新界面风格。", previousNotes: "全面落地 Apple 风格 UI 重构。" },
] as const

const titles: Record<string, string> = { account: '账号与授权', settings: '设置', language: '语言与单位', maps: '地图与导航', localData: '本机数据', permissions: '提醒与权限', tariff: '分时电价配置', location: '车辆位置', temperature: '温度趋势', tpms: '胎压趋势', tpmsSettings: '每辆车的冷态胎压设置',
  sentry: '哨兵历史', updates: '软件', export: '导出数据', report: '年度报告', countries: '已到访国家', regions: '已到访地区', whereWasI: '我曾在哪里', about: '关于', vehiclePreview: '3D 车辆' }
const blankTariff = () => ({ currency: '', peak: '', flat: '', valley: '', enabled: true, defaultPrice: '', peakRanges: DEFAULT_TARIFF_PERIODS.peak, flatRanges: DEFAULT_TARIFF_PERIODS.flat, valleyRanges: DEFAULT_TARIFF_PERIODS.valley })
const noFetch = new Set(['account', 'settings', 'language', 'maps', 'localData', 'permissions', 'tariff', 'about', 'vehiclePreview'])
function previewTouches(event: unknown): Array<{ clientX: number; clientY: number }> {
  const value = event as { touches?: Array<{ clientX: number; clientY: number }>; detail?: { touches?: Array<{ clientX: number; clientY: number }> } }
  return (value.touches || value.detail?.touches || []).slice(0, 2).filter(touch => Number.isFinite(touch.clientX) && Number.isFinite(touch.clientY))
}

export default function ToolsPage() {
  const appearance = useAppearance()
  const params = useRouter().params
  const requested = params.kind || 'settings'
  const kind = Object.prototype.hasOwnProperty.call(titles, requested) ? requested : 'settings'
  const [car, setCar] = useState<Car | null>(null), [status, setStatus] = useState<CarStatus | null>(null)
  const [drives, setDrives] = useState<Drive[]>([]), [charges, setCharges] = useState<Charge[]>([])
  const [updates, setUpdates] = useState<SoftwareUpdate[]>([]), [page, setPage] = useState(1), [updatesHasMore, setUpdatesHasMore] = useState(false)
  const [updatesLoaded, setUpdatesLoaded] = useState(false)
  const [softwareLoading, setSoftwareLoading] = useState({ status: false, history: false })
  const [softwareFaults, setSoftwareFaults] = useState<Partial<Record<'status' | 'history', string>>>({})
  const [historyCoverage, setHistoryCoverage] = useState<Partial<Record<'drives' | 'charges', boolean>>>({})
  const [historyFaults, setHistoryFaults] = useState<Partial<Record<'drives' | 'charges', string>>>({})
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | null>(null)
  const [year, setYear] = useState(new Date().getFullYear()), [angle, setAngle] = useState(0)
  const [temperatureWindow, setTemperatureWindow] = useState<7 | 30>(30), [temperatureSampleIndex, setTemperatureSampleIndex] = useState(0)
  const [temperatureInsideSampleIndex, setTemperatureInsideSampleIndex] = useState(0)
  const [climateSamples, setClimateSamples] = useState<Partial<Record<7 | 30, ClimateSample[]>>>({})
  const [temperatureFaults, setTemperatureFaults] = useState<{ status?: string; drives?: string; 7?: string; 30?: string }>({})
  const [statusCached, setStatusCached] = useState(false)
  const [lastLocation, setLastLocation] = useState<LastObservation | undefined>()
  const [showAboutHistory, setShowAboutHistory] = useState(false)
  const [zoom, setZoom] = useState(1), [pan, setPan] = useState({ x: 0, y: 0 })
  const [previewOpen, setPreviewOpen] = useState({ doors: false, frunk: false, port: false })
  const gesture = useRef({ x: 0, y: 0, distance: 0, zoom: 1, pan: { x: 0, y: 0 } })
  const [tariff, setTariff] = useState(blankTariff)
  const [exportQuery, setExportQuery] = useState(emptyHistoryQuery())
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv'), [exportType, setExportType] = useState<'both' | 'drives' | 'charges'>('both')
  const target = params.timestamp && Number.isFinite(Date.parse(params.timestamp)) ? historyDateTime(params.timestamp) : historyDateTime(new Date().toISOString())
  const [targetDate, setTargetDate] = useState(target.slice(0, 10)), [targetTime, setTargetTime] = useState(target.slice(11, 16))
  const [historicPosition, setHistoricPosition] = useState<{ latitude: number; longitude: number; at: string | null; source: string | null; label: string } | null>(null)
  const [historicReason, setHistoricReason] = useState<string | null>(null)
  const epoch = useRef(0), owner = useRef<string | null>(null), pageVisible = useRef(false)
  const invalidate = () => { epoch.current++; setLoading(false) }
  const scopeKey = () => { const session = readAppSession(Taro); return session?.userId ? JSON.stringify([getApiOrigin(), session.userId, getApiSessionGeneration()]) : null }
  const load = async (nextPage = 1) => {
    const operation = ++epoch.current
    let beforeScope: string | null = null
    try { beforeScope = scopeKey() } catch { /* An invalid origin cannot own the old display. */ }
    if (owner.current && owner.current !== beforeScope) { setTariff(blankTariff()); nextPage = 1 }
    if (nextPage === 1) { setStatus(null); setStatusCached(false); setLastLocation(undefined); setDrives([]); setCharges([]); setUpdates([]); setUpdatesHasMore(false); setCar(null); setHistoricPosition(null); setHistoricReason(null); setClimateSamples({}); setTemperatureFaults({}) }
    if (nextPage === 1) { setUpdatesLoaded(false); setSoftwareFaults({}); setSoftwareLoading({ status: false, history: false }); setHistoryCoverage({}); setHistoryFaults({}) }
    setLoading(true)
    await ensureWechatSession()
    if (epoch.current !== operation) return
    let loadScope: string | null | undefined
    const isCurrentOwner = () => { if (epoch.current !== operation) return false; try { return loadScope === undefined || scopeKey() === loadScope } catch { return false } }
    setError(null); setLoading(true)
    try {
      const scope = scopeKey(); loadScope = scope; owner.current = scope
      if (!scope && !noFetch.has(kind)) throw new Error('请先在更多中完成特斯拉账号登录')
      if (noFetch.has(kind)) {
        if (kind === 'tariff') {
          const session = readAppSession(Taro), saved = session?.userId ? readTariff(Taro, session.userId, getApiOrigin()) : null
          setTariff(saved ? { currency: saved.currency, peak: String(saved.peak), flat: String(saved.flat), valley: String(saved.valley), enabled: saved.enabled !== false, defaultPrice: saved.defaultPrice == null ? '' : String(saved.defaultPrice), peakRanges: saved.peakHours?.map(range => range.join('-')).join(',') ?? DEFAULT_TARIFF_PERIODS.peak, flatRanges: saved.flatHours?.map(range => range.join('-')).join(',') ?? DEFAULT_TARIFF_PERIODS.flat, valleyRanges: saved.valleyHours?.map(range => range.join('-')).join(',') ?? DEFAULT_TARIFF_PERIODS.valley } : blankTariff())
        }
        setLoading(false); return
      }
      const valid = () => { try { return epoch.current === operation && scopeKey() === scope } catch { return false } }
      const session = readAppSession(Taro)!, preferred = Taro.getStorageSync(carSelectionStorageKey(session.userId))
      if (!session.userId) throw new Error('请先在更多中完成特斯拉账号登录')
      const user = session.userId
      const origin = getApiOrigin()
      const restore = (selected: Car) => {
        setCar(selected)
        const savedStatus = readVehicleCache(Taro, user, origin, selected.stableId)
        setStatus(savedStatus); setStatusCached(Boolean(savedStatus))
        const saved = readLastObservations(Taro, selected, user, origin)
        const prior = car?.stableId === selected.stableId && beforeScope === scope && lastLocation ? { car_id: selected.id, fields: { location: lastLocation } } : null
        setLastLocation(saved ? mergeLastObservations(prior, saved).fields.location : prior?.fields.location)
      }
      const cachedCars = readCarsCache(Taro, user, origin), cachedCar = cachedCars.find(item => item.stableId === preferred) || cachedCars[0]
      if (cachedCar && ['temperature', 'location', 'tpms', 'tpmsSettings', 'sentry'].includes(kind)) restore(cachedCar)
      const cars = await matelinkApi.getCars()
      if (!valid()) return
      const selected = cars.find(item => item.stableId === preferred) || cars[0]
      if (!selected) throw new Error('当前账号暂无车辆')
      setCar(selected)
      const vehicleCurrent = () => {
        try { return valid() && Taro.getStorageSync(carSelectionStorageKey(session.userId)) === preferred } catch { return false }
      }
      const publishStatus = (response: CarStatus) => {
        if (!vehicleCurrent()) return
        const previous = car?.stableId === selected.stableId && beforeScope === scope ? status : readVehicleCache(Taro, user, origin, selected.stableId)
        const value = mergeVehicleStatus(previous, response)
        setStatus(value); setStatusCached(false)
        writeVehicleCache(Taro, user, origin, selected.stableId, value)
        if (value.tpms) observeTpmsCache(Taro, user, origin, selected.stableId, value.tpms)
      }
      if (['temperature', 'location', 'tpms', 'tpmsSettings', 'sentry'].includes(kind)) restore(selected)
      if (kind === 'updates') {
        if (nextPage > 1 && car?.stableId !== selected.stableId) { nextPage = 1; setStatus(null); setUpdates([]); setUpdatesLoaded(false); setUpdatesHasMore(false) }
        const readSoftwareStatus = nextPage === 1 || softwareLoading.status
        setSoftwareFaults(current => nextPage === 1 ? {} : { ...current, history: undefined })
        setSoftwareLoading({ status: readSoftwareStatus, history: true })
        const fail = (lane: 'status' | 'history', reason: unknown) => {
          if (vehicleCurrent()) setSoftwareFaults(current => ({ ...current, [lane]: reason instanceof ApiError ? reason.message : '读取失败，请重试' }))
        }
        await Promise.allSettled([
          ...(readSoftwareStatus ? [matelinkApi.getCarStatus(selected.id, selected)
            .then(result => { if (vehicleCurrent()) setStatus(result) })
            .catch(reason => fail('status', reason))
            .finally(() => { if (vehicleCurrent()) setSoftwareLoading(current => ({ ...current, status: false })) })] : []),
          analysisApi.getUpdates(selected, nextPage, { isCurrent: vehicleCurrent })
            .then(result => { if (vehicleCurrent()) { setUpdates(result.items); setPage(nextPage); setUpdatesHasMore(result.hasMore); setUpdatesLoaded(true) } })
            .catch(reason => fail('history', reason))
            .finally(() => { if (vehicleCurrent()) setSoftwareLoading(current => ({ ...current, history: false })) }),
        ])
      } else if (kind === 'temperature') {
        const temperatureCurrent = () => {
          try { return valid() && Taro.getStorageSync(carSelectionStorageKey(session.userId)) === preferred } catch { return false }
        }
        const fail = (lane: 'status' | 'drives' | 7 | 30, reason: unknown) => {
          if (!temperatureCurrent()) return
          const description = reason instanceof ApiError ? reason.message : '读取失败，请重试'
          setTemperatureFaults(current => ({ ...current, [lane]: description }))
        }
        // Each result is published independently so a slow or failed snapshot cannot hide history.
        await Promise.allSettled([
          matelinkApi.getCarSnapshot(selected.id, selected).then(publishStatus).catch(reason => fail('status', reason)),
          analysisApi.getHistory(selected, 'drives', { isCurrent: temperatureCurrent }).then(result => { if (temperatureCurrent()) setDrives(result.items) }).catch(reason => fail('drives', reason)),
          ...([7, 30] as const).map(days => matelinkApi.getClimateHistory(selected.id, days, selected)
            .then(result => { if (temperatureCurrent()) setClimateSamples(current => ({ ...current, [days]: result.samples })) })
            .catch(reason => fail(days, reason))),
        ])
      } else if (['location', 'tpms', 'tpmsSettings', 'sentry'].includes(kind)) {
        if (kind === 'location') void requestLastObservations(selected).then(result => {
          if (vehicleCurrent()) setLastLocation(previous => mergeLastObservations({ car_id: selected.id, fields: previous ? { location: previous } : {} }, result).fields.location)
        }).catch(reason => {
          if (vehicleCurrent() && reason instanceof ApiError && [401, 403, 404].includes(reason.status ?? 0)) setLastLocation(undefined)
        })
        const result = await matelinkApi.getCarSnapshot(selected.id, selected)
        if (!vehicleCurrent()) return
        publishStatus(result)
        if (kind === 'tpms' || kind === 'temperature') {
          // TPMS: highway-factor evidence for the trend conclusion.
          // Temperature: drive records are the historical temperature
          // authority (App parity). Failure leaves drives empty and
          // both surfaces degrade honestly.
          try {
            const tripResult = await analysisApi.getHistory(selected, 'drives', { isCurrent: valid })
            if (!valid()) return
            setDrives(tripResult.items)
            // Cabin temperature history is recorded server-side from this
            // version on; older drives only carry one outside average.
            const [week, month] = await Promise.all([
              matelinkApi.getClimateHistory(selected.id, 7, selected).catch(() => null),
              matelinkApi.getClimateHistory(selected.id, 30, selected).catch(() => null),
            ])
            if (!valid()) return
            setClimateSamples({
              7: week?.samples ?? [],
              30: month?.samples ?? [],
            })
          } catch { /* dependent surfaces degrade to current-only data */ }
        }
      } else if (['countries', 'regions'].includes(kind)) {
        const result = await analysisApi.getHistory(selected, 'drives', { isCurrent: vehicleCurrent })
        if (!vehicleCurrent()) return
        setDrives(result.items); setHistoryCoverage({ drives: result.complete })
      } else {
        await Promise.allSettled((['drives', 'charges'] as const).map(async lane => {
          try {
            const result = await analysisApi.getHistory(selected, lane, { isCurrent: vehicleCurrent })
            if (!vehicleCurrent()) return
            if (lane === 'drives') setDrives(result.items as Drive[])
            else setCharges(result.items as Charge[])
            setHistoryCoverage(current => ({ ...current, [lane]: result.complete }))
          } catch (reason) {
            if (vehicleCurrent()) setHistoryFaults(current => ({ ...current, [lane]: reason instanceof ApiError ? reason.message : '读取失败，请重试' }))
          }
        }))
      }
    } catch (reason) {
      if (isCurrentOwner()) setError(reason instanceof ApiError ? reason.message : reason instanceof Error && ['请先在更多中完成特斯拉账号登录', '当前账号暂无车辆'].includes(reason.message) ? reason.message : '当前数据读取失败，请稍后重试')
    } finally { if (isCurrentOwner()) setLoading(false) }
  }
  useSessionRecoveryReload(() => { if (pageVisible.current) void load() })
  useDidShow(() => { pageVisible.current = true; void load() })
  useDidHide(() => { pageVisible.current = false; invalidate() })
  useUnload(() => { pageVisible.current = false; invalidate() })
  const session = readAppSession(Taro)
  const storageUsage = kind === 'settings' ? localStorageUsage(Taro) : null
  const costScope = car && session?.userId ? { userId: session.userId, origin: getApiOrigin(), stableId: car.stableId } : null
  const displayCharges = costScope ? overlayChargeCosts(Taro, costScope, charges, chargeEstimatePrice(Taro, costScope)) : charges
  const report = annualReport(drives, displayCharges, year)
  const driveHistoryReady = historyCoverage.drives !== undefined, chargeHistoryReady = historyCoverage.charges !== undefined
  const complete = historyCoverage.drives === true && historyCoverage.charges === true
  const hasReportHistory = driveHistoryReady || chargeHistoryReady
  const historyScopeText = (['drives', 'charges'] as const).map(lane => `${lane === 'drives' ? '行程' : '充电'}历史${historyFaults[lane] ? '读取失败，未纳入统计' : historyCoverage[lane] === undefined ? '读取中，未纳入统计' : historyCoverage[lane] ? '当前响应已翻页完成' : '部分覆盖（最多500条/25页）'}`).join('；')
  const exportedDrives = exportType === 'charges' ? [] : filterHistory(drives, exportQuery), exportedCharges = exportType === 'drives' ? [] : filterHistory(displayCharges, exportQuery)
  const exportAvailable = (exportType === 'charges' || driveHistoryReady) && (exportType === 'drives' || chargeHistoryReady)
  const exportComplete = (exportType === 'charges' || historyCoverage.drives === true) && (exportType === 'drives' || historyCoverage.charges === true)
  const reportLines = [`MateLink ${year} 年度报告`, `时区：本机显示时区；${historyScopeText}`,
    `行程 ${driveHistoryReady ? `${report.trips.length} 次` : '未取得'}；充电 ${chargeHistoryReady ? `${report.sessions.length} 次` : '未取得'}`,
    ...(driveHistoryReady ? [`已知距离 ${report.drive.distance.value ?? '未知'} km（${report.drive.distance.known}/${report.drive.distance.total}）`,
      `已知净能量 ${report.drive.energy.value ?? '未知'} kWh（${report.drive.energy.known}/${report.drive.energy.total}）`, `配对平均能耗 ${report.drive.efficiency.value ?? '未知'} kWh/100km（${report.drive.efficiency.known}/${report.drive.efficiency.total}）`] : ['行程历史未取得，行程指标未统计']),
    ...report.costs.map(cost => `${report.sessions.some(row => (row as {costProvenance?:string}).costProvenance === 'estimate' && (row.currencyCode ?? row.currency) === cost.currency) ? '≈' : ''}已知费用 ${cost.value.toFixed(2)} ${cost.currency}（${cost.count}条）`),
    chargeHistoryReady ? `本机手填费用 ${report.sessions.filter(row => (row as {costProvenance?:string}).costProvenance === 'manual').length} 条；估算 ${report.sessions.filter(row => (row as {costProvenance?:string}).costProvenance === 'estimate').length} 条；不改服务端账单` : '充电历史未取得，费用未统计']
  const exportFile = async (pdf = false) => {
    try {
      if (loading || error || !car || owner.current !== scopeKey() || (pdf ? !hasReportHistory : !exportAvailable)) return
      const filePath = `${Taro.env.USER_DATA_PATH}/matelink-${pdf ? 'report' : 'history'}-${Date.now()}.${pdf ? 'pdf' : exportFormat}`
      const fs = Taro.getFileSystemManager()
      if (pdf) fs.writeFileSync(filePath, reportPdf(reportLines))
      else fs.writeFileSync(filePath, exportFormat === 'csv' ? historyCsv(exportedDrives, exportedCharges) : historyJson(exportedDrives, exportedCharges, exportComplete), 'utf8')
      if (pdf) await Taro.openDocument({ filePath, fileType: 'pdf', showMenu: true })
      else await Taro.shareFileMessage({ filePath, fileName: `MateLink-history.${exportFormat}` })
    } catch { setError('文件未能打开或分享，请在微信中重试；原历史数据已保留') }
  }
  const saveTariff = () => {
    const session = readAppSession(Taro)
    if (!session?.userId) { setError('请先登录后保存当前账号设置'); return }
    if (owner.current !== scopeKey()) { setError('账号已切换，请重新打开设置后填写'); return }
    const numbers = [tariff.peak, tariff.flat, tariff.valley].map(value => value.trim() ? Number(value) : NaN)
    if (!/^[A-Z]{3}$/.test(tariff.currency) || numbers.some(value => !Number.isFinite(value) || value < 0 || value > 100)) { setError('请输入币种代码及有效的峰、平、谷价格，真实0允许保存'); return }
    const key = tariffKey(session.userId, getApiOrigin())
    const periods = [tariff.peakRanges, tariff.flatRanges, tariff.valleyRanges].map(parseTariffPeriods)
    if (periods.some(value => value === null) || !validTariffPeriods(periods[0]!, periods[1]!, periods[2]!)) { setError('时段需覆盖24小时且互不重叠，例如10-15,18-21；跨午夜请分成两段'); return }
    const defaultPrice = tariff.defaultPrice.trim() ? Number(tariff.defaultPrice) : undefined
    if ((!tariff.enabled && defaultPrice === undefined) || (defaultPrice !== undefined && (!Number.isFinite(defaultPrice) || defaultPrice < 0 || defaultPrice > 100))) { setError('请输入有效默认电价，真实0允许保存'); return }
    let timeZone: string
    try { timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone; if (!timeZone) throw Error() } catch { setError('无法确认电价时区，本次设置未保存'); return }
    const value = { ...tariff, peak: numbers[0], flat: numbers[1], valley: numbers[2], timeZone, ...(defaultPrice === undefined ? {} : { defaultPrice }), peakHours: periods[0]!, flatHours: periods[1]!, valleyHours: periods[2]!, source: 'user_configured', estimateOnly: true }
    try { const existing = Taro.getStorageSync(key); if (existing != null && existing !== '' && !readTariff(Taro, session.userId, getApiOrigin())) throw Error('unknown_archive'); if (!canStoreCache(Taro, key, value)) throw Error(); Taro.setStorageSync(key, value); setError(null); Taro.showToast({ title: '本机电价设置已保存', icon: 'success' }) }
    catch { setError('本机设置未保存，已有数据保留') }
  }
  const findHistoricPosition = async () => {
    if (!car || loading || owner.current !== scopeKey()) return
    const at = Date.parse(`${targetDate}T${targetTime}:00`)
    if (!Number.isFinite(at)) { setError('请选择有效的日期和时刻'); return }
    const scope = scopeKey(), operation = ++epoch.current
    const valid = () => { try { return epoch.current === operation && scopeKey() === scope } catch { return false } }
    setLoading(true); setHistoricPosition(null); setHistoricReason(null); setError(null)
    try {
      const within = (row: Drive | Charge) => !isHistoryQuarantined(row) && Date.parse(row.startDate || '') <= at && Date.parse(row.endDate || '') >= at
      const drive = drives.find(within), charge = displayCharges.find(within)
      if (drive) {
        const evidence = await analysisApi.getDriveEvidence(car, drive.id, { isCurrent: valid })
        if (!valid()) return
        if (!evidence.drive || !sameHistoryIdentity(drive, evidence.drive)) { setHistoricReason('行程来源信息不一致，不能显示历史位置。'); return }
        const nearest = evidence.points.filter(point => mapCoordinate(point.latitude, point.longitude)).sort((a, b) => Math.abs(Date.parse(a.date) - at) - Math.abs(Date.parse(b.date) - at))[0]
        if (nearest) setHistoricPosition({ latitude: nearest.latitude!, longitude: nearest.longitude!, at: nearest.date, source: evidence.source, label: '最近已有的行程位置采样（非插值）' })
        else setHistoricReason('该行程未提供合格的位置采样，不能重建请求时刻的位置。')
      } else if (charge) {
        const evidence = await analysisApi.getChargeEvidence(car, charge.id, { isCurrent: valid })
        if (!valid()) return
        const point = evidence.charge
        if (!point || !sameHistoryIdentity(charge, point)) { setHistoricReason('充电来源信息不一致，不能显示历史位置。'); return }
        if (point && mapCoordinate(point.latitude, point.longitude)) setHistoricPosition({ latitude: point.latitude!, longitude: point.longitude!, at: null, source: point.source, label: '充电记录的地点（未提供逐点位置时间）' })
        else setHistoricReason('该充电记录没有有效的地点坐标。')
      } else {
        const parked = complete ? buildParkedWindows(drives, charges, true).find(window => Date.parse(window.startDate) <= at && Date.parse(window.endDate) >= at) : undefined
        if (parked) {
          const verifier = createParkedProofVerifier(car, valid), proofs = await verifier.verify([parked])
          if (!valid()) return
          const proof = proofs.has(parkedProofKey(parked)) ? verifier.get(parked) : null
          if (!proof) { setHistoricReason('该驻车窗口尚未通过来源与相邻关系核验。'); return }
          if (proof.linkedChargeId || proof.chargeSessionsComplete !== true) { setHistoricReason('该窗口含充电或充电覆盖未确认，不能推断该时刻的位置。'); return }
          const older = drives.filter(row => row.id === parked.olderId)
          if (older.length !== 1) { setHistoricReason('行程来源信息不一致，不能显示历史位置。'); return }
          const detail = await matelinkApi.getDriveDetail(car.id, parked.olderId, car)
          if (!valid()) return
          if (detail && sameHistoryIdentity(older[0], detail) && mapCoordinate(detail.endLatitude, detail.endLongitude)) setHistoricPosition({ latitude: detail.endLatitude!, longitude: detail.endLongitude!, at: detail.endDate, source: detail.source, label: '相邻行程间可用的起点位置报告（非请求时刻独立位置）' })
          else setHistoricReason('相邻行程之间缺少合格位置，不能推断驻车时刻位置。')
        } else setHistoricReason('当前已读历史没有覆盖该时刻的合格记录；不代表当时没有行程。')
      }
    } catch (reason) { if (valid()) setError(reason instanceof ApiError ? reason.message : '历史位置暂时无法读取') }
    finally { if (valid()) setLoading(false) }
  }
  const shownStatus = status ? displayVehicleStatus(status) : null
  const historicalLocation = !status?.locationCleared && lastLocation && typeof lastLocation.value === 'object' && (!status || statusCached || status.missingFields?.includes('location')) ? lastLocation : undefined
  const locationValue = status?.location ?? (historicalLocation && typeof historicalLocation.value === 'object' ? historicalLocation.value : null)
  const coordinate = mapCoordinate(locationValue?.latitude, locationValue?.longitude)
  const statusNotice = statusCached ? `上次状态报告 · ${status?.observedAt || '报告时间未提供'}；当前状态尚未刷新。` : previousStatusNotice(status)
  const historicCoordinate = mapCoordinate(historicPosition?.latitude, historicPosition?.longitude)
  const profileEpoch = epoch.current
  return <View className={`page tools-page subpage-page ${appearance.className}`}>
    <SubpageHeader title={titles[kind]} subtitle={car?.displayName || car?.name || (noFetch.has(kind) ? null : '所选车辆')} />
    {!noFetch.has(kind) ? <Button className="button button-secondary" loading={loading} onClick={() => { void load() }}>刷新数据</Button> : null}
    {error ? <Text className="error">{error}</Text> : null}
    {statusNotice && ['temperature', 'location', 'tpms', 'tpmsSettings', 'sentry'].includes(kind) ? <Text className="metric-source">{statusNotice}</Text> : null}
    {kind === 'account' ? <AccountManagementPanel sessionUserId={session?.userId ?? null} /> : null}
    {kind === 'settings' ? <>
      <PresentationPreferences />
      <Text className="settings-section-heading">账号与车辆</Text>
      <View className="card settings-directory">
        {([
          ['account', '账号与授权管理', 'account'],
          ['tpmsSettings', '胎压提醒设置', 'battery'],
          ['maps', '地图与导航', 'map'],
        ] as const).map(([target, label, icon]) =>
          <Button key={target} className="settings-nav-row" onClick={() => Taro.navigateTo({ url: `/pages/tools/index?kind=${target}` })}><View className="settings-nav-label"><VisualIcon name={icon} /><Text>{label}</Text></View><Text>›</Text></Button>)}
      </View>
      <Text className="settings-section-heading">数据与偏好</Text>
      <View className="card settings-directory">
        {([
          ['language', '语言与单位', 'settings'],
          ['tariff', '分时电价设置', 'energy'],
          ['permissions', '提醒与权限', 'shield'],
          ['localData', '本机数据与升级', 'update'],
          ['about', '关于 MateLink', 'info'],
        ] as const).map(([target, label, icon]) =>
          <Button key={target} className="settings-nav-row" onClick={() => Taro.navigateTo({ url: `/pages/tools/index?kind=${target}` })}><View className="settings-nav-label"><VisualIcon name={icon} /><Text>{label}</Text></View><Text>›</Text></Button>)}
      </View>
    </> : null}
    {kind === 'localData' ? <>
      <View className="card local-data-status">
        <SectionHeading icon="shield" title="本机数据与升级" />
<Text className="muted">升级保留：登录、费用、手动旅程和设置；不清空历史，也不要求重新授权。退出登录与删除账号是不同操作。</Text>
        {storageUsage ? <Text className="muted">本机已用 {Math.ceil(storageUsage.totalBytes / 1024)} / {storageUsage.budgetBytes / 1024} KiB；用户资料 {Math.ceil(storageUsage.userBytes / 1024)} KiB；新缓存为用户资料预留 {storageUsage.reservedUserBytes / 1024} KiB。</Text>
          : <Text className="muted">暂时无法读取存储状态；已有资料不会因此删除。</Text>}
<Text className="muted">空间不足：停止新增缓存并提示，不自动删除手填费用或手动旅程。</Text>
<Text className="muted">非正常升级：卸载微信、主动清理存储或撤销授权；摘要导出不是完整恢复备份。</Text>
      </View>
    </> : null}
    {kind === 'language' ? <View className="card">
      <SectionHeading icon="settings" title="语言与单位" />
      <Text className="status-value">简体中文</Text><Text className="muted">当前小程序提供简体中文；尚未提供的翻译不显示为可切换项。</Text>
      <Text className="muted">与 App 对齐：距离 km，速度 km/h，能耗 kWh/100km，温度 °C；胎压使用已确认的 bar/psi，不猜测单位。</Text>
    </View> : null}
    {kind === 'maps' ? <View className="card">
      <SectionHeading icon="map" title="地图与导航" />
      <Text className="muted">小程序使用微信原生地图与地点导航，不读取手机定位来替代车辆位置。</Text>
      <Text className="muted">App 的高德密钥配置不在小程序中重复保存。仅对已有有效车辆或站点坐标开放导航；发送车机导航需要独立权限。</Text>
    </View> : null}
    {kind === 'permissions' ? <View className="card">
      <SectionHeading icon="shield" title="提醒与权限" />
      <Text className="muted">前台新行程与充电提示自动去重。微信订阅通知尚未接入，不能将页面提示当作后台消息送达。</Text>
      <Button className="button button-secondary" onClick={() => Taro.openSetting()}>查看微信权限设置</Button>
    </View> : null}
    {kind === 'tariff' ? <View className="card">
      <SectionHeading icon="energy" title="分时电价" />
      <Text className="muted">可按 App 编辑峰、平、谷价格与时段；本机配置仅作估算依据，不覆盖服务端实际费用。</Text>
      <Text className="section-title">价格</Text>
      <View className="tariff-price-grid">
        {(['currency', 'peak', 'flat', 'valley'] as const).map(key => <View className="tariff-field" key={key}><Text>{({ currency: '币种（例如 CNY）', peak: '峰价 / kWh', flat: '平价 / kWh', valley: '谷价 / kWh' })[key]}</Text><Input value={tariff[key]} type={key === 'currency' ? 'text' : 'digit'} onInput={event => setTariff({ ...tariff, [key]: key === 'currency' ? event.detail.value.toUpperCase() : event.detail.value })} /></View>)}
      </View>
      <View className="status"><Text>启用分时电价</Text><Switch checked={tariff.enabled} onChange={event => setTariff({ ...tariff, enabled: event.detail.value })} /></View>
      <View className="tariff-field"><Text>默认充电电价 / kWh（缺账单估算，关闭分时时也使用）</Text><Input value={tariff.defaultPrice} type="digit" onInput={event => setTariff({ ...tariff, defaultPrice: event.detail.value })} /></View>
      <Text className="section-title">时段</Text>
      {(['peakRanges', 'flatRanges', 'valleyRanges'] as const).map(key => <View className="tariff-field" key={key}><Text>{({ peakRanges: '峰段小时', flatRanges: '平段小时', valleyRanges: '谷段小时' })[key]}</Text><Input value={tariff[key]} onInput={event => setTariff({ ...tariff, [key]: event.detail.value })} /></View>)}
      <Text className="muted">时段左闭右开、覆盖24小时且不重叠；跨午夜分两段。电价记录保存时本机IANA时区，估算不随设备移动改时区。关闭分时后只按明确默认电价估算。</Text>
      <Button className="button button-secondary" onClick={() => setTariff({ ...tariff, currency: 'CNY', peak: '1', flat: '.7', valley: '.3', peakRanges: DEFAULT_TARIFF_PERIODS.peak, flatRanges: DEFAULT_TARIFF_PERIODS.flat, valleyRanges: DEFAULT_TARIFF_PERIODS.valley, enabled: true })}>恢复 App 默认时段和参考价格</Button>
      <Button className="button" onClick={saveTariff}>保存本机电价</Button>
    </View> : null}
    {kind === 'about' ? <View className="card about-card">
      <SectionHeading icon="info" title="MateLink 车迹" />
      <Text className="about-version">小程序 {APP_MINIPROGRAM_VERSION}</Text>
      {APP_BUILD_LABEL ? <Text className="muted">{`构建 ${APP_BUILD_LABEL}`}</Text> : null}
      <Text className="muted">查看车辆状态、行程、充电和历史分析。</Text>
      <Button className="button button-secondary" ariaLabel={showAboutHistory ? '收起版本历史' : '展开版本历史'} onClick={() => setShowAboutHistory(value => !value)}>{showAboutHistory ? '收起版本历史' : '展开版本历史'}</Button>
      {showAboutHistory ? <View className="about-history-panel">{ABOUT_VERSION_HISTORY.map(item => <View className="about-history-row" key={item.version}>
        <Text className="about-history-version">{item.version}</Text><Text className="muted">{item.summary}</Text>
      </View>)}</View> : null}
      <Button className="button button-secondary" onClick={() => Taro.navigateTo({ url: '/pages/legal/index?kind=privacy' })}>隐私指引</Button>
      <Button className="button button-secondary" onClick={() => Taro.navigateTo({ url: '/pages/legal/index?kind=terms' })}>服务条款</Button>
      <Button className="button button-secondary" onClick={() => { void Taro.setClipboardData({ data: 'https://github.com/Jovifei/tesla-master-mimo/issues' }) }}>复制问题反馈地址</Button>
    </View> : null}

    {kind === 'location' ? coordinate ? <View className="card"><SectionHeading icon="map" title="车辆位置" /><Map onError={() => setError("地图暂时不可用，请检查微信权限后重试")} className="vehicle-map" latitude={coordinate.latitude} longitude={coordinate.longitude} scale={14} markers={[{ id: 1, ...coordinate, iconPath: '/assets/tabs/vehicle-selected.png', width: 24, height: 24, title: car?.displayName || '车辆位置' }]} /><Text className="metric-source">{historicalLocation ? '上次位置观测' : '状态报告时间（非位置独立观测时间）'} · {historicalLocation?.observed_at || status?.observedAt || '未提供'}</Text><Text className="muted">地图底图仍需网络；上次位置不能确认车辆现在仍在原处。</Text><Button className="button button-secondary" onClick={() => Taro.navigateTo({ url: '/pages/tools/index?kind=whereWasI' })}>查询历史时刻的位置</Button></View> : <View className="card"><SectionHeading icon="map" title="车辆位置" /><Text>暂无有效的位置观测</Text></View> : null}
    {kind === 'whereWasI' ? <View className="card"><SectionHeading icon="clock" title="当时在哪里" /><Text className="muted">查询时刻使用本机显示时区；仅展示已有报告和实际采样，不插值或生成未知位置。{complete ? '已读历史已翻页完成。' : '当前为有界部分历史。'}</Text><View className="tools-actions"><Picker mode="date" value={targetDate} onChange={event => setTargetDate(event.detail.value)}><Text>{targetDate} ⌄</Text></Picker><Picker mode="time" value={targetTime} onChange={event => setTargetTime(event.detail.value)}><Text>{targetTime} ⌄</Text></Picker></View><Button className="button" loading={loading} disabled={!car} onClick={() => { void findHistoricPosition() }}>查询这个时刻</Button>{historicReason ? <Text className="muted">{historicReason}</Text> : null}{historicCoordinate && historicPosition ? <><Map className="vehicle-map" onError={() => setError('地图暂时不可用，位置报告已保留')} latitude={historicCoordinate.latitude} longitude={historicCoordinate.longitude} scale={14} markers={[{ id: 1, ...historicCoordinate, iconPath: '/assets/tabs/vehicle-selected.png', width: 24, height: 24 }]} /><Text className="muted">{historicPosition.label}</Text><Text className="metric-source">{historicPosition.at || '独立位置观测时间未知'} · {historicPosition.source || '来源未标明'}</Text></> : null}</View> : null}
    {kind === 'tpmsSettings' && car && session?.userId ? <TpmsSettingsPanel scope={{ origin: getApiOrigin(), userId: session.userId, stableId: car.stableId }} snapshot={status?.tpms} history={readTpmsCache(Taro, session.userId, getApiOrigin(), car.stableId)} isCurrent={() => { try { return epoch.current === profileEpoch && owner.current === scopeKey() } catch { return false } }} /> : null}
    {kind === 'tpms' ? <TpmsPanel profile={costScope && owner.current === scopeKey() ? readTpmsProfile(Taro, costScope) : null} snapshot={status?.tpms} report={status?.tpmsReport} history={car && session?.userId ? readTpmsCache(Taro, session.userId, getApiOrigin(), car.stableId) : null} trendDrives={drives.map(drive => ({ endDate: drive.endDate ?? null, speedMaxKmh: drive.speedMaxKmh ?? null }))} /> : null}
    {kind === 'temperature' ? (() => {
      const trend = temperatureTrendPoints(drives, temperatureWindow, Date.now())
      const climatePoints = (climateSamples[temperatureWindow] ?? []).map(sample => ({
        date: sample.observedAt,
        insideTempC: sample.insideTempC,
        outsideTempC: sample.outsideTempC,
      }))
      const insidePoints = climatePoints.filter(point => point.insideTempC != null)
      const climateOutside = climatePoints.filter(point => point.outsideTempC != null)
      const chooseWindow = (days: 7 | 30) => {
        setTemperatureWindow(days)
        setTemperatureSampleIndex(0)
        setTemperatureInsideSampleIndex(0)
      }
      return <View className="card">
        <SectionHeading icon="cloud" title="温度趋势" />
        {Object.keys(temperatureFaults).length ? <Button className="info-dot-trigger" ariaLabel="查看温度数据说明" onClick={() => {
          const details = [
            temperatureFaults.status ? '当前状态读取失败：' + temperatureFaults.status : '',
            temperatureFaults.drives ? '行程历史读取失败：' + temperatureFaults.drives : '',
            temperatureFaults[7] ? '近7天气候历史读取失败：' + temperatureFaults[7] : '',
            temperatureFaults[30] ? '近30天气候历史读取失败：' + temperatureFaults[30] : '',
          ].filter(Boolean).join('\n')
          void Taro.showModal({ title: '温度数据说明', content: details + '\n可点击刷新数据重试。', showCancel: false })
        }}>!</Button> : null}
        <View className="metric-grid"><MetricValue label="车内温度" value={shownStatus?.insideTemp} unit="°C" unavailableLabel="—" /><MetricValue label="车外温度" value={shownStatus?.outsideTemp} unit="°C" unavailableLabel="—" /></View>
        <View className="tools-actions"><Button className={temperatureWindow === 7 ? 'button' : 'button-secondary'} onClick={() => chooseWindow(7)}>近7天</Button><Button className={temperatureWindow === 30 ? 'button' : 'button-secondary'} onClick={() => chooseWindow(30)}>近30天</Button></View>
        {insidePoints.length ? (
          <>
            <EvidenceCurve id="temperature-history-inside" title="车内温度历史（持续采样）" unit="°C" points={insidePoints} valueOf={point => point.insideTempC} selected={temperatureInsideSampleIndex} onSelect={setTemperatureInsideSampleIndex} isCurrent={() => true} />
            <InfoTip title="车内温度" content="每小时车内温度取自已保存的车辆采样；没有采样的时段断开，不插值。" />
          </>
        ) : (
          <Text className="muted">
            {temperatureFaults[temperatureWindow]
              ? '车内温度历史读取失败，请查看数据说明并重试。'
              : `车内温度历史从本版本开始由服务端持续记录，近${temperatureWindow}天还没有已保存的采样。本版本之前的行程没有逐点车内温度，不能补造曲线。`}
          </Text>
        )}
        {climateOutside.length ? (
          <>
            <EvidenceCurve id="temperature-history-outside-climate" title="车外温度历史（持续采样）" unit="°C" points={climateOutside} valueOf={point => point.outsideTempC} selected={temperatureSampleIndex} onSelect={setTemperatureSampleIndex} isCurrent={() => true} />
            <InfoTip title="车外温度" content={`车外温度取自持续采样；窗口内共 ${climateOutside.length} 个合格采样点。`} />
          </>
        ) : trend.points.length ? (
          <>
            <EvidenceCurve id="temperature-history-outside" title="车外温度历史（行程报告）" unit="°C" points={trend.points} valueOf={point => point.outsideTempC} selected={temperatureSampleIndex} onSelect={setTemperatureSampleIndex} isCurrent={() => true} />
            <InfoTip title="车外温度" content={`每点为一次行程开始时报告的车外温度；窗口内行程 ${trend.drivesInWindow} 条，合格温度点 ${trend.points.length} 个。`} />
          </>
        ) : (
          <Text className="muted">
            {temperatureFaults[temperatureWindow] || temperatureFaults.drives ? '车外温度历史读取不完整，请查看数据说明并重试。' : trend.unavailableReason === 'no_history_in_window'
              ? `近${temperatureWindow}天内暂无行程记录，无法生成温度历史。`
              : '窗口内行程未提供合格的车外温度记录，无法生成温度历史。'}
            历史温度只取自已记录行程与持续采样，不以状态报告时间伪造曲线。
          </Text>
        )}
      </View>
    })() : null}
    {kind === 'sentry' ? <View className="card"><SectionHeading icon="shield" title="哨兵历史" /><MetricValue label="当前哨兵状态" value={status?.sentryMode == null ? null : status.sentryMode ? '开启' : '关闭'} /><Text className="muted">当前状态不能还原告警事件。App 本机保存的哨兵历史未通过服务端共享，当前小程序没有已验证事件历史。</Text></View> : null}
    {kind === 'updates' ? <>
      <View className="card"><SectionHeading icon="update" title="车辆软件" />
        {softwareLoading.status ? <Text className="muted">车辆软件状态读取中</Text> : null}
        {softwareFaults.status ? <Text className="error">车辆软件状态读取失败：{softwareFaults.status}</Text> : null}
        <MetricValue label="车辆已装版本" value={status?.softwareVersion ?? null} />
        <MetricValue label="可更新状态" value={status?.updateAvailable == null ? '未知' : status.updateAvailable ? '有可用更新' : '暂无可用更新'} />
        <MetricValue label="更新状态" value={status?.softwareUpdate?.status ?? null} />
        {status?.softwareUpdate?.downloadPercent != null ? <MetricValue label="下载进度" value={status.softwareUpdate.downloadPercent} unit="%" /> : null}
        {status?.softwareUpdate?.installPercent != null ? <MetricValue label="安装进度" value={status.softwareUpdate.installPercent} unit="%" /> : null}
      </View>
      <View className="card"><SectionHeading icon="update" title="软件更新历史" />
        {softwareLoading.history ? <Text className="muted">软件历史读取中</Text> : null}
        {softwareFaults.history ? <Text className="error">软件历史读取失败：{softwareFaults.history}</Text> : null}
        {updatesLoaded && (!softwareLoading.history && !softwareFaults.history || updates.length > 0) ? <Text className="muted">第 {page} 页 · 本页 {updates.length} 条</Text> : null}
        {updates.length ? updates.map(update => <View className="status" key={update.id}><Text>{update.version || '版本未提供'}</Text><Text>{historyDateTime(update.startDate)}</Text></View>) : updatesLoaded && !softwareLoading.history && !softwareFaults.history ? <Text>当前页暂无已记录的软件更新</Text> : null}
        <Text className="muted">仅当前响应记录，不代表全部软件历史。</Text>
        <View className="tools-actions">{page > 1 ? <Button disabled={softwareLoading.history} onClick={() => { void load(page - 1) }}>上一页</Button> : null}{updatesHasMore ? <Button disabled={softwareLoading.history} onClick={() => { void load(page + 1) }}>下一页</Button> : null}</View>
      </View>
    </> : null}
    {(kind === 'report' || kind === 'export') && car && !error && (!hasReportHistory || kind === 'export') ? <Text className="muted">{historyScopeText}</Text> : null}
    {(kind === 'report' || kind === 'export') && car && !error && hasReportHistory ? <>
      {kind === 'report' ? <>
        <View className="card"><SectionHeading icon="chart" title="报告范围" />
          <Picker mode="date" fields="year" value={String(year)} onChange={event => setYear(Number(event.detail.value))}><View className="status"><Text>报告年份</Text><Text>{year} ⌄</Text></View></Picker>
          <Text className="muted">{historyScopeText}；日期按本机显示时区分组。</Text>
        </View>
        <View className="card"><SectionHeading icon="chart" title="年度摘要" />
          <View className="subpage-summary-strip metric-grid"><MetricValue label="行程次数" value={driveHistoryReady ? report.trips.length : null} unit="次" /><MetricValue label="充电次数" value={chargeHistoryReady ? report.sessions.length : null} unit="次" /><MetricValue label="已知距离" value={driveHistoryReady ? report.drive.distance.value : null} unit="km" /><MetricValue label="配对平均能耗" value={driveHistoryReady ? report.drive.efficiency.value : null} unit="kWh/100km" negative={(report.drive.efficiency.value ?? 0) < 0} /></View>
          <Text className="muted">{driveHistoryReady ? `配对覆盖 ${report.drive.efficiency.known}/${report.drive.efficiency.total}；能量与距离独立计数。` : '行程历史未取得，行程指标未统计。'}{chargeHistoryReady ? `含本机手填费用 ${report.sessions.filter(row => (row as { costProvenance?: string }).costProvenance === 'manual').length} 条，估算 ${report.sessions.filter(row => (row as { costProvenance?: string }).costProvenance === 'estimate').length} 条，原始账单仍保留。` : '充电历史未取得，费用未统计。'}</Text>
          {report.costs.map(cost => <MetricValue key={cost.currency} label={`${cost.count}条已知费用`} value={report.sessions.some(row => (row as {costProvenance?:string}).costProvenance === 'estimate' && (row.currencyCode ?? row.currency) === cost.currency) ? `≈${cost.value.toFixed(2)}` : cost.value} unit={cost.currency} />)}
          <Button className="button" disabled={loading || Boolean(error) || !car} onClick={() => { void exportFile(true) }}>导出年度 PDF</Button>
        </View>
      </> : <>
        <View className="card"><SectionHeading icon="update" title="导出范围" />
          <View className="tools-actions"><Picker mode="selector" range={['CSV', 'JSON']} value={exportFormat === 'csv' ? 0 : 1} onChange={event => setExportFormat(Number(event.detail.value) === 1 ? 'json' : 'csv')}><Text>格式：{exportFormat.toUpperCase()} ⌄</Text></Picker><Picker mode="selector" range={['行程和充电', '仅行程', '仅充电']} value={['both', 'drives', 'charges'].indexOf(exportType)} onChange={event => setExportType((['both', 'drives', 'charges'] as const)[Number(event.detail.value)] || 'both')}><Text>内容：{({ both: '行程和充电', drives: '仅行程', charges: '仅充电' })[exportType]} ⌄</Text></Picker></View>
          <View className="tools-actions"><Picker mode="date" value={exportQuery.startDate} onChange={event => setExportQuery(selectHistoryDate(exportQuery, 'startDate', event.detail.value))}><Text>开始：{exportQuery.startDate || '不限'}</Text></Picker><Picker mode="date" value={exportQuery.endDate} onChange={event => setExportQuery(selectHistoryDate(exportQuery, 'endDate', event.detail.value))}><Text>结束：{exportQuery.endDate || '不限'}</Text></Picker></View>
        </View>
        <View className="card"><SectionHeading icon="update" title="导出文件" />
          <Text className="muted">行程 {exportType === 'charges' ? '未选择' : driveHistoryReady ? `${exportedDrives.length} 条` : '未取得'} · 充电 {exportType === 'drives' ? '未选择' : chargeHistoryReady ? `${exportedCharges.length} 条` : '未取得'}。导出原始日期、已知指标、来源与质量；手填费用和原始账单分列，不含车辆身份、精确位置、轨迹或令牌。</Text>
          {!exportAvailable ? <Text className="muted">当前选择包含未取得的历史，请重试或仅选择已取得的内容。</Text> : null}
          <Button className="button" disabled={loading || Boolean(error) || !car || !exportAvailable} onClick={() => { void exportFile() }}>导出文件并分享</Button>
        </View>
      </>}
    </> : null}
    {kind === 'countries' || kind === 'regions' ? <View className="card"><SectionHeading icon="map" title={kind === 'countries' ? '到访国家' : '到访地区'} /><Text className="muted">缺少可信国家/行政区编码和已授权地理解析合同，不能从地点文字推断到访国家或地区；当前仅列已有历史地点，不代表完整足迹。</Text>{[...new Set(drives.flatMap(drive => [drive.startAddress, drive.endAddress]).filter(Boolean))].slice(0, 100).map(address => <View className="status" key={address!}><Text>{address}</Text></View>)}</View> : null}
    {kind === 'vehiclePreview' ? <View className="card"><SectionHeading icon="vehicle" title="车辆预览" /><View className="vehicle-wireframe-stage" onTouchStart={event => {
        const [first, second] = previewTouches(event)
        if (first) gesture.current = { x: first.clientX, y: first.clientY, distance: second ? Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY) : 0, zoom, pan }
      }} onTouchMove={event => {
        const [first, second] = previewTouches(event), initial = gesture.current
        if (!first) return
        if (second && initial.distance > 0) setZoom(Math.max(.5, Math.min(3, initial.zoom * Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY) / initial.distance)))
        else setPan({ x: Math.max(-120, Math.min(120, initial.pan.x + first.clientX - initial.x)), y: Math.max(-120, Math.min(120, initial.pan.y + first.clientY - initial.y)) })
      }}><View className="vehicle-wireframe" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) perspective(600px) rotateX(55deg) rotateY(${angle}deg)` }}><View className={previewOpen.frunk ? 'preview-open' : ''} /><View className={previewOpen.doors ? 'preview-open' : ''} /><View className={previewOpen.port ? 'preview-open' : ''} /></View></View><Text className="section-title">视角与缩放</Text><Text className="muted">旋转角度</Text><Slider min={-180} max={180} value={angle} onChange={event => setAngle(event.detail.value)} /><Text className="muted">缩放</Text><Slider min={50} max={300} value={zoom * 100} onChange={event => setZoom(event.detail.value / 100)} /><Text className="section-title">示意开关</Text><View className="tools-actions">{(['doors', 'frunk', 'port'] as const).map(key => <Button key={key} onClick={() => setPreviewOpen({ ...previewOpen, [key]: !previewOpen[key] })}>{({ doors: '车门示意', frunk: '前备箱示意', port: '充电口示意' })[key]}：{previewOpen[key] ? '开' : '关'}</Button>)}</View><Button className="button button-secondary" onClick={() => { setAngle(0); setZoom(1); setPan({ x: 0, y: 0 }); setPreviewOpen({ doors: false, frunk: false, port: false }) }}>重置预览</Button><Text className="muted">车辆线框示意 · 可旋转、拖移、缩放；示意开关不发送任何车辆命令，不表示已载入实车3D模型。</Text></View> : null}
  </View>
}
