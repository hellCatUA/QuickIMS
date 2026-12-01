import { createRouter, createWebHistory, stringifyQuery } from 'vue-router'
import { loadBootstrap, store } from './lib/store'

const routes = [
  { path: '/login', name: 'login', component: () => import('./views/LoginView.vue'), meta: { public: true, bare: true } },
  { path: '/setup', name: 'setup', component: () => import('./views/SetupWizard.vue'), meta: { public: true, bare: true } },
  { path: '/', name: 'home', component: () => import('./views/HomeView.vue') },
  { path: '/scan', name: 'scan', component: () => import('./views/ScanView.vue') },
  { path: '/count', name: 'count', component: () => import('./views/FreeModeView.vue') },
  { path: '/items', name: 'items', component: () => import('./views/ItemsView.vue') },
  { path: '/items/new', name: 'item-new', component: () => import('./views/ItemForm.vue'), meta: { editor: true } },
  { path: '/items/:id(\\d+)', name: 'item', component: () => import('./views/ItemDetail.vue'), props: (r) => ({ id: Number(r.params.id) }) },
  { path: '/items/:id(\\d+)/edit', name: 'item-edit', component: () => import('./views/ItemForm.vue'), props: (r) => ({ id: Number(r.params.id) }), meta: { editor: true } },
  { path: '/locations', name: 'locations', component: () => import('./views/LocationsView.vue') },
  { path: '/locations/:id(\\d+)', name: 'location', component: () => import('./views/LocationDetail.vue'), props: (r) => ({ id: Number(r.params.id) }) },
  { path: '/workflows', name: 'workflows', component: () => import('./views/WorkflowsView.vue') },
  { path: '/workflows/:id(\\d+)', name: 'workflow-run', component: () => import('./views/WorkflowRun.vue'), props: (r) => ({ id: Number(r.params.id) }), meta: { editor: true } },
  { path: '/queue', name: 'queue', component: () => import('./views/QueueView.vue') },
  { path: '/labels', name: 'labels', component: () => import('./views/LabelsView.vue') },
  { path: '/activity', name: 'activity', component: () => import('./views/ActivityView.vue') },
  { path: '/me', name: 'me', component: () => import('./views/DeviceSettings.vue') },
  { path: '/me/scanner', name: 'scanner', component: () => import('./views/ScannerView.vue') },
  {
    path: '/settings',
    component: () => import('./views/settings/SettingsLayout.vue'),
    meta: { admin: true },
    children: [
      { path: '', redirect: '/settings/system' },
      { path: 'system', name: 'set-system', component: () => import('./views/settings/SystemSettings.vue') },
      { path: 'statuses', name: 'set-statuses', component: () => import('./views/settings/StatusesSettings.vue') },
      { path: 'categories', name: 'set-categories', component: () => import('./views/settings/CategoriesSettings.vue') },
      { path: 'item-types', name: 'set-item-types', component: () => import('./views/settings/ItemTypesSettings.vue') },
      { path: 'scan-rules', name: 'set-scan-rules', component: () => import('./views/settings/ScanRulesSettings.vue') },
      { path: 'location-types', name: 'set-location-types', component: () => import('./views/settings/LocationTypesSettings.vue') },
      { path: 'workflows', name: 'set-workflows', component: () => import('./views/settings/WorkflowsSettings.vue') },
      { path: 'labels', name: 'set-labels', component: () => import('./views/settings/LabelTemplatesSettings.vue') },
      { path: 'printers', name: 'set-printers', component: () => import('./views/settings/PrintersSettings.vue') },
      { path: 'users', name: 'set-users', component: () => import('./views/settings/UsersSettings.vue') },
      { path: 'import', name: 'set-import', component: () => import('./views/settings/ImportView.vue') },
      { path: 'backup', name: 'set-backup', component: () => import('./views/settings/BackupView.vue') },
    ],
  },
  { path: '/:pathMatch(.*)*', redirect: '/' },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior: (to, from, saved) => saved || { top: 0 },
  // vue-router leaves ':' and '/' as they are in query values: a scanned http://… code gives
  // /scan?code=http://…, and Nginx Proxy Manager's "Block Common Exploits" answers 403 for any URL whose
  // query holds "=http://" (on reload, in a new tab, after sign-in). The default parser decodes these.
  stringifyQuery: (query) => stringifyQuery(query).replace(/:/g, '%3A').replace(/\//g, '%2F'),
})

router.beforeEach(async (to) => {
  if (to.meta.public) return true
  if (!store.me) {
    let ok = false
    try {
      ok = await loadBootstrap()
    } catch {
      ok = false
    }
    if (!ok) return { name: 'login', query: { next: to.fullPath } }
  }
  if (store.me.role === 'admin' && store.config.setup_completed === false && to.name !== 'setup') return { name: 'setup' }
  if (to.matched.some((r) => r.meta.admin) && store.me.role !== 'admin') return { name: 'home' }
  if (to.meta.editor && !['editor', 'admin'].includes(store.me.role)) return { name: 'home' }
  return true
})
