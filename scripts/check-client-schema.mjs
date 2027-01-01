#!/usr/bin/env node
/**
 * sage-mem 客户端 ↔ 宿主 typert 契约漂移检查（阶段 3：Schema 单源维护）。
 *
 * 宿主真相源：lib/typert.host.js 的 TYPERT（schema 定义在 lib/typert/schemas.js）。
 * 客户端对表对象：client/05-shared.js + client/20-codecs.js + client/30-descriptors.js
 * 里的 TYPERT_REMOTE.descriptors（与 lib/client.js 是同一份源码，build-fresh 守着产物）。
 *
 * 检查三层：
 *   1. 47 条 invocation 的 id / service / namespace / method / 参数个数 /
 *      name / wire / source / typeSymbol / mode / result mode / typeSymbol；
 *   2. 严格客户端 codec（带 fields 元数据的）与宿主 zod shape 的字段集：
 *      result、parameter、列表的 elementFields 都比；宿主侧 readonly / optional /
 *      nullable 先拆包，z.array(obj) 取元素对象；
 *   3. 不带 fields 的宽松 codec（objCodec / arrCodec / 手写 parse）逐个登记在
 *      LOOSE_ALLOWLIST 并写明理由。不在 allowlist 里的宽松槽直接算漂移，不允许静默跳过；
 *      allowlist 里过期 / 重复 / 缺原因的条目同样算漂移。
 *
 * 退出码：
 *   0 = 全部对齐，且内置反向对照（少字段 / 多参数 / 改 typeSymbol 等）全部抓到；
 *   1 = 任一漂移、宽松 codec 未登记、allowlist 过期、加载失败或反向对照失灵。
 *
 * 用法：
 *   node scripts/check-client-schema.mjs    # 等价 npm run check:client
 *
 * 导出函数供 test/client-exec-test.mjs 复用：
 *   checkClientSchema({ TYPERT, descriptors, allowlist? })
 *   runSelfChecks({ TYPERT, descriptors })
 *   loadHostManifest() / loadClientDescriptors()
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const HOST_MANIFEST = 'lib/typert.host.js'
/** 求值出 TYPERT_REMOTE 只需这三片；其余分片是 UI / 运行期，与契约无关。 */
export const CLIENT_SCHEMA_PARTS = ['client/05-shared.js', 'client/20-codecs.js', 'client/30-descriptors.js']

// ── 宽松 codec allowlist ────────────────────────────────────────────────────
// 键：'<invocation id>|result' 或 '<invocation id>|param:<参数名>'。
// 每条必须带 kind 与 reason；同一 kind 共用一段解释。任何一条不再对应宽松槽，
// 都会在 checkClientSchema 里报「过期条目」——allowlist 自己也要维护。
const KIND_REASONS = {
  objCodec: '客户端有意只校「顶层是对象」（objCodec）。这批结果 / 补丁对象会随版本增字段（audit / settings / autodream 等），逐字段 strict 会把旧界面整条调用拒掉；字段约束在宿主 zod schema 里，客户端只保证拿到一个对象。',
  arrCodec: '客户端有意只校「顶层是数组」（arrCodec）。listReports / listSnapshots / listRuns 的元素形状会随版本增字段，逐字段 strict 会拖垮旧界面；元素约束在宿主 zod schema 里。',
  string: '基元字符串参数（strSchema）：宿主是 z.string()（可能带 max / regex），不存在对象字段面；客户端只校类型，长度与格式由宿主 zod 管。',
  boolean: '基元布尔参数（boolSchema）：宿主是 z.boolean() / z.boolean().readonly().optional()，不存在对象字段面。',
  archiveRevision: 'archiveRevisionSchema 是手写的「非空字符串」校验（宿主 z.string().min(1).max(128)），无对象字段面；客户端只校非空，长度由宿主管。',
  writeOpts: 'writeOptsSchema 是手写 strict 对象（只认 expectedRevision / create 两个可选键），未暴露 fields 元数据。人工核对键集与宿主 writeOptsSchema 一致（expectedRevision:string?, create:boolean?）；checker 无法从 parse 函数自动枚举字段，故登记在此。',
  conflictOpts: 'conflictOptsSchema 是手写 strict 对象（id 必填；file / note 可选），未暴露 fields。人工核对键集与宿主 conflictOptsSchema 一致（id / file / note）。',
  conflictApplyOpts: 'conflictApplyOptsSchema 手写「恰好 {id, choice} 两键」校验，未暴露 fields。人工核对键集与宿主 conflictApplyArgsSchema 一致（id / choice）。',
  syncRunArgs: 'syncRunArgsSchema 手写白名单键（action 必填；host / remotePath / apply / confirm 可选），未暴露 fields。人工核对键集与宿主 syncRunArgsSchema 一致。',
  conflictResult: 'conflict 结果 codec 是手写 strict 解析器：先认 {ok:false, code, error?} 失败分支，再校成功分支与嵌套 record。形状是「成功 / 失败 union」，不是扁平 fields，无法自动对表；漂移由 client-exec / client-render 的冲突行为断言与宿主 zod 兜底。',
}

/** 按 kind 分组的宽松槽清单（生成后冻结成 LOOSE_ALLOWLIST）。 */
const LOOSE_GROUPS = [
  {
    kind: 'objCodec',
    slots: [
      // memory 结果
      'sage-mem#memory/audit|result',
      'sage-mem#memory/checkpoints|result',
      'sage-mem#memory/openMemoryDir|result',
      'sage-mem#memory/checkUpdate|result',
      'sage-mem#memory/setLocked|result',
      'sage-mem#memory/archiveCandidates|result',
      'sage-mem#memory/getSettings|result',
      'sage-mem#memory/setSettings|result',
      'sage-mem#memory/externalStatus|result',
      'sage-mem#memory/externalSubmissions|result',
      'sage-mem#memory/intakeApprove|result',
      'sage-mem#memory/intakeReject|result',
      'sage-mem#memory/readRaw|result',
      'sage-mem#memory/writeRaw|result',
      'sage-mem#memory/recallDebug|result',
      // autodream 结果
      'sage-mem#autodream/getConfig|result',
      'sage-mem#autodream/setConfig|result',
      'sage-mem#autodream/status|result',
      'sage-mem#autodream/runNow|result',
      'sage-mem#autodream/readReport|result',
      'sage-mem#autodream/readDeclaration|result',
      'sage-mem#autodream/rollback|result',
      'sage-mem#autodream/listModels|result',
      // 补丁 / opts 参数
      'sage-mem#memory/setSettings|param:patch',
      'sage-mem#autodream/setConfig|param:patch',
      'sage-mem#autodream/runNow|param:opts',
      'sage-mem#autodream/listRuns|param:opts',
      'sage-mem#autodream/readDeclaration|param:opts',
      'sage-mem#autodream/rollback|param:opts',
    ],
  },
  {
    kind: 'arrCodec',
    slots: [
      'sage-mem#autodream/listReports|result',
      'sage-mem#autodream/listSnapshots|result',
      'sage-mem#autodream/listRuns|result',
    ],
  },
  {
    kind: 'string',
    slots: [
      'sage-mem#memory/readFile|param:name',
      'sage-mem#memory/writeFile|param:name',
      'sage-mem#memory/writeFile|param:content',
      'sage-mem#memory/deleteFile|param:name',
      'sage-mem#memory/archive|param:name',
      'sage-mem#memory/archive|param:reason',
      'sage-mem#memory/restore|param:name',
      'sage-mem#memory/readArchived|param:name',
      'sage-mem#memory/writeArchived|param:name',
      'sage-mem#memory/writeArchived|param:content',
      'sage-mem#memory/deleteArchived|param:name',
      'sage-mem#memory/deleteArchived|param:archivedAt',
      'sage-mem#memory/setLocked|param:name',
      'sage-mem#memory/intakeApprove|param:id',
      'sage-mem#memory/intakeReject|param:id',
      'sage-mem#memory/intakeReject|param:reason',
      'sage-mem#memory/readRaw|param:name',
      'sage-mem#memory/writeRaw|param:name',
      'sage-mem#memory/writeRaw|param:content',
      'sage-mem#starmap/readFile|param:name',
      'sage-mem#autodream/readReport|param:name',
    ],
  },
  {
    kind: 'boolean',
    slots: [
      'sage-mem#memory/setLocked|param:locked',
      'sage-mem#starmap/listStars|param:includeArchived',
    ],
  },
  {
    kind: 'archiveRevision',
    slots: ['sage-mem#memory/deleteArchived|param:revision'],
  },
  {
    kind: 'writeOpts',
    slots: [
      'sage-mem#memory/writeFile|param:opts',
      'sage-mem#memory/writeArchived|param:opts',
      'sage-mem#memory/writeRaw|param:opts',
    ],
  },
  {
    kind: 'conflictOpts',
    slots: [
      'sage-mem#conflict/read|param:opts',
      'sage-mem#conflict/invalidate|param:opts',
      'sage-mem#conflict/dismiss|param:opts',
      'sage-mem#conflict/undo|param:opts',
      'sage-mem#conflict/removeRecord|param:opts',
    ],
  },
  {
    kind: 'conflictApplyOpts',
    slots: ['sage-mem#conflict/applyResolution|param:opts'],
  },
  {
    kind: 'syncRunArgs',
    slots: ['sage-mem#sync/run|param:opts'],
  },
  {
    kind: 'conflictResult',
    slots: [
      'sage-mem#conflict/list|result',
      'sage-mem#conflict/read|result',
      'sage-mem#conflict/invalidate|result',
      'sage-mem#conflict/dismiss|result',
      'sage-mem#conflict/undo|result',
      'sage-mem#conflict/removeRecord|result',
      'sage-mem#conflict/applyResolution|result',
    ],
  },
]

const _allowlist = {}
for (const group of LOOSE_GROUPS) {
  const reason = KIND_REASONS[group.kind]
  if (!reason) throw new Error('check-client-schema: 未定义 kind 的说明：' + group.kind)
  for (const slot of group.slots) {
    if (Object.prototype.hasOwnProperty.call(_allowlist, slot)) {
      throw new Error('check-client-schema: allowlist 槽重复：' + slot)
    }
    _allowlist[slot] = Object.freeze({ kind: group.kind, reason })
  }
}
export const LOOSE_ALLOWLIST = Object.freeze(_allowlist)

// ── 宿主 zod schema 拆包与字段面提取（zod v4：_def.type / _def.shape / _def.element）──
const UNWRAP_TYPES = new Set(['readonly', 'optional', 'nullable', 'default', 'prefault', 'catch', 'brand'])

/** 拆掉 readonly / optional / nullable 等包装，拿到真正的 object / array / 基元。 */
export function unwrapHostSchema(schema) {
  let s = schema
  let guard = 0
  while (s && s._def && UNWRAP_TYPES.has(s._def.type) && s._def.innerType && guard++ < 32) {
    s = s._def.innerType
  }
  return s
}

function shapeOfDef(def) {
  if (!def) return null
  return typeof def.shape === 'function' ? def.shape() : def.shape
}

/**
 * 宿主 schema 的「对象字段面」：
 *   - 对象 → 自身键集；
 *   - 数组（如 listResultSchema = z.array(fileSchema)）→ 元素对象的键集；
 *   - 其余 → null。
 */
export function hostSchemaSurface(schema) {
  const u = unwrapHostSchema(schema)
  if (!u || !u._def) return null
  if (u._def.type === 'object') {
    const shape = shapeOfDef(u._def)
    return shape ? { kind: 'object', fields: Object.keys(shape) } : null
  }
  if (u._def.type === 'array') {
    const el = unwrapHostSchema(u._def.element)
    if (!el || !el._def || el._def.type !== 'object') return null
    const shape = shapeOfDef(el._def)
    return shape ? { kind: 'array', fields: Object.keys(shape) } : null
  }
  return null
}

/**
 * 列表包装（{count, files} / {count, stars} / {ok, available, devices, ...}）里
 * 那个对象数组字段的元素字段面。优先取 clientFields 里点名的数组字段。
 */
export function hostListElementSurface(schema, clientFields) {
  const top = unwrapHostSchema(schema)
  if (!top || !top._def || top._def.type !== 'object') return null
  const shape = shapeOfDef(top._def)
  if (!shape) return null
  const keys = Object.keys(shape)
  const arrayKeys = keys.filter((k) => {
    const u = unwrapHostSchema(shape[k])
    return u && u._def && u._def.type === 'array'
  })
  const named = arrayKeys.filter((k) => Array.isArray(clientFields) && clientFields.includes(k))
  let key = null
  if (named.length === 1) key = named[0]
  else if (arrayKeys.length === 1) key = arrayKeys[0]
  if (!key) return null
  const arr = unwrapHostSchema(shape[key])
  const el = arr && arr._def ? unwrapHostSchema(arr._def.element) : null
  if (!el || !el._def || el._def.type !== 'object') return null
  const elShape = shapeOfDef(el._def)
  if (!elShape) return null
  return { listField: key, fields: Object.keys(elShape) }
}

// ── 对表主函数（纯函数，测试可直接传 descriptors）──────────────────────────────
export function checkClientSchema({ TYPERT, descriptors, allowlist = LOOSE_ALLOWLIST } = {}) {
  const errors = []
  const stats = {
    hostInvocations: 0,
    clientInvocations: 0,
    matchedInvocations: 0,
    strictSlots: 0,
    resultStrictChecked: 0,
    paramStrictChecked: 0,
    elementFieldsChecked: 0,
    fieldsCompared: 0,
    looseSlots: 0,
    looseAllowlisted: 0,
    totalSlots: 0,
    allowlistEntries: 0,
    allowlistUnused: [],
    allowlistMissing: [],
    allowedKinds: {},
  }
  const hostInv = TYPERT && Array.isArray(TYPERT.invocations) ? TYPERT.invocations : null
  const clientInv = Array.isArray(descriptors) ? descriptors : null
  if (!hostInv) {
    errors.push('宿主 TYPERT.invocations 缺失或不是数组')
    return { errors, stats, ok: false }
  }
  if (!clientInv) {
    errors.push('客户端 descriptors 缺失或不是数组')
    return { errors, stats, ok: false }
  }
  const allow = allowlist || {}
  stats.hostInvocations = hostInv.length
  stats.clientInvocations = clientInv.length
  stats.allowlistEntries = Object.keys(allow).length

  const hostById = new Map()
  for (const h of hostInv) {
    if (!h || typeof h.id !== 'string') {
      errors.push('宿主 invocation 缺少 id')
      continue
    }
    if (hostById.has(h.id)) errors.push('宿主 invocation id 重复：' + h.id)
    hostById.set(h.id, h)
  }
  const clientById = new Map()
  for (const d of clientInv) {
    if (!d || typeof d.id !== 'string') {
      errors.push('客户端 descriptor 缺少 id')
      continue
    }
    if (clientById.has(d.id)) errors.push('客户端 invocation id 重复：' + d.id)
    clientById.set(d.id, d)
  }
  for (const id of hostById.keys()) if (!clientById.has(id)) errors.push('客户端缺少宿主 invocation：' + id)
  for (const id of clientById.keys()) if (!hostById.has(id)) errors.push('客户端多出宿主没有的 invocation：' + id)

  const j = (v) => JSON.stringify(v)

  // 1) invocation 元数据与参数元数据逐条对表
  for (const h of hostInv) {
    if (!h || typeof h.id !== 'string') continue
    const c = clientById.get(h.id)
    if (!c) continue
    stats.matchedInvocations++
    const id = h.id
    for (const k of ['service', 'namespace', 'method']) {
      if (h[k] !== c[k]) errors.push(id + ': ' + k + ' 不一致（宿主=' + j(h[k]) + ' 客户端=' + j(c[k]) + '）')
    }
    if (j(h.invocation) !== j(c.invocation)) {
      errors.push(id + ': invocation 不一致（宿主=' + j(h.invocation) + ' 客户端=' + j(c.invocation) + '）')
    }
    const hp = Array.isArray(h.parameters) ? h.parameters : []
    const cp = Array.isArray(c.parameters) ? c.parameters : []
    if (hp.length !== cp.length) errors.push(id + ': 参数个数不一致（宿主=' + hp.length + ' 客户端=' + cp.length + '）')
    for (let i = 0; i < Math.min(hp.length, cp.length); i++) {
      const a = hp[i] || {}
      const b = cp[i] || {}
      for (const k of ['name', 'wire', 'source']) {
        if (a[k] !== b[k]) {
          errors.push(id + ': 参数[' + i + '].' + k + ' 不一致（宿主=' + j(a[k]) + ' 客户端=' + j(b[k]) + '）')
        }
      }
      if (!!a.acceptsUndefined !== !!b.acceptsUndefined) {
        errors.push(id + ': 参数[' + i + '].acceptsUndefined 不一致（宿主=' + j(!!a.acceptsUndefined) + ' 客户端=' + j(!!b.acceptsUndefined) + '）')
      }
      const am = a.codec && a.codec.mode
      const bm = b.codec && b.codec.mode
      if (am !== bm) errors.push(id + ': 参数[' + i + '].codec.mode 不一致（宿主=' + j(am) + ' 客户端=' + j(bm) + '）')
      const at = a.codec && a.codec.typeSymbol
      const bt = b.codec && b.codec.typeSymbol
      if (at !== bt) errors.push(id + ': 参数[' + i + '].codec.typeSymbol 不一致（宿主=' + j(at) + ' 客户端=' + j(bt) + '）')
    }
    const hres = h.result || {}
    const cres = c.result || {}
    if (hres.mode !== cres.mode) errors.push(id + ': result.mode 不一致（宿主=' + j(hres.mode) + ' 客户端=' + j(cres.mode) + '）')
    if (hres.typeSymbol !== cres.typeSymbol) {
      errors.push(id + ': result.typeSymbol 不一致（宿主=' + j(hres.typeSymbol) + ' 客户端=' + j(cres.typeSymbol) + '）')
    }
  }

  // 2) strict codec 字段面对表 + 3) 宽松 codec allowlist
  const compareFieldSets = (label, hostFields, clientFields) => {
    const hf = Array.from(new Set(hostFields || []))
    const cf = Array.from(new Set(clientFields || []))
    const missing = hf.filter((f) => !cf.includes(f))
    const extra = cf.filter((f) => !hf.includes(f))
    if (missing.length || extra.length) {
      errors.push(
        label + ': 字段集漂移（宿主 ' + hf.length + ' 个 [' + hf.join(',') + '] / 客户端 ' + cf.length +
        ' 个 [' + cf.join(',') + ']）；缺[' + missing.join(',') + '] 多[' + extra.join(',') + ']',
      )
    }
    const seen = new Set()
    const dup = []
    for (const f of clientFields || []) {
      if (seen.has(f)) dup.push(f)
      seen.add(f)
    }
    if (dup.length) errors.push(label + ': 客户端 fields 有重复字段 [' + Array.from(new Set(dup)).join(',') + ']')
  }

  const handleSlot = (d, slotKind, clientSchema, hostSchema, paramIndex, paramName) => {
    const id = d.id
    const key = slotKind === 'result' ? id + '|result' : id + '|param:' + paramName
    const label = slotKind === 'result' ? id + ' result' : id + ' 参数[' + paramIndex + '].' + paramName
    if (!clientSchema || typeof clientSchema !== 'object') {
      errors.push(key + ': 客户端缺少 schema/codec')
      return
    }
    if (Array.isArray(clientSchema.fields)) {
      stats.strictSlots++
      const cf = clientSchema.fields
      if (slotKind === 'result') {
        if (!hostSchema) return // 缺 invocation / 多 invocation 已在上面报过
        const surface = hostSchemaSurface(hostSchema)
        if (!surface) {
          errors.push(label + ': 宿主 result schema 无法提取对象 / 数组元素字段面（客户端 fields=' + cf.length + '）')
          return
        }
        stats.resultStrictChecked++
        stats.fieldsCompared += cf.length
        compareFieldSets(label, surface.fields, cf)
        if (Array.isArray(clientSchema.elementFields)) {
          stats.elementFieldsChecked++
          const listSurface = hostListElementSurface(hostSchema, cf)
          if (!listSurface) {
            errors.push(id + ' result.elementFields: 宿主 schema 中找不到可对表的对象数组元素（客户端 fields 含 [' + cf.join(',') + ']）')
            return
          }
          stats.fieldsCompared += clientSchema.elementFields.length
          compareFieldSets(id + ' result.element[' + listSurface.listField + ']', listSurface.fields, clientSchema.elementFields)
        }
      } else {
        if (!hostSchema) return
        const surface = hostSchemaSurface(hostSchema)
        if (!surface || surface.kind !== 'object') {
          errors.push(label + ': 宿主 parameter schema 无法提取对象字段面（客户端 fields=' + cf.length + '）')
          return
        }
        stats.paramStrictChecked++
        stats.fieldsCompared += cf.length
        compareFieldSets(label, surface.fields, cf)
      }
    } else {
      stats.looseSlots++
      const entry = Object.prototype.hasOwnProperty.call(allow, key) ? allow[key] : null
      if (!entry) {
        errors.push(key + ': 宽松 codec 未登记在 allowlist（不允许静默跳过）')
        stats.allowlistMissing.push(key)
        return
      }
      if (!entry.reason || !String(entry.reason).trim()) {
        errors.push(key + ': allowlist 条目缺少原因说明（kind=' + j(entry.kind) + '）')
        return
      }
      stats.looseAllowlisted++
      used.add(key)
      const kind = entry.kind || '(未标 kind)'
      stats.allowedKinds[kind] = (stats.allowedKinds[kind] || 0) + 1
    }
  }

  const used = new Set()
  for (const d of clientInv) {
    if (!d || typeof d.id !== 'string') continue
    const h = hostById.get(d.id)
    const hres = h && h.result ? h.result.schema : undefined
    handleSlot(d, 'result', d.result && d.result.schema, hres)
    const cp = Array.isArray(d.parameters) ? d.parameters : []
    const hp = h && Array.isArray(h.parameters) ? h.parameters : []
    for (let i = 0; i < cp.length; i++) {
      const p = cp[i] || {}
      const hs = hp[i] && hp[i].codec ? hp[i].codec.schema : undefined
      handleSlot(d, 'param', p.codec && p.codec.schema, hs, i, p.name)
    }
  }
  stats.totalSlots = stats.strictSlots + stats.looseSlots
  const unused = Object.keys(allow).filter((k) => !used.has(k))
  for (const k of unused) errors.push('allowlist 过期条目（已没有对应宽松 codec）：' + k)
  stats.allowlistUnused = unused

  return { errors, stats, ok: errors.length === 0 }
}

// ── 反向对照：证明判据本身会红 ────────────────────────────────────────────────
export function runSelfChecks({ TYPERT, descriptors } = {}) {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail || '' })
  const cloneInvocation = (d) => ({
    ...d,
    parameters: (Array.isArray(d.parameters) ? d.parameters : []).map((p) => ({ ...p, codec: { ...(p.codec || {}) } })),
    result: { ...(d.result || {}) },
  })
  const mutateInvocation = (id, fn) => descriptors.map((d) => {
    if (!d || d.id !== id) return d
    const copy = cloneInvocation(d)
    fn(copy, d)
    return copy
  })
  const errorsFor = (ds, options) => checkClientSchema({ TYPERT, descriptors: ds, ...(options || {}) }).errors
  const expectCatch = (name, errors, needles) => {
    const hit = errors.find((e) => needles.every((n) => e.includes(n)))
    add(
      name,
      !!hit,
      hit ? ('抓到：' + hit) : ('未抓到预期错误（needles=' + JSON.stringify(needles) + '；实际前 3 条=' + errors.slice(0, 3).join(' | ') + '）'),
    )
  }

  const baseErrors = errorsFor(descriptors)
  add('真实数据基线：当前对表零漂移（后续反向对照才有意义）', baseErrors.length === 0, baseErrors.slice(0, 3).join(' | '))

  expectCatch(
    '【反向对照】strict result 少声明一个字段（readFile 去掉 revision）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy, orig) => {
      copy.result.schema = { ...orig.result.schema, fields: orig.result.schema.fields.filter((f) => f !== 'revision') }
    })),
    ['sage-mem#memory/readFile', 'revision'],
  )

  expectCatch(
    '【反向对照】列表 elementFields 少声明一个字段（listStars 去掉 archivedReason）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#starmap/listStars', (copy, orig) => {
      copy.result.schema = { ...orig.result.schema, elementFields: orig.result.schema.elementFields.filter((f) => f !== 'archivedReason') }
    })),
    ['sage-mem#starmap/listStars', 'archivedReason'],
  )

  expectCatch(
    '【反向对照】客户端多声明一个参数（readFile 加 extra）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy, orig) => {
      copy.parameters.push({ ...orig.parameters[0], name: 'extra', wire: 'extra' })
    })),
    ['sage-mem#memory/readFile', '参数个数'],
  )

  expectCatch(
    '【反向对照】改一个 result.typeSymbol（listFiles）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/listFiles', (copy) => {
      copy.result.typeSymbol = 'sage-mem/types#FileListDrift'
    })),
    ['sage-mem#memory/listFiles', 'result.typeSymbol'],
  )

  expectCatch(
    '【反向对照】改一个参数 codec.typeSymbol（readFile.name）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy) => {
      copy.parameters[0].codec.typeSymbol = 'sage-mem/types#FileNameDrift'
    })),
    ['sage-mem#memory/readFile', '参数[0].codec.typeSymbol'],
  )

  expectCatch(
    '【反向对照】改一个 result.mode（listFiles 退化成 loose）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/listFiles', (copy) => {
      copy.result.mode = 'loose'
    })),
    ['sage-mem#memory/listFiles', 'result.mode'],
  )

  expectCatch(
    '【反向对照】改一个参数的 wire（readFile.name → file）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy) => {
      copy.parameters[0].wire = 'file'
    })),
    ['sage-mem#memory/readFile', '参数[0].wire'],
  )

  expectCatch(
    '【反向对照】改一个参数的 source（readFile.name → form）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy) => {
      copy.parameters[0].source = 'form'
    })),
    ['sage-mem#memory/readFile', '参数[0].source'],
  )

  expectCatch(
    '【反向对照】改一个 service（readFile → memoryDrift）→ 抓到',
    errorsFor(mutateInvocation('sage-mem#memory/readFile', (copy) => {
      copy.service = 'memoryDrift'
    })),
    ['sage-mem#memory/readFile', 'service 不一致'],
  )

  {
    const allowMissing = { ...LOOSE_ALLOWLIST }
    delete allowMissing['sage-mem#memory/checkpoints|result']
    expectCatch(
      '【反向对照】宽松 codec 未登记 allowlist（checkpoints result）→ 抓到',
      errorsFor(descriptors, { allowlist: allowMissing }),
      ['sage-mem#memory/checkpoints|result', '未登记在 allowlist'],
    )
  }

  {
    const allowStale = {
      ...LOOSE_ALLOWLIST,
      'sage-mem#memory/readFile|result': { kind: 'stale', reason: 'self-check：strict 槽被误登记为宽松' },
    }
    expectCatch(
      '【反向对照】allowlist 过期条目（strict 槽被误登记）→ 抓到',
      errorsFor(descriptors, { allowlist: allowStale }),
      ['sage-mem#memory/readFile|result', '过期'],
    )
  }

  {
    const allowNoReason = {
      ...LOOSE_ALLOWLIST,
      'sage-mem#memory/checkpoints|result': { kind: 'objCodec', reason: '' },
    }
    expectCatch(
      '【反向对照】allowlist 条目缺少原因说明 → 抓到',
      errorsFor(descriptors, { allowlist: allowNoReason }),
      ['sage-mem#memory/checkpoints|result', '缺少原因'],
    )
  }

  const passed = checks.filter((c) => c.ok).length
  return { passed, failed: checks.length - passed, checks }
}

// ── 加载器（独立执行时用）─────────────────────────────────────────────────────
export async function loadHostManifest() {
  const mod = await import(pathToFileURL(join(ROOT, HOST_MANIFEST)).href)
  if (!mod.TYPERT) throw new Error(HOST_MANIFEST + ' 未导出 TYPERT')
  return mod.TYPERT
}

/** 求值 05 + 20 + 30 三片，拿回客户端 TYPERT_REMOTE.descriptors（含 schema 对象）。 */
export function loadClientDescriptors() {
  const src = CLIENT_SCHEMA_PARTS.map((rel) => readFileSync(join(ROOT, rel), 'utf8')).join('\n')
  const factory = new Function(src + '\nreturn TYPERT_REMOTE;')
  const remote = factory()
  if (!remote || !Array.isArray(remote.descriptors)) {
    throw new Error('客户端分片求值未得到 TYPERT_REMOTE.descriptors')
  }
  return remote.descriptors
}

// ── CLI ──────────────────────────────────────────────────────────────────────
export async function main() {
  const TYPERT = await loadHostManifest()
  const descriptors = loadClientDescriptors()
  const report = checkClientSchema({ TYPERT, descriptors })
  const self = runSelfChecks({ TYPERT, descriptors })
  const s = report.stats

  console.log('== sage-mem 客户端 ↔ 宿主 typert 契约检查 ==')
  console.log('宿主 manifest：' + s.hostInvocations + ' 条 invocation；客户端 descriptors：' + s.clientInvocations + ' 条；id 对齐 ' + s.matchedInvocations + ' 条')
  console.log('对表覆盖：严格 codec ' + s.strictSlots + ' 槽（result ' + s.resultStrictChecked + ' / 参数 ' + s.paramStrictChecked + '）+ 列表 elementFields ' + s.elementFieldsChecked + ' 组；逐槽累计字段 ' + s.fieldsCompared + ' 个')
  console.log('宽松 allowlist：' + s.looseAllowlisted + ' / ' + s.looseSlots + ' 槽；登记 ' + s.allowlistEntries + ' 条，未使用 ' + s.allowlistUnused.length + ' 条；分类 ' + JSON.stringify(s.allowedKinds))
  console.log('槽位总数：' + s.totalSlots + '（严格 ' + s.strictSlots + ' + 宽松 ' + s.looseSlots + '）')

  if (report.errors.length) {
    console.log('\n发现 ' + report.errors.length + ' 处漂移 / 问题：')
    for (const e of report.errors) console.log('  FAIL ' + e)
  } else {
    console.log('\n描述符 / 字段面 / allowlist：全部对齐（0 漂移）')
  }

  console.log('\n反向对照（证明判据会红）：')
  for (const c of self.checks) console.log('  ' + (c.ok ? 'PASS ' : 'FAIL ') + c.name + (c.ok ? '' : ' — ' + c.detail))

  const ok = report.errors.length === 0 && self.failed === 0
  console.log('\n结果：' + (ok ? 'OK（0 漂移，' + self.passed + ' 项反向对照全部抓到）' : 'DRIFT（' + report.errors.length + ' 处漂移 / 问题，反向对照失灵 ' + self.failed + ' 项）'))
  return ok
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then((ok) => { process.exitCode = ok ? 0 : 1 })
    .catch((e) => {
      console.error('check-client-schema 加载 / 执行失败：' + (e && e.stack ? e.stack : e))
      process.exitCode = 1
    })
}
