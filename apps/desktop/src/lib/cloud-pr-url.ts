/** Render the same destination from live and cached Cloud links. Never trust the supplied URL. */
export function cloudPrUrl(repo: unknown, number: number): null | string {
  if (
    typeof repo !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[\w.-]{1,100}$/.test(repo) ||
    repo.endsWith('/.') ||
    repo.endsWith('/..') ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    return null
  }

  return `https://github.com/${repo}/pull/${number}`
}
