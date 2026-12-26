import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const NOTIFICATION_ICON_CANDIDATES = [
  '../../../assets/whale-girl/whale-girl.png',
  '../../assets/whale-girl/whale-girl.png',
] as const

/**
 * The package icon shared by native notification transports.
 *
 * tsc emits modules under `lib/types/ink/` while the source sits at `src/ink/`,
 * so the two relative depths cover the packaged and source trees. Missing art
 * is tolerated: the toast or helper falls back to its own icon-less appearance.
 * @returns absolute icon path, or undefined when the install has no icon.
 */
export function shippedNotificationIcon(): string | undefined {
  return NOTIFICATION_ICON_CANDIDATES
    .map(relative => fileURLToPath(new URL(relative, import.meta.url)))
    .find(candidate => existsSync(candidate))
}
