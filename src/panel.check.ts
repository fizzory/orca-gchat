// Offline scenarios for `orca plugin check` and `orca plugin shot`.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  setupStep1: {
    storage: { 'ui.scenario': 'setup-step1' }
  },
  setupCollision: {
    storage: { 'ui.scenario': 'setup-collision' }
  },
  setupProvisioning: {
    storage: { 'ui.scenario': 'setup-provisioning' }
  },
  setupPairing: {
    storage: { 'ui.scenario': 'setup-pairing' }
  },
  setupConfirm: {
    storage: { 'ui.scenario': 'setup-confirm' }
  },
  connected: {
    storage: { 'ui.scenario': 'connected' }
  },
  connectedPowerUser: {
    storage: { 'ui.scenario': 'connected-power-user' }
  },
  connectedPaused: {
    storage: { 'ui.scenario': 'connected-paused' }
  },
  connectedRemoteOffline: {
    storage: { 'ui.scenario': 'connected-remote-offline' }
  },
  connectedCheckError: {
    storage: { 'ui.scenario': 'connected-check-error' }
  },
  importHimmesPaused: {
    storage: { 'ui.scenario': 'import-himmes-paused' }
  }
})
