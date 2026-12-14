/**
 * 发布前自检 —— humanities-kb
 *
 * 用法：node scripts/preflight-release.mjs
 *
 * 只读：只检查 `git ls-files` 列出的文件，不修改任何东西。
 * 退出码：0 = 可以推送；1 = 有阻断项，先处理再推。
 *
 * 检查四件事：
 *   1. 体积      —— 单个文件过大（GitHub 对 >50MB 的文件会警告/拒绝）
 *   2. 密钥      —— 形如 sk-…、ghp_…、AKIA…、私钥块
 *   3. 禁入路径  —— tmp/、backups/、reports/、*sqlite*、panel.json 等
 *   4. 本机路径  —— C:\Users\<某人>\ 这类绝对路径（警告，不阻断）
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

const SELF = 'scripts/preflight-release.mjs'
const MAX_FILE_MB = 5
const HARD_MAX_MB = 50
const MAX_SCAN_BYTES = 2 * 1024 * 1024

/** 已知测试夹具：固定假密钥，用于验证"明文密钥会被识别"。 */
const KNOWN_FIXTURES = new Set(['test/security-check.mjs'])

const FORBIDDEN = [
  [/^tmp\//, '本机临时产物'],
  [/^backups\//, '备份目录'],
  [/^reports\/(?![^/]*\.md$)/, '运行报告/截图/日志'],
  [/\.sqlite(-shm|-wal)?$/, '索引数据库'],
  [/\.tgz$/, '打包备份'],
  [/\.log$/, '日志'],
  [/^node_modules\//, '依赖目录'],
  [/(^|\/)panel\.json$/, '面板配置（可能含密钥）'],
  [/(^|\/)\.credentials/, '凭据文件'],
  [/(^|\/)\.env(\.|$)/, '环境变量文件'],
]

const SECRETS = [
  [/\bsk-[A-Za-z0-9_-]{20,}\b/, 'API 密钥（sk-）'],
  [/\bghp_[A-Za-z0-9]{20,}\b/, 'GitHub 令牌（ghp_）'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, 'GitHub 细粒度令牌'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS Access Key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥文件内容'],
  [/"apiKey"\s*:\s*"[^"]{12,}"/, '明文 apiKey 字段'],
]

const LOCAL_PATH = /[A-Za-z]:\\Users\\[^\\\s"'`)]+\\|\/(?:home|Users)\/[a-z0-9._-]+\//i

const BINARY_EXT = /\.(dll|exe|pdf|png|jpe?g|gif|webp|docx|xlsx|pptx|zip|gz|tgz|woff2?|ttf|otf|ico|mp4|db|sqlite)$/i

function gitFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\0').filter(Boolean)
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2)
}

const files = gitFiles()
const problems = []   // 阻断
const warnings = []   // 提醒

for (const file of files) {
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    problems.push({ file, kind: '缺失', detail: '列在版本库里但磁盘上不存在' })
    continue
  }

  for (const [re, label] of FORBIDDEN) {
    if (re.test(file)) {
      problems.push({ file, kind: '禁入路径', detail: label })
    }
  }

  if (size > HARD_MAX_MB * 1024 * 1024) {
    problems.push({ file, kind: '体积', detail: `${mb(size)}MB，超过 GitHub 单文件上限` })
  } else if (size > MAX_FILE_MB * 1024 * 1024) {
    warnings.push({ file, kind: '体积', detail: `${mb(size)}MB，建议确认是否真的需要入库` })
  }

  if (file === SELF || BINARY_EXT.test(file) || size > MAX_SCAN_BYTES) continue

  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue
  }

  if (!KNOWN_FIXTURES.has(file)) {
    for (const [re, label] of SECRETS) {
      const hit = text.match(re)
      if (hit) problems.push({ file, kind: '密钥', detail: `${label}：${hit[0].slice(0, 12)}…` })
    }
  }

  const paths = [...new Set(text.match(new RegExp(LOCAL_PATH, 'gi')) || [])].slice(0, 2)
  if (paths.length) {
    warnings.push({ file, kind: '本机路径', detail: paths.join(' , ') })
  }
}

const totalBytes = files.reduce((sum, f) => {
  try { return sum + statSync(f).size } catch { return sum }
}, 0)

console.log('')
console.log('humanities-kb · 发布前自检')
console.log('='.repeat(58))
console.log(`版本库文件数 : ${files.length}`)
console.log(`版本库体积   : ${mb(totalBytes)}MB（不含 .git 历史）`)
console.log('')

if (problems.length) {
  console.log(`阻断项 ${problems.length} 条：`)
  for (const p of problems) console.log(`  [×] ${p.kind}  ${p.file}  — ${p.detail}`)
  console.log('')
} else {
  console.log('阻断项        : 无')
}

if (warnings.length) {
  console.log(`提醒 ${warnings.length} 条（不阻断，但值得看一眼）：`)
  for (const w of warnings.slice(0, 20)) console.log(`  [!] ${w.kind}  ${w.file}  — ${w.detail}`)
  if (warnings.length > 20) console.log(`  … 另有 ${warnings.length - 20} 条`)
  console.log('')
}

if (problems.length) {
  console.log('结论：不要推送。先处理上面的阻断项。')
  console.log('（多半是 .gitignore 漏了某条，或某个文件被 git add -f 强加了。）')
  process.exit(1)
}

console.log('结论：通过。可以提交并推送。')
console.log('')
