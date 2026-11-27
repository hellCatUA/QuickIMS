<script setup>
import { onMounted, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { get, patch, post } from '@/lib/api'
import { fmtRelative, toast, toastError } from '@/lib/ui'

const users = ref([])
const adding = ref(false)
const nu = reactive({ username: '', password: '', display_name: '', role: 'editor' })
const resetFor = ref(null)
const newPassword = ref('')

async function load() {
  users.value = await get('/api/admin/users')
}
onMounted(load)

async function update(u, body) {
  try {
    Object.assign(u, await patch(`/api/admin/users/${u.id}`, body))
    toast('Saved', 'ok')
  } catch (e) {
    toastError(e)
    load()
  }
}
async function add() {
  try {
    await post('/api/admin/users', nu)
    adding.value = false
    Object.assign(nu, { username: '', password: '', display_name: '', role: 'editor' })
    load()
  } catch (e) {
    toastError(e)
  }
}
async function resetPassword() {
  await update(resetFor.value, { password: newPassword.value })
  resetFor.value = null
  newPassword.value = ''
}
</script>

<template>
  <div>
    <div class="row mb">
      <p class="small muted grow mb0">People appear here after their first sign-in. A role set here sticks; otherwise it follows their groups at every sign-in. Local accounts are for shared terminals and emergencies.</p>
      <button class="btn primary" type="button" @click="adding = true"><Icon name="plus" size="sm" /> Local account</button>
    </div>
    <div class="card flush table-wrap">
      <table class="table">
        <thead><tr><th>User</th><th>Role</th><th class="hide-mobile">Groups</th><th class="hide-mobile">Last sign-in</th><th></th></tr></thead>
        <tbody>
          <tr v-for="u in users" :key="u.id" :style="u.is_active ? '' : 'opacity: 0.5'">
            <td><div class="strong">{{ u.display_name }}</div><div class="small muted">{{ u.username }} · {{ u.is_local ? 'local' : 'SSO' }}</div></td>
            <td>
              <select :value="u.role" style="width: auto" @change="update(u, { role: $event.target.value })"><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="admin">Admin</option></select>
              <label class="check tiny" title="When off, the role follows the user's groups at each sign-in"><input type="checkbox" :checked="u.role_locked" @change="update(u, { role_locked: $event.target.checked })" /> fixed</label>
            </td>
            <td class="hide-mobile small">{{ (u.groups || []).join(', ') }}</td>
            <td class="hide-mobile small muted">{{ fmtRelative(u.last_login_at) || 'never' }}</td>
            <td>
              <button v-if="u.is_local" class="btn ghost small" type="button" @click="resetFor = u">Password</button>
              <button class="btn ghost small" type="button" @click="update(u, { is_active: !u.is_active })">{{ u.is_active ? 'Disable' : 'Enable' }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <Modal v-if="adding" title="New local account" @close="adding = false">
      <div class="form-grid two">
        <div class="field"><label>Username</label><input v-model="nu.username" autocapitalize="off" /></div>
        <div class="field"><label>Display name</label><input v-model="nu.display_name" /></div>
        <div class="field"><label>Password (min. 8)</label><input v-model="nu.password" type="password" autocomplete="new-password" /></div>
        <div class="field"><label>Role</label><select v-model="nu.role"><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="admin">Admin</option></select></div>
      </div>
      <template #footer><button class="btn primary" type="button" :disabled="!nu.username || nu.password.length < 8" @click="add">Create</button></template>
    </Modal>
    <Modal v-if="resetFor" :title="`New password for ${resetFor.username}`" @close="resetFor = null">
      <input v-model="newPassword" type="password" autocomplete="new-password" placeholder="min. 8 characters" />
      <template #footer><button class="btn primary" type="button" :disabled="newPassword.length < 8" @click="resetPassword">Set password</button></template>
    </Modal>
  </div>
</template>
