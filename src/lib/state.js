// Checkpoint file for resumable pipelines. The release command writes its
// last-completed step here after every stage so an interrupted run can pick up
// where it left off instead of re-bumping the version.

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'

export function createStore(file) {
  return {
    file,

    load() {
      if (!existsSync(file)) return null
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        return null
      }
    },

    save(state) {
      writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
    },

    clear() {
      if (existsSync(file)) unlinkSync(file)
    },
  }
}
