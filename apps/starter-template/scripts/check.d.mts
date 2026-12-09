export interface Violation {
  path: string
  line: number
  rule: string
}

export function checkSources(files: { path: string; text: string }[]): Violation[]
