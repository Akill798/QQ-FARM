<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import api from '@/api'
import { useAccountStore } from '@/stores/account'

const accountStore = useAccountStore()
const { currentAccountId } = storeToRefs(accountStore)

const loading = ref(false)
const applying = ref(false)
const error = ref('')
const message = ref('')
const result = ref<any>(null)
const autoSettings = ref<any>(null)
const autoBusy = ref(false)
let requestId = 0

const changes = computed<any[]>(() => Array.isArray(result.value?.changes) ? result.value.changes : [])
const warnings = computed<string[]>(() => Array.isArray(result.value?.warnings) ? result.value.warnings : [])
const audits = computed<any[]>(() => Array.isArray(autoSettings.value?.audits) ? [...autoSettings.value.audits].reverse() : [])
const sceneMeta = [
  { key: 'farm', label: '农场', icon: 'i-carbon-sprout' },
  { key: 'ranch', label: '牧场', icon: 'i-fas-horse' },
  { key: 'restaurant', label: '餐厅', icon: 'i-fas-utensils' },
]

function errorText(cause: any) {
  return cause?.response?.data?.error || cause?.message || '请求失败'
}

function pretty(value: any) {
  if (value === null || value === undefined)
    return '—'
  if (typeof value === 'object')
    return JSON.stringify(value)
  return String(value)
}

function formatTime(value: string | number | undefined) {
  if (!value)
    return '—'
  return new Date(value).toLocaleString()
}

async function evaluate() {
  const seq = ++requestId
  loading.value = true
  error.value = ''
  message.value = ''
  try {
    const { data } = await api.get('/api/strategy/evaluate')
    if (seq !== requestId)
      return
    result.value = data?.data || null
  }
  catch (cause) {
    if (seq === requestId)
      error.value = errorText(cause)
  }
  finally {
    if (seq === requestId)
      loading.value = false
  }
}

async function loadAutoSettings() {
  try {
    const { data } = await api.get('/api/strategy/settings')
    autoSettings.value = data?.data || null
  }
  catch (cause) {
    error.value = errorText(cause)
  }
}

async function toggleAutoApply() {
  if (autoBusy.value)
    return
  const enable = !autoSettings.value?.autoApply
  const text = enable
    ? '开启后，每个新的登录/重连周期会自动评估并应用评估器生成的已验证变更，再由服务端自动重估；不会自动辞退员工或关闭请求治理器。确认开启？'
    : '确认关闭登录后自动评估应用？'
  if (!window.confirm(text))
    return
  autoBusy.value = true
  error.value = ''
  message.value = ''
  try {
    const { data } = await api.post('/api/strategy/auto', { enabled: enable, confirm: true })
    autoSettings.value = data?.data || null
    message.value = enable ? '已开启登录自动评估优化；下次登录/重连生效' : '已关闭登录自动评估优化'
  }
  catch (cause) {
    error.value = errorText(cause)
  }
  finally {
    autoBusy.value = false
  }
}

function auditStatusLabel(value: string) {
  return ({
    applied: '已应用',
    no_change: '无需变更',
    failed: '失败',
    partial: '部分失败',
    residual: '仍有残余',
    applying: '应用中',
    evaluating: '评估中',
  } as Record<string, string>)[value] || value || '—'
}

function canRollback(audit: any) {
  return Boolean(audit?.applied?.length) && audit.mode !== 'rollback' && !audit.rolledBackAt
}

async function rollbackAudit(audit: any) {
  if (!canRollback(audit) || autoBusy.value)
    return
  if (!window.confirm(`将回滚审计记录 ${audit.id} 中的 ${audit.applied.length} 项已应用变更。确认继续？`))
    return
  autoBusy.value = true
  error.value = ''
  message.value = ''
  try {
    const { data } = await api.post('/api/strategy/rollback', { auditId: audit.id, confirm: true })
    message.value = data?.message || '回滚已完成'
    await Promise.all([evaluate(), loadAutoSettings()])
  }
  catch (cause) {
    error.value = errorText(cause)
  }
  finally {
    autoBusy.value = false
  }
}

async function applyChanges() {
  if (!changes.value.length || applying.value)
    return
  if (!window.confirm(`将应用 ${changes.value.length} 项已验证策略变更，修改会自动保存到当前账号。确认继续？`))
    return
  applying.value = true
  error.value = ''
  message.value = ''
  try {
    const { data } = await api.post('/api/strategy/apply', { confirm: true })
    message.value = data?.message || `已应用 ${data?.changed || 0} 项变更`
    await evaluate()
    message.value = data?.message || message.value
  }
  catch (cause) {
    error.value = errorText(cause)
  }
  finally {
    applying.value = false
  }
}

watch(currentAccountId, () => {
  void evaluate()
  void loadAutoSettings()
})
onMounted(() => {
  void evaluate()
  void loadAutoSettings()
})
</script>

<template>
  <div class="h-full overflow-y-auto p-4">
    <div class="mx-auto max-w-6xl space-y-4">
      <div class="flex flex-wrap items-center gap-3">
        <div class="flex items-center gap-2">
          <div class="i-carbon-ai-status text-2xl text-emerald-600" />
          <div>
            <h1 class="text-xl font-semibold">账号策略评估</h1>
            <p class="text-xs text-gray-500">按当前登录账号的实际策略与数据，核对三场景的已验证收益基线与安全边界</p>
          </div>
        </div>
        <div class="ml-auto flex items-center gap-2">
          <button
            class="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:bg-gray-800"
            :disabled="loading"
            @click="evaluate"
          >
            {{ loading ? '评估中…' : '重新评估' }}
          </button>
          <button
            class="rounded-lg px-3 py-2 text-sm font-medium text-white disabled:opacity-40"
            :style="{ backgroundColor: 'var(--theme-primary)' }"
            :disabled="!changes.length || applying"
            @click="applyChanges"
          >
            {{ applying ? '应用中…' : `应用建议（${changes.length}）` }}
          </button>
        </div>
      </div>

      <div v-if="error" class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">{{ error }}</div>
      <div v-if="message" class="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">{{ message }}</div>

      <div v-if="result" class="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
        <div class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
          <span class="font-medium">{{ result.account?.name || result.account?.id || '当前账号' }}</span>
          <span class="text-gray-500">评估时间：{{ formatTime(result.generatedAt) }}</span>
          <span :class="result.account?.connected ? 'text-emerald-600' : 'text-amber-600'">
            {{ result.account?.connected ? '已连接' : '未连接' }}
          </span>
          <span class="font-medium">建议变更：{{ result.summary?.changeCount ?? changes.length }} 项</span>
        </div>
        <p class="mt-2 text-xs leading-relaxed text-gray-500">{{ result.summary?.note }}</p>
      </div>

      <div v-if="warnings.length" class="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
        <div class="mb-2 flex items-center gap-2 font-medium">
          <div class="i-carbon-warning-alt" />
          观察项（不需要自动改配置）
        </div>
        <ul class="list-disc space-y-1 pl-5">
          <li v-for="(item, index) in warnings" :key="index">{{ item }}</li>
        </ul>
      </div>

      <div class="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
        <div class="flex flex-wrap items-center gap-3">
          <div class="flex items-center gap-2">
            <div class="i-carbon-power text-lg text-emerald-600" />
            <h2 class="font-semibold">登录后自动评估优化</h2>
          </div>
          <span class="rounded-full px-2 py-0.5 text-xs" :class="autoSettings?.autoApply ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-500'">
            {{ autoSettings?.autoApply ? '已开启' : '默认关闭' }}
          </span>
          <button
            class="ml-auto rounded-lg border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
            :class="autoSettings?.autoApply ? 'border-red-200 text-red-600' : 'border-emerald-200 text-emerald-700'"
            :disabled="autoBusy"
            @click="toggleAutoApply"
          >
            {{ autoBusy ? '处理中…' : (autoSettings?.autoApply ? '关闭自动应用' : '开启自动应用') }}
          </button>
        </div>
        <p class="mt-2 text-xs leading-relaxed text-gray-500">
          开启后，每个新的登录/重连周期最多自动评估并应用一次评估器生成的已验证变更，随即自动重估；默认关闭。自动应用不会修改未验证字段、不会改动 submitOrders、不会辞退员工、不会关闭请求治理器。每次应用前记录 before/after 快照，可在下方审计记录中回滚。
        </p>
        <p v-if="autoSettings?.lastAutoApply" class="mt-2 text-xs text-gray-500">
          最近自动应用：{{ formatTime(autoSettings.lastAutoApply.at) }} · {{ autoSettings.lastAutoApply.mode }} · {{ auditStatusLabel(autoSettings.lastAutoApply.status) }} · 已应用 {{ autoSettings.lastAutoApply.applied?.length || 0 }} 项
          <span v-if="autoSettings.lastAutoApply.error" class="text-red-500">· {{ autoSettings.lastAutoApply.error }}</span>
        </p>
      </div>

      <div v-if="result" class="grid gap-4 lg:grid-cols-3">
        <div v-for="scene in sceneMeta" :key="scene.key" class="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
          <div class="mb-3 flex items-center gap-2">
            <div :class="scene.icon" class="text-xl text-emerald-600" />
            <h2 class="font-semibold">{{ scene.label }}</h2>
            <span v-if="result.scenes?.[scene.key]?.available === false" class="ml-auto text-xs text-amber-600">数据不可用</span>
          </div>

          <template v-if="scene.key === 'farm'">
            <p class="text-sm">收益开关：{{ result.scenes.farm.automationEnabled }} / {{ result.scenes.farm.automationTotal }}</p>
            <p class="mt-2 text-xs text-gray-500">今日收益：{{ pretty(result.scenes.farm.dailyEarnings?.amounts || result.scenes.farm.dailyEarnings) }}</p>
            <p class="mt-2 break-all text-xs text-gray-500">巡查：{{ pretty(result.scenes.farm.intervals) }}</p>
            <p class="mt-2 text-xs text-gray-500">请求治理：{{ result.scenes.farm.requestPolicy?.enabled ? '已启用' : '未启用' }}</p>
          </template>
          <template v-else-if="scene.key === 'ranch'">
            <p class="text-sm">智能供草：{{ result.scenes.ranch.smartFeed ? '开' : '关' }}（阈值 {{ pretty(result.scenes.ranch.smartFeedThreshold) }}）</p>
            <p class="mt-2 text-sm">自种牧草：{{ result.scenes.ranch.growGrass ? '开' : '关' }} · 设施升级：{{ result.scenes.ranch.upgradeEnabled ? '开' : '关' }}</p>
            <p class="mt-2 break-all text-xs text-gray-500">今日收益：{{ pretty(result.scenes.ranch.dailyEarnings?.amounts || result.scenes.ranch.dailyEarnings) }}</p>
          </template>
          <template v-else>
            <p class="text-sm">餐厅等级：Lv{{ result.scenes.restaurant.level }} · 员工：{{ result.scenes.restaurant.staffCount ?? '—' }} / 目标 {{ result.scenes.restaurant.targetTotal }}</p>
            <p class="mt-2 text-sm">预测订单：{{ result.scenes.restaurant.forecast?.ordersPerHour ?? '—' }} 单/小时</p>
            <p class="mt-2 text-xs text-gray-500">最近订单流：{{ pretty(result.scenes.restaurant.flowControl) }}</p>
            <p class="mt-2 break-all text-xs text-gray-500">偷学：{{ pretty(result.scenes.restaurant.studyAuto?.active || null) }}</p>
          </template>
        </div>
      </div>

      <div v-if="result" class="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
        <h2 class="mb-3 font-semibold">建议变更</h2>
        <div v-if="!changes.length" class="text-sm text-gray-500">
          当前账号已满足已验证策略基线，没有需要自动修改的项目。
        </div>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead class="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th class="px-2 py-2">场景</th>
                <th class="px-2 py-2">参数</th>
                <th class="px-2 py-2">当前值</th>
                <th class="px-2 py-2">建议值</th>
                <th class="px-2 py-2">依据</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in changes" :key="index" class="border-b border-gray-100 align-top last:border-0 dark:border-gray-700/60">
                <td class="px-2 py-2">{{ sceneMeta.find(item => item.key === row.scene)?.label || row.scene }}</td>
                <td class="px-2 py-2 font-mono">{{ row.key }}</td>
                <td class="max-w-[14rem] break-all px-2 py-2">{{ pretty(row.from) }}</td>
                <td class="max-w-[14rem] break-all px-2 py-2">{{ pretty(row.to) }}</td>
                <td class="max-w-md px-2 py-2 text-gray-500">{{ row.reason }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div v-if="audits.length" class="rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-gray-700 dark:bg-gray-800">
        <h2 class="mb-3 font-semibold">应用审计与回滚（最近 20 条）</h2>
        <div class="space-y-2">
          <div v-for="audit in audits" :key="audit.id" class="rounded-lg border border-gray-100 p-3 text-xs dark:border-gray-700">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ formatTime(audit.at) }}</span>
              <span class="rounded bg-gray-100 px-2 py-0.5 dark:bg-gray-700">{{ audit.mode }}</span>
              <span class="rounded px-2 py-0.5" :class="audit.status === 'applied' ? 'bg-emerald-100 text-emerald-700' : (audit.status === 'failed' || audit.status === 'partial' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700')">{{ auditStatusLabel(audit.status) }}</span>
              <span class="text-gray-500">计划 {{ audit.changes?.length || 0 }} / 已应用 {{ audit.applied?.length || 0 }}</span>
              <span v-if="audit.rolledBackAt" class="text-gray-500">已于 {{ formatTime(audit.rolledBackAt) }} 回滚</span>
              <button
                v-if="canRollback(audit)"
                class="ml-auto rounded border border-amber-200 px-2 py-1 text-amber-700 disabled:opacity-50"
                :disabled="autoBusy"
                @click="rollbackAudit(audit)"
              >
                回滚
              </button>
            </div>
            <p v-if="audit.error || audit.recheckError" class="mt-1 break-all text-red-600">{{ audit.error || audit.recheckError }}</p>
            <div v-if="audit.applied?.length" class="mt-2 space-y-1 text-gray-500">
              <div v-for="(item, index) in audit.applied" :key="index" class="break-all">
                {{ item.scene }} / {{ item.key }}：{{ pretty(item.before) }} → {{ pretty(item.after) }}
                <span class="text-gray-400">（{{ item.reason }}）</span>
              </div>
            </div>
            <p v-if="audit.residual?.length" class="mt-1 text-amber-700">重估残余 {{ audit.residual.length }} 项</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
