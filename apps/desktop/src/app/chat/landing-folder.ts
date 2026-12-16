import { pathLeaf } from '@/lib/display-path'
import { createProject, projectIdForCwd, refreshProjectTree } from '@/store/projects'

export type ChangeCwd = (cwd: string, sessionId?: string) => Promise<void>

/** A folder picked or cloned on a new chat's landing becomes a project (as T3's Add project does), so
 *  it is listed next time; then it is this chat's workspace. A folder some project owns is used as is. */
export async function adoptFolder(dir: string, onChangeCwd?: ChangeCwd) {
  if (!projectIdForCwd(dir)) {
    await createProject({ folders: [dir], name: pathLeaf(dir) }).catch(() => null)
    await refreshProjectTree().catch(() => undefined)
  }

  await onChangeCwd?.(dir)
}
