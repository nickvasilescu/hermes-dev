import { useStore } from '@nanostores/react'
import { type FormEvent, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Codicon } from '@/components/ui/codicon'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Textarea } from '@/components/ui/textarea'
import type { HermesMergeMethod, HermesShipStatus } from '@/global'
import { pathLeaf } from '@/lib/display-path'
import { persistentAtom } from '@/lib/persisted'
import type { ShipStep } from '@/lib/ship-action'
import { SHIP_COPY as C } from '@/lib/ship-copy'
import { $sessions } from '@/store/session'
import { closeShipDialog, type ShipDialogRequest } from '@/store/ship'

import {
  draftCommitMessage,
  draftPr,
  runShipSteps,
  type ShipContext,
  shipCreateBranch,
  shipMerge,
  shipPublish,
  suggestBranchName
} from './ship-flows'

const $mergeMethod = persistentAtom<HermesMergeMethod>('hermes.desktop.shipMergeMethod', 'squash', {
  decode: raw => (raw === 'merge' || raw === 'rebase' ? raw : 'squash'),
  encode: value => value
})

const METHOD_OPTIONS = (['squash', 'merge', 'rebase'] as const).map(id => ({ id, label: C.methods[id] }))

interface DialogProps {
  ctx: ShipContext
  request: ShipDialogRequest
  status: HermesShipStatus
}

function useChatTitle(sessionId: null | string): string {
  const sessions = useStore($sessions)

  return (sessionId && sessions.find(s => s.id === sessionId)?.title) || ''
}

function CheckRow({ checked, label, onChange }: { checked: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs text-(--ui-text-secondary)">
      <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} />
      {label}
    </label>
  )
}

function DraftButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button disabled={busy} onClick={onClick} size="sm" type="button" variant="ghost">
      <Codicon name="sparkle" />
      {busy ? C.generating : C.generate}
    </Button>
  )
}

/** Branch off first when asked, then run the steps; the dialog closes as soon as work starts. */
async function branchThenRun(ctx: ShipContext, branch: null | string, steps: ShipStep[], options = {}) {
  closeShipDialog()

  if (branch && !(await shipCreateBranch(ctx, branch))) {
    return
  }

  await runShipSteps(ctx, steps, options)
}

function CommitDialog({ ctx, status }: DialogProps) {
  const onDefault = Boolean(status.branch && status.branch === status.defaultBranch)
  const title = useChatTitle(ctx.sessionId)
  const [message, setMessage] = useState('')
  const [drafting, setDrafting] = useState(false)
  const [newBranch, setNewBranch] = useState(onDefault)
  const [branch, setBranch] = useState(() => suggestBranchName(title))
  const prOpen = status.pr?.state === 'open'
  const canPush = status.hasOrigin
  const canPr = canPush && status.ghReady && !prOpen && (!onDefault || newBranch)

  const draft = async () => {
    setDrafting(true)
    setMessage((await draftCommitMessage(ctx.cwd, ctx.sessionId)) || message)
    setDrafting(false)
  }

  const run = (steps: ShipStep[]) => void branchThenRun(ctx, newBranch ? branch.trim() : null, steps, { message })

  return (
    <>
      <DialogHeader>
        <DialogTitle>{C.commitTitle}</DialogTitle>
        <DialogDescription>{C.commitDesc(status.changed, status.branch ?? '')}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        <Textarea
          autoFocus
          className="min-h-24"
          onChange={event => setMessage(event.target.value)}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              run(canPush ? ['commit', 'push'] : ['commit'])
            }
          }}
          placeholder={C.commitPlaceholder}
          value={message}
        />
        <div className="flex items-center justify-between gap-2">
          <CheckRow checked={newBranch} label={C.onNewBranch} onChange={setNewBranch} />
          <DraftButton busy={drafting} onClick={() => void draft()} />
        </div>
        {newBranch && <Input onChange={event => setBranch(event.target.value)} value={branch} />}
        {onDefault && !newBranch && canPush && (
          <div className="text-xs text-(--ui-text-tertiary)">{C.guardDesc(status.branch ?? '')}</div>
        )}
      </div>
      <DialogFooter>
        <Button onClick={closeShipDialog} type="button" variant="outline">
          {C.cancel}
        </Button>
        <Button onClick={() => run(['commit'])} type="button" variant="secondary">
          {C.commit}
        </Button>
        {canPush && (
          <Button onClick={() => run(['commit', 'push'])} type="button" variant={canPr ? 'secondary' : 'default'}>
            {C.commitPush}
          </Button>
        )}
        {canPr && (
          <Button onClick={() => run(['commit', 'push', 'pr'])} type="button">
            {C.commitPushPr}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

function GuardDialog({ ctx, request, status }: DialogProps) {
  const title = useChatTitle(ctx.sessionId)
  const [branch, setBranch] = useState(() => suggestBranchName(title))
  const steps = request.steps ?? ['push']
  const target = status.branch ?? ''
  const withPr: ShipStep[] =
    status.ghReady && !steps.includes('pr') && steps.includes('push') ? [...steps, 'pr'] : steps

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void branchThenRun(ctx, branch.trim(), withPr)
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{C.guardTitle(target)}</DialogTitle>
        <DialogDescription>{C.guardDesc(target)}</DialogDescription>
      </DialogHeader>
      <label className="flex flex-col gap-1.5 text-xs text-(--ui-text-secondary)">
        {C.guardBranch}
        <Input autoFocus onChange={event => setBranch(event.target.value)} value={branch} />
      </label>
      <DialogFooter>
        <Button
          onClick={() => {
            closeShipDialog()
            void runShipSteps(
              ctx,
              steps.filter(step => step !== 'pr')
            )
          }}
          type="button"
          variant="outline"
        >
          {C.guardPushAnyway(target)}
        </Button>
        <Button disabled={!branch.trim()} type="submit">
          {C.guardCreate}
        </Button>
      </DialogFooter>
    </form>
  )
}

function BranchDialog({ ctx }: DialogProps) {
  const title = useChatTitle(ctx.sessionId)
  const [branch, setBranch] = useState(() => suggestBranchName(title))

  const submit = (event: FormEvent) => {
    event.preventDefault()
    closeShipDialog()
    void shipCreateBranch(ctx, branch.trim())
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{C.branchTitle}</DialogTitle>
        <DialogDescription>{C.branchDesc}</DialogDescription>
      </DialogHeader>
      <Input autoFocus onChange={event => setBranch(event.target.value)} value={branch} />
      <DialogFooter>
        <Button onClick={closeShipDialog} type="button" variant="outline">
          {C.cancel}
        </Button>
        <Button disabled={!branch.trim()} type="submit">
          {C.branchCreate}
        </Button>
      </DialogFooter>
    </form>
  )
}

function PrDialog({ ctx, status }: DialogProps) {
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [draft, setDraft] = useState(false)
  const [drafting, setDrafting] = useState(false)

  const write = async () => {
    setDrafting(true)
    const drafted = await draftPr(ctx.cwd, ctx.sessionId)
    setTitle(drafted.title || title)
    setBody(drafted.body || body)
    setDrafting(false)
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    closeShipDialog()
    void runShipSteps(ctx, ['pr'], { draft, prBody: body, prTitle: title })
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{C.prTitle}</DialogTitle>
        <DialogDescription>{C.prDesc(status.branch ?? '', status.defaultBranch ?? '')}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        <Input
          autoFocus
          onChange={event => setTitle(event.target.value)}
          placeholder={C.prTitlePlaceholder}
          value={title}
        />
        <Textarea
          className="min-h-32"
          onChange={event => setBody(event.target.value)}
          placeholder={C.prBodyPlaceholder}
          value={body}
        />
        <div className="flex items-center justify-between gap-2">
          <CheckRow checked={draft} label={C.prDraft} onChange={setDraft} />
          <DraftButton busy={drafting} onClick={() => void write()} />
        </div>
      </div>
      <DialogFooter>
        <Button onClick={closeShipDialog} type="button" variant="outline">
          {C.cancel}
        </Button>
        <Button type="submit">{C.prCreate}</Button>
      </DialogFooter>
    </form>
  )
}

function MergeDialog({ ctx, status }: DialogProps) {
  const method = useStore($mergeMethod)
  const [deleteBranch, setDeleteBranch] = useState(true)
  const [cleanUp, setCleanUp] = useState(Boolean(ctx.sessionId))
  const pr = status.pr
  // Checks still running: offer GitHub's auto-merge (on by default) instead of merging past them.
  const canAuto = pr?.checks.state === 'pending'
  const [autoPick, setAuto] = useState(true)
  const auto = canAuto && autoPick

  if (!pr) {
    return null
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    closeShipDialog()
    void shipMerge(ctx, pr, { auto, cleanUp, deleteBranch, method })
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{C.mergeTitle(pr.number)}</DialogTitle>
        <DialogDescription>
          {pr.title} · {C.checksSummary(pr.checks.passed, pr.checks.failed, pr.checks.pending)} ·{' '}
          {C.review[pr.reviewDecision]}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5 text-xs text-(--ui-text-secondary)">
          {C.mergeMethod}
          <SegmentedControl onChange={id => $mergeMethod.set(id)} options={METHOD_OPTIONS} value={method} />
        </div>
        {canAuto && <CheckRow checked={autoPick} label={C.autoMerge} onChange={setAuto} />}
        {!auto && <CheckRow checked={deleteBranch} label={C.deleteBranch} onChange={setDeleteBranch} />}
        {!auto && ctx.sessionId && <CheckRow checked={cleanUp} label={C.cleanUpAfter} onChange={setCleanUp} />}
      </div>
      <DialogFooter>
        <Button onClick={closeShipDialog} type="button" variant="outline">
          {C.cancel}
        </Button>
        <Button autoFocus type="submit">
          <Codicon name="git-merge" />
          {auto ? C.autoMergeConfirm : C.mergeConfirm}
        </Button>
      </DialogFooter>
    </form>
  )
}

function PublishDialog({ ctx }: DialogProps) {
  const [name, setName] = useState(() => pathLeaf(ctx.cwd))
  const [isPrivate, setPrivate] = useState(true)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    closeShipDialog()
    void shipPublish(ctx, { name: name.trim(), private: isPrivate })
  }

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{C.publishTitle}</DialogTitle>
        <DialogDescription>{C.publishDesc}</DialogDescription>
      </DialogHeader>
      <label className="flex flex-col gap-1.5 text-xs text-(--ui-text-secondary)">
        {C.publishName}
        <Input autoFocus onChange={event => setName(event.target.value)} value={name} />
      </label>
      <CheckRow checked={isPrivate} label={C.publishPrivate} onChange={setPrivate} />
      <DialogFooter>
        <Button onClick={closeShipDialog} type="button" variant="outline">
          {C.cancel}
        </Button>
        <Button disabled={!name.trim()} type="submit">
          {C.publish}
        </Button>
      </DialogFooter>
    </form>
  )
}

const DIALOGS: Partial<Record<ShipDialogRequest['kind'], (props: DialogProps) => null | React.JSX.Element>> = {
  branch: BranchDialog,
  commit: CommitDialog,
  guard: GuardDialog,
  merge: MergeDialog,
  pr: PrDialog,
  publish: PublishDialog
}

/** The open ship dialog, if this control opened it (unmounted on close, so each open starts fresh). */
export function ShipDialogs({ request, status }: { request: ShipDialogRequest; status: HermesShipStatus }) {
  const Body = DIALOGS[request.kind]

  if (!Body) {
    return null
  }

  return (
    <Dialog onOpenChange={open => !open && closeShipDialog()} open>
      <DialogContent className="sm:max-w-lg" data-slot={`ship-dialog-${request.kind}`}>
        <Body ctx={{ cwd: request.cwd, sessionId: request.sessionId }} request={request} status={status} />
      </DialogContent>
    </Dialog>
  )
}
