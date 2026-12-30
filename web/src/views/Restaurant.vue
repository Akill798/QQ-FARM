<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import MiniLineChart from '@/components/MiniLineChart.vue'
import { useAccountStore } from '@/stores/account'
import { useRestaurantStore } from '@/stores/restaurant'

const accountStore = useAccountStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const restaurant = useRestaurantStore()

const state = computed<any>(() => restaurant.state)
const automation = computed<any>(() => restaurant.automation)
const policy = computed<any>(() => automation.value?.policy || {})
const dashboard = computed<any>(() => restaurant.metrics?.dashboard || automation.value?.dashboard || null)
const metricsRecord = computed<any>(() => restaurant.metrics?.metrics || null)
const totals = computed<any>(() => metricsRecord.value?.totals || {})
const layoutAuto = computed<any>(() => automation.value?.layoutAuto || restaurant.metrics?.layoutAuto || null)
const metricsHistory = computed<any[]>(() => Array.isArray(restaurant.metrics?.history) ? restaurant.metrics.history : [])
const openOrders = computed<any[]>(() => state.value?.openOrders || [])
const trashes = computed<any[]>(() => state.value?.trashes || [])
const slots = computed<any[]>(() => state.value?.slots || [])
const previewResult = ref<any>(null)
const auxTabs = [
  { key: 'recipeProgress', label: '菜谱进度' },
  { key: 'employment', label: '员工概览' },
  { key: 'staffCandidates', label: '员工候选' },
  { key: 'studyDispatches', label: '学习派遣' },
  { key: 'restaurantTasks', label: '餐厅任务' },
  { key: 'layoutSet', label: '布局方案' },
  { key: 'furnitureLimits', label: '家具上限' },
  { key: 'buildInventory', label: '装修仓库' },
  { key: 'decorLevelRewards', label: '档次门槛' },
]
const pollOptions = [
  { label: '30 秒', value: 30000 },
  { label: '1 分钟', value: 60000 },
  { label: '2 分钟', value: 120000 },
  { label: '5 分钟', value: 300000 },
  { label: '10 分钟', value: 600000 },
]

function formatTime(value?: number) {
  if (!value)
    return '—'
  const date = new Date(Number(value))
  if (Number.isNaN(date.getTime()))
    return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function formatDuration(seconds?: number) {
  const total = Number(seconds || 0)
  if (!Number.isFinite(total) || total <= 0)
    return '0 分钟'
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`
}

function formatNumber(value: any, digits = 0) {
  const number = Number(value)
  if (!Number.isFinite(number))
    return '—'
  return number.toLocaleString('zh-CN', { maximumFractionDigits: digits })
}

function formatCompact(value: any) {
  const number = Number(value)
  if (!Number.isFinite(number))
    return '—'
  const abs = Math.abs(number)
  if (abs >= 100000000)
    return `${(number / 100000000).toFixed(2)} 亿`
  if (abs >= 10000)
    return `${(number / 10000).toFixed(1)} 万`
  return formatNumber(number)
}

function formatPercent(permyriad: any) {
  const number = Number(permyriad)
  if (!Number.isFinite(number))
    return '—'
  return `${(number / 100).toFixed(1)}%`
}

function sumBy(rows: any[], key: string) {
  return rows.reduce((sum, row) => sum + (Number(row?.[key]) || 0), 0)
}

const recentHistory = computed<any[]>(() => metricsHistory.value.slice(-60))
const lastHourStats = computed(() => {
  const cutoff = Date.now() - 60 * 60 * 1000
  const rows = metricsHistory.value.filter(row => Number(row.at) >= cutoff)
  const first = rows[0]?.at || 0
  const last = rows[rows.length - 1]?.at || 0
  const coinIncome = sumBy(rows, 'coinIncome')
  const restockCost = sumBy(rows, 'restockCost')
  return {
    samples: rows.length,
    spanMinutes: rows.length ? Math.max(0, Math.round((last - first) / 60000)) : 0,
    generated: sumBy(rows, 'generatedOrders'),
    accepted: sumBy(rows, 'acceptedOrders'),
    rejected: sumBy(rows, 'rejectedOrders'),
    checkouts: sumBy(rows, 'checkouts'),
    receipts: sumBy(rows, 'receipts'),
    coinIncome,
    expIncome: sumBy(rows, 'expIncome'),
    restockCost,
    restockCount: sumBy(rows, 'restockCount'),
    netCoin: coinIncome - restockCost,
    trashCleaned: sumBy(rows, 'trashCleaned'),
    errors: sumBy(rows, 'errors'),
  }
})

const forecast = computed(() => {
  const dashboardForecast = dashboard.value?.forecast || automation.value?.strategy || {}
  const stateForecast = state.value?.businessForecast || {}
  return {
    ordersPerHour: Number(dashboardForecast.ordersPerHour ?? stateForecast.ordersPerHour) || 0,
    coinPerHour: Number(dashboardForecast.coinPerHour ?? dashboardForecast.grossPerHour ?? stateForecast.coinPerHour) || 0,
    expPerHour: Number(dashboardForecast.expPerHour ?? stateForecast.expPerHour) || 0,
    sellOutAtMs: Number(stateForecast.sellOutAtMs) || 0,
    estimatedNetPerHour: Number(dashboardForecast.estimatedNetPerHour) || 0,
    typicalNetPerOrder: Number(dashboardForecast.typicalNetPerOrder) || 0,
  }
})

const levelView = computed(() => dashboard.value?.level || null)
const decorView = computed(() => dashboard.value?.decor || null)
const menuRows = computed<any[]>(() => {
  if (Array.isArray(dashboard.value?.menu) && dashboard.value.menu.length)
    return dashboard.value.menu
  return slots.value.filter(slot => slot.unlocked).map(slot => ({
    slotId: String(slot.slotId),
    dishId: String(slot.dishId || ''),
    name: '',
    slotType: Number(slot.slotType) === 1 ? 'main' : 'side',
    profit: 0,
    buy: 0,
    sell: 0,
    remaining: Number(slot.remaining) || 0,
    capacity: Number(slot.capacity) || 0,
    stockRatioPermyriad: Number(slot.capacity) > 0 ? Math.round(Number(slot.remaining) / Number(slot.capacity) * 10000) : 0,
    stockValue: 0,
  }))
})
const totalStockRatio = computed(() => {
  const rows = menuRows.value.filter(row => row.capacity > 0)
  if (!rows.length)
    return 0
  return Math.round(rows.reduce((sum, row) => sum + row.stockRatioPermyriad, 0) / rows.length)
})
const menuTotalProfit = computed(() => menuRows.value.reduce((sum, row) => sum + Number(row.profit) || 0, 0))
const menuStockValue = computed(() => menuRows.value.reduce((sum, row) => sum + Number(row.stockValue) || 0, 0))

const layout = computed<any>(() => restaurant.layoutSet?.layout || null)
const layoutFurnitures = computed<any[]>(() => layout.value?.furnitures || [])
const tablePositions = computed(() => layoutFurnitures.value
  .filter(item => String(item.item_id) === '18010001')
  .map(item => ({
    id: String(item.instance_id),
    x: Number(item.placement?.position_x) || 0,
    y: Number(item.placement?.position_y) || 0,
    direction: Number(item.placement?.direction) || 0,
    level: Number(item.level) || 1,
  })))
const stovePositions = computed(() => layoutFurnitures.value
  .filter(item => String(item.item_id) === '18020001')
  .map(item => ({ x: Number(item.placement?.position_x) || 0, y: Number(item.placement?.position_y) || 0 })))
const counterPositions = computed(() => layoutFurnitures.value
  .filter(item => String(item.item_id) === '18030001')
  .map(item => ({ x: Number(item.placement?.position_x) || 0, y: Number(item.placement?.position_y) || 0 })))
const tableLevelCounts = computed(() => {
  const counts: Record<number, number> = {}
  for (const table of tablePositions.value)
    counts[table.level] = (counts[table.level] || 0) + 1
  return counts
})

function tableLevelColor(level: number) {
  if (level >= 3)
    return '#7c3aed'
  if (level === 2)
    return '#2563eb'
  return '#10b981'
}

const orderSeries = computed(() => [
  { name: '新订单', color: '#f59e0b', points: recentHistory.value.map(row => Number(row.generatedOrders) || 0) },
  { name: '接单', color: '#10b981', points: recentHistory.value.map(row => Number(row.acceptedOrders) || 0) },
  { name: '结账回执', color: '#3b82f6', points: recentHistory.value.map(row => Number(row.receipts) || 0) },
])
const incomeSeries = computed(() => [
  { name: '金币收入', color: '#f59e0b', points: recentHistory.value.map(row => Number(row.coinIncome) || 0) },
  { name: '补菜支出', color: '#ef4444', points: recentHistory.value.map(row => Number(row.restockCost) || 0) },
])
const forecastSeries = computed(() => [
  { name: '预测单/时', color: '#10b981', points: recentHistory.value.map(row => Number(row.forecastOrders) || 0) },
])
const stockSeries = computed(() => [
  { name: '平均库存比例（%）', color: '#f59e0b', points: recentHistory.value.map(row => Math.round((Number(row.stockRatioPermyriad) || 0) / 100)) },
])

function load() {
  if (!currentAccountId.value)
    return
  void restaurant.refresh()
  void restaurant.loadAutomation()
  void restaurant.loadSnapshot()
  void restaurant.loadMetrics()
  void restaurant.loadLayout()
}

async function savePolicy() {
  try {
    await restaurant.saveAutomation({})
  }
  catch { /* error is shown by the store */ }
}

async function applyProfitPreset() {
  try {
    await restaurant.saveAutomation({
      enabled: true,
      checkoutDue: true,
      cleanTrash: true,
      autoOrders: true,
      autoRestock: true,
      autoReplace: true,
      autoResearch: true,
      autoLayout: true,
      autoHire: true,
      autoStaffOptimize: true,
      autoStudy: true,
      autoRestaurantTasks: true,
      staffCookTarget: 4,
      staffWaiterTarget: 2,
      staffHireTier: 3,
      submitOrders: false,
      coinReserve: 300000,
      maxOrdersPerRun: 5,
      pollIntervalMs: 30000,
    })
  }
  catch { /* error is shown by the store */ }
}

async function runNow() {
  await restaurant.runNow()
}

async function openAux(view: string) {
  await restaurant.loadAux(view)
}

async function optimizeLayout(apply = false) {
  previewResult.value = await restaurant.optimizeLayout(apply)
}

async function restock(slot: any) {
  if (!slot.dishId)
    return
  const raw = window.prompt(`档口 ${slot.slotId} 补菜数量（1-999）`, '5')
  if (!raw)
    return
  const count = Number(raw)
  if (!Number.isInteger(count) || count < 1 || count > 999)
    return
  if (!window.confirm(`确认消耗资源，为档口 ${slot.slotId} 补充 ${count} 份菜品？`))
    return
  try {
    await restaurant.restock(slot.slotId, count)
  }
  catch { /* error is shown by the store */ }
}

let pollTimer: number | undefined
onMounted(() => {
  pollTimer = window.setInterval(() => {
    if (!currentAccountId.value)
      return
    void restaurant.loadAutomation()
    void restaurant.loadMetrics()
  }, 30000)
})
onUnmounted(() => {
  if (pollTimer)
    window.clearInterval(pollTimer)
})

watch(currentAccountId, (id) => {
  if (id)
    load()
}, { immediate: true })
</script>

<template>
  <section class="restaurant-page space-y-4">
    <div class="ui-card rounded-2xl p-4 lg:p-5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <p class="text-xs text-gray-400 tracking-wide uppercase">
            RESTAURANT
          </p>
          <h1 class="mt-1 flex items-center gap-2 text-2xl font-semibold">
            <span class="i-fas-utensils text-emerald-500" />
            餐厅经营
            <span v-if="state" class="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 font-medium dark:bg-emerald-900/30 dark:text-emerald-300">
              Lv.{{ state.level }}
            </span>
            <span v-if="state?.score" class="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-700 font-medium dark:bg-amber-900/30 dark:text-amber-300">
              装修 {{ state.score.decorLevel }} 档 · {{ formatNumber(state.score.total) }} 分
            </span>
          </h1>
          <p class="mt-1 truncate text-sm text-gray-500" :title="state?.name">
            {{ state?.name || '尚未读取餐厅状态' }}
            <span v-if="currentAccount" class="text-gray-400"> · {{ currentAccount.name }}</span>
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="farm-action" :disabled="!currentAccountId || restaurant.loading" @click="load">
            <span class="i-carbon-renew" :class="{ 'animate-spin': restaurant.loading }" />
            {{ restaurant.loading ? '同步中' : '刷新餐厅' }}
          </button>
          <button type="button" class="farm-action primary" :disabled="!currentAccountId || restaurant.running" @click="runNow">
            <span class="i-carbon-play" />
            {{ restaurant.running ? '执行中…' : '立即执行' }}
          </button>
          <RouterLink to="/personal" class="farm-action">
            <span class="i-carbon-sprout" />返回农场
          </RouterLink>
        </div>
      </div>
      <div v-if="restaurant.error" class="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">
        {{ restaurant.error }}
      </div>
      <div v-if="!currentAccountId" class="mt-4 text-sm text-gray-500">
        请先选择账号，再查看餐厅数据。
      </div>
    </div>

    <template v-if="currentAccountId && state">
      <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            等级进度
          </p>
          <p class="mt-1 text-2xl font-semibold">
            Lv.{{ state.level }}
          </p>
          <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
            <div class="h-full rounded-full bg-emerald-500" :style="{ width: `${(levelView?.progressPermyriad || 0) / 100}%` }" />
          </div>
          <p class="mt-1 text-xs text-gray-400">
            {{ formatNumber(state.exp) }} / {{ formatNumber(levelView?.nextLevelExp) }} · 距 Lv.{{ levelView?.nextLevel || '—' }} 还差 {{ formatCompact(levelView?.remainingExp) }}
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            装修档次
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ decorView?.level || state.score?.decorLevel || 0 }} 档
          </p>
          <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
            <div class="h-full rounded-full bg-amber-500" :style="{ width: `${(decorView?.progressPermyriad || 0) / 100}%` }" />
          </div>
          <p class="mt-1 text-xs text-gray-400">
            {{ formatNumber(state.score?.total || 0) }} / {{ formatNumber(decorView?.nextRequiredScore) }} 分 · 距 {{ decorView?.nextLevel || '—' }} 档还差 {{ formatNumber(decorView?.remainingScore) }} 分
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            营业预测
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ formatNumber(forecast.ordersPerHour) }} <span class="text-sm font-normal text-gray-400">单/小时</span>
          </p>
          <p class="mt-1 text-xs text-gray-400">
            {{ formatCompact(forecast.coinPerHour) }} 金币/小时 · {{ formatCompact(forecast.expPerHour) }} 经验/小时
          </p>
          <p class="mt-1 text-xs text-gray-400">
            预计售罄 {{ formatTime(forecast.sellOutAtMs) }}
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            近 60 分钟实际
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ formatNumber(lastHourStats.accepted) }} <span class="text-sm font-normal text-gray-400">单接单</span>
          </p>
          <p class="mt-1 text-xs text-gray-400">
            回执 {{ formatNumber(lastHourStats.receipts) }} · 拒绝 {{ formatNumber(lastHourStats.rejected) }} · 错误 {{ formatNumber(lastHourStats.errors) }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            记录 {{ lastHourStats.spanMinutes }} 分钟 / {{ lastHourStats.samples }} 个采样
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            近 60 分钟金币
          </p>
          <p class="mt-1 text-2xl font-semibold" :class="lastHourStats.netCoin >= 0 ? 'text-emerald-600' : 'text-red-500'">
            {{ formatCompact(lastHourStats.netCoin) }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            收入 {{ formatCompact(lastHourStats.coinIncome) }} · 补菜 {{ formatCompact(lastHourStats.restockCost) }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            净现金 = 回执金币 - 补菜支出
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            累计经营（本次运行）
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ formatCompact(totals.coinIncome) }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            回执 {{ formatNumber(totals.receipts) }} · 经验 {{ formatCompact(totals.expIncome) }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            自动补菜 {{ formatNumber(totals.restockCount) }} 次 · 支出 {{ formatCompact(totals.restockCost) }}
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            当前订单 / 垃圾
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ openOrders.length }} <span class="text-sm font-normal text-gray-400">/ {{ trashes.length }}</span>
          </p>
          <p class="mt-1 text-xs text-gray-400">
            到期 {{ openOrders.filter((order: any) => order.due).length }} 单 · 空档口 {{ state.emptySlots?.length || 0 }}
          </p>
          <p class="mt-1 text-xs text-gray-400">
            员工 {{ state.staffCount || 0 }} · 学习者 {{ state.learnerCount || 0 }}
          </p>
        </article>
        <article class="ui-card rounded-xl p-4">
          <p class="text-xs text-gray-500">
            库存健康度
          </p>
          <p class="mt-1 text-2xl font-semibold">
            {{ formatPercent(totalStockRatio) }}
          </p>
          <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
            <div class="h-full rounded-full" :class="totalStockRatio > 5000 ? 'bg-emerald-500' : 'bg-amber-500'" :style="{ width: `${totalStockRatio / 100}%` }" />
          </div>
          <p class="mt-1 text-xs text-gray-400">
            菜单合计 {{ formatNumber(menuRows.length) }} 档 · 单份利润合计 {{ formatNumber(menuTotalProfit) }}
          </p>
        </article>
      </div>

      <div class="grid gap-4 xl:grid-cols-3">
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                订单与结账趋势
              </h2>
              <p class="text-xs text-gray-400">
                最近 {{ recentHistory.length }} 次采样
              </p>
            </div>
            <span class="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              {{ formatNumber(lastHourStats.accepted) }} 接单 / {{ formatNumber(lastHourStats.receipts) }} 回执
            </span>
          </div>
          <MiniLineChart class="mt-3" :series="orderSeries" />
        </section>
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                收入与支出趋势
              </h2>
              <p class="text-xs text-gray-400">
                每次自动周期的实际回执与补菜
              </p>
            </div>
            <span class="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
              净 {{ formatCompact(lastHourStats.netCoin) }}
            </span>
          </div>
          <MiniLineChart class="mt-3" :series="incomeSeries" />
        </section>
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                营业预测与库存
              </h2>
              <p class="text-xs text-gray-400">
                预测单/时 与 平均库存比例（%）分轴
              </p>
            </div>
            <span class="rounded-full bg-sky-50 px-2 py-0.5 text-xs text-sky-700 dark:bg-sky-900/30 dark:text-sky-300">
              {{ formatNumber(forecast.ordersPerHour) }} 单/时
            </span>
          </div>
          <p class="mt-3 text-xs text-gray-400">
            预测订单 / 小时
          </p>
          <MiniLineChart :series="forecastSeries" />
          <p class="mt-2 text-xs text-gray-400">
            平均库存比例
          </p>
          <MiniLineChart :series="stockSeries" />
        </section>
      </div>

      <div class="grid gap-4 xl:grid-cols-[1fr_1fr]">
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                桌位与出餐距离
              </h2>
              <p class="text-xs text-gray-400">
                桌椅 {{ tablePositions.length }} 张 · 灶台 {{ stovePositions.length }} 台 · 出餐台 {{ counterPositions.length }} 个
              </p>
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="farm-action" :disabled="restaurant.layoutLoading" @click="restaurant.loadLayout()">
                <span class="i-carbon-renew" />刷新布局
              </button>
              <button type="button" class="farm-action" :disabled="restaurant.running" @click="optimizeLayout(false)">
                <span class="i-carbon-map" />预演最优
              </button>
              <button type="button" class="farm-action primary" :disabled="restaurant.running" @click="optimizeLayout(true)">
                <span class="i-carbon-map" />应用最优
              </button>
            </div>
          </div>
          <div v-if="layoutFurnitures.length" class="mt-3 rounded-xl bg-slate-50 p-2 dark:bg-slate-800/50">
            <svg viewBox="4 0 22 24" class="h-64 w-full" role="img" aria-label="餐厅桌位示意图">
              <rect x="7" y="3" width="16" height="20" rx="0.5" fill="currentColor" class="text-white dark:text-slate-900" stroke="currentColor" stroke-width="0.12" />
              <text x="8" y="4.2" font-size="0.7" fill="currentColor" class="text-gray-400">大厅</text>
              <rect v-for="counter in counterPositions" :key="`c-${counter.y}`" x="5.7" :y="counter.y + 0.15" width="0.65" height="0.65" rx="0.12" fill="#f59e0b" />
              <rect v-for="stove in stovePositions" :key="`s-${stove.y}`" x="4.8" :y="stove.y + 0.15" width="0.75" height="0.75" rx="0.12" fill="#ef4444" />
              <rect v-for="table in tablePositions" :key="`t-${table.id}`" :x="table.x - 0.35" :y="table.y - 0.3" width="0.85" height="1.6" rx="0.18" :fill="tableLevelColor(table.level)" opacity="0.92">
                <title>桌 #{{ table.id }} · Lv.{{ table.level }} · ({{ table.x }}, {{ table.y }}) · 方向 {{ table.direction }}</title>
              </rect>
              <circle cx="8.5" cy="2.5" r="0.35" fill="#0ea5e9"><title>入口</title></circle>
              <circle cx="9.5" cy="2.5" r="0.35" fill="#f97316"><title>出口</title></circle>
              <text x="7" y="1.9" font-size="0.55" fill="currentColor" class="text-gray-400">门 / 出口</text>
            </svg>
          </div>
          <p v-else class="mt-3 text-sm text-gray-400">
            正在读取布局…
          </p>
          <div class="mt-3 flex flex-wrap gap-2 text-xs">
            <span v-for="level in [1, 2, 3]" :key="level" class="inline-flex items-center gap-1 rounded-full bg-gray-50 px-2 py-1 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
              <i class="h-2 w-2 rounded-full" :style="{ backgroundColor: tableLevelColor(level) }" />
              {{ level }} 级桌 {{ tableLevelCounts[level] || 0 }}
            </span>
            <span class="rounded-full bg-emerald-50 px-2 py-1 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              装修分 {{ formatNumber(state.score?.total || 0) }}
            </span>
          </div>
          <div v-if="layoutAuto" class="mt-3 rounded-lg bg-gray-50 p-3 text-xs text-gray-500 dark:bg-gray-800/60">
            <p class="font-medium text-gray-600 dark:text-gray-300">
              自动布局同步
            </p>
            <p class="mt-1">
              最近检查：{{ formatTime(layoutAuto.checkedAt) }} · {{ layoutAuto.applied ? '已应用优化' : (layoutAuto.lastError ? `失败：${layoutAuto.lastError}` : '当前已是最优') }}
            </p>
            <p v-if="layoutAuto.currentMetric" class="mt-1 font-mono">
              当前 {{ layoutAuto.currentMetric.totalSteps }} 步（上菜 {{ layoutAuto.currentMetric.serveSteps }} / 结账 {{ layoutAuto.currentMetric.exitSteps }}）
              <span v-if="layoutAuto.bestMetric"> → 最优 {{ layoutAuto.bestMetric.totalSteps }} 步</span>
            </p>
            <p v-if="layoutAuto.currentMetric?.wait" class="mt-1 font-mono">
              预计等待 平均 {{ (layoutAuto.currentMetric.wait.avgWaitMs / 1000).toFixed(2) }}s / P95 {{ (layoutAuto.currentMetric.wait.p95WaitMs / 1000).toFixed(2) }}s / 最大 {{ (layoutAuto.currentMetric.wait.maxWaitMs / 1000).toFixed(2) }}s
              <span v-if="layoutAuto.bestMetric?.wait"> → 最优 P95 {{ (layoutAuto.bestMetric.wait.p95WaitMs / 1000).toFixed(2) }}s / 平均 {{ (layoutAuto.bestMetric.wait.avgWaitMs / 1000).toFixed(2) }}s</span>
              （{{ layoutAuto.currentMetric.wait.waiterCount }} 名服务员，每批 {{ layoutAuto.currentMetric.wait.batchSize }} 单）
            </p>
            <p v-if="layoutAuto.targetCount" class="mt-1">
              桌位数量 {{ layoutAuto.currentCount || 0 }} → 目标 {{ layoutAuto.targetCount }}（可补 {{ layoutAuto.extraCount || 0 }}）
            </p>
          </div>
          <div v-if="previewResult" class="mt-3 rounded-lg bg-sky-50 p-3 text-xs text-sky-800 dark:bg-sky-900/30 dark:text-sky-200">
            <p class="font-medium">
              布局预演结果
            </p>
            <p class="mt-1">
              当前 {{ previewResult.currentMetric?.totalSteps ?? '—' }} 步 → 最优 {{ previewResult.bestMetric?.totalSteps ?? '—' }} 步
            </p>
            <p class="mt-1">
              {{ previewResult.applied ? '已应用' : (previewResult.skipped === 'preview_costs' ? '预览有费用，未自动应用' : '仅预演，未保存') }}
            </p>
          </div>
        </section>

        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                菜品档口与单份利润
              </h2>
              <p class="text-xs text-gray-400">
                售价 - 进价 · 库存安全线 · 补菜入口
              </p>
            </div>
            <span class="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              库存价值 {{ formatCompact(menuStockValue) }}
            </span>
          </div>
          <div v-if="menuRows.length" class="mt-3 space-y-2">
            <div v-for="row in menuRows" :key="row.slotId" class="rounded-xl border border-gray-100 p-3 text-sm dark:border-gray-800">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div class="min-w-0">
                  <p class="font-medium">
                    档口 {{ row.slotId }} <span class="text-xs text-gray-400">{{ row.slotType === 'main' || row.slotType === 1 ? '主菜' : '配菜' }}</span>
                    <span class="text-xs text-gray-400">{{ row.name || row.dishId || '未配置' }}</span>
                  </p>
                  <p class="mt-1 text-xs text-gray-500">
                    成本 {{ formatNumber(row.buy) }} · 售价 {{ formatNumber(row.sell) }} · 单份利润
                    <span class="font-semibold text-emerald-600">{{ formatNumber(row.profit) }}</span>
                    · 每份经验 {{ formatNumber(row.exp) }}
                  </p>
                </div>
                <button type="button" class="farm-action" :disabled="!row.dishId || row.remaining >= row.capacity" @click="restock(row)">
                  <span class="i-carbon-add" />补菜
                </button>
              </div>
              <div class="mt-2 h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800">
                <div class="h-full rounded-full" :class="row.stockRatioPermyriad > 5000 ? 'bg-emerald-500' : (row.stockRatioPermyriad > 500 ? 'bg-amber-500' : 'bg-red-500')" :style="{ width: `${Math.min(100, Number(row.stockRatioPermyriad || 0) / 100)}%` }" />
              </div>
              <p class="mt-1 text-xs text-gray-400">
                余量 {{ formatNumber(row.remaining) }} / {{ formatNumber(row.capacity) }} · {{ formatPercent(row.stockRatioPermyriad) }} · 库存价值 {{ formatCompact(row.stockValue) }}
              </p>
            </div>
          </div>
          <p v-else class="mt-3 text-sm text-gray-400">
            暂无菜品档口数据
          </p>
        </section>
      </div>

      <div class="grid gap-4 xl:grid-cols-[0.95fr_1.05fr]">
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                自动控制
              </h2>
              <p class="text-xs text-gray-400">
                全部业务开关以收益最大化为默认目标
              </p>
            </div>
            <button type="button" class="farm-action primary" :disabled="restaurant.saving" @click="applyProfitPreset">
              <span class="i-carbon-tools" />应用收益最大化预设
            </button>
          </div>
          <div class="mt-3 space-y-3 text-sm">
            <label class="flex items-center justify-between gap-3">
              <span>启用餐厅自动控制</span>
              <input v-model="policy.enabled" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>处理到期订单（结账）</span>
              <input v-model="policy.checkoutDue" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动生成顾客订单 <span class="text-xs text-emerald-600">（按等级节奏下单）</span></span>
              <input v-model="policy.autoOrders" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动补菜 <span class="text-xs text-emerald-600">（低于50%补满）</span></span>
              <input v-model="policy.autoRestock" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动优化菜单</span>
              <input v-model="policy.autoReplace" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动研究高收益菜谱</span>
              <input v-model="policy.autoResearch" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动同步最优桌位 <span class="text-xs text-emerald-600">（等级/装修档次变化时）</span></span>
              <input v-model="policy.autoLayout" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动补员工 <span class="text-xs text-emerald-600">（低于目标人数时雇佣可用员工）</span></span>
              <input v-model="policy.autoHire" type="checkbox" class="h-4 w-4">
            </label>
            <label v-if="policy.autoHire" class="flex items-center justify-between gap-3">
              <span>按当前等级/菜单动态优化员工目标 <span class="text-xs text-emerald-600">（上限取员工上限；厨师按工时、服务员按每批等待）</span></span>
              <input v-model="policy.autoStaffOptimize" type="checkbox" class="h-4 w-4">
            </label>
            <p v-if="policy.autoHire && policy.autoStaffOptimize && automation?.staffPlan" class="text-xs text-gray-500">
              动态目标：厨师 {{ automation.staffPlan.cookTarget }} / 服务员 {{ automation.staffPlan.waiterTarget }}
              （上限 {{ automation.staffPlan.maxStaff }}；预测 {{ automation.staffPlan.forecastOrdersPerHour }}/小时；主菜均时 {{ automation.staffPlan.avgCookTimeSec }} 秒）
            </p>
            <label class="flex items-center justify-between gap-3">
              <span>自动偷学最高级菜谱 <span class="text-xs text-emerald-600">（只派发等级最高的一项）</span></span>
              <input v-model="policy.autoStudy" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>自动领取餐厅任务 <span class="text-xs text-emerald-600">（类型 7/8/9；不分享翻倍）</span></span>
              <input v-model="policy.autoRestaurantTasks" type="checkbox" class="h-4 w-4">
            </label>
            <label v-if="policy.autoHire" class="flex items-center justify-between gap-3">
              <span>厨师目标人数</span>
              <input v-model.number="policy.staffCookTarget" type="number" min="0" max="9" class="w-20 border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-right text-sm dark:border-gray-700">
            </label>
            <label v-if="policy.autoHire" class="flex items-center justify-between gap-3">
              <span>服务员目标人数</span>
              <input v-model.number="policy.staffWaiterTarget" type="number" min="0" max="9" class="w-20 border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-right text-sm dark:border-gray-700">
            </label>
            <label v-if="policy.autoHire" class="flex items-center justify-between gap-3">
              <span>自动补员工合同</span>
              <select v-model.number="policy.staffHireTier" class="border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-sm dark:border-gray-700">
                <option :value="1">6 小时</option>
                <option :value="2">12 小时</option>
                <option :value="3">24 小时</option>
              </select>
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>清理自己的垃圾</span>
              <input v-model="policy.cleanTrash" type="checkbox" class="h-4 w-4">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>保留美食金币（1034）</span>
              <input v-model.number="policy.coinReserve" type="number" min="0" step="10000" class="w-28 border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-right text-sm dark:border-gray-700">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>每轮最多新订单</span>
              <input v-model.number="policy.maxOrdersPerRun" type="number" min="1" max="10" class="w-20 border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-right text-sm dark:border-gray-700">
            </label>
            <label class="flex items-center justify-between gap-3">
              <span>巡视频率</span>
              <select v-model.number="policy.pollIntervalMs" class="border border-gray-200 rounded-lg bg-transparent px-2 py-1 text-sm dark:border-gray-700">
                <option v-for="item in pollOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
              </select>
            </label>
            <div class="flex flex-wrap gap-2 pt-1">
              <button type="button" class="farm-action primary" :disabled="restaurant.saving" @click="savePolicy">
                {{ restaurant.saving ? '保存中…' : '保存设置' }}
              </button>
              <button type="button" class="farm-action" :disabled="restaurant.running" @click="runNow">
                立即执行一次
              </button>
              <button type="button" class="farm-action" :disabled="restaurant.metricsLoading" @click="restaurant.loadMetrics()">
                刷新监测
              </button>
            </div>
            <p class="text-xs text-gray-400 leading-relaxed">
              自动下单按等级来客节奏生成订单，自动补菜只补齐低于50%的已解锁档口，并保留设定的美食金币。
              自动菜单优化只在有更高收益的已掌握菜谱时更换；自动研究避开正在研究的菜谱；自动布局在等级或装修评分变化后使用官方预览选择桌位，不移动其他家具、不产生费用时才自动保存。
              自动补员工只在当前员工数低于“厨师目标+服务员目标”时执行，优先用服务员，再从可用候选中雇佣，并保留设定的美食金币。
              自动偷学仅在无进行中的学习派遣时，从历史学习主机中选取官方菜谱等级最高的一项派发，并在该派遣结束后再评估下一项。
            </p>
          </div>
          <div v-if="automation.lastRun" class="mt-4 rounded-lg bg-gray-50 p-3 text-xs text-gray-500 dark:bg-gray-800/60">
            <p>上次执行：{{ formatTime(automation.lastRun.at) }}</p>
            <p v-if="automation.lastRun.skipped">
              跳过原因：{{ automation.lastRun.skipped }}
            </p>
            <p v-if="automation.lastError" class="text-red-600 dark:text-red-300">
              最近错误：{{ automation.lastError }}
            </p>
            <p v-if="automation.lastRun.actions?.length" class="mt-1">
              {{ automation.lastRun.actions.map((action: any) => `${action.type}${action.accepted !== undefined ? `（接受${action.accepted}/拒绝${action.rejected}）` : ''}`).join(' · ') }}
            </p>
          </div>
        </section>

        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 class="text-lg font-semibold">
                经营监测面板
              </h2>
              <p class="text-xs text-gray-400">
                与农场/牧场一致的累计、采样与异常观测
              </p>
            </div>
            <span class="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500 dark:bg-gray-800">
              采样 {{ metricsHistory.length }} 次
            </span>
          </div>
          <div class="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            <p class="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
              今日回执 {{ formatNumber(metricsRecord?.daily?.receipts || 0) }}
            </p>
            <p class="rounded-lg bg-amber-50 px-3 py-2 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
              今日收入 {{ formatCompact(metricsRecord?.daily?.coinIncome || 0) }}
            </p>
            <p class="rounded-lg bg-rose-50 px-3 py-2 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300">
              今日补菜 {{ formatCompact(metricsRecord?.daily?.restockCost || 0) }}
            </p>
            <p class="rounded-lg bg-slate-50 px-3 py-2 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              今日净 {{ formatCompact((metricsRecord?.daily?.coinIncome || 0) - (metricsRecord?.daily?.restockCost || 0)) }}
            </p>
          </div>
          <div class="mt-3 max-h-56 overflow-auto rounded-lg border border-gray-100 dark:border-gray-800">
            <table class="w-full text-left text-xs">
              <thead class="sticky top-0 bg-white text-gray-400 dark:bg-gray-900">
                <tr>
                  <th class="px-2 py-1.5 font-medium">时间</th>
                  <th class="px-2 py-1.5 font-medium">新/接/拒</th>
                  <th class="px-2 py-1.5 font-medium">回执</th>
                  <th class="px-2 py-1.5 font-medium">收入</th>
                  <th class="px-2 py-1.5 font-medium">补菜</th>
                  <th class="px-2 py-1.5 font-medium">库存</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in recentHistory.slice(-12).reverse()" :key="`${row.at}-${index}`" class="border-t border-gray-100 dark:border-gray-800">
                  <td class="px-2 py-1.5 text-gray-500">{{ formatTime(row.at).slice(5) }}</td>
                  <td class="px-2 py-1.5 font-mono">{{ row.generatedOrders }}/{{ row.acceptedOrders }}/{{ row.rejectedOrders }}</td>
                  <td class="px-2 py-1.5">{{ row.receipts }}</td>
                  <td class="px-2 py-1.5">{{ formatCompact(row.coinIncome) }}</td>
                  <td class="px-2 py-1.5">{{ formatCompact(row.restockCost) }}</td>
                  <td class="px-2 py-1.5">{{ formatPercent(row.stockRatioPermyriad) }}</td>
                </tr>
                <tr v-if="!recentHistory.length">
                  <td colspan="6" class="px-2 py-6 text-center text-gray-400">暂无历史采样，等待下一次自动周期。</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="mt-2 text-xs text-gray-400 leading-relaxed">
            累计数据修复前约为本次运行以来的自動统计；实际金币取结账回执，净金币为回执收入减自动补菜支出，不含员工工资和其他装修支出。
          </p>
        </section>
      </div>

      <div class="grid gap-4 xl:grid-cols-[1.15fr_0.85fr]">
        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-lg font-semibold">
              开放订单
            </h2>
            <span class="text-xs text-gray-400">共 {{ openOrders.length }} 单</span>
          </div>
          <div v-if="!openOrders.length" class="py-6 text-center text-sm text-gray-400">
            暂无开放订单
          </div>
          <div v-else class="mt-3 overflow-x-auto">
            <table class="min-w-[540px] w-full text-left text-sm">
              <thead class="text-xs text-gray-400">
                <tr>
                  <th class="pb-2 font-medium">订单</th>
                  <th class="pb-2 font-medium">座位</th>
                  <th class="pb-2 font-medium">主菜 / 配菜</th>
                  <th class="pb-2 font-medium">结账时间</th>
                  <th class="pb-2 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="order in openOrders" :key="order.orderId" class="border-t border-gray-100 dark:border-gray-800">
                  <td class="py-2 text-xs font-mono">{{ order.orderId }}</td>
                  <td class="py-2">{{ order.placeId }}</td>
                  <td class="py-2">{{ order.mainDishId || '—' }} / {{ order.sideDishId || '—' }}</td>
                  <td class="py-2">{{ formatTime(order.checkoutAt) }}</td>
                  <td class="py-2">
                    <span :class="order.due ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-gray-100 text-gray-500 dark:bg-gray-800'" class="rounded-full px-2 py-0.5 text-xs">
                      {{ order.due ? '可结账' : '待完成' }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="ui-card rounded-2xl p-4 lg:p-5">
          <h2 class="text-lg font-semibold">
            垃圾与结算
          </h2>
          <div class="grid mt-3 gap-3 sm:grid-cols-2">
            <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-800/60">
              <p class="text-xs text-gray-500">垃圾</p>
              <p class="mt-1 text-sm">{{ trashes.length ? `${trashes.length} 处待清理` : '暂无垃圾' }}</p>
              <p v-for="trash in trashes" :key="trash.trashId" class="mt-1 text-xs text-gray-400 font-mono">
                #{{ trash.trashId }} · 放置者 {{ trash.placerGid || '—' }}
              </p>
            </div>
            <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-800/60">
              <p class="text-xs text-gray-500">离线结算</p>
              <p class="mt-1 text-sm">离线 {{ formatDuration(state.offlineSettlement?.offlineSeconds) }}</p>
              <p class="text-xs text-gray-400">金币 {{ state.offlineSettlement?.coin || 0 }} · 经验 {{ state.offlineSettlement?.exp || 0 }}</p>
            </div>
          </div>
          <div class="grid grid-cols-2 mt-3 gap-2 text-sm">
            <p class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/60">员工：{{ state.staffCount || 0 }}</p>
            <p class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/60">学习者：{{ state.learnerCount || 0 }}</p>
            <p class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/60">布局：{{ state.layout?.name || '—' }}</p>
            <p class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-800/60">装修评分：{{ formatNumber(state.score?.total || 0) }}</p>
          </div>
        </section>
      </div>

      <section class="ui-card rounded-2xl p-4 lg:p-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="text-lg font-semibold">
            只读详情
          </h2>
          <div class="flex flex-wrap gap-2">
            <button v-for="tab in auxTabs" :key="tab.key" type="button" class="farm-action" :disabled="restaurant.auxLoading" @click="openAux(tab.key)">
              {{ tab.label }}
            </button>
          </div>
        </div>
        <p v-if="restaurant.auxLoading" class="mt-3 text-sm text-gray-400">读取中…</p>
        <pre v-else-if="restaurant.auxData" class="mt-3 max-h-96 overflow-auto rounded-lg bg-gray-900 p-3 text-xs text-gray-100 leading-relaxed">{{ JSON.stringify(restaurant.auxData, null, 2) }}</pre>
        <p v-else class="mt-3 text-sm text-gray-400">
          选择上方页面查看菜谱、员工、学习、布局、家具上限、装修仓库和档次门槛；只读，不会提交操作。
        </p>
      </section>
    </template>
  </section>
</template>
