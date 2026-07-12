import fs from 'fs'
import path from 'path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { createActor } from '@orchard/protocol'

const IDENTITY_FILE = 'identity.json'

// MVP secret store: plaintext file inside the peer's private storage dir.
// PLAN 7.2 requires an OS credential vault / encrypted keystore before release.
export async function loadOrCreateActor (dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, IDENTITY_FILE)
  let record
  if (fs.existsSync(file)) {
    record = JSON.parse(fs.readFileSync(file, 'utf8'))
  } else {
    record = { deviceSeed: b4a.toString(crypto.randomBytes(32), 'hex') }
  }
  const actor = await createActor({
    mnemonic: record.mnemonic,
    deviceSeed: b4a.from(record.deviceSeed, 'hex')
  })
  if (!record.mnemonic) {
    record.mnemonic = actor.mnemonic
    fs.writeFileSync(file, JSON.stringify(record))
  }
  return actor
}
