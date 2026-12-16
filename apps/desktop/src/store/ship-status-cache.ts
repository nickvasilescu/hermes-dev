import { atom } from 'nanostores'

import type { HermesShipStatus } from '@/global'

/** The last ship status read per checkout (cwd), owned by store/ship.ts. A leaf module so cards
 *  can show cached facts without importing ship.ts, whose import subscribes to session state and
 *  starts a poll. */
export const $shipStatusByCwd = atom<Record<string, HermesShipStatus | null>>({})
