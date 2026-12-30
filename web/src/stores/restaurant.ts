import { defineStore } from 'pinia'
import { ref } from 'vue'
import api from '@/api'
import { useToastStore } from '@/stores/toast'

function errorMessage(error: any) {
  return String(error?.response?.data?.error || error?.message || '请求失败')
}

export const useRestaurantStore = defineStore('restaurant', () => {
  const state = ref<any>(null)
  const snapshot = ref<any>(null)
  const automation = ref<any>({ policy: null, lastRun: null, lastError: null, snapshotAt: 0 })
  const metrics = ref<any>(null)
  const layoutSet = ref<any>(null)
  const metricsLoading = ref(false)
  const layoutLoading = ref(false)
  const loading = ref(false)
  const running = ref(false)
  const saving = ref(false)
  const auxView = ref('')
  const auxData = ref<any>(null)
  const auxLoading = ref(false)
  const error = ref('')

  function applyState(value: any) {
    if (value)
      state.value = value
  }

  async function refresh(withRefresh = false) {
    loading.value = true
    error.value = ''
    try {
      const { data } = await api.get('/api/restaurant/state', { params: withRefresh ? { refresh: '1' } : {} })
      if (data?.ok === false)
        throw Object.assign(new Error(data.error || '读取餐厅失败'), { response: { data } })
      applyState(data?.state)
    }
    catch (cause: any) {
      error.value = errorMessage(cause)
    }
    finally { loading.value = false }
  }

  async function loadSnapshot() {
    try {
      const { data } = await api.get('/api/restaurant/snapshot')
      snapshot.value = data
      if (!state.value && data?.snapshot)
        state.value = data.snapshot
    }
    catch { /* snapshot is optional */ }
  }

  async function loadAutomation() {
    try {
      const { data } = await api.get('/api/restaurant/automation')
      if (data?.ok)
        automation.value = data
    }
    catch (cause: any) { error.value = errorMessage(cause) }
  }

  async function loadMetrics(limit = 240) {
    metricsLoading.value = true
    try {
      const { data } = await api.get('/api/restaurant/metrics', { params: { limit } })
      if (data?.ok)
        metrics.value = data
    }
    catch (cause: any) { error.value = errorMessage(cause) }
    finally { metricsLoading.value = false }
  }

  async function loadLayout() {
    layoutLoading.value = true
    try {
      const { data } = await api.get('/api/restaurant/aux', { params: { view: 'layoutSet' } })
      if (data?.ok)
        layoutSet.value = data.data
    }
    catch (cause: any) { error.value = errorMessage(cause) }
    finally { layoutLoading.value = false }
  }

  async function optimizeLayout(apply = false) {
    error.value = ''
    try {
      if (apply && !window.confirm('应用布局优化会保存桌椅位置，确认继续？'))
        return null
      const { data } = await api.post('/api/restaurant/layout-optimize', { apply, confirm: apply })
      if (data?.ok === false)
        throw Object.assign(new Error(data.error || '布局优化失败'), { response: { data } })
      useToastStore().success(apply ? '布局优化已应用' : '布局已完成预演')
      await Promise.all([loadMetrics(), loadLayout(), loadAutomation()])
      return data
    }
    catch (cause: any) {
      error.value = errorMessage(cause)
      useToastStore().error(error.value)
      return null
    }
  }

  async function saveAutomation(patch: Record<string, any> = {}) {
    saving.value = true
    error.value = ''
    try {
      const current = automation.value?.policy || {}
      const { data } = await api.post('/api/restaurant/automation', { ...current, ...patch })
      if (data?.ok === false)
        throw Object.assign(new Error(data.error || '保存失败'), { response: { data } })
      automation.value = { ...automation.value, policy: data.policy }
      useToastStore().success('餐厅自动化设置已保存')
    }
    catch (cause: any) {
      error.value = errorMessage(cause)
      throw cause
    }
    finally { saving.value = false }
  }

  async function runNow() {
    running.value = true
    error.value = ''
    try {
      const { data } = await api.post('/api/restaurant/run')
      if (data?.state)
        applyState(data.state)
      else await refresh(false)
      await Promise.all([loadAutomation(), loadMetrics(), loadLayout()])
      if (data?.ok === false)
        useToastStore().warning(data.error || '餐厅执行未完成')
      else useToastStore().success('餐厅已执行')
      return data
    }
    catch (cause: any) {
      error.value = errorMessage(cause)
      useToastStore().error(error.value)
    }
    finally { running.value = false }
  }

  async function loadAux(view: string) {
    auxView.value = view
    auxLoading.value = true
    auxData.value = null
    try {
      const { data } = await api.get('/api/restaurant/aux', { params: { view } })
      auxData.value = data?.data
    }
    catch (cause: any) { error.value = errorMessage(cause) }
    finally { auxLoading.value = false }
  }

  async function restock(slotId: string, count: number) {
    error.value = ''
    try {
      const { data } = await api.post('/api/restaurant/restock', { slotId, count, confirm: true })
      useToastStore().success('补菜请求已提交')
      await refresh(true)
      return data
    }
    catch (cause: any) {
      error.value = errorMessage(cause)
      useToastStore().error(error.value)
      throw cause
    }
  }

  return {
    state,
    snapshot,
    automation,
    metrics,
    layoutSet,
    metricsLoading,
    layoutLoading,
    loading,
    running,
    saving,
    auxView,
    auxData,
    auxLoading,
    error,
    refresh,
    loadSnapshot,
    loadAutomation,
    loadMetrics,
    loadLayout,
    optimizeLayout,
    saveAutomation,
    runNow,
    loadAux,
    restock,
  }
})
