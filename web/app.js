const state = {
  token: sessionStorage.getItem('marveenCodexBridgeToken') || '',
  list: null,
  editing: null,
  library: [],
  skillsByAgent: {},
}

const byId = (id) => document.getElementById(id)
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]))

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      authorization: `Bearer ${state.token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  })
  const payload = await response.json().catch(() => ({}))
  if (response.status === 401) throw new Error('unauthorized')
  if (!response.ok) throw new Error(payload.message || payload.error || `HTTP ${response.status}`)
  return payload
}

async function optionalData(path) {
  try {
    return (await api(path)).data
  } catch (error) {
    if (error.message === 'unauthorized') throw error
    return []
  }
}

function setConnected(value) {
  byId('connection').textContent = value ? 'Bridge online' : 'Nincs kapcsolat'
  byId('connection').className = `badge ${value ? 'online' : 'offline'}`
  byId('login-panel').hidden = value
  byId('dashboard').hidden = !value
}

function renderCards(summary) {
  const cards = [
    ['Verzió', summary.bridgeVersion],
    ['Inbox', summary.counts.inbox],
    ['Dead outbox', summary.counts.outboxDead],
    ['Függő approval', summary.counts.pendingApprovals],
    ['Futások', summary.counts.runs],
  ]
  byId('summary-cards').innerHTML = cards.map(([label, value]) => (
    `<article class="card"><span class="muted">${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`
  )).join('')
}

function newIdempotencyKey() {
  return (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '')
}

// Every change carries If-Match (the generation the page showed) and a fresh Idempotency-Key, so a double
// click or a concurrent change in another tab can never silently overwrite a newer configuration.
async function mutate(path, method, body) {
  return api(path, {
    method,
    body: JSON.stringify(body),
    headers: { 'if-match': `"${state.list?.generation ?? ''}"`, 'idempotency-key': newIdempotencyKey() },
  })
}

function el(tag, attributes = {}, text = null) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== null) node.setAttribute(name, value)
  }
  if (text !== null) node.textContent = text
  return node
}

const STATUS_LABEL = { running: 'fut', idle: 'nem fut', error: 'hibás', unknown: 'ismeretlen' }

function renderAgents(list) {
  state.list = list
  const limits = list.limits ?? {}
  byId('agent-limits').textContent = `${list.agents.length} / ${limits.maxAgents ?? 10} ügynök · egyszerre legfeljebb ${limits.maxConcurrentTurns ?? 1} futó feladat`
  byId('new-agent').disabled = list.agents.length >= (limits.maxAgents ?? 10)
  byId('restore-settings').disabled = !list.canRestore
  const container = byId('agent-cards')
  container.replaceChildren()
  for (const agent of list.agents) {
    const card = el('article', { class: 'agent-card', 'data-agent': agent.agentId })
    card.append(el('h3', {}, agent.displayName))
    card.append(el('span', { class: 'id' }, `codex/${agent.agentId}`))
    const meta = el('div', { class: 'meta' })
    meta.append(el('span', { class: agent.lifecycle === 'paused' ? 'pill-paused' : 'pill-active' }, agent.lifecycle === 'paused' ? 'szünetel' : 'aktív'))
    meta.append(el('span', { class: `pill-${agent.runtimeStatus ?? 'unknown'}` }, STATUS_LABEL[agent.runtimeStatus] ?? 'ismeretlen'))
    meta.append(el('span', {}, `${agent.model} · ${agent.reasoningEffort}`))
    meta.append(el('span', {}, `${(state.skillsByAgent?.[agent.agentId] ?? []).length} skill`))
    if (agent.webSearchEnabled) meta.append(el('span', { class: 'pill-web' }, 'webes olvasás'))
    if ((agent.connectors ?? []).length > 0) meta.append(el('span', {}, `csatlakozó: ${agent.connectors.join(', ')}`))
    card.append(meta)
    const actions = el('div', { class: 'actions' })
    actions.append(el('button', { type: 'button', 'data-action': 'edit', 'data-agent': agent.agentId }, 'Szerkesztés'))
    actions.append(el('button', { type: 'button', class: 'secondary', 'data-action': agent.lifecycle === 'paused' ? 'resume' : 'pause', 'data-agent': agent.agentId }, agent.lifecycle === 'paused' ? 'Folytatás' : 'Szüneteltetés'))
    actions.append(el('button', { type: 'button', class: 'secondary', 'data-action': 'archive', 'data-agent': agent.agentId }, 'Archiválás'))
    card.append(actions)
    container.append(card)
  }
}

function openEditor(agentId) {
  const agent = state.list.agents.find((item) => item.agentId === agentId) ?? null
  state.editing = agent ? agent.agentId : null
  byId('agent-editor').hidden = false
  byId('editor-title').textContent = agent ? `${agent.displayName} (codex/${agent.agentId})` : 'Új ügynök'
  byId('new-agent-fields').hidden = Boolean(agent)
  byId('settings-agent-id').required = !agent
  byId('settings-agent-id').value = ''
  byId('settings-display-name').value = agent?.displayName ?? ''
  byId('settings-summary').value = agent?.capabilitySummary ?? ''
  byId('settings-web-search').checked = agent?.webSearchEnabled === true
  byId('settings-web-search').disabled = (agent?.connectors ?? []).length > 0
  byId('settings-role').value = agent?.developerInstructions ?? ''
  const models = state.list.selectableModels ?? []
  byId('settings-model').replaceChildren(...models.map((model) => el('option', { value: model }, model)))
  byId('settings-model').value = agent?.model ?? models[0] ?? ''
  renderEfforts(byId('settings-model').value, agent?.reasoningEffort ?? 'medium')
  byId('settings-status').textContent = ''
  byId('tab-skills').disabled = !agent
  showTab('settings')
  renderSkillChoices()
  byId('agent-editor').scrollIntoView({ behavior: 'smooth' })
}

function showTab(name) {
  const settings = name === 'settings'
  byId('agent-settings-form').hidden = !settings
  byId('skills-tab').hidden = settings
  byId('tab-settings').classList.toggle('active', settings)
  byId('tab-skills').classList.toggle('active', !settings)
  byId('tab-settings').setAttribute('aria-selected', String(settings))
  byId('tab-skills').setAttribute('aria-selected', String(!settings))
}

function renderSkillChoices() {
  const container = byId('skill-choices')
  container.replaceChildren()
  const assigned = new Map((state.skillsByAgent?.[state.editing] ?? []).map((skill) => [skill.name, skill.version]))
  const byName = new Map()
  for (const skill of state.library ?? []) byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill])
  if (byName.size === 0) {
    container.append(el('p', { class: 'muted' }, 'A skill-könyvtár üres. Skillt az admin API-n (POST /v1/skills) lehet felvenni, átnézés után.'))
    return
  }
  for (const [name, versions] of byName) {
    const row = el('div', { class: 'skill-row' })
    const id = `skill-${name}`
    const box = el('input', { type: 'checkbox', id, 'data-skill': name })
    box.checked = assigned.has(name)
    const label = el('label', { for: id }, `${name}: ${versions.at(-1).description}`)
    const select = el('select', { 'data-version-for': name, 'aria-label': `${name} verzió` })
    for (const version of versions) select.append(el('option', { value: version.version }, version.version))
    select.value = assigned.get(name) ?? versions.at(-1).version
    row.append(box, label, select)
    container.append(row)
  }
}

function renderEfforts(model, preferred) {
  const effortControl = byId('settings-effort')
  const allowed = state.list?.effortsByModel?.[model] ?? ['low', 'medium', 'high', 'xhigh']
  const current = preferred ?? effortControl.value
  effortControl.innerHTML = allowed.map((effort) =>
    `<option value="${escapeHtml(effort)}">${escapeHtml(effort)}</option>`).join('')
  // Preserve the current selection when legal; otherwise prefer medium.
  effortControl.value = allowed.includes(current) ? current
    : (allowed.includes('medium') ? 'medium' : allowed[0])
}

function renderSettingsAudit(records) {
  const body = byId('settings-audit')
  body.replaceChildren()
  if (!records.length) {
    const row = el('tr')
    row.append(el('td', { colspan: '7', class: 'muted' }, 'Még nincs beállításmódosítás.'))
    body.append(row)
    return
  }
  for (const record of records) {
    const row = el('tr')
    const cells = [
      new Date(record.timestampMs).toLocaleString('hu-HU'),
      record.actor,
      record.action,
      (record.agentIds ?? [record.agentId]).filter(Boolean).join(', ') || (record.skill ? `${record.skill.name}@${record.skill.version}` : '—'),
      `${record.changes?.model?.before ?? '—'} → ${record.changes?.model?.after ?? '—'}`,
      `${record.changes?.reasoningEffort?.before ?? '—'} → ${record.changes?.reasoningEffort?.after ?? '—'}`,
      record.outcome,
    ]
    for (const cell of cells) row.append(el('td', {}, String(cell ?? '—')))
    body.append(row)
  }
}

function renderRuns(runs) {
  const body = byId('runs')
  body.replaceChildren()
  if (!runs.length) {
    const row = el('tr')
    row.append(el('td', { colspan: '6', class: 'muted' }, 'Nincs futás.'))
    body.append(row)
    return
  }
  for (const run of runs) {
    const row = el('tr')
    row.append(el('td', {}, run.agentId), el('td', {}, run.model ?? '—'), el('td', {}, run.reasoningEffort ?? '—'))
    const stateCell = el('td', { class: run.needsReconciliation ? 'state badge-needs' : 'state' }, run.needsReconciliation ? `${run.state} · kézi lezárás kell` : run.state)
    row.append(stateCell, el('td', {}, run.runId.slice(0, 12)), el('td', {}, new Date(run.updatedAtMs).toLocaleString('hu-HU')))
    body.append(row)
  }
}

async function decideApproval(approvalId, decision) {
  await api(`/v1/approvals/${encodeURIComponent(approvalId)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ decision }),
  })
  await refresh()
}

function renderApprovals(approvals) {
  byId('approvals').innerHTML = approvals.length
    ? approvals.map((approval) => `<div class="approval"><div><strong>${escapeHtml(approval.category)}</strong><br><span class="muted">${escapeHtml(approval.agentId)} · ${escapeHtml(approval.approvalId)}</span></div><div><button data-decision="approve" data-id="${escapeHtml(approval.approvalId)}">Jóváhagyás</button> <button class="secondary" data-decision="decline" data-id="${escapeHtml(approval.approvalId)}">Elutasítás</button></div></div>`).join('')
    : '<p class="muted">Nincs függő jóváhagyás.</p>'
}

async function refresh() {
  const [summary, runs, approvals, list, audit, library] = await Promise.all([
    api('/v1/dashboard/summary'),
    optionalData('/v1/runs?limit=100'),
    optionalData('/v1/approvals?state=pending'),
    api('/v1/agents'),
    api('/v1/dashboard/agent-settings/audit?limit=100'),
    optionalData('/v1/skills'),
  ])
  state.library = library
  state.skillsByAgent = Object.fromEntries(list.data.agents.map((agent) => [agent.agentId, agent.skills ?? []]))
  renderCards(summary.data)
  renderAgents(list.data)
  renderRuns(runs)
  renderApprovals(approvals)
  renderSettingsAudit(audit.data)
  setConnected(true)
}

function actorName() {
  const actor = byId('settings-actor').value.trim()
  if (!actor) throw new Error('A módosító neve kötelező (az ügynök-szerkesztőben).')
  return actor
}

function setStatus(id, message, ok = false) {
  byId(id).textContent = message
  byId(id).className = ok ? 'success' : 'muted'
}

async function saveSettings(event) {
  event.preventDefault()
  try {
    const actor = actorName()
    const body = {
      actor,
      displayName: byId('settings-display-name').value.trim(),
      model: byId('settings-model').value,
      reasoningEffort: byId('settings-effort').value,
      capabilitySummary: byId('settings-summary').value,
      developerInstructions: byId('settings-role').value,
    }
    // sent only when it changes (or is on for a new agent): an agent with connectors never receives the field
    const webSearch = byId('settings-web-search').checked
    const editingAgent = state.list.agents.find((item) => item.agentId === state.editing)
    if (state.editing ? webSearch !== (editingAgent?.webSearchEnabled === true) : webSearch) body.webSearchEnabled = webSearch
    if (!body.developerInstructions.trim()) throw new Error('A szerepkör kötelező.')
    if (state.editing) {
      if (!window.confirm(`Mented a(z) ${state.editing} ügynök beállításait? Csak ez az ügynök érintett; a következő feladata új Codex-szálon indul.`)) return
      setStatus('settings-status', 'Mentés…')
      await mutate(`/v1/agents/${encodeURIComponent(state.editing)}`, 'PATCH', body)
    } else {
      const agentId = byId('settings-agent-id').value.trim()
      if (!window.confirm(`Létrehozod a codex/${agentId} ügynököt? Az azonosító később nem változtatható.`)) return
      setStatus('settings-status', 'Létrehozás…')
      await mutate('/v1/agents', 'POST', { ...body, agentId })
      state.editing = agentId
    }
    await refresh()
    openEditor(state.editing)
    setStatus('settings-status', 'Mentve.', true)
  } catch (error) {
    setStatus('settings-status', `Sikertelen: ${error.message}`)
  }
}

async function agentAction(action, agentId) {
  if (action === 'edit') {
    openEditor(agentId)
    return
  }
  try {
    const actor = byId('settings-actor').value.trim() || window.prompt('Módosító neve:')?.trim()
    if (!actor) return
    if (action === 'archive') {
      if (!window.confirm(`Archiválod a(z) ${agentId} ügynököt? Az azonosító soha többé nem használható, a munkakönyvtár az archívumba kerül.`)) return
      await mutate(`/v1/agents/${encodeURIComponent(agentId)}/archive`, 'POST', { actor, confirm: true })
    } else {
      if (!window.confirm(action === 'pause' ? `Szünetelteted a(z) ${agentId} ügynököt? Új feladatot nem fogad, a futó befejeződik.` : `Folytatod a(z) ${agentId} ügynököt?`)) return
      await mutate(`/v1/agents/${encodeURIComponent(agentId)}`, 'PATCH', { actor, lifecycle: action === 'pause' ? 'paused' : 'active' })
    }
    await refresh()
    setStatus('agents-status', 'Kész.', true)
  } catch (error) {
    setStatus('agents-status', `Sikertelen: ${error.message}`)
  }
}

async function saveSkills() {
  try {
    const actor = actorName()
    const skills = [...byId('skill-choices').querySelectorAll('input[data-skill]:checked')].map((box) => ({
      name: box.dataset.skill,
      version: byId('skill-choices').querySelector(`select[data-version-for="${box.dataset.skill}"]`).value,
    }))
    setStatus('skills-status', 'Mentés…')
    const result = await mutate(`/v1/agents/${encodeURIComponent(state.editing)}/skills`, 'PUT', { actor, skills })
    await refresh()
    renderSkillChoices()
    showVerification(result.data.verification)
    setStatus('skills-status', 'Mentve.', true)
  } catch (error) {
    setStatus('skills-status', `Sikertelen: ${error.message}`)
  }
}

function showVerification(result) {
  const box = byId('skills-verification')
  box.hidden = !result
  if (!result) return
  box.textContent = result.error
    ? `A Codex nem válaszolt a skill-listára: ${result.error}`
    : `Hozzárendelve: ${result.assigned.join(', ') || '—'}\nA Codex látja: ${result.visible.join(', ') || '—'}\nHiányzik: ${result.missing.join(', ') || '—'}`
}

async function verifySkills() {
  try {
    setStatus('skills-status', 'A Codex skill-listájának lekérése…')
    const result = await api(`/v1/agents/${encodeURIComponent(state.editing)}/skills/verify`, { method: 'POST', body: '{}' })
    showVerification(result.data)
    setStatus('skills-status', result.data.missing.length ? 'Van hiányzó skill.' : 'Minden hozzárendelt skillt lát.', !result.data.missing.length)
  } catch (error) {
    setStatus('skills-status', `Sikertelen: ${error.message}`)
  }
}

async function restoreSettings() {
  try {
    const actor = actorName()
    if (!window.confirm('Visszaállítod az előző konfigurációt (az utolsó módosítás előtti állapotot)? Az érintett ügynökök következő feladata új Codex-szálon indul.')) return
    setStatus('agents-status', 'Visszaállítás…')
    await mutate('/v1/dashboard/agent-settings/restore', 'POST', { actor, confirm: true })
    await refresh()
    setStatus('agents-status', 'Az előző beállítás visszaállt.', true)
  } catch (error) {
    setStatus('agents-status', `Sikertelen: ${error.message}`)
  }
}

byId('login-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  state.token = byId('token').value.trim()
  try {
    await refresh()
    sessionStorage.setItem('marveenCodexBridgeToken', state.token)
    byId('login-error').textContent = ''
    byId('token').value = ''
  } catch {
    state.token = ''
    byId('login-error').textContent = 'A token hibás vagy a Bridge nem elérhető.'
    setConnected(false)
  }
})
byId('refresh').addEventListener('click', () => refresh().catch(() => setConnected(false)))
byId('logout').addEventListener('click', () => {
  sessionStorage.removeItem('marveenCodexBridgeToken')
  state.token = ''
  setConnected(false)
})
byId('approvals').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-decision]')
  if (!button) return
  void decideApproval(button.dataset.id, button.dataset.decision)
})
byId('agent-settings-form').addEventListener('submit', (event) => void saveSettings(event))
byId('restore-settings').addEventListener('click', () => void restoreSettings())
byId('new-agent').addEventListener('click', () => openEditor(null))
byId('close-editor').addEventListener('click', () => { byId('agent-editor').hidden = true; state.editing = null })
byId('tab-settings').addEventListener('click', () => showTab('settings'))
byId('tab-skills').addEventListener('click', () => showTab('skills'))
byId('save-skills').addEventListener('click', () => void saveSkills())
byId('verify-skills').addEventListener('click', () => void verifySkills())
byId('agent-cards').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]')
  if (button) void agentAction(button.dataset.action, button.dataset.agent)
})
byId('settings-model').addEventListener('change', () => renderEfforts(byId('settings-model').value, 'medium'))

if (state.token) refresh().catch(() => setConnected(false))
