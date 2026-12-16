// window.hermesDesktop.userDevice: the preload surface over hermes:user-device:*.
import type {
  DeviceAuthorizeRequestParams,
  DeviceAuthorizeResult,
  DeviceCancelRequestParams,
  DeviceCancelResult,
  DeviceExecRequestParams,
  DeviceExecResult,
  DeviceGrantScope,
  DeviceReleaseRequestParams,
  DeviceReleaseResult,
  UserDeviceAgent,
  UserDeviceAnswer,
  UserDeviceAuthorizeAnswer,
  UserDeviceMode,
  UserDevicePairing,
  UserDeviceState
} from '../../../shared/src/user-device'

export interface UserDeviceBridge {
  state: () => Promise<UserDeviceState>
  /** One agent's setting (each agent has its own; one nobody set is Ask every time). */
  setMode: (agent: UserDeviceAgent, mode: UserDeviceMode) => Promise<UserDeviceState>
  setPairing: (agent: UserDeviceAgent, value: null | { sender: string; dm: string }) => Promise<UserDeviceState>
  signPairings: (
    connectionId: string,
    challenge: string
  ) => Promise<Array<UserDevicePairing & { profile: string; public_key: string; signature: string }>>
  dropPairingSocket: (connectionId: string, challenge: string) => Promise<void>
  /** The agent was deleted (its setting goes) or renamed to *renamedTo* (its setting follows it). */
  forgetAgent: (agent: UserDeviceAgent, renamedTo?: string) => Promise<UserDeviceState>
  /** Judged for the agent the backend named on the request (`params.profile`), on *agent*'s connection. */
  authorize: (params: DeviceAuthorizeRequestParams, agent: UserDeviceAgent) => Promise<UserDeviceAuthorizeAnswer>
  /** After the consent card's Allow: main mints the grant. */
  grant: (
    agent: UserDeviceAgent,
    sessionId: string,
    scope: DeviceGrantScope
  ) => Promise<UserDeviceAnswer<DeviceAuthorizeResult>>
  exec: (params: DeviceExecRequestParams, agent: UserDeviceAgent) => Promise<UserDeviceAnswer<DeviceExecResult>>
  cancel: (params: DeviceCancelRequestParams, agent: UserDeviceAgent) => Promise<UserDeviceAnswer<DeviceCancelResult>>
  release: (
    params: DeviceReleaseRequestParams,
    agent: UserDeviceAgent
  ) => Promise<UserDeviceAnswer<DeviceReleaseResult>>
  onChanged: (callback: (state: UserDeviceState) => void) => () => void
}
