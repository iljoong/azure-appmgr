import { crc32 } from 'node:zlib'

const UTF8_FLAG = 0x800
const ENCRYPTED_FLAG = 1
const DOS_DATE_1980_01_01 = 0x21
const UNIX_VERSION_MADE_BY = (3 << 8) | 20

// Test-only helper: builds a stored (uncompressed) ZIP. `mode` becomes the upper 16 bits of the external attributes.
export function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data = '', mode, flags = 0 } of entries) {
    const isDirectory = name.endsWith('/')
    const body = Buffer.from(isDirectory ? '' : data)
    const stored = flags & ENCRYPTED_FLAG ? Buffer.concat([Buffer.alloc(12), body]) : body
    const nameBytes = Buffer.from(name, 'utf8')
    const fileFlags = flags | UTF8_FLAG
    const crc = crc32(body)
    const attributes = (((mode ?? (isDirectory ? 0o40755 : 0o100644)) << 16) >>> 0)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(fileFlags, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(UNIX_VERSION_MADE_BY, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(fileFlags, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(body.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(attributes, 38)
    central.writeUInt32LE(offset, 42)

    const localBytes = Buffer.concat([local, nameBytes, stored])
    locals.push(localBytes)
    centrals.push(central, nameBytes)
    offset += localBytes.length
  }

  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}
