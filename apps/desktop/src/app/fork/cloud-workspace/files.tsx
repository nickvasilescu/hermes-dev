import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { ErrorBanner } from '@/components/ui/error-state'

import { useCloudCopy } from './copy'
import { type CloudProps, type CloudResult, useCloudRead } from './use-cloud-read'

type Entry = NonNullable<CloudResult['entries']>[number]

interface TreeProps extends CloudProps {
  openFile: (path: string) => void
}

function Directory({ entry, openFile, sessionId }: TreeProps & { entry: Entry }) {
  const folder = useCloudRead(sessionId)
  const { t } = useCloudCopy()

  return (
    <>
      <Button
        aria-expanded={!!folder.data}
        className="w-full justify-start"
        loading={folder.busy}
        onClick={() => (folder.data ? folder.reset() : void folder.load({ action: 'list', path: entry.path }))}
        size="sm"
        type="button"
        variant="ghost"
      >
        <Codicon name={folder.data ? 'chevron-down' : 'chevron-right'} />
        <Codicon name="folder" />
        <bdi className="truncate">{entry.name}</bdi>
      </Button>
      {folder.failed && <ErrorBanner>{t.rightSidebar.unreadableTitle}</ErrorBanner>}
      {folder.data && (
        <div className="ps-4">
          <Tree data={folder.data} openFile={openFile} sessionId={sessionId} />
        </div>
      )}
    </>
  )
}

function Tree({ data, openFile, sessionId }: TreeProps & { data: CloudResult }) {
  const { t, truncated } = useCloudCopy()

  return (
    <ul>
      {!data.entries?.length && <li>{t.rightSidebar.emptyBody}</li>}
      {data.entries?.map(entry => (
        <li key={entry.path}>
          {entry.directory ? (
            <Directory entry={entry} openFile={openFile} sessionId={sessionId} />
          ) : (
            <Button
              className="w-full justify-start"
              onClick={() => openFile(entry.path)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Codicon name="file" />
              <bdi className="truncate">{entry.name}</bdi>
            </Button>
          )}
        </li>
      ))}
      {data.truncated && <li>{truncated}</li>}
    </ul>
  )
}

export function CloudFiles({ sessionId }: CloudProps) {
  const { browse, cost, t, truncated } = useCloudCopy()
  const root = useCloudRead(sessionId)
  const file = useCloudRead(sessionId)
  const [path, setPath] = useState('')
  const current = path ? file : root

  function openFile(path: string) {
    setPath(path)
    void file.load({ action: 'read', path })
  }

  return (
    <section className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2 text-xs text-(--ui-text-secondary)">
      <div className="flex items-center gap-2">
        {path && (
          <Button
            aria-label={t.common.back}
            onClick={() => {
              file.reset()
              setPath('')
            }}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <Codicon name="arrow-left" />
          </Button>
        )}
        <Codicon name="cloud" />
        <bdi className="min-w-0 flex-1 truncate" dir="ltr">
          {path || t.sidebar.files}
        </bdi>
        <Button
          loading={current.busy}
          onClick={() => (path ? openFile(path) : void root.load({ action: 'list', path: '' }))}
          size="sm"
          type="button"
          variant="secondary"
        >
          {root.data ? t.common.refresh : browse}
        </Button>
      </div>
      {!root.data && <p>{cost}</p>}
      {current.failed && <ErrorBanner>{t.rightSidebar.unreadableTitle}</ErrorBanner>}
      <div className="min-h-0 overflow-auto" hidden={!!path}>
        {root.data && <Tree data={root.data} openFile={openFile} sessionId={sessionId} />}
      </div>
      {file.data && (
        <>
          {file.data.truncated && <p role="status">{truncated}</p>}
          <pre className="min-h-0 overflow-auto font-mono leading-relaxed" data-selectable-text="true" dir="ltr">
            {file.data.text || t.rightSidebar.emptyTitle}
          </pre>
        </>
      )}
    </section>
  )
}
