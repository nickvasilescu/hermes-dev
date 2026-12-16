'use client'

import { useMemo } from 'react'

import { DiffBody, type DiffLine } from '@/components/chat/diff-lines'
import CachedShikiBlock from '@/components/chat/shiki-block'

export default function SyntaxDiff({ language, lines }: { language: string; lines: DiffLine[] }) {
  const code = useMemo(() => lines.map(line => line.text).join('\n'), [lines])
  const diffKinds = useMemo(() => lines.map(line => line.kind), [lines])

  return (
    <CachedShikiBlock code={code} diffKinds={diffKinds} fallback={<DiffBody lines={lines} />} language={language} />
  )
}
