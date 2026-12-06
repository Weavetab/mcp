import './realtime.js'
import './canvas.js'
import { initToggle, restoreVisibility } from './widgets/toggle.js'
import { initDebugMenu, restoreDebugVisibility } from './widgets/debugMenu.js'

initToggle()
initDebugMenu()

window.addEventListener('message', (e) => {
  if (!e.data || typeof e.data !== 'object') return
  if (e.data.type === 'SYNC_COLOR_SCHEME') {
    const scheme = typeof e.data.colorScheme === 'string' && e.data.colorScheme ? e.data.colorScheme : 'normal'
    document.documentElement.style.colorScheme = scheme
    if (document.body) document.body.style.colorScheme = scheme
    return
  }
  if (e.data.type === 'REHYDRATE') {
    const state = e.data.state || {}
    if (typeof e.data.colorScheme === 'string' && e.data.colorScheme) {
      document.documentElement.style.colorScheme = e.data.colorScheme
      if (document.body) document.body.style.colorScheme = e.data.colorScheme
    }
    const hudVis = state.hudVisible !== false
    restoreVisibility(hudVis)
    window.parent.postMessage({ type: 'HUD_STATE_CHANGED', state: { hudVisible: hudVis } }, '*')

    if (state.debugMenuVisible !== undefined) {
      restoreDebugVisibility(state.debugMenuVisible)
    }
  }
})
