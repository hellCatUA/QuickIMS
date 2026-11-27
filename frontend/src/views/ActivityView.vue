<script setup>
import HistoryList from '@/components/HistoryList.vue'
</script>

<template>
  <div class="page narrow">
    <div class="page-head"><h1>Activity</h1></div>
    <div class="card"><HistoryList :limit="50" /></div>
  </div>
</template>
