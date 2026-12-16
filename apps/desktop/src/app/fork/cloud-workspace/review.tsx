import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { ErrorBanner } from '@/components/ui/error-state'
import { ExternalLink } from '@/lib/external-link'

import { useCloudCopy } from './copy'
import { CloudShip } from './ship'
import { type CloudProps, useCloudRead } from './use-cloud-read'

function diffTone(line: string) {
  if (line.startsWith('+')) {
    return 'text-(--ui-green)'
  }
  if (line.startsWith('-')) {
    return 'text-(--ui-red)'
  }

  return line.startsWith('@@') ? 'text-muted-foreground' : undefined
}

function UnifiedDiff({ text }: { text: string }) {
  return (
    <pre className="min-h-0 overflow-auto font-mono leading-relaxed" data-selectable-text="true" dir="ltr">
      {text.split('\n').map((line, index) => (
        <span className={diffTone(line)} key={index}>
          {line}
          {'\n'}
        </span>
      ))}
    </pre>
  )
}

export function CloudReview({ embedded, sessionId }: CloudProps & { embedded?: boolean }) {
  const { cost, review, shipError, t, truncated } = useCloudCopy()
  const { busy, data, failed, load, reset } = useCloudRead(sessionId)
  const [published, setPublished] = useState<null | string>()

  function refresh() {
    setPublished(undefined)
    void load({ action: 'review' })
  }

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col gap-2 overflow-auto p-2 text-xs text-(--ui-text-secondary)">
      <div className="flex items-center gap-2">
        <Codicon name="cloud" />
        <bdi className="min-w-0 flex-1 break-all" dir="ltr">
          {data?.repository || t.sidebar.review} {data?.branch}
        </bdi>
        <Button loading={busy} onClick={refresh} size="sm" type="button" variant="secondary">
          {data ? t.common.refresh : review}
        </Button>
      </div>
      {!embedded && !data && <p>{cost}</p>}
      {failed && <ErrorBanner>{t.errors.genericFailure}</ErrorBanner>}
      {published === null && <ErrorBanner>{shipError}</ErrorBanner>}
      {published && (
        <ExternalLink href={published} native>
          {t.statusStack.coding.openPr}
        </ExternalLink>
      )}
      {data?.truncated && <p role="status">{truncated}</p>}
      {data && (data.text ? <UnifiedDiff text={data.text} /> : <p>{t.statusStack.coding.noChanges}</p>)}
      {data && (
        <CloudShip
          consumed={url => {
            reset()
            setPublished(url)
          }}
          review={data}
          sessionId={sessionId}
        />
      )}
    </section>
  )
}
