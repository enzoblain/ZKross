// Real pool logs recorded from Sepolia (blocks 11994683 to 12007329): one per
// event kind, plus every log of a bridge-out transaction. Shared by the tests.
import fs from 'node:fs'

import type { RawLog } from './events.ts'

export const RECORDED: RawLog[] = JSON.parse(fs.readFileSync(new URL('../fixtures/sepolia-pool-logs.json', import.meta.url), 'utf8'))
