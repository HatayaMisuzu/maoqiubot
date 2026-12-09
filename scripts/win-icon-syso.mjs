import { readFileSync } from 'node:fs'

const IMAGE_FILE_MACHINE_AMD64 = 0x8664
const IMAGE_SCN_CNT_INITIALIZED_DATA = 0x00000040
const IMAGE_SCN_MEM_READ = 0x40000000
const IMAGE_REL_AMD64_ADDR32NB = 0x0003
const IMAGE_SYM_CLASS_STATIC = 3
const RT_ICON = 3
const RT_GROUP_ICON = 14
const LANG_NEUTRAL = 0x0409

function align4(n) {
  return (n + 3) & ~3
}

/**
 * Parse a Windows .ico buffer and emit a COFF x86_64 .syso object with .rsrc
 * containing RT_ICON entries and RT_GROUP_ICON (ID 1) for Go's Windows linker.
 * @param {Buffer} ico
 * @returns {Buffer}
 */
export function buildWindowsIconSyso(ico) {
  if (!Buffer.isBuffer(ico) || ico.length < 22) throw Error('无效的 ICO 文件')
  const reserved = ico.readUInt16LE(0)
  const type = ico.readUInt16LE(2)
  const count = ico.readUInt16LE(4)
  if (reserved !== 0 || type !== 1 || count < 1 || ico.length < 6 + count * 16) {
    throw Error('ICO 文件头无效或为空')
  }

  /** @type {Buffer[]} */
  const iconPayloads = []
  const groupDir = Buffer.alloc(6 + count * 14)
  groupDir.writeUInt16LE(0, 0)
  groupDir.writeUInt16LE(1, 2)
  groupDir.writeUInt16LE(count, 4)

  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16
    const size = ico.readUInt32LE(entryOffset + 8)
    const dataOffset = ico.readUInt32LE(entryOffset + 12)
    if (size === 0 || dataOffset + size > ico.length) {
      throw Error(`ICO 第 ${i + 1} 项图像数据越界`)
    }
    iconPayloads.push(ico.subarray(dataOffset, dataOffset + size))
    // GRPICONDIRENTRY copies the first 12 bytes of ICONDIRENTRY, followed by 2-byte resource ID (1-based).
    ico.copy(groupDir, 6 + i * 14, entryOffset, entryOffset + 12)
    groupDir.writeUInt16LE(i + 1, 6 + i * 14 + 12)
  }

  // Resource tree layout inside .rsrc:
  // Level 1: 1 dir (2 entries: RT_ICON=3, RT_GROUP_ICON=14)
  // Level 2: icon dir (count entries) + group dir (1 entry)
  // Level 3: (count + 1) language dirs (1 entry each)
  // Data entries: (count + 1) x 16 bytes
  // Raw payloads: iconPayloads[0..count-1], then groupDir (each 4-byte aligned)
  const dirSize = entries => 16 + entries * 8
  const totalDataCount = count + 1

  const l1Offset = 0
  const l2IconOffset = l1Offset + dirSize(2)
  const l2GroupOffset = l2IconOffset + dirSize(count)
  const l3StartOffset = l2GroupOffset + dirSize(1)
  const dataEntriesStart = l3StartOffset + totalDataCount * dirSize(1)
  let payloadCursor = align4(dataEntriesStart + totalDataCount * 16)

  const payloads = [...iconPayloads, groupDir]
  /** @type {number[]} */
  const payloadOffsets = []
  for (const payload of payloads) {
    payloadOffsets.push(payloadCursor)
    payloadCursor = align4(payloadCursor + payload.length)
  }

  const rsrc = Buffer.alloc(payloadCursor)
  const writeDirHeader = (offset, idEntryCount) => {
    rsrc.writeUInt16LE(idEntryCount, offset + 14)
  }
  const writeDirEntry = (offset, id, targetOffset, isSubdir) => {
    rsrc.writeUInt32LE(id >>> 0, offset)
    rsrc.writeUInt32LE(((isSubdir ? 0x80000000 : 0) | targetOffset) >>> 0, offset + 4)
  }

  // Level 1: sorted ascending by type ID (RT_ICON=3, RT_GROUP_ICON=14)
  writeDirHeader(l1Offset, 2)
  writeDirEntry(l1Offset + 16, RT_ICON, l2IconOffset, true)
  writeDirEntry(l1Offset + 24, RT_GROUP_ICON, l2GroupOffset, true)

  // Level 2: RT_ICON entries (ID 1..count)
  writeDirHeader(l2IconOffset, count)
  for (let i = 0; i < count; i++) {
    writeDirEntry(l2IconOffset + 16 + i * 8, i + 1, l3StartOffset + i * dirSize(1), true)
  }

  // Level 2: RT_GROUP_ICON entry (ID 1)
  writeDirHeader(l2GroupOffset, 1)
  writeDirEntry(l2GroupOffset + 16, 1, l3StartOffset + count * dirSize(1), true)

  // Level 3 language directories + IMAGE_RESOURCE_DATA_ENTRY + relocation offsets
  /** @type {number[]} */
  const relocOffsets = []
  for (let i = 0; i < totalDataCount; i++) {
    const l3Off = l3StartOffset + i * dirSize(1)
    const dataEntryOff = dataEntriesStart + i * 16
    writeDirHeader(l3Off, 1)
    writeDirEntry(l3Off + 16, LANG_NEUTRAL, dataEntryOff, false)

    rsrc.writeUInt32LE(payloadOffsets[i], dataEntryOff)
    rsrc.writeUInt32LE(payloads[i].length, dataEntryOff + 4)
    relocOffsets.push(dataEntryOff)
    payloads[i].copy(rsrc, payloadOffsets[i])
  }

  // Assemble COFF object: FileHeader(20) + SectionHeader(40) + .rsrc + Relocs(10*N) + Symbol(18) + StringTable(4)
  const rawDataOffset = 60
  const relocTableOffset = rawDataOffset + rsrc.length
  const symbolTableOffset = relocTableOffset + relocOffsets.length * 10
  const totalSize = symbolTableOffset + 18 + 4
  const coff = Buffer.alloc(totalSize)

  // COFF File Header
  coff.writeUInt16LE(IMAGE_FILE_MACHINE_AMD64, 0)
  coff.writeUInt16LE(1, 2) // NumberOfSections
  coff.writeUInt32LE(symbolTableOffset, 8) // PointerToSymbolTable
  coff.writeUInt32LE(1, 12) // NumberOfSymbols

  // Section Header (.rsrc)
  coff.write('.rsrc', 20, 'ascii')
  coff.writeUInt32LE(rsrc.length, 20 + 16) // SizeOfRawData
  coff.writeUInt32LE(rawDataOffset, 20 + 20) // PointerToRawData
  coff.writeUInt32LE(relocTableOffset, 20 + 24) // PointerToRelocations
  coff.writeUInt16LE(relocOffsets.length, 20 + 32) // NumberOfRelocations
  coff.writeUInt32LE((IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ) >>> 0, 20 + 36)

  // Section raw data
  rsrc.copy(coff, rawDataOffset)

  // Relocations
  for (let i = 0; i < relocOffsets.length; i++) {
    const off = relocTableOffset + i * 10
    coff.writeUInt32LE(relocOffsets[i], off)
    coff.writeUInt32LE(0, off + 4) // SymbolTableIndex (.rsrc)
    coff.writeUInt16LE(IMAGE_REL_AMD64_ADDR32NB, off + 8)
  }

  // Symbol Table (single .rsrc section symbol)
  coff.write('.rsrc', symbolTableOffset, 'ascii')
  coff.writeInt16LE(1, symbolTableOffset + 12) // SectionNumber (1-based)
  coff.writeUInt8(IMAGE_SYM_CLASS_STATIC, symbolTableOffset + 16)

  // Empty String Table (size = 4)
  coff.writeUInt32LE(4, symbolTableOffset + 18)

  return coff
}

/**
 * Read a Windows .ico file from disk and build its x86_64 COFF .syso resource buffer.
 * @param {string} icoPath
 * @returns {Buffer}
 */
export function buildWindowsIconSysoFromFile(icoPath) {
  return buildWindowsIconSyso(readFileSync(icoPath))
}
