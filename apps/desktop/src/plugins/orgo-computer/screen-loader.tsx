import { useI18n } from '@hermes/plugin-sdk'

import mark from './orgo-mark-white.svg'

/** Keep the Orgo mark still; only the surrounding arc turns. The viewer stays dark in every skin. */
export function ScreenLoader({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n()

  return (
    <span
      aria-label={t.common.connecting}
      className="pointer-events-none absolute inset-0 grid place-items-center bg-[#0b0b0d]"
      role="progressbar"
    >
      <span
        className={`${compact ? 'size-12' : 'size-20'} bg-size-[48%] bg-center bg-no-repeat`}
        style={{ backgroundImage: `url("${mark}")` }}
      >
        <svg aria-hidden className="size-full motion-safe:animate-spin" fill="none" stroke="#fff" viewBox="0 0 64 64">
          <circle cx="32" cy="32" opacity="0.15" r="30" />
          <path d="M32 2a30 30 0 0 1 30 30" strokeLinecap="round" strokeWidth="2" />
        </svg>
      </span>
    </span>
  )
}
