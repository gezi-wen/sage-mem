/**
 * sage-mem 记忆层 —— util.js 兼容门面（薄转发层）。
 *
 * 原职责已拆成三个独立模块，本文件只做 re-export，
 * 保持所有 `from './util.js'` 的既有调用方零改动：
 *   · log.js         —— warnLog（统一告警出口）
 *   · fs-atomic.js   —— writeFileAtomic / writeFileExclusive / moveFileExclusive /
 *                       takeOverSource / returnSource / retireTaken（含 NEW_FILE_MODE 等写入判据）
 *   · async-queue.js —— createWriteQueue / createKeyedWriteQueue / serializeByKey
 */
export { warnLog } from './log.js'
export { writeFileAtomic, writeFileExclusive, moveFileExclusive, takeOverSource, returnSource, retireTaken } from './fs-atomic.js'
export { createWriteQueue, createKeyedWriteQueue, serializeByKey } from './async-queue.js'
