import { useMemo } from 'react'

import { orderT3ReviewFiles, T3DiffStatLabel, type t3TurnDiffSections } from '@/app/fork/t3-client'
import { DiffLines } from '@/components/chat/diff-lines'

import { useT3Copy } from './t3-copy'

// Checkpoints are untrusted display data. Never open a renderer-local file or link from a patch.
function reviewFiles(diff: string) {
  const files = diff.split(/^(?=diff --git )/m).map((text, index) => {
    const header = text.split('\n', 1)[0]
    const path = /^\+\+\+ b\/(.+)$/m.exec(text)?.[1] ?? /^--- a\/(.+)$/m.exec(text)?.[1] ?? header
    const firstHunk = text.search(/^@@ /m)
    const lines = firstHunk < 0 ? [] : text.slice(firstHunk).split('\n')
    const additionLines = lines.filter(line => line.startsWith('+')).map(line => line.slice(1))
    const deletionLines = lines.filter(line => line.startsWith('-')).map(line => line.slice(1))
    return { path, text, index, firstHunk, additionLines, deletionLines }
  })
  return orderT3ReviewFiles(files)
}

export function T3Review({ sections }: { sections: ReturnType<typeof t3TurnDiffSections> }) {
  const copy = useT3Copy()
  const review = useMemo(() => sections.map(section => ({ ...section, files: reviewFiles(section.diff) })), [sections])
  if (!review.length) {
    return <p>{copy.noChanges}</p>
  }
  return review.map(section => (
    <section className="space-y-1" key={section.key}>
      <h4 className="font-semibold wrap-anywhere" title={section.relativePath}>
        {section.name}
      </h4>
      {section.truncated && <p role="alert">[truncated]</p>}
      {section.files.map(file => (
        <details key={file.index}>
          <summary className="cursor-pointer font-mono text-xs wrap-anywhere">
            <T3DiffStatLabel additions={file.additionLines.length} deletions={file.deletionLines.length} /> {file.path}
          </summary>
          <pre className="overflow-auto text-xs">
            {file.firstHunk < 0 ? file.text : file.text.slice(0, file.firstHunk)}
          </pre>
          {file.firstHunk >= 0 && <DiffLines text={file.text.slice(file.firstHunk)} />}
        </details>
      ))}
    </section>
  ))
}
