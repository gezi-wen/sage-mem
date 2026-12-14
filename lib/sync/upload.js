/**
 * sync 层 —— **上行线路**（纯编码 / 解码 + 远端脚本原文，3.0.0）。
 *
 * 本文件不碰磁盘、不起进程：给进去 `Buffer`，还回来 `Buffer`。真正的 ssh 在 `push.js`。
 *
 * ## 为什么是「长度前缀」而不是 tar
 *
 * 拉取（`content.js`）已经被慢链路逼成了这个形状：经 Tailscale 到一台自建主机
 * 单次握手 5–20 秒，每个文件一条命令在第 3 次往返就卡到超时。上行对称处理 ——
 * **一次 ssh 灌完全部正文**。
 *
 * tar 看着更省事，但它表达不了这一版真正要的三件事：逐条 sha256 校验、
 * **排他创建**（撞名即冲突，不许覆盖）、以及覆盖前先备份。所以协议自己定，
 * 但只定到「够表达这三件事」为止：
 *
 * ```
 * STAGE <n>\n
 * <len>\t<action>\t<name>\t<sha>\t<expect>\n     ← 头①（行尾 LF）
 * <raw bytes of file 1>                          ← 恰好 len 字节
 * <len>\t<action>\t<name>\t<sha>\t<expect>\n     ← 头②
 * <raw bytes of file 2>
 * ...                                            ← 头与正文**交替**
 * COMMIT\n
 * ```
 *
 * ⚠️ 设计稿（`docs/3.0.0-push-plan.md` §3.1）画的是「n 条头在前、正文全在后」。
 * 实现改成**交替**，因为那才是这一个脚本能流式处理的样子：远端读一条头就立刻把紧随的
 * 正文写进临时文件，`sh` 里不需要保存 n 条头的数组（POSIX sh 没有数组，想存就得拼字符串，
 * 那是所有引号事故的来源）。语义完全一样，只是帧序更省事；两侧已按交替实现，
 * 文档也同步改了。改动这一帧序时**编码器与脚本必须一起改**，中间没有版本协商。
 *
 * `sha` 是**这次要传的正文**的 sha256（由本文件的编码器自己算，不由调用方提供 ——
 * 「传的是什么」与「声明的是什么」不许有两个来源）。
 * `expect` 是**远端当前那份**的 sha256（`overwrite` 用；`upload` 写 `-`）。
 *
 * 头字段一律用 **tab** 分隔、顺序固定、不允许缺项：远端脚本用 `read -r` 拆字段，
 * 少一个字段就得多一层猜测，而猜测在写别人库的时候是奢侈品。
 *
 * ## 为什么文件名不进 shell
 *
 * 远端脚本**不把文件名拼进命令**：它们只出现在头里、被读进变量、然后以 `"$name"`
 * 的形式用在双引号内。文件名里带 `$`、反引号、单引号、空格都伤不到它。
 * 唯一放不进去的是 **tab**（协议分隔符）与换行 —— 编码器直接拒。
 *
 * ## 怎么把脚本送到远端（`sh -c`，**不是** `sh -s`）
 *
 * ⚠️ 这一节是一次真机推翻的产物，别再改回去。原本的设计是 `ssh <host> sh -s`，
 * 打算让「脚本走 stdin、正文也走 stdin」，命令行走的只有三个字符。
 * **做不到**：`sh -s` 的 stdin 归**脚本解析器**所有 —— 它一次 `read()` 把整块
 * （脚本 + 紧随其后的载荷）读进自己的缓冲区，脚本里的 `IFS= read -r` 再读 fd 0 时
 * 已经是 EOF 或者半截残渣。dash 与 bash 一样，`sh -s < 文件`（可 seek）也一样。
 * 2026-12-05 在真机上七条用例全部停在 `FATAL bad_header`，根因就这一条。
 *
 * 现在：**脚本原文走命令行**（`sh -c '<脚本>'`），**正文仍然走 stdin**。
 * 分界线是「谁写的、有多大」：脚本是我们自己的代码、3 KB 出头、远不到 `ARG_MAX`；
 * 正文是记忆内容、可能任意字节、动辄几 MB。把小的固定件放进 argv，
 * 把大的外部输入留在 stdin —— 这条线划对了，两端都稳。
 */
import { randomUUID } from 'node:crypto'
import { sha256Of } from './content.js'
import { assertRemotePath } from './gate.js'
import { isSafeSyncName } from './policy.js'

/** 头里允许的动作（与 `policy.js` 的 `PUSH_ACTIONS` 同集合，但这里是**线格式**的一份，少一个都不用）。 */
export const UPLOAD_ACTIONS = ['upload', 'overwrite']

/** 远端脚本会打印的结果行前缀。解析与生成必须同步改。 */
export const UPLOAD_LINES = ['OK', 'CONFLICT', 'STALE', 'FAIL', 'FATAL', 'DONE', 'DONE_PARTIAL']

/**
 * 一次推送在远端暂存区的**命名空间**（P0-A，3.1.9）。
 *
 * ## 为什么要 runId
 *
 * 3.1.8 及以前，所有推送共用 `$SD/incoming` 一个目录：启动清全场、EXIT trap 清全场、
 * 末尾 `rmdir` 也是同一个目录。两个推送撞在一起时，后启动的那个会删掉先启动者的
 * `.tmp` 与 `.plan` —— 先启动者提交时读到空计划（`no_report`）或**别人的计划**
 * （把 B 的正文写到 A 声明的目标上）。这不是「偶发」，是共享可变目录的必然。
 *
 * 现在每个 run 一条子目录：`$SD/incoming/<runId>`，用**排他** `mkdir` 创建。
 * 撞名（同一 runId 的断线残骸，或同一 runId 的并发调用）就 `FATAL run_exists`
 * —— 不清理、不覆盖、不退化成共享目录。删除启动时的全场 glob 清扫后，
 * 一个 run 无论如何都碰不到另一个 run 的暂存。
 *
 * ## 为什么是这么窄的白名单
 *
 * runId 会**进脚本文本**（`$(...)`/反引号/引号都足以构造命令），也会**拼进远端路径**
 * （`..` 足以逃出 `$SD/incoming`）。所以不给「转义」留余地，只给「合法」留余地：
 * 首字符 ASCII 字母或数字，后续只允许 `[A-Za-z0-9_-]`，总长 1–64，**不允许点号**。
 * 点号一条都不放行，`./`、`../`、`.x` 全部从字符集层面出局，不需要再补 `..` 特判。
 *
 * 校验只做一次不够：调用方可以绕过 `buildUploadScript` 自己拼 `RUN=`。
 * 生成的脚本里因此还有一道**同形**的运行时校验（非空 / `[!A-Za-z0-9_-]` / 首字符 /
 * 长度 / `.` `..` `*..*`），先把 `$RUN` 验干净再 `mkdir`。
 */
export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** runId 长度上限（与 shell 侧 `${#RUN} -gt 64` 同一个数）。 */
export const RUN_ID_MAX_LENGTH = 64

/**
 * 一次调用专属的默认 runId。
 *
 * **绝不能用固定常量**：默认值一旦是常量，忘传 runId 的调用方就又回到了共享目录，
 * 而这个 bug 只在并发时才现形 —— 那是最难被发现的一类回归。UUID 去掉连字符
 * （点号本来就没有），前缀 `run` 保证首字符是字母。
 *
 * @returns {string} 35 字符：`run` + 32 位 hex
 */
export function defaultRunId() {
  return `run${randomUUID().replace(/-/g, '')}`
}

/**
 * 校验一个 runId（不合法就抛，不做「纠正」）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function assertRunId(value) {
  if (typeof value !== 'string') {
    throw new Error(`runId 必须是字符串（收到 ${value === null ? 'null' : typeof value}）`)
  }
  if (value.length > RUN_ID_MAX_LENGTH || !RUN_ID_RE.test(value)) {
    throw new Error(
      `runId 不合法（${JSON.stringify(value)}）：首字符必须是 ASCII 字母或数字，`
      + `后续只允许 [A-Za-z0-9_-]，总长 1–${RUN_ID_MAX_LENGTH}，不允许点号 —— `
      + '它要同时当一个远端目录名和一段 shell 字面量，没有转义的余地',
    )
  }
  return value
}

/**
 * 取这次要用的 runId：给了就校验，没给就现生成一个（**每次调用都新生成**）。
 *
 * `null` 与 `undefined` 都算「没给」——那个位置有别的调用方在拼对象，
 * 一个 `runId: undefined` 应当降级成「仍然唯一」，而不是抛错把推送整个打断。
 * 空串**不算没给**：`runId: ''` 是明确的错值（它会让 `$INC` 变成 `$SD/incoming/`，
 * 也就是退回共享目录），必须拒。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function resolveRunId(value) {
  if (value === undefined || value === null) return defaultRunId()
  return assertRunId(value)
}

/**
 * 一个条目在**线上**的形状（编码器的输入）。
 *
 * `action` 与 `expect` 都来自分类结果，编码器不重新判断 —— 判断在 `policy.js`，
 * 编码器只负责把它写成字节。
 *
 * @typedef {object} UploadItem
 * @property {string} name — 单段 `.md` 基名
 * @property {'upload'|'overwrite'} action
 * @property {Buffer} content
 * @property {string} [expect] — 远端当前 sha256（`overwrite` 必填）
 */

/**
 * 校验一个要进协议的名字。
 *
 * `isSafeSyncName` 已经拒了 `/` `\` NUL `..` 与非 `.md`，这里再补一条**协议专属**的：
 * tab 是字段分隔符，一个名字里的 tab 会让远端把后半截读成 `sha`。
 * 这条约束属于线格式，不属于「什么算记忆条目」，所以放在这里而不是 `policy.js`。
 *
 * @param {string} name
 */
export function assertUploadName(name) {
  const n = String(name ?? '')
  if (!isSafeSyncName(n)) throw new Error('文件名不安全（非单段 .md），拒绝上传')
  if (n.includes('\t') || /[\r\n]/.test(n)) throw new Error('文件名含制表符或换行，无法进上行协议')
  return n
}

/**
 * 编码一整批上行字节（**纯函数**）。
 *
 * @param {object} input
 * @param {UploadItem[]} input.items
 * @returns {{buffer: Buffer, entries: Array<{name:string, action:string, sha:string, bytes:number}>, bytes: number}}
 */
export function encodeUploadBatch({ items = [] } = {}) {
  if (!Array.isArray(items)) throw new Error('items 必须是数组')
  for (const item of items) {
    if (!item || typeof item !== 'object') throw new Error('items 里有一项不是对象')
    const name = assertUploadName(item.name)
    if (!UPLOAD_ACTIONS.includes(item.action)) {
      throw new Error(`动作不合法（${String(item.action)}）：上行只接受 upload / overwrite —— 冲突与跳过不该走到这里`)
    }
    if (!Buffer.isBuffer(item.content)) throw new Error(`${
      name} 的正文必须是 Buffer（字符串会按 UTF-8 再编一次，sha256 就对不上了）`)
    const expect = item.action === 'overwrite' ? String(item.expect ?? '').toLowerCase() : '-'
    if (item.action === 'overwrite' && !/^[0-9a-f]{64}$/.test(expect)) {
      throw new Error(`${name} 是覆盖动作，但没给远端当前的 sha256（写之前必须能核对 revision）`)
    }
  }

  const chunks = []
  const entries = []
  chunks.push(Buffer.from(`STAGE ${items.length}\n`, 'utf8'))
  for (const item of items) {
    const sha = sha256Of(item.content)
    const expect = item.action === 'overwrite' ? String(item.expect).toLowerCase() : '-'
    chunks.push(Buffer.from(`${item.content.length}\t${item.action}\t${item.name}\t${sha}\t${expect}\n`, 'utf8'))
    chunks.push(item.content)
    entries.push({ name: item.name, action: item.action, sha, bytes: item.content.length })
  }
  chunks.push(Buffer.from('COMMIT\n', 'utf8'))

  const buffer = Buffer.concat(chunks)
  return { buffer, entries, bytes: entries.reduce((n, e) => n + e.bytes, 0) }
}

/**
 * 远端接收脚本的原文（**纯函数**：只做字符串替换，不碰磁盘）。
 *
 * 两段式，与设计稿一致：
 *   ① **暂存**：把每条正文写进 `<状态根>/incoming/<runId>/<名字>.tmp` 并逐条核对 sha256。
 *      这一段**不碰记忆目录**，而且任何一步失败都会 `exit`（EXIT trap 清掉**自己的**暂存目录）。
 *   ② **提交**：读 `.plan`（暂存时写下的 `动作 / 名字 / 期望 sha / 临时文件`），
 *      逐条按动作落地：`upload` 排他创建，`overwrite` 先核对远端 revision、再备份、再覆盖。
 *
 * 为什么两段而不是边收边落盘：断线时「半个推送」最难解释 —— 报告还没生成，用户不知道
 * 哪几个已经进去了。两段式让「断线」等于「什么都没进」（暂存区除外，它会被自动清掉）。
 *
 * 脚本**永远 `exit 0`**：报告走 stdout，不靠退出码。这样「有 3 个文件失败」与
 * 「ssh 断了」在客户端是两件完全不同的事 —— 后者表现为 Promise reject，前者是可解析的结果。
 *
 * @param {object} input
 * @param {string} input.remotePath — 远端记忆目录（原样，内部过 `quoteForShell`）
 * @param {string} input.stateDir — 远端状态根（来自 `gate.js` 的 `remoteStateDirOf`）
 * @param {string} [input.runId] — 这次推送的暂存命名空间；不传就现生成一个（每次唯一）
 * @returns {string}
 */
export function buildUploadScript({ remotePath, stateDir, runId }) {
  // 路径形状的判据只有一份（`gate.js` 的 `assertRemotePath`）：这里再抄一遍规则，
  // 就会出现「门禁拒了但脚本还生成得出来」这种半开状态。
  const mem = quoteLocal(assertRemotePath(remotePath, '远端记忆目录'), '远端记忆目录')
  const state = quoteLocal(assertRemotePath(stateDir, '远端状态目录'), '远端状态目录')
  // runId 会同时变成**目录名**与**脚本里的字面量**，所以它过的是白名单而不是转义。
  const run = resolveRunId(runId)
  // 注意：`${mem}` 里已经是「单引号字面量」或 `"$HOME"'/x'` 形式，可以直接跟 `=` 拼接。
  return `MEM=${mem}
SD=${state}
RUN='${run}'
INC="$SD/incoming/$RUN"

die() { printf 'FATAL %s\\n' "$1"; exit 0; }

# runId 的第二道闸（API 不可达的防御分支：resolveRunId 已拒掉所有注入字符，这里防的是
# 绕过 JS 直接改脚本原文的调用方）：目录名与命令字面量必须自证干净。
# 赋值行是**带引号的字面量**：runId 由 assertRunId 保证没有单引号，所以引号必然合法；
# 引号也让 RUN=$(cmd) 这类替换即使进了脚本文本也不会在赋值时执行，下面的守卫才有机会报错。
# 点号一条都不放行 —— 它同时是 \`..\` 逃逸与 \`.plan\` 隐含文件名的入口，没有「安全的点号」。
# 失败时的 run_id_invalid 和 mkdir_incoming 一样只是远端 FATAL 文本，不登记 codes.js 业务码。
case "$RUN" in
  ''|.|..|*..*) die run_id_invalid ;;
esac
case "$RUN" in
  [!A-Za-z0-9]*) die run_id_invalid ;;
esac
case "$RUN" in
  *[!A-Za-z0-9_-]*) die run_id_invalid ;;
esac
if [ "\${#RUN}" -gt ${RUN_ID_MAX_LENGTH} ]; then die run_id_invalid; fi

# 记忆目录不存在就别往下走：这时候 mv 会失败，而失败落在 FAIL mv 上，
# 读起来像「某一条文件没搬成」，实际是「远端根本没有这个目录」——两件事的处置完全不同。
[ -d "$MEM" ] || die no_mem_dir

# 父目录可以共享（它只是个容器），**per-run 目录必须排他**。
# 撞名有两种：同一 runId 的断线残骸、同一 runId 的并发调用。两种都不许「先清再进」——
# 清掉的可能正是另一个还活着的 run，那正是 3.1.8 的 bug 本身。
mkdir -p "$SD/incoming" || die mkdir_incoming
if ! mkdir "$INC" 2>/dev/null; then
  [ -d "$INC" ] && die run_exists
  die mkdir_incoming
fi
# EXIT trap 只清**自己那一个**目录：\`$INC\` 已经是 per-run 的，所以这段文字与 3.1.8 相同，
# 语义却从「清全场」变成了「清自己」。末尾那次 \`rmdir\` 是 3.1.9 才加的 ——
# 没有它，一次 \`FATAL truncated_header\` 会在远端留下一个空目录，攒着没人管
# （§4.4.1 的维护入口仍然要留着兜「rm 失败」那种残骸）。
trap 'rm -f "$INC"/*.tmp "$INC"/.plan 2>/dev/null; rmdir "$INC" 2>/dev/null' EXIT

# 读恰好 N 字节。GNU/BSD/busybox 的 head 都支持 -c；不支持时退回 dd（慢但正确）。
if head -c 0 </dev/null >/dev/null 2>&1; then
  read_bytes() { head -c "$1"; }
else
  read_bytes() { dd bs=1 count="$1" 2>/dev/null; }
fi

IFS= read -r hdr || die truncated_header
case "$hdr" in
  'STAGE '*) n=\${hdr#STAGE } ;;
  *) die bad_header ;;
esac
case "$n" in ''|*[!0-9]*) die bad_count ;; esac

: > "$INC/.plan" || die plan_write

i=0
while [ "$i" -lt "$n" ]; do
  IFS= read -r line || die truncated_meta
  len=\${line%%	*}; rest=\${line#*	}
  action=\${rest%%	*}; rest=\${rest#*	}
  name=\${rest%%	*}; rest=\${rest#*	}
  sha=\${rest%%	*}; expect=\${rest#*	}
  case "$len" in ''|*[!0-9]*) die bad_len ;; esac
  case "$action" in upload|overwrite) : ;; *) die bad_action ;; esac
  case "$name" in ''|*/*|..|.) die bad_name ;; esac

  tmp="$INC/$name.tmp"
  read_bytes "$len" > "$tmp" || die stage_failed
  got=$(sha256sum "$tmp" | cut -c1-64)
  if [ "$got" != "$sha" ]; then
    rm -f "$tmp"
    die "sha_mismatch:$name"
  fi
  printf '%s\t%s\t%s\t%s\\n' "$action" "$name" "$expect" "$tmp" >> "$INC/.plan" || die plan_append
  i=$((i + 1))
done

IFS= read -r endline || die truncated_commit
[ "$endline" = COMMIT ] || die no_commit

# ── 提交段 ──
TS=$(date +%Y%m%d-%H%M%S)
# 备份目录带上 runId：两个 run 在同一秒覆盖同名文件时，\`$SD/backup/<TS>\` 会撞成同一个目录，
# 后一个的 \`cp -p\` 会盖掉前一个的备份。\`DONE <TS>\` 的戳保持纯时间戳不变（那是给人看的时刻）。
BK="$SD/backup/$RUN-$TS"
failed=0
while IFS='	' read -r action name expect tmp; do
  target="$MEM/$name"
  if [ "$action" = upload ]; then
    if [ -e "$target" ]; then
      printf 'CONFLICT %s\\n' "$name"
      failed=1
      continue
    fi
    if mv "$tmp" "$target"; then printf 'OK upload %s\\n' "$name"
    else printf 'FAIL mv %s\\n' "$name"; failed=1; fi
    continue
  fi
  # overwrite：远端必须还是清单里那个版本，否则一个字都不写
  if [ ! -f "$target" ]; then printf 'STALE %s\\n' "$name"; failed=1; continue; fi
  cur=$(sha256sum "$target" | cut -c1-64)
  if [ "$cur" != "$expect" ]; then printf 'STALE %s\\n' "$name"; failed=1; continue; fi
  mkdir -p "$BK" || { printf 'FAIL backup_dir %s\\n' "$name"; failed=1; continue; }
  if ! cp -p "$target" "$BK/$name"; then printf 'FAIL backup %s\\n' "$name"; failed=1; continue; fi
  if mv "$tmp" "$target"; then printf 'OK overwrite %s\\n' "$name"
  else printf 'FAIL mv %s\\n' "$name"; failed=1; fi
done < "$INC/.plan"

rm -f "$INC"/.plan
# 清理放在打印结论**之前**：EXIT trap 也会兜一次，但它在 exit 之后才跑，那时结论行已经发出去了。
# 先清再报，「说了清干净」才是当时的事实（2026-12-05 真机看到过「报 DONE、incoming 还留着空目录」）。
rm -f "$INC"/*.tmp 2>/dev/null
rmdir "$INC" 2>/dev/null
if [ "$failed" -eq 0 ]; then printf 'DONE %s\\n' "$TS"; else printf 'DONE_PARTIAL %s\\n' "$TS"; fi
exit 0
`
}

/**
 * 远端**实际执行的那条命令**（`push.js` 只该用它，别自己拼 `sh -s`）。
 *
 * 形状是 `sh -c '<脚本原文>'`：脚本走 argv，正文走 stdin。为什么这样分 —— 见文件头那一节
 * （一句话：`sh -s` 的 stdin 归脚本解析器所有，正文抢不过它）。
 *
 * 三个实现细节，每个都对应一次真机事故：
 *   1. 整个脚本包在**单引号**里，内部单引号按 POSIX 规矩转成 `'\''`。
 *      **换行既不转义也不删** —— 单引号里的换行就是换行，远端 shell 照样把它当成一条多行命令。
 *   2. **不能复用 `remote.js` 的 `quoteForShell()`**：那是按「一个路径」设计的，见到换行直接拒。
 *   3. 显式拒 NUL：`execFile` 传 NUL 会被截断成另一条命令，而「另一条命令」比报错危险得多。
 *
 * @param {object} input
 * @param {string} input.remotePath
 * @param {string} input.stateDir
 * @param {string} [input.runId] — 同 `buildUploadScript`：不传就现生成一个
 * @returns {string}
 */
export function buildUploadCommand({ remotePath, stateDir, runId }) {
  return wrapPosixShellScript(buildUploadScript({ remotePath, stateDir, runId }))
}

/**
 * 把一段远端脚本包成 `sh -c '<脚本>'`（固定 POSIX sh，不让远端登录 shell 的方言碰它）。
 *
 * 单引号转义按 POSIX 规矩写成 `'\''`；换行不转义也不删（单引号里的换行就是换行）。
 * NUL 必须显式拒：`execFile` 传 NUL 会被截断成另一条命令。
 * 上行与暂存 GC 共用这一处编码，避免两边各写一份转义慢慢长歪。
 *
 * @param {string} script — 脚本原文
 * @returns {string}
 */
export function wrapPosixShellScript(script) {
  const s = String(script ?? '')
  if (s.includes('\0')) throw new Error('远端脚本里出现 NUL，拒绝执行')
  return `sh -c '${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 给**要进远端 shell 的路径**加引号。
 *
 * 与 `remote.js` 的 `quoteForShell` 是同一套规则（`~` 必须留在引号外才会展开），
 * 但那一份会 `trim()` 并把空值当错误消息抛；这里要的是「原样、可复现」，
 * 所以复用它的两个语义而不是它的函数体 —— 差别只在报错文案的字段名。
 *
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function quoteLocal(value, label) {
  const s = String(value ?? '')
  if (s.trim() === '') throw new Error(`未配置${label}`)
  if (/[\0\n\r]/.test(s)) throw new Error(`${label}含控制字符，拒绝执行`)
  if (s === '~') return '"$HOME"'
  if (s.startsWith('~/')) return `"$HOME"'${s.slice(1).replace(/'/g, `'\\''`)}'`
  if (s.startsWith('~')) throw new Error(`${label}用了 \`~用户\` 形式，无法安全展开`)
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 解析远端脚本的输出（纯函数）。
 *
 * 逐行、前缀匹配。**认不出的行不静默丢掉**：计数带回去，报告里提一句 ——
 * 远端多打一行少打一行，都可能意味着这一版脚本与这一版客户端不是同一个版本。
 *
 * @param {string} text — 脚本的 stdout
 * @returns {{
 *   files: Map<string, {status:'uploaded'|'overwritten'|'conflict'|'stale_remote'|'failed', code?:string}>,
 *   fatal: {code: string, detail: string}|null,
 *   done: boolean,
 *   partial: boolean,
 *   stamp: string|null,
 *   unparsed: number,
 * }}
 */
export function parseUploadOutput(text) {
  const files = new Map()
  const out = { files, fatal: null, done: false, partial: false, stamp: null, unparsed: 0 }

  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') continue

    if (line.startsWith('OK upload ')) {
      files.set(line.slice('OK upload '.length), { status: 'uploaded' })
      continue
    }
    if (line.startsWith('OK overwrite ')) {
      files.set(line.slice('OK overwrite '.length), { status: 'overwritten' })
      continue
    }
    if (line.startsWith('CONFLICT ')) {
      files.set(line.slice('CONFLICT '.length), { status: 'conflict' })
      continue
    }
    if (line.startsWith('STALE ')) {
      files.set(line.slice('STALE '.length), { status: 'stale_remote' })
      continue
    }
    if (line.startsWith('FAIL ')) {
      const rest = line.slice('FAIL '.length)
      const cut = rest.indexOf(' ')
      const code = cut < 0 ? rest : rest.slice(0, cut)
      const name = cut < 0 ? '' : rest.slice(cut + 1)
      if (name !== '') files.set(name, { status: 'failed', code })
      else if (out.fatal === null) out.fatal = { code, detail: '' }
      continue
    }
    if (line.startsWith('FATAL ')) {
      const rest = line.slice('FATAL '.length)
      const cut = rest.indexOf(':')
      const code = cut < 0 ? rest : rest.slice(0, cut)
      const detail = cut < 0 ? '' : rest.slice(cut + 1)
      if (out.fatal === null) out.fatal = { code, detail }
      continue
    }
    if (line.startsWith('DONE_PARTIAL ')) {
      out.done = true
      out.partial = true
      out.stamp = line.slice('DONE_PARTIAL '.length).trim() || null
      continue
    }
    if (line.startsWith('DONE')) {
      out.done = true
      const stamp = line.slice('DONE'.length).trim()
      out.stamp = stamp === '' ? null : stamp
      continue
    }
    out.unparsed += 1
  }

  return out
}
