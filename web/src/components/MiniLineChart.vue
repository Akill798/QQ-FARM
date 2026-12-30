<script setup lang="ts">
import { computed } from 'vue'

interface Series {
  name: string
  color: string
  points: number[]
}

const props = withDefaults(defineProps<{
  series: Series[]
  height?: number
}>(), { height: 84 })

const chart = computed(() => {
  const width = 320
  const padX = 4
  const padY = 8
  const data = props.series || []
  const all = data.flatMap(item => item.points || []).filter(value => Number.isFinite(value))
  const count = Math.max(1, ...data.map(item => (item.points || []).length))
  const rawMin = all.length ? Math.min(...all) : 0
  const rawMax = all.length ? Math.max(...all) : 1
  const span = rawMax - rawMin
  const min = span === 0 ? 0 : rawMin - span * 0.08
  const max = span === 0 ? rawMax + 1 : rawMax + span * 0.08
  const y = (value: number) => padY + (max - value) / Math.max(1e-9, max - min) * (props.height - padY * 2)
  const x = (index: number) => padX + (count === 1 ? 0 : index / (count - 1)) * (width - padX * 2)
  const paths = data.map((item) => {
    const points = (item.points || []).map((value, index) => `${x(index).toFixed(2)},${y(Number(value) || 0).toFixed(2)}`)
    const values = item.points || []
    const last = values.length ? values[values.length - 1] : undefined
    return {
      ...item,
      path: points.length > 1 ? `M${points.join(' L')}` : '',
      lastX: last === undefined ? null : Number(x((item.points || []).length - 1).toFixed(2)),
      lastY: last === undefined ? null : Number(y(Number(last) || 0).toFixed(2)),
    }
  })
  return { width, height: props.height, paths, hasData: all.length > 0 }
})
</script>

<template>
  <div class="min-w-0">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-500">
      <span v-for="item in chart.paths" :key="item.name" class="inline-flex items-center gap-1">
        <i class="h-1.5 w-1.5 rounded-full" :style="{ backgroundColor: item.color }" />
        {{ item.name }}
      </span>
    </div>
    <svg v-if="chart.hasData" class="mt-1 h-20 w-full overflow-visible" :viewBox="`0 0 ${chart.width} ${chart.height}`" preserveAspectRatio="none" role="img">
      <line v-for="ratio in [0.25, 0.5, 0.75]" :key="ratio" x1="4" x2="316" :y1="8 + ratio * (chart.height - 16)" :y2="8 + ratio * (chart.height - 16)" stroke="currentColor" class="text-gray-100 dark:text-gray-800" stroke-width="1" />
      <path v-for="item in chart.paths" :key="item.name" :d="item.path" fill="none" :stroke="item.color" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
      <template v-for="item in chart.paths" :key="`${item.name}-dot`">
        <circle v-if="item.lastX !== null && item.lastY !== null" :cx="item.lastX" :cy="item.lastY" r="2.2" :fill="item.color" />
      </template>
    </svg>
    <div v-else class="flex h-20 items-center justify-center text-xs text-gray-400">
      等待历史采样…
    </div>
  </div>
</template>
