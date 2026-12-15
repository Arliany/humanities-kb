/**
 * The `hkb_*` tool surface (phase one).
 *
 * Design rules applied to every tool here:
 *
 *   - one tool per user capability, not per implementation step, so the model
 *     does not have to guess which of sixty names fits;
 *   - structured failures (`{ok:false, code, message}`) instead of thrown
 *     strings, so a caller can branch on the reason;
 *   - reads never write, writes are idempotent or versioned;
 *   - nothing leaves the machine except the OCR text explicitly submitted for
 *     correction.
 *
 * @module humanities-kb/lib/tools
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { CODES, HkbError, toFailure } from '../core/errors.js'
import { ensureDir, exists, readJson, readText, writeAtomic, writeJson } from '../core/fsx.js'
import { layout, ensureLayout, resolveRoot } from '../core/paths.js'
import { assertRootCompatible, boundRoot, sameRoot } from '../core/root.js'
import { ensureKb, loadKb, assertWritableRoot, updateKb, listGrants, setGrant, getGrant, revokeGrant } from '../core/config.js'
import { openIndex } from '../search/index.js'
import { importBooks, loadBook, loadChapterMap, readChapterText, listOcrPages } from '../ingest/import.js'
import { saveCard, getCard, saveRelation, listVersions, listReviewQueue, pushReviewQueue, removeFromReviewQueue } from '../knowledge/store.js'
import { reviewCard, reviewChapter, storeSummary, verifyEvidence } from '../knowledge/quality.js'
import { CARD_TYPES, GENEALOGICAL_STATUSES } from '../knowledge/schema.js'
import { coverage, nextTask, transitionChapter, writeCheckpoint, readCheckpoint, persistProgress } from '../learning/state.js'
import { probeOllama } from '../infra/ollama.js'
import { exportKnowledgeBase, verifyArchive, listArchives } from '../export/pack.js'
import { ocrPage, pendingOcrPages } from '../ocr/pipeline.js'
import { importArchive, previewArchive, listImportReports } from '../ingest/import-package.js'
import { resolveChapterRemap, listMigrations } from '../ingest/remap.js'
import { compareConcept } from '../knowledge/compare.js'
import { buildSchema } from '../schema/build.js'
import { getSchema, listSchemas, schemaHistory } from '../schema/store.js'
import { validateSchema, SCHEMA_LAYERS } from '../schema/model.js'
import { EVIDENCE_GRADES, INFLUENCE_TYPES, COMPARISON_TYPES, addEdge, listEdges, traceEdges } from '../genealogy/edges.js'
import { compilePacket } from '../schema/compile.js'
import {
  CLAIM_TYPES,
  EPISTEMIC_STATUSES,
  MODALITIES,
  SPEAKER_STATUSES,
  OBSERVATION_TYPES,
  listProfiles,
} from '../epistemic/profiles.js'
import {
  addObservation,
  saveClaim,
  getClaim,
  listClaims,
  listObservations,
  listUncertainty,
  conflictScan,
  effectiveProfile,
  setOverride,
} from '../epistemic/store.js'
import { applyCase, getCase, listCases, misuseChecklist, STAGES } from '../practice/store.js'
import { buildHceTools } from './hce.js'
import { buildCorpusSynthesisTools } from './corpus-synthesis.js'
import { buildMlfTools } from './mlf.js'
import {
  LINGUISTIC_FILTERS,
  PROTOCOL_IDS,
  ensureProtocolTemplates,
  protocolHash,
  protocolMeta,
  recallLinguisticCandidates,
  resolveLinguisticsProtocol,
} from '../linguistics/index.js'

/* ------------------------------------------------------------------ helpers */

/** Render any value as a text block. */
function textBlock(text) {
  return [{ type: 'text', text: String(text) }]
}

/** Standard JSON renderer. */
function renderJson(_args, value) {
  return textBlock(`\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``)
}

/** Standard output definition: an object payload rendered as fenced JSON. */
function jsonOutput(description) {
  return { schema: { type: 'object', description }, render: renderJson }
}

/** Session workspace, when the host exposes it. */
function sessionWorkspace(plugin, exec) {
  try {
    const session = exec?.agent?.session
    const workingDirectory = plugin.ctx.workingDirectory
    if (session !== undefined && workingDirectory !== undefined) return workingDirectory.get(session)
  } catch {
    // Fall through to the process directory.
  }
  return process.cwd()
}

/**
 * Read an optional Cordis service.
 *
 * Services not listed in a plugin's `inject` must be read through `ctx.get()`;
 * a direct property access throws. The LLM route is deliberately optional here:
 * OCR correction is the only model call, and the module has to keep working when
 * no model route is mounted.
 */
function optionalService(ctx, key) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(key)
    return ctx?.[key]
  } catch {
    return undefined
  }
}

/**
 * Open the knowledge base for one call.
 * @param {object} plugin plugin instance holding `ctx` and normalized config.
 * @param {object} args tool arguments (may carry `root`).
 * @param {object} exec tool execution context.
 */
async function openBase(plugin, args, exec) {
  const binding = boundRoot()
  let root
  if (binding !== null) {
    // The host bound this process to one library at plugin load; every tool call
    // must land on that library. A per-call root that differs is a configuration
    // error, not a second knowledge base.
    root = assertRootCompatible(binding.canonical)
    if (typeof args?.root === 'string' && args.root.trim() !== '' && !sameRoot(args.root, root)) {
      throw new HkbError(CODES.ROOT_MISMATCH, `本进程已绑定知识库 ${binding.canonical}，工具参数 root=${args.root} 与之不一致`, {
        bound: binding.canonical,
        requested: args.root,
        kb_id: binding.kbId,
      })
    }
  } else {
    root = resolveRoot({
      override: args?.root,
      envRoot: process.env.HKB_ROOT,
      configured: plugin.config.root,
      workspace: sessionWorkspace(plugin, exec),
      cwd: process.cwd(),
    })
  }
  const index = await openIndex(root)
  return { root, index, config: plugin.config, llm: optionalService(plugin.ctx, 'llm') }
}

/** Close an index opened by {@link openBase}, flushing the JSON fallback. */
async function closeBase(context) {
  try {
    if (context?.index?.backend === 'json' && typeof context.index.flush === 'function') await context.index.flush()
    context?.index?.close?.()
  } catch {
    // Nothing useful to report: the caller already has its result.
  }
}

/** Wrap one tool body with context handling and structured failures. */
function run(plugin, handler) {
  return async (args, exec) => {
    let context
    try {
      context = await openBase(plugin, args ?? {}, exec)
      const value = await handler({ ...context, plugin, exec, args: args ?? {} })
      return value
    } catch (error) {
      return toFailure(error)
    } finally {
      await closeBase(context)
    }
  }
}

/** Assert the knowledge base exists before a tool touches it. */
async function requireBase(root) {
  const kb = await loadKb(root)
  if (kb === undefined) {
    throw new HkbError(CODES.NOT_INITIALIZED, `知识库尚未初始化：${root}。先运行 hkb_init。`, { root })
  }
  return kb
}

/** Read one stored chapter text with its anchors. */
async function chapterPayload(context, bookId, chapterId) {
  const map = await loadChapterMap(context.root, bookId)
  const chapter = (map?.chapters ?? []).find(entry => entry.chapter_id === chapterId)
  if (chapter === undefined) {
    throw new HkbError(CODES.CHAPTER_NOT_FOUND, `书籍 ${bookId} 中没有章节 ${chapterId}`, { book_id: bookId })
  }
  const text = await readChapterText(context.root, bookId, chapterId)
  return { chapter, text }
}

/** Split chapter text into labelled page anchors for the reader. */
async function pageAnchors(context, bookId, chapter) {
  const map = await loadChapterMap(context.root, bookId)
  const book = await loadBook(context.root, bookId, context.index)
  const anchors = []
  for (let page = chapter.pdf_pages[0]; page <= chapter.pdf_pages[1]; page += 1) {
    anchors.push({
      pdf_page: page,
      printed_page: page === chapter.pdf_pages[0] ? chapter.printed_pages?.[0] ?? null : page === chapter.pdf_pages[1] ? chapter.printed_pages?.[1] ?? null : null,
    })
  }
  return { anchors, structure_source: book?.parse?.structure_source ?? map?.structure_source ?? null }
}

/* ---------------------------------------------------------------- the tools */

/**
 * Build every tool definition for this plugin instance.
 * @param {object} plugin plugin instance `{ctx, config, log}`.
 * @returns {Array<object>} tool definitions.
 */
export function buildTools(plugin) {
  const tools = []

  /* 1 ------------------------------------------------------------- hkb_init */
  tools.push({
    name: 'hkb_init',
    description:
      '初始化或体检人文社科知识库：创建目录、写入配置与阅读协议、探测本地能力（SQLite 索引 / Windows OCR / Ollama 嵌入 / DeepSeek 路由）。幂等，可重复运行。任何其他 hkb_* 工具在首次使用前都需要先运行它。',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '知识库根目录（绝对路径）。省略则用插件配置的根目录（默认工作区下的 humanities-kb）。' },
        library_roots: { type: 'array', items: { type: 'string' }, description: '原书所在目录清单（只读，仅记录，不复制文件）。' },
        revoke_grant: { type: 'string', description: '撤销某一类授权台账（如 ocr_correction、export_originals）。撤销后该类操作会重新要求确认。' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('初始化结果与能力探测报告'),
    execute: run(plugin, async context => {
      const root = context.root
      await assertWritableRoot(root)
      await ensureLayout(root)
      const kb = await ensureKb(root)

      // Copy protocol templates on first init (never overwrite a user edit).
      // The domain module owns the id list, so a newly added protocol cannot be
      // forgotten here while the panel's directory scan already copies it.
      const copied = await ensureProtocolTemplates(root)

      // v2.0: recognize an old library and create the MLF structure additively. This is
      // idempotent and never overwrites the legacy strategy files or an existing
      // approval; a failure here is reported but must not block initialization.
      let mlf = null
      try {
        const { bootstrapMlf } = await import('../mlf/governance.js')
        const bootstrapped = await bootstrapMlf(root)
        mlf = { ok: true, created: bootstrapped.created, root: bootstrapped.root }
      } catch (error) {
        mlf = { ok: false, message: String(error?.message ?? error).slice(0, 200) }
      }

      const caps = await probeCapabilities(plugin, root, context.index)
      const readme = buildKbReadme(root, kb, caps)
      await writeAtomic(layout(root).readme, readme)
      if (Array.isArray(context.args.library_roots) && context.args.library_roots.length > 0) {
        await updateKb(root, { library_roots: context.args.library_roots.map(String) })
      }
      let revoked = false
      if (typeof context.args.revoke_grant === 'string' && context.args.revoke_grant !== '') {
        revoked = await revokeGrant(root, context.args.revoke_grant)
      }
      return {
        ok: true,
        root,
        kb_id: kb.kb_id,
        schema_version: kb.schema_version,
        created_protocols: copied,
        mlf,
        capabilities: caps,
        grants: await listGrants(root),
        revoked_grant: revoked ? context.args.revoke_grant : null,
        next: '用 hkb_book_import 导入 PDF 目录，然后 hkb_learn_next 取第一个阅读单元。',
      }
    }),
  })

  /* 2 ------------------------------------------------------ hkb_book_import */
  tools.push({
    name: 'hkb_book_import',
    description:
      '导入 PDF：扫描文件或目录，按文件哈希去重，解析目录结构与元数据，切分章节并建立页映射，写入导出来源锚点与解析报告。原始文件只读，不改动不移动。重复导入同一文件会跳过（幂等）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '一个 PDF 文件，或一个包含 PDF 的目录（绝对路径）。' },
        discipline: { type: 'string', enum: ['philosophy', 'literature', 'political_science', 'economics', 'social_science', 'interdisciplinary'], description: '主学科，用于选择阅读协议。' },
        reparse: { type: 'boolean', description: '已导入过的文件也重新解析（book_id 保持稳定，知识卡不断链）。' },
        max_pages: { type: 'integer', description: '只解析前 N 页（调试用）。' },
        fallback_pages: { type: 'integer', description: '无法识别章节结构时，按每 N 页分块（默认 10）。' },
        max_chapter_pages: { type: 'integer', description: '单章页数上限，超过则按页均分（默认 40）。改动它会改变章节 id，旧→新映射会写进 chapter-map.json。' },
        edition: { type: 'string', description: '版次/印次（如「第 2 版」「2019 年商务印书馆」）。写进书籍元数据，卡片 evidence 可引用它区分同页号不同版本。' },
        root: { type: 'string', description: '知识库根目录（省略用默认）。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: jsonOutput('导入报告：每本书的 book_id、页数、章节数、警告'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const report = await importBooks({
        root: context.root,
        config: context.config,
        index: context.index,
        options: {
          path: context.args.path,
          discipline: context.args.discipline,
          reparse: context.args.reparse === true,
          maxPages: context.args.max_pages,
          fallbackPages: context.args.fallback_pages,
          maxChapterPages: context.args.max_chapter_pages,
          edition: context.args.edition,
        },
      })
      return report
    }),
  })

  /* 3 -------------------------------------------------------- hkb_book_list */
  tools.push({
    name: 'hkb_book_list',
    description: '列出知识库中的书籍及其解析/阅读状态。只读。',
    parameters: {
      type: 'object',
      properties: {
        discipline: { type: 'string', description: '按主学科过滤。' },
        limit: { type: 'integer', description: '最多返回多少本（默认 50）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('书籍清单'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const limit = Math.min(500, Number.isSafeInteger(context.args.limit) ? Math.max(1, context.args.limit) : 50)
      const books = context.index
        .listBooks()
        .filter(book => context.args.discipline === undefined || book.primary_discipline === context.args.discipline)
        .slice(0, limit)
        .map(book => {
          const chapters = context.index.listChapters(book.book_id)
          return {
            book_id: book.book_id,
            title: book.title,
            authors: book.authors,
            year: book.year,
            language: book.language,
            discipline: book.primary_discipline,
            pages: book.parse?.pages ?? null,
            chapters: chapters.length,
            structure_source: book.parse?.structure_source ?? null,
            ocr_pages: (book.parse?.ocr_pages ?? []).length,
            chapters_qa_passed: chapters.filter(chapter => chapter.status === 'qa_passed').length,
            updated_at: book.updated_at,
          }
        })
      return { ok: true, count: books.length, books }
    }),
  })

  /* 4 ----------------------------------------------------- hkb_book_inspect */
  tools.push({
    name: 'hkb_book_inspect',
    description: '查看一本书的完整档案：元数据与未确认字段、章节树、PDF 页与印刷页映射、解析警告、待 OCR 页、各章状态。只读。',
    parameters: {
      type: 'object',
      properties: {
        book_id: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['book_id'],
      additionalProperties: false,
    },
    output: jsonOutput('书籍档案'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const book = await loadBook(context.root, context.args.book_id, context.index)
      if (book === undefined) throw new HikbMissingBook(context.args.book_id)
      const map = await loadChapterMap(context.root, book.book_id)
      const chapters = context.index.listChapters(book.book_id)
      return {
        ok: true,
        book,
        chapters: chapters.map(chapter => ({
          chapter_id: chapter.chapter_id,
          ordinal: chapter.ordinal,
          title: chapter.title,
          level: chapter.level,
          parent_id: chapter.parent_id,
          pdf_pages: chapter.pdf_pages,
          printed_pages: chapter.printed_pages,
          status: chapter.status,
          text_chars: chapter.text_chars ?? null,
          confidence: chapter.structure_confidence,
        })),
        chapter_map_generated_at: map?.generated_at ?? null,
        chapter_id_migrations: await listMigrations(context.root, book.book_id),
        ocr_done: (await listOcrPages(context.root, book.book_id)).length,
        pending_ocr_pages: await pendingOcrPages(context.root, book),
      }
    }),
  })

  /* 5 ---------------------------------------------------- hkb_chapter_read */
  tools.push({
    name: 'hkb_chapter_read',
    description:
      '读取一章的正文，附带 PDF 页序与印刷页码锚点，可分页读取。若该章正文缺失（扫描页）且 allow_ocr=true，会先补齐 OCR 再返回。返回的是派生文本，不是原书排版，引用时按返回的页锚点标注。',
    parameters: {
      type: 'object',
      properties: {
        book_id: { type: 'string' },
        chapter_id: { type: 'string' },
        offset: { type: 'integer', description: '从第几个字符开始（默认 0）。' },
        max_chars: { type: 'integer', description: '本次最多返回多少字符（默认 12000，上限 40000）。' },
        allow_ocr: { type: 'boolean', description: '正文缺失时是否先做 OCR（默认 false，避免意外的长耗时）。' },
        root: { type: 'string' },
      },
      required: ['book_id', 'chapter_id'],
      additionalProperties: false,
    },
    output: jsonOutput('章节正文与页锚点'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const { chapter, text } = await chapterPayload(context, context.args.book_id, context.args.chapter_id)
      let body = text ?? ''
      let ocr = { performed: false, pages: [] }
      if (body.trim() === '' && context.args.allow_ocr === true) {
        const pages = []
        for (let page = chapter.pdf_pages[0]; page <= chapter.pdf_pages[1]; page += 1) pages.push(page)
        const produced = []
        for (const page of pages.slice(0, 40)) {
          try {
            const artifact = await ocrPage(
              { root: context.root, config: context.config, llm: context.llm },
              { bookId: context.args.book_id, page, correct: false },
            )
            produced.push({ page, chars: artifact.char_count, suspect: artifact.suspect })
            body += `\n\n${artifact.original ?? ''}`
          } catch (error) {
            produced.push({ page, error: String(error?.message ?? error) })
          }
        }
        ocr = { performed: true, pages: produced }
        if (body.trim() !== '') {
          const dir = path.join(layout(context.root).sourceDir(context.args.book_id), 'text')
          await ensureDir(dir)
          await writeAtomic(path.join(dir, `${chapter.chapter_id}.txt`), body)
          // Re-index the recovered text: writing the file and clearing the chunks
          // made the page readable but unsearchable until a manual reindex.
          const { chunkText } = await import('../ingest/import.js')
          const chunks = chunkText(body, context.config.retrieval).map(chunk => ({
            ...chunk,
            book_id: context.args.book_id,
            chapter_id: chapter.chapter_id,
            title: chapter.title,
            meta: { pdf_pages: chapter.pdf_pages, source: 'ocr' },
          }))
          context.index.replaceChunks('chapter', chapter.chapter_id, chunks)
          await persistProgress(context.root, context.index)
        }
      }
      const offset = Number.isSafeInteger(context.args.offset) ? Math.max(0, context.args.offset) : 0
      const maxChars = Math.min(40000, Number.isSafeInteger(context.args.max_chars) ? Math.max(500, context.args.max_chars) : 12000)
      const slice = body.slice(offset, offset + maxChars)
      const anchors = await pageAnchors(context, context.args.book_id, chapter)
      return {
        ok: true,
        book_id: context.args.book_id,
        chapter_id: chapter.chapter_id,
        title: chapter.title,
        pdf_pages: chapter.pdf_pages,
        printed_pages: chapter.printed_pages,
        page_anchors: anchors.anchors,
        total_chars: body.length,
        offset,
        returned_chars: slice.length,
        truncated: offset + slice.length < body.length,
        ocr,
        text: slice,
      }
    }),
  })

  /* 6 ------------------------------------------------------ hkb_learn_next */
  tools.push({
    name: 'hkb_learn_next',
    description:
      '取下一个人文社科阅读任务单元（一章），返回阅读协议、章节正文与作业要求，并把该章标记为「阅读中」、写入检查点。读完用 hkb_note_save 存卡。中断后再次调用会从最后一个未完成章节继续，不重复覆盖已通过校验的章节。',
    parameters: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: '指定从哪本书继续（省略则自动挑选）。' },
        protocol_id: { type: 'string', enum: [...PROTOCOL_IDS], description: '显式选择一个阅读协议（如 linguistics）。省略时沿用本书 primary_discipline，保持旧行为。' },
        max_chars: { type: 'integer', description: '正文最多返回多少字符（默认 16000）。' },
        include_text: { type: 'boolean', description: '是否附带正文（默认 true）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('本章阅读任务包'),
    execute: run(plugin, async context => {
      const kb = await requireBase(context.root)
      // A bogus book_id must not look like "the whole library is finished".
      if (context.args.book_id !== undefined && context.index.getBook(context.args.book_id) === undefined) {
        throw new HkbError(CODES.SOURCE_NOT_FOUND, `没有这本书：${context.args.book_id}`, {
          how_to: '先用 hkb_book_list 查看 book_id，或用 hkb_book_import 导入',
        })
      }
      const picked = context.args.book_id === undefined
        ? nextTask(context.index)
        : pickInBook(context.index, context.args.book_id)
      if (picked === undefined) {
        return { ok: true, done: true, message: '队列中没有未完成的章节。全部完成，或导入新书后继续。', coverage: coverage(context.index) }
      }
      const { book, chapter } = picked
      // No discipline is a real state, not a reason to silently teach the book as
      // philosophy: say it is unclassified and hand over the generic workflow.
      // An explicit `protocol_id` is a user-visible choice and wins over the book's
      // discipline; when omitted, every branch below is the pre-existing behaviour.
      const requestedSnapshot = typeof context.args.protocol_id === 'string'
        ? await resolveLinguisticsProtocol({ root: context.root, requestedProtocolId: context.args.protocol_id })
        : null
      const discipline = book.primary_discipline ?? null
      const disciplineLine = discipline === null ? '未指定学科（导入时未分类）' : discipline
      const protocolFile = discipline === null ? undefined : layout(context.root).protocol(discipline)
      let protocolSource = 'fallback'
      let protocol = requestedSnapshot?.text
      if (protocol !== undefined) {
        protocolSource = requestedSnapshot.source
      } else {
        protocol = protocolFile === undefined ? undefined : await readText(protocolFile)
        if (protocol !== undefined) {
          protocolSource = 'knowledge-base'
        } else {
          const templatePath = discipline === null ? undefined : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config-templates', 'protocols', `${discipline}.md`)
          protocol = templatePath === undefined ? undefined : await readText(templatePath)
          if (protocol !== undefined) protocolSource = 'template'
        }
      }
      if (protocol === undefined) {
        protocol = [
          '（本书未分类到具体学科协议，使用通用人文社科流程。）',
          '',
          '1. 先定位本章要回答的问题，以及它在全书结构中的位置。',
          '2. 概念必须给语境定义、边界、理论功能与适用范围，不得用日常近义词替代理论术语。',
          '3. 论证重建要写出前提、推理步骤、证据类型、作者回应的反驳与未解决的张力；不得把诠释性文本强行改写成形式证明。',
          '4. 每条实质判断都要带 evidence（book_id + chapter_id + pdf_page/anchor_snippet），页码不可用就写 null。',
          '5. 交付物：至少一张 chapter_note；若本章构成完整论证，补一张 argument 卡。',
          '',
          '如需专用协议，重新导入该书并指定 discipline（philosophy / literature / political_science / economics / social_science / interdisciplinary）。',
        ].join('\n')
      }
      const protocolId = requestedSnapshot?.id ?? discipline
      const protocolHashValue = requestedSnapshot?.hash ?? protocolHash(protocol)
      const linguisticAssignment = requestedSnapshot?.extension === true
        ? [
            '按协议在材料适用处做 L0–L7 分析；不适用层级写 not_applicable，不要机械凑齐。',
            '出现隐喻/转喻/框架/语用推断时，在章节笔记正文追加「## 语言学分析」与 <!-- hkb-linguistics:begin --> 版本化 JSON 区块。',
            '隐喻必须给源域、目标域、至少一组映射与逐字证据；没有证据只能标 hypothesized/undetermined。',
          ]
        : []
      // Target state follows the chapter's current state instead of being a
      // constant: a finished chapter must not be dragged back to "reading", and a
      // refused transition is reported rather than silently discarded.
      const targetStatus = chapter.status === 'pending' ? 'reading' : chapter.status
      const transition = targetStatus === chapter.status
        ? { ok: true, from: chapter.status, to: chapter.status, unchanged: true }
        : transitionChapter(context.index, book.book_id, chapter.chapter_id, targetStatus)
      await persistProgress(context.root, context.index)
      const chapters = context.index.listChapters(book.book_id)
      await writeCheckpoint(context.root, book.book_id, {
        chapter_id: chapter.chapter_id,
        chapter_ordinal: chapter.ordinal,
        chapters_done: chapters.filter(entry => entry.status === 'qa_passed').length,
        note: 'learn_next',
      })
      const text = await readChapterText(context.root, book.book_id, chapter.chapter_id)
      const maxChars = Number.isSafeInteger(context.args.max_chars) ? Math.max(1000, context.args.max_chars) : 16000
      const includeText = context.args.include_text !== false
      const upstream = context.index
        .listItems({ bookId: book.book_id })
        .filter(item => (item.chapter_ids ?? []).some(id => id !== chapter.chapter_id))
        .slice(0, 12)
        .map(item => ({ item_id: item.id, title: item.title, type: item.type }))
      return {
        ok: true,
        done: false,
        book: { book_id: book.book_id, title: book.title, authors: book.authors, discipline, language: book.language },
        chapter: {
          chapter_id: chapter.chapter_id,
          ordinal: chapter.ordinal,
          title: chapter.title,
          pdf_pages: chapter.pdf_pages,
          printed_pages: chapter.printed_pages,
          state_before: transition.from,
        },
        progress: {
          remaining_in_book: picked.remainingInBook,
          chapters_done_in_book: chapters.filter(entry => entry.status === 'qa_passed').length,
          total_chapters_in_book: chapters.length,
          checkpoint: await readCheckpoint(context.root, book.book_id),
        },
        protocol: {
          discipline,
          id: protocolId,
          version: requestedSnapshot?.version ?? 1,
          hash: protocolHashValue,
          hash_short: protocolHashValue.slice(0, 12),
          source: protocolSource,
          text: protocol,
        },
        known_items_in_book: upstream,
        assignment: {
          steps: [
            '按协议逐节阅读；先定位问题意识，再处理概念与论证。',
            '用 hkb_note_save 至少保存 1 张 chapter_note；哲学类补 concept 卡，文学类补 close_reading 卡。',
            '每条实质判断都要带 evidence（book_id + chapter_id + pdf_page/anchor_snippet）。',
            '保存后运行 hkb_quality_check 验证来源可回查；通过后再把章节推进到 qa_passed。',
            ...linguisticAssignment,
          ],
          note: '不要把「读完摘要」当作读完本章；没有引文的位置就写 null，不要编页码。',
        },
        text: includeText ? (text ?? '').slice(0, maxChars) : null,
        text_available: text !== undefined && (text ?? '').trim() !== '',
        text_truncated: includeText && (text ?? '').length > maxChars,
        ocr_hint:
          text === undefined || (text ?? '').trim() === ''
            ? '本章没有可用正文（可能是扫描页）。先用 hkb_ocr_page 补齐，或带 allow_ocr 调用 hkb_chapter_read。'
            : null,
        schema_version: kb.schema_version,
      }
    }),
  })

  /* 7 -------------------------------------------------------- hkb_note_save */
  tools.push({
    name: 'hkb_note_save',
    description:
      '保存知识卡（concept 概念卡 / argument 论证卡 / close_reading 文本细读卡 / chapter_note 章节笔记）。校验必填小节与来源定位，写入 Markdown 文件并递增版本（历史版本保留）。同一标题重复保存会更新同一张卡而不是新建重复条目。可选把对应章节推进到指定状态。',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: Object.keys(CARD_TYPES), description: '卡片类型。' },
        title: { type: 'string', description: '规范名称（概念名 / 论证标题 / 细读对象 / 章节标题）。' },
        body: { type: 'string', description: 'Markdown 正文，必须包含该类型要求的 "## 小节"。' },
        id: { type: 'string', description: '显式指定 item_id（用于更新已有条目）。' },
        book_ids: { type: 'array', items: { type: 'string' } },
        chapter_ids: { type: 'array', items: { type: 'string' } },
        evidence: {
          type: 'array',
          description: '来源定位，至少一条。',
          items: {
            type: 'object',
            properties: {
              book_id: { type: 'string' },
              chapter_id: { type: 'string' },
              pdf_page: { type: 'integer' },
              printed_page: { type: 'string', description: '印刷页码；不可用时省略，不要编造。' },
              edition: { type: 'string', description: '该引文所在版本/印次（可选）。同一页号在不同版本是不同文字。' },
              anchor_snippet: { type: 'string', description: '逐字摘录的原文片段（≤200 字），用于回查。' },
            },
            required: ['book_id', 'chapter_id'],
          },
        },
        aliases: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        discipline: { type: 'object', description: '{ primary, secondary[] }' },
        claim_type: { type: 'string', description: '主张类型；不是主张就省略。' },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        confidence_reason: { type: 'string', description: '中/低置信度必须说明理由。' },
        scope_and_limits: { type: 'string' },
        review_status: { type: 'string', enum: ['pending', 'needs_review', 'passed'] },
        chapter_status: { type: 'string', enum: ['analyzed', 'needs_review', 'qa_passed'], description: '保存后同时推进该章节状态。' },
        epistemic_status: { type: 'string', enum: Object.keys(EPISTEMIC_STATUSES), description: '认识论状态（8 种之一）。undetermined_or_unclassifiable / not_assessable_from_current_material 必须写 uncertainty_reason。' },
        modality: { type: 'string', enum: Object.keys(MODALITIES), description: '命题模态。necessary 必须写 modality_basis。' },
        modality_basis: { type: 'string', description: '为什么是必然/普遍（强模态的依据）。' },
        uncertainty_reason: { type: 'string', description: '不确定或「区分不清」的具体原因：缺什么材料、哪两件事分不开。' },
        system_role: { type: 'string', description: '该知识在图式中的位置：基础假设 / 核心命题 / 解释机制 / 方法原则 / 边界条件。' },
        genealogical_status: { type: 'string', enum: [...GENEALOGICAL_STATUSES], description: '谱系状态：documented_direct（有一手文献）/ interpreted_history（学术史解释）/ hypothesis_unverified / similarity_only（仅为比较相似）。' },
        schema_memberships: { type: 'array', items: { type: 'string' }, description: '所属整体化图式 id。' },
        application_conditions: { type: 'string', description: '可迁移到何种问题、需满足什么条件、不可套用的边界。' },
        debates: { type: 'array', items: { type: 'string' }, description: '争议、批评与不同解释（每条一句，尽量注明提出者）。' },
        phenomenon_status: { type: 'string', enum: Object.keys(OBSERVATION_TYPES), description: '该条目的现象/观察来源：直接观察 / 当事人报告 / 测量 / 文本呈现 / 档案 / 模型生成 / 重建。' },
        evidence_basis: { type: 'string', description: '证据类型、来源质量、独立性、方法适切性，以及支持该判断的理由。' },
        counterevidence: { type: 'array', items: { type: 'string' }, description: '反证/反例（逐条）。' },
        alternative_explanations: { type: 'array', items: { type: 'string' }, description: '竞争解释（逐条）。' },
        epistemic_profile_id: { type: 'string', description: '本次判断所用的学科认识论配置。' },
        scope: { type: 'object', description: '{ time, place, population, level, conditions }：时间/地点/对象总体/分析层次/制度文化条件。' },
        root: { type: 'string' },
      },
      required: ['type', 'title', 'body', 'evidence'],
      additionalProperties: false,
    },
    output: jsonOutput('保存结果：item_id、版本、校验问题'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const result = await saveCard(
        { root: context.root, index: context.index, config: context.config },
        {
          id: context.args.id,
          type: context.args.type,
          title: context.args.title,
          body: context.args.body,
          book_ids: context.args.book_ids,
          chapter_ids: context.args.chapter_ids,
          evidence: context.args.evidence,
          aliases: context.args.aliases,
          tags: context.args.tags,
          discipline: context.args.discipline,
          claim_type: context.args.claim_type,
          confidence: context.args.confidence,
          confidence_reason: context.args.confidence_reason,
          scope_and_limits: context.args.scope_and_limits,
          review_status: context.args.review_status,
          epistemic_status: context.args.epistemic_status,
          modality: context.args.modality,
          modality_basis: context.args.modality_basis,
          uncertainty_reason: context.args.uncertainty_reason,
          system_role: context.args.system_role,
          genealogical_status: context.args.genealogical_status,
          schema_memberships: context.args.schema_memberships,
          application_conditions: context.args.application_conditions,
          debates: context.args.debates,
          phenomenon_status: context.args.phenomenon_status,
          evidence_basis: context.args.evidence_basis,
          counterevidence: context.args.counterevidence,
          alternative_explanations: context.args.alternative_explanations,
          epistemic_profile_id: context.args.epistemic_profile_id,
          scope: context.args.scope,
        },
      )
      if (context.args.chapter_status !== undefined && Array.isArray(context.args.book_ids) && Array.isArray(context.args.chapter_ids)) {
        const transitions = []
        const failures = []
        // `transitionChapter` reports `from: undefined` when the chapter is
        // missing; undefined is not valid JSON, so drop empty fields here.
        const clean = value => Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined))
        for (const bookId of context.args.book_ids) {
          for (const chapterId of context.args.chapter_ids) {
            const transition = clean(transitionChapter(context.index, bookId, chapterId, context.args.chapter_status))
            transitions.push({ book_id: bookId, chapter_id: chapterId, ...transition })
            // The state machine refuses illegal moves; dropping that silently made
            // the tool report success while the chapter never moved.
            if (transition.ok !== true) failures.push({ book_id: bookId, chapter_id: chapterId, ...transition })
          }
        }
        result.chapter_transitions = transitions
        if (failures.length > 0) {
          result.chapter_transition_failures = failures
          result.ok = false
          result.how_to = '章节状态机只允许 pending→reading→analyzed→needs_review/qa_passed 等合法转移；先满足前置状态再重试'
        }
        await persistProgress(context.root, context.index)
      }
      return result
    }),
  })

  /* 8 ---------------------------------------------------- hkb_knowledge_get */
  tools.push({
    name: 'hkb_knowledge_get',
    description: '按 item_id 读取一张知识卡（含结构化字段、正文、来源与版本历史）。只读。',
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        version: { type: 'integer', description: '读取某个历史版本而非当前版本。' },
        root: { type: 'string' },
      },
      required: ['item_id'],
      additionalProperties: false,
    },
    output: jsonOutput('知识卡内容'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const card = await getCard({ root: context.root, index: context.index }, context.args.item_id, { version: context.args.version })
      const versions = await listVersions(context.root, context.args.item_id)
      return { ok: true, card, versions }
    }),
  })

  /* 9 ------------------------------------------------- hkb_knowledge_search */
  tools.push({
    name: 'hkb_knowledge_search',
    description:
      '在知识库中检索：全文（中英文分词）+ 向量（Ollama bge-m3，可用时）+ 结构化过滤。返回片段与来源定位，供带证据回答。Ollama 不可用时自动跳过向量并在结果中标注。只读。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '自然语言问题或关键词。' },
        book_id: { type: 'string', description: '限定在某一本书内。' },
        type: { type: 'string', enum: Object.keys(CARD_TYPES), description: '只看某类知识卡。' },
        limit: { type: 'integer', description: '返回条数（默认 10，上限 40）。' },
        use_vector: { type: 'boolean', description: '是否使用向量召回（默认 true，Ollama 不可用时自动降级）。' },
        root: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: jsonOutput('检索命中片段与来源'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const limit = Math.min(40, Number.isSafeInteger(context.args.limit) ? Math.max(1, context.args.limit) : 10)
      const query = String(context.args.query ?? '').trim()
      if (query === '') throw new HkbError(CODES.BAD_ARGUMENT, 'query 不能为空')

      const { searchKnowledge } = await import('../search/hybrid.js')
      const search = await searchKnowledge({ root: context.root, index: context.index, config: context.config }, {
        query,
        limit,
        bookId: context.args.book_id,
        ownerKinds: context.args.type === undefined ? ['chapter', 'item'] : ['item'],
        type: context.args.type,
        useVector: context.args.use_vector !== false,
      })
      return {
        ok: true,
        query,
        backend: context.index.backend,
        vector: { available: search.vector.available, reason: search.vector.reason, contributed: search.vector.contributed },
        fusion: search.fusion,
        weights: search.weights,
        rerank: search.rerank,
        count: search.hits.length,
        hits: search.hits,
        filtered_by_type: typeof context.args.type === 'string' ? context.args.type : null,
      }
    }),
  })

  /* 9b ----------------------------------------------- hkb_linguistic_search */
  tools.push({
    name: 'hkb_linguistic_search',
    description:
      '按语言学注释类型检索：复用现有全文+向量混合检索找到候选卡片，再解析卡片正文里的版本化语言学注释，按 unit_type / mechanism / knowledge_kind 过滤，返回义项、隐喻映射、转喻、语用推断、框架等结构化单元与原文证据。相似度只作为「候选」理由，不生成同义、隐喻或谱系关系。只读。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '自然语言问题或表达（如「思想的深渊」「多义的『道』」）。' },
        unit_type: { type: 'string', enum: [...LINGUISTIC_FILTERS.unit_types], description: '只返回某一类语言学单元。' },
        mechanism: { type: 'string', enum: [...LINGUISTIC_FILTERS.mechanisms], description: '只返回某一类机制（literal / metaphor / metonymy / irony / other / undetermined）。' },
        knowledge_kind: { type: 'string', enum: [...LINGUISTIC_FILTERS.knowledge_kinds], description: '只返回某一认识论状态（观察/作者主张/理论模型/经验发现/Agent 推断/假设/争议/未知）。' },
        limit: { type: 'integer', description: '最多返回多少张候选卡片（1–20，默认 6）。' },
        use_vector: { type: 'boolean', description: '是否使用向量召回（默认 true；Ollama 不可用时自动降级并在结果中标注）。' },
        root: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: jsonOutput('语言学注释候选：卡片、单元、证据定位、召回理由与降级状态'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const query = String(context.args.query ?? '').trim()
      if (query === '') throw new HkbError(CODES.BAD_ARGUMENT, 'query 不能为空')
      const result = await recallLinguisticCandidates({ root: context.root, index: context.index, config: context.config }, {
        question: query,
        limit: Number.isSafeInteger(context.args.limit) ? context.args.limit : 6,
        unit_type: context.args.unit_type,
        mechanism: context.args.mechanism,
        knowledge_kind: context.args.knowledge_kind,
        useVector: context.args.use_vector !== false,
      })
      if (result.ok === false) {
        // A degraded retrieval is a structured result, not a stack trace; the caller
        // still gets the reason and an empty candidate list.
        return { ...result, tool: 'hkb_linguistic_search', read_only: true }
      }
      return { ...result, tool: 'hkb_linguistic_search', read_only: true }
    }),
  })

  /* 10 ---------------------------------------------------- hkb_source_trace */
  tools.push({
    name: 'hkb_source_trace',
    description:
      '来源追溯：把一张知识卡的每条 evidence 反向核回原书章节与页锚点，检查章节是否存在、页码是否落在该章区间、引文片段是否真的出现在正文里。只读。',
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['item_id'],
      additionalProperties: false,
    },
    output: jsonOutput('来源核对结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const card = await getCard({ root: context.root, index: context.index }, context.args.item_id)
      const mapCache = new Map()
      const results = []
      for (const evidence of card.meta.evidence ?? []) {
        if (!mapCache.has(evidence.book_id)) mapCache.set(evidence.book_id, await loadChapterMap(context.root, evidence.book_id))
        const check = await verifyEvidence(context.root, evidence, mapCache.get(evidence.book_id))
        const book = await loadBook(context.root, evidence.book_id, context.index)
        const entry = {
          evidence,
          status: check.status,
          detail: check.detail,
          book_title: book?.title ?? null,
          locator: `${evidence.book_id}/${evidence.chapter_id}` + (evidence.pdf_page === null || evidence.pdf_page === undefined ? '' : ` p.${evidence.pdf_page}`),
        }
        // A stale chapter id is a repairable state, not a dead end: report what it
        // became after the reparse and let the caller re-anchor deliberately.
        if (check.status === 'chapter_missing' || check.status === 'snippet_missing') {
          const remap = await resolveChapterRemap(context.root, evidence.book_id, evidence.chapter_id)
          if (remap.found) {
            entry.remap_candidates = remap.suggestions
            entry.how_to = '重挂锚点：把 evidence.chapter_id 改成候选之一并重新核对引文，再保存该卡'
          }
        }
        results.push(entry)
      }
      const verified = results.filter(result => result.status === 'verified').length
      return {
        ok: true,
        item_id: context.args.item_id,
        title: card.meta.title,
        total: results.length,
        verified,
        verdict: results.length > 0 && verified === results.length ? 'all_verified' : verified === 0 ? 'unverified' : 'partial',
        results,
      }
    }),
  })

  /* 11 ------------------------------------------------- hkb_relation_save */
  tools.push({
    name: 'hkb_relation_save',
    description:
      '记录两张知识卡之间的概念关系（非历史关系）：same_as（同指，两卡经裁决指同一概念但各自保留）、distinction（区分）、component_of（构成）、supports（支持）、compares_with（可比较）。每条关系必须给出理由与证据；same_as 表示同指而不是合并，合并只能走回收站并保留 merged_into。历史/谱系类关系（影响、继承、批判、借用）请用 hkb_genealogy，那里要求 E1–E5 证据等级。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起点 item_id。' },
        to: { type: 'string', description: '终点 item_id。' },
        type: { type: 'string', enum: ['same_as', 'distinction', 'component_of', 'supports', 'compares_with'] },
        note: { type: 'string', description: '为什么这两者是这样的关系（必须说明逻辑，而不是「相关」）。' },
        evidence: { type: 'array', items: { type: 'object' }, description: '至少一条来源依据。' },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        root: { type: 'string' },
      },
      required: ['from', 'to', 'type', 'evidence'],
      additionalProperties: false,
    },
    output: jsonOutput('关系记录结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const from = context.index.getItem(context.args.from)
      const to = context.index.getItem(context.args.to)
      if (from === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `未知 item: ${context.args.from}`)
      if (to === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `未知 item: ${context.args.to}`)
      const relation = await saveRelation(
        { root: context.root, index: context.index },
        {
          from: context.args.from,
          to: context.args.to,
          type: context.args.type,
          note: context.args.note,
          evidence: context.args.evidence,
          confidence: context.args.confidence,
        },
      )
      return { ok: true, relation }
    }),
  })

  /* 12 ---------------------------------------------------- hkb_quality_check */
  tools.push({
    name: 'hkb_quality_check',
    description:
      '质量审查。给 item_id 时审查知识卡（必填小节 + 来源可回查性）；给 book_id + chapter_id 时审查章节（正文是否可用、是否有知识卡、页码是否可用）。给出问题清单与结论 pass / needs_review / fail。不通过时会进入待复核队列。',
    parameters: {
      type: 'object',
      properties: {
        item_id: { type: 'string' },
        book_id: { type: 'string' },
        chapter_id: { type: 'string' },
        promote: { type: 'boolean', description: '结论为 pass 时，是否把知识卡/章节推进到通过状态（默认 false，需显式要求）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('质量审查报告'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      if (typeof context.args.item_id === 'string' && context.args.item_id !== '') {
        const report = await reviewCard({ root: context.root, index: context.index }, context.args.item_id)
        if (report.verdict !== 'pass') {
          await pushReviewQueue(context.root, {
            item_id: context.args.item_id,
            type: report.type,
            title: report.title,
            reason: report.problems[0] ?? 'quality check not passed',
            errors: report.problems,
            queued_at: new Date().toISOString(),
          })
        } else {
          await removeFromReviewQueue(context.root, context.args.item_id)
        }
        if (context.args.promote === true && report.verdict === 'pass') {
          const card = await getCard({ root: context.root, index: context.index }, context.args.item_id)
          const transitions = []
          const skipped = []
          for (const bookId of card.meta.book_ids ?? []) {
            for (const chapterId of card.meta.chapter_ids ?? []) {
              const chapter = context.index.listChapters(bookId).find(entry => entry.chapter_id === chapterId)
              if (chapter === undefined) {
                skipped.push({ chapter_id: chapterId, reason: 'chapter not found in the index' })
                continue
              }
              if (chapter.status === 'qa_passed') {
                skipped.push({ chapter_id: chapterId, reason: 'already qa_passed' })
                continue
              }
              // The state machine only allows analyzed → qa_passed. A chapter that
              // is still `reading` must be moved to `analyzed` first (hkb_note_save
              // with chapter_status), so say so instead of silently doing nothing.
              if (chapter.status !== 'analyzed') {
                skipped.push({
                  chapter_id: chapterId,
                  reason: `chapter is "${chapter.status}", not "analyzed"`,
                  how_to: 'first call hkb_note_save with chapter_status: "analyzed", then run this check again',
                })
                continue
              }
              transitions.push(transitionChapter(context.index, bookId, chapterId, 'qa_passed'))
            }
          }
          report.chapter_transitions = transitions
          report.chapter_transitions_skipped = skipped
          if (transitions.length > 0) await persistProgress(context.root, context.index)
        }
        return { ok: report.verdict !== 'fail', passed: report.verdict === 'pass', ...report }
      }
      if (typeof context.args.book_id === 'string' && typeof context.args.chapter_id === 'string') {
        const report = await reviewChapter({ root: context.root, index: context.index }, context.args.book_id, context.args.chapter_id)
        if (context.args.promote === true && report.verdict === 'pass') {
          const chapter = context.index.listChapters(context.args.book_id).find(entry => entry.chapter_id === context.args.chapter_id)
          if (chapter !== undefined) {
            report.transition = transitionChapter(context.index, context.args.book_id, context.args.chapter_id, 'qa_passed')
            await persistProgress(context.root, context.index)
          }
        }
        return { ok: report.verdict !== 'fail', passed: report.verdict === 'pass', ...report }
      }
      throw new HkbError(CODES.BAD_ARGUMENT, '需要 item_id，或 book_id + chapter_id')
    }),
  })

  /* 13 ----------------------------------------------------- hkb_review_queue */
  tools.push({
    name: 'hkb_review_queue',
    description: '待复核队列：列出、取下一个、或标记已解决。用于把没通过质量检查的条目集中处理，而不是散落在会话里。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'next', 'resolve'], description: 'list 列出，next 取一个，resolve 移除。' },
        item_id: { type: 'string', description: 'resolve 时必填。' },
        limit: { type: 'integer' },
        root: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: jsonOutput('复核队列内容'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const entries = await listReviewQueue(context.root)
      if (context.args.action === 'resolve') {
        if (typeof context.args.item_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'resolve 需要 item_id')
        const remaining = await removeFromReviewQueue(context.root, context.args.item_id)
        return { ok: true, resolved: context.args.item_id, remaining }
      }
      const limit = Math.min(200, Number.isSafeInteger(context.args.limit) ? Math.max(1, context.args.limit) : 20)
      if (context.args.action === 'next') {
        return entries.length === 0 ? { ok: true, next: null, remaining: 0 } : { ok: true, next: entries[0], remaining: entries.length }
      }
      return { ok: true, count: entries.length, entries: entries.slice(0, limit) }
    }),
  })

  /* 14 ------------------------------------------------------------ hkb_status */
  tools.push({
    name: 'hkb_status',
    description: '知识库总览：书籍数、章节状态分布、完成度、知识条目数（按类型与审核状态）、关系数、索引用法、Ollama/OCR 能力状态、授权台账、最近的导入与质量报告。完成度按章节状态计算，不按摘要数量估算。',
    parameters: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: '只看一本书。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('知识库状态'),
    execute: run(plugin, async context => {
      const kb = await requireBase(context.root)
      const covered = coverage(context.index, context.args.book_id)
      const { describeLearningRoute } = await import('../learn/model-route.js')
      return {
        ok: true,
        root: context.root,
        root_canonical: boundRoot()?.canonical ?? context.root,
        root_source: boundRoot()?.source ?? null,
        kb_id: kb.kb_id,
        index_backend: context.index.backend,
        store: storeSummary(context),
        progress: covered,
        learning: {
          max_workers: Number.isSafeInteger(context.config?.learning?.maxWorkers) ? context.config.learning.maxWorkers : 4,
          max_workers_range: [1, 6],
          // "Which model will learn" must be inspectable, not guesswork: this is the
          // same resolver the learning tools use, so the answer here is the truth.
          model_route: await describeLearningRoute({ root: context.root, config: context.config, llm: context.llm }),
          note: 'max_workers 只限制并发模型调用；知识库写入始终经由单一写入通道',
        },
        review_queue: (await listReviewQueue(context.root)).length,
        capabilities: await probeCapabilities(plugin, context.root, context.index),
        grants: await listGrants(context.root),
        exports: await listArchives(context.root),
      }
    }),
  })

  /* 15 ---------------------------------------------------------- hkb_ocr_page */
  tools.push({
    name: 'hkb_ocr_page',
    description:
      '对一页做本地 OCR（Windows 渲染 + Windows 识别），并缓存结果。页面在本地处理，图像不出本机。可用 correct=true 时，仅当该页命中本地可疑规则才送 DeepSeek 做纯文本校正（受每批页数与每日 token 预算限制）。返回原文、可疑原因、是否校正与校正结果。',
    parameters: {
      type: 'object',
      properties: {
        book_id: { type: 'string' },
        page: { type: 'integer', description: 'PDF 页序（1 基）。' },
        correct: { type: 'boolean', description: '是否允许在可疑页上调用模型校正（默认 false）。首次使用需要用户明确同意，并用 grant=true 记账。' },
        grant: { type: 'boolean', description: '用户已明确同意在该作用域内启用模型校正时传 true，记录授权台账。作用域（知识库 + 模型路由）变化后需重新确认。' },
        force: { type: 'boolean', description: '忽略缓存重新识别。' },
        lang: { type: 'string', description: 'OCR 语言，默认取配置第一项（zh-Hans-CN）。' },
        dpi: { type: 'integer' },
        root: { type: 'string' },
      },
      required: ['book_id', 'page'],
      additionalProperties: false,
    },
    output: jsonOutput('单页 OCR 结果'),
    execute: run(plugin, async context => {
      const kb = await requireBase(context.root)
      if (context.args.correct === true) {
        const scope = {
          kb_id: kb.kb_id,
          route: `${context.config.correction.provider}/${context.config.correction.model}`,
        }
        const existing = await getGrant(context.root, 'ocr_correction', scope)
        if (!existing.granted) {
          if (context.args.grant === true) {
            await setGrant(context.root, 'ocr_correction', scope, '用户同意在本地 OCR 可疑页上调用模型做纯文本校正')
          } else {
            return {
              ok: false,
              code: CODES.GRANT_REQUIRED,
              message: '模型校正属于外发调用：需要用户明确同意后才记账启用。',
              scope,
              how_to: [
                '向用户说明：只有命中本地可疑规则的页面上传 OCR 文本（不含图像），受每批页数与每日 token 预算限制。',
                '用户同意后，带 grant: true 再次调用本工具。',
                '撤销授权：hkb_init 传 revoke_grant: "ocr_correction"。',
              ],
              grant_recorded_for_other_scope: existing.entry?.scope ?? null,
              reason: existing.reason ?? null,
            }
          }
        }
      }
      // Prefer the embedded text layer when the page has one: OCR is for pages
      // that lost their text, and re-recognising clean digital text only adds
      // errors plus a second of work. `force` bypasses this on purpose.
      if (context.args.force !== true) {
        const book = await loadBook(context.root, context.args.book_id, context.index)
        const textLayer = await textLayerOfPage(book, context.args.page).catch(() => undefined)
        if (textLayer !== undefined && textLayer.chars > 0) {
          return {
            ok: true,
            book_id: context.args.book_id,
            page: context.args.page,
            text_layer_present: true,
            text_layer_chars: textLayer.chars,
            note: '该页自带文字层，已优先使用文字层而不是 OCR。需要强制重新识别请传 force: true。',
            suspect: false,
            original_text: textLayer.text,
          }
        }
      }
      const artifact = await ocrPage(
        { root: context.root, config: context.config, llm: context.llm },
        {
          bookId: context.args.book_id,
          page: context.args.page,
          correct: context.args.correct === true ? true : false,
          force: context.args.force === true,
          lang: context.args.lang,
          dpi: context.args.dpi,
        },
      )
      return {
        ok: true,
        book_id: artifact.book_id,
        page: artifact.page,
        lang: artifact.lang,
        char_count: artifact.char_count,
        suspect: artifact.suspect,
        suspect_reasons: artifact.suspect_reasons,
        cached: artifact.cached === true,
        corrected: artifact.corrected ?? null,
        corrected_model: artifact.corrected_model ?? null,
        correction_skipped: artifact.correction_skipped ?? null,
        correction_usage: artifact.correction_usage ?? null,
        original_text: artifact.original,
      }
    }),
  })

  /* 16 ------------------------------------------------------------ hkb_export */
  tools.push({
    name: 'hkb_export',
    description:
      '生成可迁移知识库包（ZIP，开放格式，含 manifest 与逐文件 SHA-256），写入后自动回读校验。默认 knowledge_only（不含原书）；full_archive 需显式 include_originals=true。导出时剥离授权台账与设备本地路径，并按凭据模式扫描剔除敏感文件。action=verify 可只校验已有包而不导出。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['export', 'verify', 'list'], description: '默认 export。' },
        profile: { type: 'string', enum: ['knowledge_only', 'full_archive'] },
        include_originals: { type: 'boolean', description: 'full_archive 时是否复制原始书籍文件（体积大、含版权材料，需明确确认）。' },
        output_dir: { type: 'string', description: '输出目录（默认知识库内 exports/）。' },
        archive: { type: 'string', description: 'action=verify 时要校验的包路径。' },
        dry_run: { type: 'boolean', description: '只报告将包含哪些文件，不写盘。' },
        grant: { type: 'boolean', description: '包含原始书籍属于可能含版权材料的外发风险操作：用户明确同意后传 true 记账。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('导出/校验结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      if (context.args.action === 'list') {
        return { ok: true, archives: await listArchives(context.root) }
      }
      if (context.args.action === 'verify') {
        if (typeof context.args.archive !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'action=verify 需要 archive 路径')
        const result = await verifyArchive(context.args.archive)
        return { ok: result.ok, verification: result }
      }
      if (context.args.profile === 'full_archive' && context.args.include_originals === true && context.args.dry_run !== true) {
        const kb = await requireBase(context.root)
        const scope = { kb_id: kb.kb_id, action: 'export-originals' }
        const existing = await getGrant(context.root, 'export_originals', scope)
        if (!existing.granted) {
          if (context.args.grant === true) {
            await setGrant(context.root, 'export_originals', scope, '用户同意导出包包含原始书籍文件')
          } else {
            return {
              ok: false,
              code: CODES.GRANT_REQUIRED,
              message: '完整归档包含原始书籍文件（可能含版权材料）。需要用户明确同意后才记账。',
              scope,
              how_to: ['先向用户展示将包含的文件清单与总体积。', '用户同意后，带 grant: true 再次调用。', '撤销授权：hkb_init 传 revoke_grant: "export_originals"。'],
              reason: existing.reason ?? null,
            }
          }
        }
      }
      const report = await exportKnowledgeBase(
        { root: context.root, index: context.index, config: context.config },
        {
          profile: context.args.profile,
          includeOriginals: context.args.include_originals === true,
          outputDir: context.args.output_dir,
          dryRun: context.args.dry_run === true,
        },
      )
      return report    }),
  })

  /* 17 ------------------------------------------------------------ hkb_import */
  tools.push({
    name: 'hkb_import',
    description:
      '导入迁移包（ZIP）：preview 只检查兼容性与冲突不写盘；restore 把包恢复到一个新知识库并重建索引；merge 把包合并进现有知识库。合并时内容不同的文件一律报告冲突、保留目标版本、把归档版本另存，不静默覆盖。action=list 列出历史导入报告。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['preview', 'restore', 'merge', 'list'], description: '默认 preview。' },
        archive: { type: 'string', description: '迁移包路径（preview/restore/merge 必填）。' },
        mode: { type: 'string', enum: ['new', 'merge'], description: 'restore 等价于 mode=new；合并请用 action=merge。' },
        embed: { type: 'boolean', description: '导入后是否为重建的索引补算向量（需要 Ollama，默认 false）。' },
        root: { type: 'string', description: '目标知识库根目录（restore 时应为空目录）。' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('导入/预览/冲突报告'),
    execute: run(plugin, async context => {
      const action = context.args.action ?? 'preview'
      if (action === 'list') {
        await requireBase(context.root)
        return { ok: true, reports: await listImportReports(context.root) }
      }
      if (typeof context.args.archive !== 'string' || context.args.archive === '') {
        throw new HkbError(CODES.BAD_ARGUMENT, 'archive 参数必须给出迁移包路径')
      }
      if (action === 'preview') {
        const preview = await previewArchive(context.args.archive, { root: context.root })
        return preview
      }
      const actionMode = action === 'merge' ? 'merge' : 'new'
      // `mode` is declared in the schema: honour it or refuse, but never ignore it.
      if (context.args.mode !== undefined && context.args.mode !== actionMode) {
        throw new HkbError(CODES.BAD_ARGUMENT, `mode 与 action 不一致：action=${action} 隐含 mode=${actionMode}，收到 mode=${context.args.mode}`, {
          how_to: `用 action="${actionMode === 'merge' ? 'merge' : 'restore'}"，或删掉 mode 参数`,
        })
      }
      const mode = actionMode
      const report = await importArchive(
        { root: context.root, index: context.index, config: context.config },
        { archive: context.args.archive, mode, embed: context.args.embed === true },
      )
      return report
    }),
  })

  /* 18 -------------------------------------------------- hkb_concept_compare */
  tools.push({
    name: 'hkb_concept_compare',
    description:
      '跨书概念对比：对同一术语，分别取每本书的概念卡字段与原文片段（带页码锚点）并排呈现，给出比较维度与不可互换之处。不做概念同一性判定，不生成合并定义——术语相同不等于概念相同。只读。',
    parameters: {
      type: 'object',
      properties: {
        term: { type: 'string', description: '要比较的术语（可用原文词或别名）。' },
        book_ids: { type: 'array', items: { type: 'string' }, description: '限定参与比较的书；省略则全库。' },
        passages_per_book: { type: 'integer', description: '每本书返回多少段原文（默认 3）。' },
        root: { type: 'string' },
      },
      required: ['term'],
      additionalProperties: false,
    },
    output: jsonOutput('逐书概念材料与比较维度'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      return compareConcept(
        { root: context.root, index: context.index, config: context.config },
        {
          term: context.args.term,
          bookIds: context.args.book_ids,
          passagesPerBook: context.args.passages_per_book,
        },
      )
    }),
  })

  /* 19 ------------------------------------------------------ hkb_schema_build */
  tools.push({
    name: 'hkb_schema_build',
    description:
      '创建或演化一份整体化观念图式（Integrated Ideational Schema）：分层结构 + 关键关系 + 竞争观点 + 反例 + 开放问题。保存前执行十项质量校验（覆盖度/结构性/解释力/历史准确/语境准确/多元性/边界/可追溯/可修订/可调用），未通过不落盘。更新已有图式必须给出 change_reason，版本历史不可覆盖。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '图式名称。' },
        schema_id: { type: 'string', description: '更新已有图式时给出；新建省略。' },
        change_reason: { type: 'string', description: '更新已存在图式时必填：为什么改、依据是什么。' },
        status: { type: 'string', enum: ['draft', 'under_review', 'validated_for_scope', 'contested'], description: '默认 draft。validated_for_scope 只在明确范围内通过校验时使用。' },
        scope: {
          type: 'object',
          description: '适用范围与材料。',
          properties: {
            question: { type: 'string', description: '这组思想围绕的核心问题（必填）。' },
            materials: { type: 'array', items: { type: 'string' }, description: 'book_id 列表（必填，至少 1 本，2 本以上才有跨文本意义）。' },
            disciplines: { type: 'array', items: { type: 'string' } },
            time_range: { type: 'string' },
            coverage_note: { type: 'string', description: '材料清单的代表性边界：漏了哪些、为什么。' },
            agreement_note: { type: 'string', description: '仅当材料确实无分歧时填写：说明依据。缺省且无竞争观点时，多材料图式会被判为抹平分歧。' },
          },
          required: ['question', 'materials'],
        },
        retrieval_keywords: { type: 'array', items: { type: 'string' }, description: '用于问题路由的关键词，缺失会导致调错图式。' },
        layers: {
          type: 'object',
          description: `分层内容。允许的键：${SCHEMA_LAYERS.map(layer => layer.id).join(' / ')}。每个键是数组，元素为 { text, title?, item_ids?, claim_ids?, evidence? } 或纯字符串（claim_ids 指向 hkb_epistemic 记录的主张，节点命题据此带认识论状态）。必需层：problematic / concepts / application_boundary。`,
        },
        key_relations: {
          type: 'array',
          description: '关键关系。每条必须有 from / to / type / why（≥20 字说明为什么成立）/ evidence。允许类型：defines, component_of, entails, presupposes, contrasts_with, complementary_to, explains, conditions, mechanism_of, feedback_with, comparable_with。谱系类关系请走 hkb_genealogy。',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              type: { type: 'string' },
              why: { type: 'string' },
              status: { type: 'string', enum: ['supported', 'contested', 'hypothesized', 'undetermined'] },
              evidence: { type: 'array', items: { type: 'object' } },
              boundary: { type: 'string' },
            },
            required: ['from', 'to', 'type', 'why'],
          },
        },
        competing_views: {
          type: 'array',
          description: '竞争观点与不可通约之处。材料来自多位作者时必须给出，否则校验判为抹平分歧。',
          items: {
            type: 'object',
            properties: {
              view: { type: 'string' },
              held_by: { type: 'array', items: { type: 'string' } },
              why_incompatible: { type: 'string' },
              evidence: { type: 'array', items: { type: 'object' } },
            },
            required: ['view'],
          },
        },
        counterexamples: { type: 'array', items: { type: 'object' } },
        open_questions: { type: 'array', items: { type: 'string' } },
        force: { type: 'boolean', description: '校验未通过也要存为草稿时传 true（仍会带未通过标记，不能标 validated_for_scope）。' },
        root: { type: 'string' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: jsonOutput('图式保存结果与十项校验明细'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      return buildSchema({ root: context.root, index: context.index }, context.args, { force: context.args.force === true })
    }),
  })

  /* 20 -------------------------------------------------------- hkb_schema_get */
  tools.push({
    name: 'hkb_schema_get',
    description: '读取整体化观念图式：不给 schema_id 时列出全部摘要；给出时返回完整结构、版本历史与校验状态。只读。',
    parameters: {
      type: 'object',
      properties: {
        schema_id: { type: 'string' },
        include_history: { type: 'boolean', description: '是否附带版本历史（默认 true）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('图式内容或清单'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      if (typeof context.args.schema_id !== 'string' || context.args.schema_id === '') {
        return { ok: true, schemas: await listSchemas(context.root) }
      }
      const schema = await getSchema(context.root, context.args.schema_id)
      if (schema === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个图式：${context.args.schema_id}`)
      const history = context.args.include_history === false ? undefined : await schemaHistory(context.root, context.args.schema_id)
      return { ok: true, schema, history }
    }),
  })

  /* 21 --------------------------------------------------- hkb_schema_validate */
  tools.push({
    name: 'hkb_schema_validate',
    description: '对已保存的图式重新执行十项质量校验（不改动文件），返回按维度分组的错误与警告。用于修书后复查、或多份图式之间比较严格程度。',
    parameters: {
      type: 'object',
      properties: {
        schema_id: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['schema_id'],
      additionalProperties: false,
    },
    output: jsonOutput('十项维度校验结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const schema = await getSchema(context.root, context.args.schema_id)
      if (schema === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个图式：${context.args.schema_id}`)
      const items = new Map(context.index.listItems({}).map(item => [item.id, item]))
      const books = new Map(context.index.listBooks().map(book => [book.book_id, book]))
      const { readJsonl } = await import('../core/fsx.js')
      const genealogyEdges = await readJsonl(layout(context.root).genealogy)
      const { loadActiveStrategy } = await import('../meta/strategy.js')
      const activeStrategy = await loadActiveStrategy(context.root)
      const { listClaims } = await import('../epistemic/store.js')
      const claims = new Map((await listClaims(context.root, {})).map(claim => [claim.claim_id, claim]))
      const validation = validateSchema(schema, { items, books, genealogyIds: new Set(genealogyEdges.map(edge => edge.edge_id)), strategy: activeStrategy.strategy, claims })
      return { ok: validation.ok, schema_id: schema.schema_id, version: schema.version, status: schema.status, strategy_version: activeStrategy.strategy.version, ...validation }
    }),
  })

  /* 22 -------------------------------------------------------- hkb_genealogy */
  tools.push({
    name: 'hkb_genealogy',
    description:
      '思想谱系：登记带证据等级（E1–E5）的谱系边，或沿谱系追溯。硬规则：E5「仅相似」只能建立比较边，不能写 influenced_by 等影响关系；E1 需原始文本定位，E3 需记录二手研究者。用于区分影响、继承、批判、借用与平行发展。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'trace', 'list'], description: '默认 list。' },
        from: { type: 'string', description: 'add 时必填：起点节点（book_id / 知识卡 id / author:某人 / text:作品名）。' },
        to: { type: 'string', description: 'add 时必填：终点节点。' },
        type: { type: 'string', description: `关系类型。影响类：${INFLUENCE_TYPES.join(', ')}；比较类：${COMPARISON_TYPES.join(', ')}` },
        evidence_grade: { type: 'string', enum: Object.keys(EVIDENCE_GRADES), description: `证据等级：${Object.entries(EVIDENCE_GRADES).map(([key, value]) => `${key}（${value}）`).join('；')}` },
        note: { type: 'string', description: '为什么存在这条关系（E4/E5 必填且 ≥20 字）。' },
        evidence: { type: 'array', items: { type: 'object' }, description: 'E1 需含 book_id + 章节/页码/引文；E2 至少一条。' },
        secondary_source: { type: 'string', description: 'E3 必填：二手研究者与出处。' },
        time_range: { type: 'string' },
        contested: { type: 'boolean', description: '研究者对来源存在争论时标 true，保留争议而不是替人挑一个。' },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        node: { type: 'string', description: 'trace 时必填：要追溯的节点。' },
        direction: { type: 'string', enum: ['upstream', 'downstream', 'both'], description: 'trace 方向：upstream=来源，downstream=后继。' },
        depth: { type: 'integer', description: 'trace 深度（1–4，默认 2）。' },
        grade: { type: 'string', description: 'list 时按证据等级过滤。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('谱系边或谱系路径'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const action = context.args.action ?? 'list'
      if (action === 'add') {
        return addEdge({ root: context.root, index: context.index }, context.args)
      }
      if (action === 'trace') {
        if (typeof context.args.node !== 'string' || context.args.node === '') {
          throw new HkbError(CODES.BAD_ARGUMENT, 'trace 需要 node')
        }
        return { ok: true, ...(await traceEdges(context.root, context.args)), grade_legend: EVIDENCE_GRADES }
      }
      const edges = await listEdges(context.root, context.args)
      return { ok: true, count: edges.length, edges, grade_legend: EVIDENCE_GRADES }
    }),
  })

  /* 23 ---------------------------------------------------- hkb_context_packet */
  tools.push({
    name: 'hkb_context_packet',
    description:
      '按问题编译「图式上下文包」：识别问题类型 → 路由到合适图式 → 抽取相关层级与关键关系 → 扩展谱系路径 → 扫描冲突与低置信节点 → 按字符预算组装。只取所需切片，不做全库倾倒；返回选取理由、被排除的候选与因预算被截断的内容。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要研究/解释/比较/应用的问题。' },
        task_type: {
          type: 'string',
          enum: [
            'explanation', 'comparison', 'genealogy', 'interpretation', 'research_design', 'application',
            // Linguistics task routing (maps onto the existing ten layers only).
            'linguistic_analysis', 'sense_disambiguation', 'frame_analysis',
            'metaphor_metonymy_analysis', 'pragmatic_analysis', 'discourse_analysis',
          ],
          description: '省略则按问题措辞推断；linguistics 专项任务只改变既有十层的检索优先级，不新增图式层。',
        },
        disciplines: { type: 'array', items: { type: 'string' }, description: '限定学科。' },
        schema_ids: { type: 'array', items: { type: 'string' }, description: '限定只在这些图式里选。' },
        max_schemas: { type: 'integer', description: '最多选几个图式（默认 2）。' },
        max_chars: { type: 'integer', description: '上下文预算（默认 12000 字符）。' },
        persist: { type: 'boolean', description: '是否把上下文包存到 knowledge/context-packets/（默认 true）。' },
        root: { type: 'string' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: jsonOutput('图式上下文包'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      return compilePacket(
        { root: context.root, index: context.index, config: context.config },
        {
          question: context.args.question,
          task_type: context.args.task_type,
          disciplines: context.args.disciplines,
          schema_ids: context.args.schema_ids,
          max_schemas: context.args.max_schemas,
          max_chars: context.args.max_chars,
          persist: context.args.persist,
        },
      )
    }),
  })

  /* 24 --------------------------------------------------------- hkb_epistemic */
  tools.push({
    name: 'hkb_epistemic',
    description:
      '学科化认识论辨析：把「观察/现象」与「主张」分开记录，按学科配置判断主张类型、证据是否够格、模态与认识论状态。强制区分相关与因果、模型与现实、描述与规范；证据不足时必须写「区分不清/尚不能判定」并进不确定性登记簿。含学科配置查询与用户覆盖（须写理由）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['profiles', 'profile', 'override', 'observation_add', 'observation_list', 'claim_add', 'claim_get', 'claim_list', 'uncertainty', 'conflict_scan'],
          description: '默认 profiles。',
        },
        discipline: { type: 'string', description: '学科名或 profile_id（philosophy / history / sociology / economics / literature / interdisciplinary）。' },
        patch: { type: 'object', description: 'override 时必填：要改的字段，如 { checklist: [...] }。' },
        reason: { type: 'string', description: 'override 时必填：为什么覆盖学科默认配置。' },
        observation_type: { type: 'string', enum: Object.keys(OBSERVATION_TYPES), description: `${Object.entries(OBSERVATION_TYPES).map(([key, value]) => `${key}=${value}`).join('；')}` },
        description: { type: 'string', description: 'observation_add：忠实描述看到了什么，不要混入因果解释。' },
        source_ref: { type: 'object', description: 'observation_add：出处（book_id/chapter_id/snippet 或档案/数据来源）。' },
        time_place_scope: { type: 'string' },
        collection_method: { type: 'string' },
        reliability_notes: { type: 'string' },
        claim_text: { type: 'string', description: 'claim_add：可单独评估的一条主张。' },
        claim_type: { type: 'string', enum: Object.keys(CLAIM_TYPES), description: Object.entries(CLAIM_TYPES).map(([key, value]) => `${key}=${value.label}`).join('；') },
        speaker_status: { type: 'string', enum: Object.keys(SPEAKER_STATUSES), description: '谁在说：作者明确主张 / 转述他人 / 文本隐含 / 系统推论 / 用户提出。' },
        epistemic_status: { type: 'string', enum: Object.keys(EPISTEMIC_STATUSES), description: Object.entries(EPISTEMIC_STATUSES).map(([key, value]) => `${key}=${value}`).join('；') },
        modality: { type: 'string', enum: Object.keys(MODALITIES), description: '命题模态。标 necessary 必须给 modality_basis。' },
        modality_basis: { type: 'string' },
        scope: { type: 'object', description: '适用范围：时间、地点、对象、制度、分析层次。' },
        assessment_basis: { type: 'string', description: '标 supported/contradicted 时必填：凭什么在这个范围内成立。' },
        uncertainty_reason: { type: 'string', description: '标「区分不清/尚不能判定」时必填：缺什么证据或澄清。' },
        phenomenon_links: { type: 'array', items: { type: 'string' } },
        observation_links: { type: 'array', items: { type: 'string' }, description: '关联的观察记录 id。' },
        evidence_links: { type: 'array', items: { type: 'object' }, description: '支持证据（该方法需要的证据类型见 profile）。' },
        counterevidence_links: { type: 'array', items: { type: 'object' } },
        alternative_explanations: { type: 'array', items: { type: 'string' } },
        derived_from_claim_ids: { type: 'array', items: { type: 'string' }, description: '本主张从哪些既有主张推出（用于拦截「相关→因果」这类升格）。' },
        inference_chain: { type: 'string', description: '材料到结论的显式推论摘要（不是隐藏思维链）。' },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        confidence_reason: { type: 'string' },
        claim_id: { type: 'string', description: '更新已有主张时给出。' },
        change_reason: { type: 'string', description: '改动已有主张的状态/内容时必填。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('认识论记录、校验问题或冲突扫描结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const action = context.args.action ?? 'profiles'
      if (action === 'profiles') {
        return {
          ok: true,
          profiles: listProfiles(),
          claim_types: CLAIM_TYPES,
          epistemic_statuses: EPISTEMIC_STATUSES,
          modalities: MODALITIES,
          observation_types: OBSERVATION_TYPES,
          speaker_statuses: SPEAKER_STATUSES,
        }
      }
      if (action === 'profile') {
        const { profile, overridden, override } = await effectiveProfile(context.root, context.args.discipline)
        return { ok: true, profile, overridden, override }
      }
      if (action === 'override') {
        return setOverride({ root: context.root }, context.args)
      }
      if (action === 'observation_add') {
        return addObservation({ root: context.root, index: context.index }, context.args)
      }
      if (action === 'observation_list') {
        return { ok: true, observations: await listObservations(context.root) }
      }
      if (action === 'claim_add') {
        return saveClaim({ root: context.root, index: context.index }, context.args)
      }
      if (action === 'claim_get') {
        if (typeof context.args.claim_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'claim_get 需要 claim_id')
        const claim = await getClaim(context.root, context.args.claim_id)
        if (claim === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这条主张：${context.args.claim_id}`)
        return { ok: true, claim }
      }
      if (action === 'claim_list') {
        const claims = await listClaims(context.root, context.args)
        return { ok: true, count: claims.length, claims }
      }
      if (action === 'uncertainty') {
        return { ok: true, entries: await listUncertainty(context.root) }
      }
      return conflictScan(context.root)
    }),
  })

  /* 25 ---------------------------------------------------------- hkb_practice */
  tools.push({
    name: 'hkb_practice',
    description:
      '理论应用与实践迁移实验室：按 frame → fit → design → log → review 推进一个实践案例。强制先界定问题与情境、至少评估两个候选理论（含替代解释）、指出适配不匹配处、分离机制假设与规范关切、给出伦理风险与验证方式。禁止把规范论证伪装成经验事实、把文学作品当社会样本、把模型结论无条件推广。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...STAGES, 'get', 'list', 'checklist'], description: '默认 list。frame/fit/design/log/review 为推进阶段。' },
        case_id: { type: 'string', description: '已有案例 id；新建省略。' },
        note: { type: 'string' },
        source_note: { type: 'string', description: '资料来源与使用权限说明。' },
        frame: {
          type: 'object',
          description: '问题框定。必填：problem / phenomena / mechanism_hypothesis / normative_concerns / context / user_goal。',
          properties: {
            problem: { type: 'string' },
            phenomena: { type: 'string' },
            mechanism_hypothesis: { type: 'string' },
            normative_concerns: { type: 'string' },
            context: { type: 'string' },
            user_goal: { type: 'string' },
            claim_ids: { type: 'array', items: { type: 'string' }, description: '本案例要运用的主张 id（clm_…）。填了就会与认识论评估挂钩；写错会被拒绝。' },
          },
        },
        fit: {
          type: 'object',
          description: '理论适配。必填：candidates（≥2，其中一个 role:"alternative"）/ selected / mismatch。',
          properties: {
            candidates: { type: 'array', items: { type: 'object' } },
            selected: { type: 'object', description: '含 discipline 列表，用于学科机械套用检查。' },
            mismatch: { type: 'string' },
          },
        },
        design: {
          type: 'object',
          description: '设计。必填：concept_mapping / mechanism_map / methods / assumptions / ethics / verification。',
          properties: {
            concept_mapping: { type: 'string' },
            mechanism_map: { type: 'string' },
            methods: { type: 'string' },
            assumptions: { type: 'string' },
            ethics: { type: 'string' },
            verification: { type: 'string' },
            claim_ids: { type: 'array', items: { type: 'string' }, description: '设计中实际运用的主张 id（clm_…）：复核会检查它存在，并在缺失时提示应用与认识论脱钩。' },
          },
        },
        log: {
          type: 'object',
          description: '反馈记录。必填：observed / counterexamples / feedback / ethics_notes。',
          properties: {
            observed: { type: 'string' },
            counterexamples: { type: 'string' },
            feedback: { type: 'string' },
            ethics_notes: { type: 'string' },
          },
        },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('实践案例状态、校验问题或复核结论'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const action = context.args.action ?? 'list'
      if (action === 'list') return { ok: true, cases: await listCases(context.root) }
      if (action === 'checklist') return { ok: true, misuse_rules: misuseChecklist(), stage_order: STAGES }
      if (action === 'get') {
        if (typeof context.args.case_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'get 需要 case_id')
        const record = await getCase(context.root, context.args.case_id)
        if (record === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个案例：${context.args.case_id}`)
        return { ok: true, case: record }
      }
      return applyCase({ root: context.root, index: context.index }, context.args)
    }),
  })

  /* 26 ---------------------------------------------------- hkb_meta_learning */
  tools.push({
    name: 'hkb_meta_learning',
    description:
      '元学习策略治理：把「关于如何学得更好」的方法层观察变成候选提案，在沙盒里回放测试，展示差异；但**只有使用者本人明确批准后才会生效**。可查看当前生效策略与历史版本、拒绝/暂缓提案、发布已批准提案、回滚到旧版本。禁止修改 Agent.md、系统提示词、模型权重、权限与凭据。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'observe', 'observations', 'propose', 'diff', 'simulate', 'request_approval', 'approve', 'reject', 'defer', 'release', 'rollback', 'proposals', 'versions', 'audit'],
          description: '默认 status。approve / release / rollback 会改变生效状态，其余只读或只改提案。',
        },
        observation: { type: 'string', description: 'observe：现行策略在哪里不够用（≥20 字）。' },
        trigger_type: { type: 'string', enum: ['new_method_knowledge', 'repeated_omission', 'template_failure', 'quality_recurrence', 'user_reported_defect', 'practice_feedback'], description: '触发类型。' },
        source_refs: { type: 'array', items: { type: 'string' }, description: '方法知识的来源（书/章节/页码或实践案例 id）。' },
        observation_id: { type: 'string', description: 'propose 时关联某条观察。' },
        summary: { type: 'string', description: 'propose：一句话说清改什么（≥12 字）。' },
        rationale: { type: 'string', description: 'propose：现行策略的问题 + 新方法的依据（≥24 字）。' },
        change: {
          type: 'object',
          description: 'propose：要改的字段，只能触及 cards / quality / schema / retrieval / epistemic 之一。示例：{ "cards": { "min_section_chars": 30 } }',
        },
        scope: { type: 'array', items: { type: 'string' }, description: '影响范围：global 或学科/任务类型。' },
        risks: { type: 'array', items: { type: 'string' }, description: '可能副作用。' },
        proposal_id: { type: 'string', description: '提案 id。' },
        candidate_hash: { type: 'string', description: 'approve 时必填：request_approval 返回的候选哈希前 12 位。' },
        confirmation: { type: 'string', description: 'approve 时必填：必须逐字等于 "approve:<proposal_id>:<hash12>"。代理不得代为构造。' },
        approver: { type: 'string', description: 'approve 时记录批准人（默认 user）。' },
        reason: { type: 'string', description: 'reject / defer / rollback 的理由。' },
        version: { type: 'string', description: 'rollback：目标版本号。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('策略状态、提案、沙盒结果或审批要求'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const action = context.args.action ?? 'status'
      const meta = await import('../meta/store.js')
      const args = context.args
      try {
        return await dispatchMetaAction(meta, context, action, args)
      } catch (error) {
        // A refused approval or release is part of the governance record: log it
        // before re-throwing so the audit trail shows attempts, not just successes.
        const { appendAudit } = await import('../meta/strategy.js')
        await appendAudit(context.root, {
          event: 'denied_or_failed',
          action,
          proposal_id: typeof args.proposal_id === 'string' ? args.proposal_id : null,
          code: error?.code ?? 'INTERNAL',
          message: String(error?.message ?? error).slice(0, 200),
        })
        throw error
      }
    }),
  })

/** Dispatch one meta-learning action. Failures are audited by the caller. */
async function dispatchMetaAction(meta, context, action, args) {
  if (action === 'status') return meta.status(context.root)
  if (action === 'observe') return meta.addObservation({ root: context.root }, args)
  if (action === 'observations') return { ok: true, observations: await meta.listObservations(context.root), note: '方法层观察：只记录，不影响生效策略' }
  if (action === 'propose') return meta.createProposal({ root: context.root }, args)
  if (action === 'proposals') return { ok: true, proposals: await meta.listProposals(context.root) }
  if (action === 'versions') {
    const { listStrategyVersions } = await import('../meta/strategy.js')
    return { ok: true, versions: await listStrategyVersions(context.root), active: (await meta.status(context.root)).active }
  }
  if (action === 'audit') {
    const { readAudit } = await import('../meta/strategy.js')
    return { ok: true, entries: await readAudit(context.root) }
  }
  if (action === 'diff') {
    if (typeof args.proposal_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'diff 需要 proposal_id')
    const proposal = await meta.getProposal(context.root, args.proposal_id)
    if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${args.proposal_id}`)
    return {
      ok: true,
      proposal_id: proposal.proposal_id,
      status: proposal.status,
      candidate_version: proposal.candidate_version,
      active_version_before: proposal.active_version_before,
      changes: proposal.proposal.change_set,
      rationale: proposal.proposal.rationale,
      risks: proposal.proposal.risks,
      rollback_to: proposal.proposal.rollback_to,
      candidate_hash: proposal.proposal.candidate_hash.slice(0, 12),
      validation: proposal.validation,
    }
  }
  if (action === 'simulate') {
    if (typeof args.proposal_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'simulate 需要 proposal_id')
    return meta.simulate(context.root, args.proposal_id)
  }
  if (action === 'request_approval') {
    if (typeof args.proposal_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'request_approval 需要 proposal_id')
    return meta.requestApproval(context.root, args.proposal_id)
  }
  if (action === 'approve') return meta.approve(context.root, args)
  if (action === 'reject' || action === 'defer') return meta.decide(context.root, args)
  if (action === 'release') {
    if (typeof args.proposal_id !== 'string') throw new HkbError(CODES.BAD_ARGUMENT, 'release 需要 proposal_id')
    return meta.release(context.root, args)
  }
  if (action === 'rollback') return meta.rollback(context.root, args)
  throw new HkbError(CODES.BAD_ARGUMENT, `未知 action：${action}`)
}

  /* 27 ------------------------------------------------------------ hkb_review */
  tools.push({
    name: 'hkb_review',
    description:
      '复习计划（间隔重复）：把知识卡排进复习队列，按到期时间取出，凭「again / hard / good / easy」推进间隔，并统计薄弱卡。复习计划是学习状态的派生数据，可随时重建；它不改变卡片内容。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['sync', 'due', 'grade', 'stats'], description: '默认 stats。sync=对齐现有卡片，due=取到期卡，grade=评分推进，stats=统计。' },
        item_id: { type: 'string', description: 'grade 时必填：卡片 id。' },
        grade: { type: 'string', enum: ['again', 'hard', 'good', 'easy'], description: 'again=忘了（重来，间隔归 1 天）；hard=勉强；good=正常；easy=很容易（拉长间隔）。' },
        note: { type: 'string', description: '可选：给自己留一句这次复习的备注。' },
        limit: { type: 'integer', description: 'due 时最多返回多少张（默认 20）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('复习队列、评分结果或统计'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const plan = await import('../review/plan.js')
      const action = context.args.action ?? 'stats'
      if (action === 'sync') return { ok: true, ...(await plan.syncPlan(context)) }
      if (action === 'due') return plan.dueItems(context, { limit: context.args.limit })
      if (action === 'grade') return plan.gradeItem(context, context.args)
      return plan.reviewStats(context)
    }),
  })

  /* 28 ------------------------------------------------------- hkb_maintenance */
  tools.push({
    name: 'hkb_maintenance',
    description:
      '知识库维护：①relink 在迁移后按文件哈希把原书重新关联到本机路径（book_id 与锚点不变）；②link_status 查哪些书找不到原文件；③reindex 从磁盘文件重建索引（不依赖原 PDF）；④dashboard 生成自包含 HTML 状态面板。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['relink', 'link_status', 'reindex', 'dashboard'], description: '默认 link_status。' },
        roots: { type: 'array', items: { type: 'string' }, description: 'relink 时搜索的目录（省略则用知识库配置的 library_roots）。' },
        dry_run: { type: 'boolean', description: 'relink 只报告匹配结果，不改写任何文件。' },
        embed: { type: 'boolean', description: 'reindex 时是否顺带重算向量（需要 Ollama，默认 false）。' },
        write: { type: 'boolean', description: 'dashboard 是否写文件（默认 true）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('维护动作结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const action = context.args.action ?? 'link_status'
      if (action === 'relink') {
        const { relinkBooks } = await import('../ingest/relink.js')
        return relinkBooks(context, { roots: context.args.roots, dryRun: context.args.dry_run === true })
      }
      if (action === 'link_status') {
        const { linkStatus } = await import('../ingest/relink.js')
        return linkStatus(context)
      }
      if (action === 'reindex') {
        const { rebuildIndex } = await import('../ingest/rebuild.js')
        const rebuild = await rebuildIndex(context, { embed: context.args.embed === true })
        // The vector table is derived from `embeddings`; rebuilding it here keeps
        // the two in lockstep after a reindex without re-requesting embeddings.
        if (typeof context.index?.rebuildVectorIndex === 'function') context.index.rebuildVectorIndex()
        const rebuiltAt = new Date().toISOString()
        await writeJson(path.join(layout(context.root).indexDir, 'last-rebuild.json'), { rebuilt_at: rebuiltAt, embed: context.args.embed === true, summary: rebuild })
        return { ok: true, rebuilt_at: rebuiltAt, ...rebuild, note: '索引从磁盘文件重建；原始 PDF 缺失也可以完成（向量除外）。向量索引已按 embeddings 表重建。' }
      }
      const { buildDashboard } = await import('../report/dashboard.js')
      return buildDashboard(context, { write: context.args.write !== false })
    }),
  })

  /* 29 ---------------------------------------------------------- hkb_learning */
  tools.push({
    name: 'hkb_learning',
    description:
      '学习队列：列出待学章节（按书、按序），暂停或恢复学习，查看队列状态；查询/取消/续跑后台学习任务；生成受控复核/重学计划（只出计划，不自动重学）。队列是派生数据，随时可从章节状态重建；暂停只是记录意图，不会阻止其它工具。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['queue', 'status', 'pause', 'resume', 'job_status', 'job_list', 'job_cancel', 'job_resume', 'relearn_plan', 'relearn_apply'], description: '默认 status。queue=重建待学清单；pause/resume=挂起或继续；job_* = 后台学习任务查询/取消/续跑；relearn_plan/relearn_apply=受控复核/重学（默认只给计划，不启动任务）。' },
        job_id: { type: 'string', description: 'job_status / job_cancel / job_resume 的任务 id。' },
        note: { type: 'string', description: 'pause 时可选：为什么暂停。' },
        limit: { type: 'integer', description: '返回多少条（默认 20）；relearn_plan 的计划章节上限（默认 100）。' },
        book_id: { type: 'string', description: 'relearn_plan：按书籍筛选。' },
        chapter_id: { type: 'string', description: 'relearn_plan：按章节筛选。' },
        card_status: { type: 'string', description: 'relearn_plan：按卡片复核状态筛选（如 needs_review）。' },
        nlcf_status: { type: 'string', enum: ['complete', 'partial', 'unavailable'], description: 'relearn_plan：按 NLCF 降级状态筛选。' },
        method_version: { type: 'string', description: 'relearn_plan：按学习方法版本筛选；填 "stale" 表示与当前 Active 版本不同的章节。' },
        coverage_status: { type: 'string', enum: ['complete', 'partial', 'unavailable'], description: 'relearn_plan：按长章节文本覆盖状态筛选。' },
        plan_id: { type: 'string', description: 'relearn_apply：relearn_plan 返回的计划 id。' },
        confirmation: { type: 'string', description: 'relearn_apply 必填：必须逐字等于计划返回的 confirmation（relearn:<plan_id>）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('队列内容与状态'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const { readJson, writeJson, ensureDir } = await import('../core/fsx.js')
      const { withFileLock } = await import('../core/lock.js')
      const queueFile = path.join(layout(context.root).root, 'learning-state', 'queue.json')
      const action = context.args.action ?? 'status'
      const limit = Math.min(200, Number.isSafeInteger(context.args.limit) ? Math.max(1, context.args.limit) : 20)

      if (action === 'relearn_plan' || action === 'relearn_apply') {
        const relearn = await import('../learn/relearn.js')
        if (action === 'relearn_plan') {
          const built = await relearn.buildRelearnPlan(context, {
            book_id: context.args.book_id,
            chapter_id: context.args.chapter_id,
            card_status: context.args.card_status,
            nlcf_status: context.args.nlcf_status,
            method_version: context.args.method_version,
            coverage_status: context.args.coverage_status,
            limit: Number.isSafeInteger(context.args.limit) ? context.args.limit : 100,
          })
          if (built.ok !== true) return built
          await relearn.saveRelearnPlan(context.root, built.plan)
          return {
            ok: true,
            plan: built.plan,
            next_step: `确认后调用 hkb_learning action=relearn_apply plan_id=${built.plan.plan_id} confirmation=${built.plan.confirmation}`,
            note: '计划阶段不启动任何模型调用；旧卡片不会删除。',
          }
        }
        const { resolveLearningRoute, routeForLabel } = await import('../learn/model-route.js')
        const requestedLabel = String(context.args.model_label ?? '').trim()
        // No label → the effective route (panel first). A label → that exact route, so
        // a re-review cannot drift to a different model than the one the user sees.
        const route = requestedLabel === ''
          ? await resolveLearningRoute({ root: context.root, config: context.config, llm: context.llm })
          : await routeForLabel({ root: context.root, config: context.config, llm: context.llm, label: requestedLabel })
        if (route.ok !== true) {
          return { ok: false, code: 'NO_MODEL', message: `复核任务需要可用的模型：${route.message}`, model_route: { source: route.source, error: route.code } }
        }
        return await relearn.applyRelearnPlan({ root: context.root, config: context.config, index: context.index, chat: route.chat, modelLabel: route.label }, {
          planId: String(context.args.plan_id ?? ''),
          confirmation: String(context.args.confirmation ?? ''),
          maxWorkers: context.args.limit,
        })
      }

      if (action.startsWith('job_')) {
        const { autoLearnStatus, cancelAutoLearn, resumeAutoLearn } = await import('../learn/job-runner.js')
        const store = await import('../learn/job-store.js')
        if (action === 'job_status') return { ok: true, ...(await autoLearnStatus(context.root, context.args.job_id)) }
        if (action === 'job_list') {
          const jobs = await store.listJobs(context.root)
          return { ok: true, jobs: jobs.slice(0, limit).map(job => store.jobSummary(job)), resumable: (await store.listJobs(context.root)).filter(job => ['interrupted', 'needs_recovery', 'cancelled', 'failed'].includes(job.status)).map(job => job.job_id) }
        }
        const jobId = String(context.args.job_id ?? '').trim()
        if (jobId === '') return { ok: false, code: 'BAD_ARGUMENT', message: `${action} 需要 job_id` }
        if (action === 'job_cancel') {
          const cancelled = await cancelAutoLearn(context.root, jobId)
          return { ok: cancelled.ok, ...cancelled }
        }
        // job_resume: reconstruct the exact route the job recorded. The old code sent
        // every non-ollama label to the DSH account route, so a panel job recorded as
        // `openai:gpt-5.6-sol` was resumed as a DSH request for a cloud model name.
        const job = await store.readJob(context.root, jobId)
        if (job === undefined) return { ok: false, code: 'NOT_FOUND', message: '找不到这个任务' }
        const { routeForLabel } = await import('../learn/model-route.js')
        const route = await routeForLabel({ root: context.root, config: context.config, llm: context.llm, label: String(job.request?.modelLabel ?? '') })
        if (route.ok !== true) return { ok: false, code: route.code, message: `续跑需要可用的模型：${route.message}` }
        const resumed = await resumeAutoLearn({ root: context.root, config: context.config, chat: route.chat, modelLabel: route.label }, jobId)
        return { ok: resumed.ok, ...resumed }
      }

      const rebuild = () => {
        const items = []
        for (const book of context.index.listBooks()) {
          for (const chapter of context.index.listChapters(book.book_id)) {
            if (chapter.status === 'qa_passed' || chapter.status === 'unparsable') continue
            items.push({
              book_id: book.book_id,
              book_title: book.title,
              chapter_id: chapter.chapter_id,
              chapter_title: chapter.title,
              ordinal: chapter.ordinal,
              status: chapter.status ?? 'pending',
              pdf_pages: chapter.pdf_pages,
            })
          }
        }
        items.sort((a, b) => String(a.book_id).localeCompare(String(b.book_id)) || (a.ordinal ?? 0) - (b.ordinal ?? 0))
        return items
      }

      if (action === 'queue') {
        const items = rebuild()
        await ensureDir(path.dirname(queueFile))
        await withFileLock(queueFile, () => writeJson(queueFile, {
          updated_at: new Date().toISOString(),
          paused: false,
          total: items.length,
          items,
        }))
        return { ok: true, rebuilt: true, total: items.length, next: items.slice(0, limit) }
      }

      const existing = (await readJson(queueFile)) ?? { paused: false, items: [] }
      if (action === 'pause' || action === 'resume') {
        const paused = action === 'pause'
        await withFileLock(queueFile, () => writeJson(queueFile, {
          ...existing,
          updated_at: new Date().toISOString(),
          paused,
          pause_note: paused ? (String(context.args.note ?? '').trim() || null) : null,
          paused_at: paused ? new Date().toISOString() : null,
        }))
        return { ok: true, paused, note: paused ? (existing.pause_note ?? null) : '已恢复学习' }
      }

      const items = Array.isArray(existing.items) && existing.items.length > 0 ? existing.items : rebuild()
      const counts = items.reduce((acc, item) => { acc[item.status] = (acc[item.status] ?? 0) + 1; return acc }, {})
      return {
        ok: true,
        paused: existing.paused === true,
        pause_note: existing.pause_note ?? null,
        total: items.length,
        by_status: counts,
        next: items.slice(0, limit),
        note: existing.paused === true ? '学习已暂停（队列仍在，恢复用 action=resume）' : '队列来自章节状态；改动章节后重新 action=queue 刷新',
      }
    }),
  })

  /* 30 ---------------------------------------------------------- hkb_relation */
  tools.push({
    name: 'hkb_relation',
    description:
      '概念关系的读与复核：列出一张卡或一本书的关系、按类型筛选、标记关系为已复核/有问题。写入用 hkb_relation_save；本工具让已入库的关系能被取出来复核，而不是只写不读。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'review'], description: '默认 list。' },
        relation_id: { type: 'string', description: 'get / review 必填。' },
        item_id: { type: 'string', description: 'list：只看与这张卡有关的关系。' },
        book_id: { type: 'string', description: 'list：只看涉及这本书的关系。' },
        type: { type: 'string', description: 'list：按关系类型筛选（如 contrasts_with / part_of / criticizes）。' },
        grade: { type: 'string', description: 'list：按证据等级筛选（E1–E5）。' },
        review_status: { type: 'string', enum: ['unreviewed', 'reviewed', 'problematic'], description: 'review 时必填；list 时可按此筛选。' },
        note: { type: 'string', description: 'review 时的复核意见。' },
        limit: { type: 'integer' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('关系列表或复核结果'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const { readJsonl, writeJsonl } = await import('../core/fsx.js')
      const { withFileLock } = await import('../core/lock.js')
      const file = layout(context.root).relations
      const action = context.args.action ?? 'list'

      if (action === 'get') {
        const id = String(context.args.relation_id ?? '').trim()
        const relation = (await readJsonl(file)).find(entry => entry.relation_id === id)
        if (relation === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这条关系：${id}`)
        return { ok: true, relation }
      }

      if (action === 'review') {
        const id = String(context.args.relation_id ?? '').trim()
        const status = String(context.args.review_status ?? '').trim()
        const allowed = ['unreviewed', 'reviewed', 'problematic']
        if (!allowed.includes(status)) throw new HkbError(CODES.BAD_ARGUMENT, `review_status 必须是 ${allowed.join(' / ')}`)
        const result = await withFileLock(file, async () => {
          const records = await readJsonl(file)
          const index_ = records.findIndex(entry => entry.relation_id === id)
          if (index_ < 0) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这条关系：${id}`)
          records[index_] = {
            ...records[index_],
            review_status: status,
            review_note: String(context.args.note ?? '').trim() || null,
            reviewed_at: new Date().toISOString(),
          }
          await writeJsonl(file, records)
          context.index.upsertRelation(records[index_])
          return records[index_]
        })
        return { ok: true, relation: result }
      }

      const limit = Math.min(200, Number.isSafeInteger(context.args.limit) ? Math.max(1, context.args.limit) : 50)
      let relations = await readJsonl(file)
      if (typeof context.args.item_id === 'string') {
        relations = relations.filter(entry => entry.from === context.args.item_id || entry.to === context.args.item_id || (entry.item_ids ?? []).includes(context.args.item_id))
      }
      if (typeof context.args.book_id === 'string') {
        relations = relations.filter(entry => entry.book_id === context.args.book_id || (entry.book_ids ?? []).includes(context.args.book_id))
      }
      if (typeof context.args.type === 'string') relations = relations.filter(entry => entry.type === context.args.type)
      if (typeof context.args.grade === 'string') relations = relations.filter(entry => (entry.evidence_grade ?? entry.grade) === context.args.grade)
      if (typeof context.args.review_status === 'string') {
        relations = relations.filter(entry => (entry.review_status ?? 'unreviewed') === context.args.review_status)
      }
      const byType = relations.reduce((acc, entry) => { acc[entry.type] = (acc[entry.type] ?? 0) + 1; return acc }, {})
      return { ok: true, total: relations.length, by_type: byType, relations: relations.slice(0, limit), note: relations.length > limit ? `仅返回前 ${limit} 条` : null }
    }),
  })

  /* 31 ---------------------------------------------------- hkb_schema_compare */
  tools.push({
    name: 'hkb_schema_compare',
    description:
      '对比两个图式版本（同一图式的不同版本，或两个不同图式）：列出层级条目、关键关系、竞争解释与未决问题的增删改，用来回答「新版更严格还是更松」。只读。',
    parameters: {
      type: 'object',
      properties: {
        left: { type: 'object', description: '{ schema_id, version }：左侧图式与版本。' },
        right: { type: 'object', description: '{ schema_id, version }：右侧图式与版本。' },
        root: { type: 'string' },
      },
      required: ['left', 'right'],
      additionalProperties: false,
    },
    output: jsonOutput('两个版本的结构化差异'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const { readJson, listDir } = await import('../core/fsx.js')
      const { getSchema } = await import('../schema/store.js')
      const load = async spec => {
        if (spec === null || typeof spec !== 'object') throw new HkbError(CODES.BAD_ARGUMENT, 'left / right 需要 { schema_id, version? }')
        const id = String(spec.schema_id ?? '').trim()
        if (id === '') throw new HkbError(CODES.BAD_ARGUMENT, 'schema_id 不能为空')
        const current = await getSchema(context.root, id)
        if (spec.version === undefined || spec.version === null || String(spec.version) === String(current?.version)) {
          if (current === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个图式：${id}`)
          return current
        }
        const snapshot = await readJson(path.join(layout(context.root).schemaDir(id), 'snapshots', `v${String(spec.version).replace(/^v/, '')}.json`))
        if (snapshot === undefined) {
          const files = (await listDir(path.join(layout(context.root).schemaDir(id), 'snapshots'))).filter(entry => entry.isFile()).map(entry => entry.name)
          throw new HkbError(CODES.ITEM_NOT_FOUND, `没有 ${id} 的版本快照 v${spec.version}`, { available_snapshots: files })
        }
        return snapshot
      }
      const a = await load(context.args.left)
      const b = await load(context.args.right)
      const diffSets = (left, right) => {
        const l = new Set(left)
        const r = new Set(right)
        return { added: [...r].filter(x => !l.has(x)), removed: [...l].filter(x => !r.has(x)) }
      }
      const layerDiff = []
      const layerIds = new Set([...Object.keys(a.layers ?? {}), ...Object.keys(b.layers ?? {})])
      for (const id of layerIds) {
        const leftTexts = (a.layers?.[id] ?? []).map(entry => entry.text)
        const rightTexts = (b.layers?.[id] ?? []).map(entry => entry.text)
        const d = diffSets(leftTexts, rightTexts)
        if (d.added.length > 0 || d.removed.length > 0) layerDiff.push({ layer: id, ...d })
      }
      const relDiff = diffSets(
        (a.key_relations ?? []).map(rel => `${rel.from}--${rel.type}-->${rel.to}`),
        (b.key_relations ?? []).map(rel => `${rel.from}--${rel.type}-->${rel.to}`),
      )
      const viewDiff = diffSets((a.competing_views ?? []).map(view => view.label ?? view.position ?? ''), (b.competing_views ?? []).map(view => view.label ?? view.position ?? ''))
      return {
        ok: true,
        left: { schema_id: a.schema_id, version: a.version, status: a.status },
        right: { schema_id: b.schema_id, version: b.version, status: b.status },
        layers: layerDiff,
        key_relations: relDiff,
        competing_views: viewDiff,
        stricter_or_looser: layerDiff.reduce((sum, entry) => sum + entry.added.length - entry.removed.length, 0),
        note: '正值表示右侧条目更多（通常更细），负值表示更少；条目更多不等于更严格，仍需看证据与未决问题',
      }
    }),
  })

  /* 32 ------------------------------------------------------- hkb_auto_learn */
  tools.push({
    name: 'hkb_auto_learn',
    description:
      '自动学习：用模型逐章精读并产出「待复核草稿」卡片。默认后台任务：立即返回 job_id，进度写入 learning-state/jobs，可在宿主重启后显示 interrupted 并续跑。模型路由默认跟随知识库面板里选中的模型（含 OpenAI 兼容云端端点，key 存在本机凭据库）；未在面板选择时才退回部署配置 learning.model / correction.model，最后才是 deepseek-flash。也可用 provider/model 显式指定。产出强制 review_status=needs_review、章节最多 analyzed；引文必须逐字一致。可选 protocol_id=linguistics 使用语言学协议（任务创建时固定协议快照，resume 沿用同一快照）。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: '本次学习几章（1–20，默认 1）。无正文的页面不计入。' },
        protocol_id: { type: 'string', enum: [...PROTOCOL_IDS], description: '显式选择阅读协议；省略时每章沿用其书籍 primary_discipline，保持旧行为。' },
        provider: { type: 'string', enum: ['dsh', 'ollama', 'openai'], description: '省略则跟随面板选择；dsh=DSH 账号里的 DeepSeek 路由，ollama=本机模型，openai=面板里配置的 OpenAI 兼容云端端点。' },
        model: { type: 'string', description: '模型名。省略则跟随面板选择（dsh 时回退到 learning.model / correction.model）；ollama 例 qwen3:8b，云端例 gpt-5.6-sol。' },
        endpoint: { type: 'string', description: '仅 ollama：服务地址，默认 http://127.0.0.1:11434。' },
        wait: { type: 'boolean', description: '等待任务结束再返回（最多 wait_ms）。默认 false：只提交并拿 job_id。' },
        wait_ms: { type: 'integer', description: 'wait=true 时最多等多久（默认 60000，上限 120000）。' },
        max_workers: { type: 'integer', description: '并发模型 Worker 数（1–6，默认取插件配置 learning.maxWorkers，通常 4）。只限制并发推理，不改变写入通道。' },
        ocr: { type: 'boolean', description: '学习前是否先做一轮有界 OCR（默认 false）。派发优先：需要解锁扫描页时先用 hkb_ocr_book，不要让学习任务在领取前等 OCR。' },
        experiment_id: { type: 'string', description: '可选：用某个 running 状态的限定范围实验方法学习本任务（只在实验 scope 命中时生效；实验取消后自动失效）。' },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('任务提交结果：job_id、状态、计划章节与查询方式'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      // Resolve once at submission. The snapshot is stored with the job and every
      // worker/resume uses it, so a mid-task protocol edit cannot split chapters.
      const protocolSnapshot = typeof context.args.protocol_id === 'string'
        ? await resolveLinguisticsProtocol({ root: context.root, requestedProtocolId: context.args.protocol_id })
        : null
      const { submitAutoLearn, autoLearnStatus } = await import('../learn/job-runner.js')
      const { waitForJob } = await import('../learn/job-store.js')
      const count = Number.isSafeInteger(context.args.count) ? Math.max(1, Math.min(20, context.args.count)) : 1
      // One resolver owns "which model learns": an explicit argument, else the panel's
      // visible choice, else the deployment route. Building the chat from
      // `correction.model` right here is what made a panel selection of gpt-5.6-sol
      // silently learn with deepseek-flash inside a session.
      const { resolveLearningRoute } = await import('../learn/model-route.js')
      const route = await resolveLearningRoute({
        root: context.root,
        config: context.config,
        llm: context.llm,
        override: {
          provider: typeof context.args.provider === 'string' ? context.args.provider : undefined,
          model: typeof context.args.model === 'string' ? context.args.model : undefined,
          endpoint: typeof context.args.endpoint === 'string' ? context.args.endpoint : undefined,
        },
      })
      if (route.ok !== true) {
        // Never fall back to another model behind the user's back: the same request
        // that says "use gpt-5.6-sol" must not quietly run deepseek-flash.
        return { ok: false, code: route.code, message: route.message, model_route: { source: route.source, error: route.code } }
      }
      const chat = route.chat
      const label = route.label
      const provider = route.provider
      const modelRoute = { provider: route.provider, model: route.model, label, source: route.source }
      const submitted = await submitAutoLearn(
        { root: context.root, config: context.config, chat, modelLabel: label, provider },
        {
          count,
          provider,
          modelLabel: label,
          ocr: context.args.ocr === true,
          maxWorkers: Number.isSafeInteger(context.args.max_workers) ? context.args.max_workers : undefined,
          protocolSnapshot,
          experimentId: typeof context.args.experiment_id === 'string' && context.args.experiment_id !== '' ? context.args.experiment_id : undefined,
        },
      )
      const protocol = protocolMeta(protocolSnapshot)
      if (submitted.accepted !== true) return { ...submitted, protocol, model_route: modelRoute }
      if (context.args.wait !== true) {
        return { ...submitted, protocol, model_route: modelRoute, status: await autoLearnStatus(context.root, submitted.job_id) }
      }
      const waitMs = Number.isSafeInteger(context.args.wait_ms) ? Math.max(1000, Math.min(120000, context.args.wait_ms)) : 60000
      const waited = await waitForJob(context.root, submitted.job_id, { timeoutMs: waitMs })
      // The raw job carries the protocol **text**; the wait response must not echo it.
      const status = waited.job === undefined ? null : { ...waited.job, chapters: undefined, protocol_snapshot: undefined }
      return { ...submitted, protocol, model_route: modelRoute, waited: true, timed_out: waited.timedOut === true, status }
    }),
  })

  /* 34 ---------------------------------------------------------- hkb_ocr_book */
  tools.push({
    name: 'hkb_ocr_book',
    description:
      '扫描本解锁：把没有文字层的章节变成可学习正文并重建该章索引与向量。默认本地 Windows OCR，按 max_pages/books 分批；all=true 时一次连续处理全部待解锁章节（不再按每本 40 页分批）。也可选视觉 OCR 分支：先 action=plan_vision 把页面渲染成 PNG，在会话里用 dsh-vision-router 的 vision_ocr 逐页转写，再用 action=write_pages 写回；本机未安装 dsh-vision-router 时自动按本地 OCR 处理。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['unlock', 'plan_vision', 'write_pages'], description: 'unlock=默认，执行 OCR 解锁；plan_vision=只渲染页面并给出视觉转写计划；write_pages=写回 vision_ocr 的转写文本。' },
        engine: { type: 'string', enum: ['auto', 'windows', 'vision'], description: 'auto/windows=本地 Windows OCR；vision=走 dsh-vision-router 视觉转写分支（未安装则回退本地 OCR）。' },
        book_id: { type: 'string', description: '只处理这本书；省略则自动挑还有无正文章节的书。' },
        all: { type: 'boolean', description: 'true=一次连续解锁全部待解锁章节（每章仍有 120 页上限，可续做）；默认 false 时按 max_pages/books 分批。传了 book_id 时只在该书内连续解锁，不会扫全库。' },
        max_pages: { type: 'integer', description: '分批模式本次每本最多 OCR 多少页（默认 60，上限 400）。' },
        max_chapters: { type: 'integer', description: 'all=true 时本次最多处理多少章（默认不限）。' },
        books: { type: 'integer', description: '不指定 book_id 时最多处理几本书（默认 2，上限 10）。' },
        min_chars: { type: 'integer', description: '低于多少字视为“没有正文”（默认 200）。' },
        dpi: { type: 'integer', description: '渲染分辨率（默认取配置，通常 300）。' },
        force: { type: 'boolean', description: '重做已有 OCR 缓存的页面（默认 false）。' },
        pages: {
          type: 'array',
          description: 'write_pages 专用：逐页转写结果。',
          items: {
            type: 'object',
            properties: {
              book_id: { type: 'string' },
              chapter_id: { type: 'string' },
              page: { type: 'integer' },
              text: { type: 'string' },
            },
            required: ['book_id', 'chapter_id', 'page', 'text'],
            additionalProperties: false,
          },
        },
        root: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: jsonOutput('每章解锁结果、OCR 页数、可疑页比例与后续建议；视觉分支另含计划文件与转写指令'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const {
        unlockBook,
        unlockPending,
        unlockAllPending,
        unlockChapterFromPages,
        buildVisionPlan,
      } = await import('../ocr/unlock.js')
      const action = ['plan_vision', 'write_pages'].includes(context.args.action) ? context.args.action : 'unlock'
      const maxPages = Number.isSafeInteger(context.args.max_pages) ? Math.max(1, Math.min(400, context.args.max_pages)) : 60
      const minChars = Number.isSafeInteger(context.args.min_chars) ? Math.max(1, context.args.min_chars) : 200
      const bookId = typeof context.args.book_id === 'string' && context.args.book_id.trim() !== '' ? context.args.book_id.trim() : null

      if (action === 'write_pages') {
        const pages = Array.isArray(context.args.pages) ? context.args.pages : []
        if (pages.length === 0) throw new HkbError(CODES.BAD_ARGUMENT, 'write_pages 需要 pages: [{book_id, chapter_id, page, text}]')
        const groups = new Map()
        for (const entry of pages) {
          const book = String(entry?.book_id ?? '').trim()
          const chapter = String(entry?.chapter_id ?? '').trim()
          if (book === '' || chapter === '') continue
          const key = `${book}\u0000${chapter}`
          if (!groups.has(key)) groups.set(key, { book_id: book, chapter_id: chapter, pages: [] })
          groups.get(key).pages.push({ page: entry.page, text: entry.text })
        }
        const results = []
        for (const group of groups.values()) {
          results.push(await unlockChapterFromPages(context, { bookId: group.book_id, chapterId: group.chapter_id, pages: group.pages, minChars, dpi: context.args.dpi }))
        }
        return {
          ok: results.every(entry => entry.ok),
          action: 'write_pages',
          chapters: results.length,
          unlocked: results.filter(entry => entry.ok).length,
          results,
        }
      }

      const { detectVisionRouter, resolveOcrEngine } = await import('../ocr/engine.js')
      const detection = await detectVisionRouter()
      const resolved = resolveOcrEngine(context.args.engine, detection)
      if (action === 'plan_vision' || resolved.engine === 'vision') {
        const plan = await buildVisionPlan(context, {
          bookId: bookId ?? undefined,
          maxBooks: Number.isSafeInteger(context.args.books) ? Math.max(1, Math.min(10, context.args.books)) : 5,
          minChars,
          dpi: context.args.dpi,
        })
        return {
          ...plan,
          engine: 'vision-router',
          vision_router: { available: detection.available, version: detection.version },
          note: '页面已渲染；用 vision_ocr 逐页转写后调用 hkb_ocr_book action=write_pages 写回。',
        }
      }

      if (context.args.all === true) {
        // `book_id` is documented as "只处理这本书"; `all` widens the *scope of work*
        // inside that book, it must not widen the book set. Ignoring it made one
        // scoped call sweep 9230 pages of the whole shelf.
        return unlockAllPending(context, {
          bookIds: bookId === null ? undefined : [bookId],
          minChars,
          dpi: context.args.dpi,
          force: context.args.force === true,
          maxChapters: Number.isSafeInteger(context.args.max_chapters) ? Math.max(1, context.args.max_chapters) : undefined,
        })
      }
      if (bookId !== null) {
        return unlockBook(context, {
          bookId,
          maxPages,
          minChars,
          dpi: context.args.dpi,
          force: context.args.force === true,
        })
      }
      return unlockPending(context, {
        maxBooks: Number.isSafeInteger(context.args.books) ? Math.max(1, Math.min(10, context.args.books)) : 2,
        maxPagesPerBook: maxPages,
        minChars,
        dpi: context.args.dpi,
      })
    }),
  })

  /* 33 -------------------------------------------------------------- hkb_ask */
  tools.push({
    name: 'hkb_ask',
    description:
      '向已学习的知识库提问。一次调用完成混合检索（全文+向量）+ 主张状态 + HCE 整体观念，并按 mode 回答：combined（默认）= 知识库—模型协同推理，模型先规划检索、再结合本库材料与自身学科知识分析，严格区分 [E#] 证据/[C#] 主张/[S#] AI 工作性综合/[INF#] 推断/模型背景知识（本库未核验）；grounded = 严格只依据本库证据回答，无证据不调用模型；evidence = 只检索返回证据、主张与观念，不调用模型。任何会话都可直接调用。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要问的问题（≥4 字符）。' },
        limit: { type: 'integer', description: '最多取多少条证据（默认 8，上限 20）。' },
        mode: {
          type: 'string',
          enum: ['evidence', 'grounded', 'combined'],
          description: '问答模式：evidence=只检索；grounded=严格依据知识库证据回答；combined=知识库资料与模型推理协同分析（默认）。',
        },
        synthesize: { type: 'boolean', description: '兼容参数：false 映射为 evidence；true 映射为 grounded；显式 mode 优先于本参数。' },
        use_vector: { type: 'boolean', description: '是否使用向量检索（默认 true，Ollama 不可用时自动退回全文）。' },
        root: { type: 'string' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: jsonOutput('答复、证据引用、相关主张、知识缺口'),
    execute: run(plugin, async context => {
      await requireBase(context.root)
      const { askKnowledge, resolveAskMode } = await import('../knowledge/ask.js')
      // One normalization rule for the tool layer and the core: explicit mode wins,
      // legacy synthesize:false→evidence, synthesize:true→grounded, new calls→combined.
      let mode
      try {
        mode = resolveAskMode({ mode: context.args.mode, synthesize: context.args.synthesize })
      } catch (error) {
        throw new HkbError(CODES.BAD_ARGUMENT, String(error?.message ?? error))
      }
      // evidence mode never touches a model, so it does not resolve a route either.
      let route = null
      if (mode !== 'evidence') {
        const { resolveLearningRoute } = await import('../learn/model-route.js')
        // Answer with the model the user chose (panel first). A route that cannot be
        // built is reported instead of quietly answering from the deployment default.
        route = await resolveLearningRoute({ root: context.root, config: context.config, llm: context.llm })
      }
      try {
        return await askKnowledge(context, {
          question: context.args.question,
          limit: context.args.limit,
          mode,
          useVector: context.args.use_vector !== false,
          ...(route !== null && route.ok === true
            ? { chat: route.chat, modelLabel: route.label, modelRoute: route.route }
            : {}),
          ...(route !== null && route.ok !== true
            ? { routeError: route.message, routeErrorCode: route.code }
            : {}),
        })
      } catch (error) {
        throw new HkbError(CODES.BAD_ARGUMENT, String(error?.message ?? error))
      }
    }),
  })

  tools.push(...buildHceTools(plugin, { run, requireBase, jsonOutput }))
  tools.push(...buildCorpusSynthesisTools(plugin, { run, requireBase, jsonOutput }))
  tools.push(...buildMlfTools(plugin, { run, requireBase, jsonOutput }))
  return tools
}

/* --------------------------------------------------------- small utilities */

/** Read the embedded text layer of one PDF page, when it has one. */
async function textLayerOfPage(book, page) {
  const pdfPath = book?.file?.source_path
  if (typeof pdfPath !== 'string' || pdfPath === '') return undefined
  const { extractText } = await import('../ingest/import.js')
  const parsed = await extractText(pdfPath, { firstPage: page, maxPages: 1 })
  const entry = (parsed.pages ?? []).find(candidate => candidate.pdfPage === page)
  if (entry === undefined) return undefined
  const chars = entry.textCharCount ?? (entry.lines ?? []).reduce((sum, line) => sum + String(line.text ?? '').length, 0)
  return { chars, text: (entry.lines ?? []).map(line => String(line.text ?? '')).join('\n') }
}

/** Pick the next unfinished chapter inside one book. */function pickInBook(index, bookId) {
  const book = index.getBook(bookId)
  if (book === undefined) return undefined
  const chapters = index.listChapters(bookId)
  const unfinished = chapters.filter(chapter => chapter.status !== 'qa_passed' && chapter.status !== 'unparsable')
  if (unfinished.length === 0) return undefined
  const review = unfinished.find(chapter => chapter.status === 'needs_review')
  const chapter = review ?? unfinished.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))[0]
  return { book, chapter, remainingInBook: unfinished.length }
}

/** Capability probe used by init and status. */
async function probeCapabilities(plugin, root, index) {
  const capabilities = {
    index: { backend: index?.backend ?? 'unknown', sqlite: index?.backend === 'sqlite' },
    ollama: { available: false, reason: null, models: [] },
    ocr: { available: false, reason: 'not probed' },
    llm: { available: typeof optionalService(plugin.ctx, 'llm')?.stream === 'function', route: `${plugin.config.correction.provider}/${plugin.config.correction.model}` },
    export: { zip: 'built-in (store method)' },
    platform: process.platform,
  }
  // `route` above is the OCR-correction route. The *learning* route is resolved by the
  // same resolver the learner uses (panel choice included), so status cannot claim one
  // model while learning quietly runs another.
  const { describeLearningRoute } = await import('../learn/model-route.js')
  capabilities.llm.learning_route = await describeLearningRoute({ root, config: plugin.config, llm: optionalService(plugin.ctx, 'llm') })
  // Embedding capability is about the *configured* model returning a valid vector,
  // not about the machine serving any model at all.
  const { probeEmbedding } = await import('../infra/ollama.js')
  const { detectEmbeddingState } = await import('../search/embedding-profile.js')
  const embeddingProbe = await probeEmbedding(plugin.config.embedding)
  capabilities.embedding = await detectEmbeddingState({ root, index, config: plugin.config, probe: embeddingProbe })
  capabilities.ollama = {
    available: embeddingProbe.status === 'ready',
    reason: embeddingProbe.reason ?? null,
    models: embeddingProbe.installed_models ?? [],
    model: plugin.config.embedding.model,
    dim: plugin.config.embedding.dim,
    actual_tag: embeddingProbe.actual_tag ?? null,
    digest: embeddingProbe.digest ?? null,
    dimension: embeddingProbe.dimension ?? null,
    status: embeddingProbe.status,
  }
  if (plugin.config.ocr.enabled !== true) {
    capabilities.ocr = { available: false, reason: 'disabled in config' }
  } else {
    try {
      const ocr = await import('../ocr/ocr.mjs')
      if (typeof ocr.detectOcrCapabilities === 'function') {
        const probe = await ocr.detectOcrCapabilities()
        capabilities.ocr = { available: probe?.available === true, languages: probe?.languages ?? [], reason: probe?.reason ?? null }
      } else {
        capabilities.ocr = { available: true, reason: 'module loaded (capability probe not exported)' }
      }
    } catch (error) {
      capabilities.ocr = { available: false, reason: `本地 OCR 模块不可用：${String(error?.message ?? error)}` }
    }
  }
  return capabilities
}

/** README written into the knowledge base on init. */
function buildKbReadme(root, kb, caps) {
  return [
    '# 人文社科知识库',
    '',
    `- kb_id: \`${kb.kb_id}\``,
    `- schema 版本: ${kb.schema_version}`,
    `- 根目录: \`${root}\``,
    `- 初始化时间: ${kb.created_at ?? '未知'}`,
    '',
    '## 这个目录是什么',
    '',
    '权威数据在这里，全部是可读的 Markdown / JSON / JSONL；`indexes/` 是可删除、可重建的索引。',
    '原文书籍**不在**这里，也不会被移动或改写。',
    '',
    '| 目录 | 内容 |',
    '|---|---|',
    '| `config/` | 配置与学科阅读协议 |',
    '| `catalog/books.jsonl` | 书籍清单（一行一本） |',
    '| `sources/` | 每本书的元数据、目录、页映射、解析报告、派生正文与 OCR 结果 |',
    '| `knowledge/` | 知识卡（概念/论证/细读/章节笔记）、关系、历史版本 |',
    '| `learning-state/` | 阅读进度、检查点、复核队列 |',
    '| `reports/` | 导入、质量、导出报告 |',
    '| `indexes/` | 可重建索引（可随时删除） |',
    '| `exports/` | 迁移包输出 |',
    '',
    '## 当前能力',
    '',
    `- 索引后端：${caps.index.backend}`,
    `- 向量检索：${caps.ollama.available ? `可用（${caps.ollama.model}）` : `不可用（${caps.ollama.reason ?? '未知原因'}），已降级为全文检索`}`,
    `- 本地 OCR：${caps.ocr.available ? '可用' : `不可用（${caps.ocr.reason ?? '未知原因'}）`}`,
    `- 模型校正：${caps.llm.available ? `可用（${caps.llm.route}）` : '不可用'}`,
    '',
    '## 常用操作',
    '',
    '1. 导入：`hkb_book_import`（PDF 文件或目录）',
    '2. 开始/继续：`hkb_learn_next`（自动从检查点续上）',
    '3. 存卡：`hkb_note_save`；查卡：`hkb_knowledge_get`；检索：`hkb_knowledge_search`',
    '4. 回查来源：`hkb_source_trace`；质量审查：`hkb_quality_check`',
    '5. 进度：`hkb_status`；迁移：`hkb_export`',
    '',
    '## 迁移',
    '',
    '这个目录可以整体复制到另一台机器，然后用 `hkb_init` 指向它即可继续使用。',
    '迁移包（`hkb_export`）会剥离授权记录，避免新设备静默继承旧设备的批准。',
    '',
  ].join('\n')
}

/** Error used when a book id is unknown (kept explicit for readable messages). */
class HikbMissingBook extends HkbError {
  constructor(bookId) {
    super(CODES.SOURCE_NOT_FOUND, `没有这本书：${bookId}`, { book_id: bookId })
  }
}
