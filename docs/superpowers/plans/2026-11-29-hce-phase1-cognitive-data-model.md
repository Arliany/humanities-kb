# HCE Phase 1 Cognitive Data Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `humanities-kb` 插件内落地 HCE Phase 1 认知数据模型：统一对象信封、typed reference、evidence、九类认知对象、三层学习侧重、版本化存储、校验器、迁移往返与测试。

**Architecture:** 新增 `lib/hce/` 模块，只读引用现有 knowledge / epistemic / schema / genealogy / linguistics 数据，不迁移、不改写旧格式。对象存 `knowledge/hce/<type>/<object_id>/{record.json,snapshots/,versions.jsonl}`，学习侧重存 `learning-state/hce-focus/`，写入走 `writeJson` + `withFileLock`，校验与认识论状态分离。

**Tech Stack:** Node.js ESM（无外部依赖），现有 `lib/core/{paths,fsx,ids,lock,errors}.js`、`lib/epistemic`、`lib/knowledge`、`lib/schema`、`lib/genealogy`、`lib/linguistics`、`lib/export/pack.js`、`scripts/run-tests.mjs`。

**Spec:** `C:\Users\lenovo\Downloads\HCE-PHASE1-COGNITIVE-DATA-MODEL-DESIGN.md`（v1.0，1487 行）

## Global Constraints

- 不新增第六种知识卡；不改 `CARD_TYPES`、frontmatter、`SCHEMA_LAYERS`、`SCHEMA_RELATION_TYPES`、genealogy E1–E5、`hkb-linguistics-annotation/v1`、L0–L7。
- 不新增 Harness tool（Phase 1 只提供程序 API）；不改 SQLite schema；不建向量库。
- 不读写 `humanities-kb-live`；所有测试使用临时 root。
- 引用只能保存 typed reference；ID 前缀固定；未知类型/格式错误必须显式报错。
- 版本只增不减；历史快照不可覆盖；修改必须 `change_reason`；删除用 `withdrawn` 软删除。
- 相似度、相关、结构相似不得自动升级为关系/因果/影响；`causes` 需要因果 claim + 机制 + 条件 + 竞争解释 + 边界。
- 跨学科桥接必须写 `bridge_type` / `bridge_rule` / `additional_assumptions` / `non_equivalences`。
- HCE 不定义第二套认识论状态；主张真伪以 `epistemic/claims/*.json` 为准。
- 无 git 可用：不执行 commit；以测试报告与文件清单代替提交记录。

## Review Focus

- 损坏的 `record.json`：必须报错并拒绝覆盖，绝不能当“不存在”。
- 同一对象并发写入：锁内 read-modify-write，版本只能递增。
- 引用目标被删除/撤回：返回 withdrawn/missing 警告，不当作有效节点。
- 未批准 Research Gap 试图改长期目标：必须拒绝。
- 跨学科桥接缺少不可等价项、或把多个理论说成已统一：必须拒绝发布。

---

### Task 1: 预检与路径契约

**Files:**
- Create: `reports/hce/phase1-preflight.md`
- Modify: `lib/core/paths.js`

**Interfaces:**
- Produces: `layout(root)` 新增 `hceDir`、`hceManifest`、`hceTypeDir(typeDir)`、`hceObjectDir(typeDir,id)`、`hceRecord(typeDir,id)`、`hceSnapshot(typeDir,id,version)`、`hceVersions(typeDir,id)`、`hceFocusDir`、`hceFocusProfiles`、`hceFocusProfile(id)`、`hceFocusHistory(id)`、`hceFocusSnapshots`、`hceFocusSnapshot(id)`；`REQUIRED_DIRS` 新增 HCE 目录。

- [ ] 记录 15 个依赖文件 SHA-256、架构事实、与设计的差异（`book_overview` 实际在 `knowledge/books/<bk>/overview.md`；现有 relations 白名单 4 类）。
- [ ] 用 `paths.js` 的最小修改新增 helpers，不硬编码绝对路径。
- [ ] 运行 `node -e "import('./lib/core/paths.js')"` 验证模块语法。

### Task 2: 常量与稳定 ID

**Files:**
- Create: `lib/hce/constants.js`, `lib/hce/ids.js`
- Test: `test/hce-model-check.mjs`

**Interfaces:**
- `HCE_MODEL_VERSION='hce-object/1.0.0'`、`VALIDATOR_VERSION`、`OBJECT_TYPES`、`REF_TYPES`、`LIFECYCLE_STATUSES`、`DERIVATION_KINDS`、`RELATION_TYPES`（含 family/symmetric）、`EVIDENCE_ROLES`、`EVIDENCE_KINDS`、`BRIDGE_TYPES`、`GAP_TYPES`、`DISCOVERY_STAGES`、`LENS_KINDS`、`PATTERN_TYPES`、`FOCUS_LEVELS`、`PROPOSAL_STATUSES`。
- `deriveObjectId(type, identity)`、`conceptId(data)`、`relationId(data)`、`mechanismId`/`theoryId`/`lensId`/`structureId`/`frameworkId`/`gapId`/`focusId`/`snapshotId`、`normalizeIdentity`、`isObjectIdOfType(type,id)`。

- [ ] 测试：同一 label 不同学科得到不同 concept ID；同 label 同语境稳定；对称关系 A-B 与 B-A 同 ID；有向关系方向不被排序；nary 按 role 规范排序；未知类型前缀识别失败。
- [ ] 实现上述函数（`shortHash` 复用）。

### Task 3: Typed Reference 与只读适配器

**Files:**
- Create: `lib/hce/references.js`, `lib/hce/adapters/{knowledge,epistemic,schema,genealogy,linguistics}.js`
- Test: `test/hce-reference-check.mjs`

**Interfaces:**
- `normalizeReference(ref)`、`resolveHceReference(ref, context)` → `{ok, exists, status, target, revision, warnings, errors}`。
- `createResolver(context)` 缓存解析结果。
- `resolveRefs(refs, context)`。
- context: `{ root, index? }`。

- [ ] 测试：解析 card/book/chapter/claim/observation/schema/genealogy edge/linguistic unit/HCE object；ID 前缀与 ref_type 不匹配 → `type_mismatch`；不存在 → `missing`；`ref_version` 缺失 → `version_missing`；未知 ref_type → `unsupported_type`；来源文件变化（`ref_revision` 不符）→ warning `source_revision_changed`。
- [ ] 适配器全部只读，禁止写旧模块。

### Task 4: Evidence 引用模型

**Files:**
- Create: `lib/hce/evidence.js`
- Test: `test/hce-reference-check.mjs`

**Interfaces:**
- `normalizeEvidenceRef(input)`、`deriveEvidenceId(entry)`、`validateEvidenceRefs(refs, context)` → `{ok, errors, warnings, entries}`。
- 枚举 `evidence_role` / `evidence_kind`；locator `{book_id,chapter_id,pdf_page,printed_page,edition,anchor_snippet}`。

- [ ] 测试：supports 与 challenges 分开保存；缺 source → 失败；无页码/anchor → warning 低可追溯；伪造页码（非数字/负）→ 失败；`visual_observation` 可保存但不触发视觉分析。

### Task 5: 对象信封与九类 builder

**Files:**
- Create: `lib/hce/model.js`
- Test: `test/hce-model-check.mjs`

**Interfaces:**
- `normalizeHceObject(input)`、`builders[type](input)`、`defaultScope()`、`slugifyTitle` 不参与 ID。
- 未知顶层字段移入 `extensions` 并保留；未知 `object_type` 抛 `HkbError(BAD_ARGUMENT)`。
- 每类 data 必填字段与默认值按设计 §6/§4。

- [ ] 测试：9 类对象 normalize → JSON → parse → normalize 无字段丢失；未知扩展字段保留；缺必填/错枚举被 validate 拒绝；draft 可记录未通过项。

### Task 6: 校验器

**Files:**
- Create: `lib/hce/validate.js`
- Test: `test/hce-relation-check.mjs`, `test/hce-framework-check.mjs`, `test/hce-model-check.mjs`

**Interfaces:**
- `validateHceObject(object, context)` → `{ok, fatal, errors, warnings, checks, status}`。
- `validateReciprocalGroup(records, groupId)` → `{ok, errors}`。

- [ ] 外层 schema/枚举/ID 前缀；fatal 与 completeness 分级。
- [ ] 引用完整性：source/claim/evidence 全部解析；撤回对象警告。
- [ ] 关系：方向、对称规范化、nary ≥3 + role、双向反馈两条有向 + group、causes 五要素、genealogy 类型禁入、相似度禁入。
- [ ] 机制/理论/Lens/结构/框架/Gap/学习侧重逐项校验（§11）。
- [ ] provenance：agent_inference/cross_source_synthesis 必须有 `derived_from`；发布必须有 `change_reason`。

### Task 7: 版本化存储

**Files:**
- Create: `lib/hce/store.js`
- Test: `test/hce-store-check.mjs`

**Interfaces:**
- `createHceObject(context,object)`、`getHceObject(root,type,id,version?)`、`listHceObjects(root,type,filters?)`、`reviseHceObject(context,id,patch,changeReason)`、`getHceObjectHistory(root,type,id)`、`withdrawHceObject(context,id,reason)`、`validateReciprocalGroup(root,groupId)`、`detectStaleReferences(root,object)`。
- 重复写入：同 ID 同内容返回 `duplicate:true`，不同内容要求 `reviseHceObject`。
- `createObject` 前校验；fatal 拒绝；published 未通过拒绝；draft/candidate 记录未通过项。

- [ ] 测试：change_reason 必填；旧快照不可改；并发 10 次 revise 版本无丢失且 JSON 完好；损坏文件不被覆盖；withdraw 不级联；manifest 计数。

### Task 8: 三层学习侧重与不可变快照

**Files:**
- Create: `lib/hce/focus.js`
- Test: `test/hce-focus-check.mjs`

**Interfaces:**
- `createLearningFocusProfile`、`get/listLearningFocusProfile`、`reviseLearningFocusProfile`、`resolveLearningFocus({profiles,instruction,jobId,bookId})`、`createLearningIntentSnapshot(context,jobId,focusRefs,rawIntent)`、`getLearningIntentSnapshot`。
- 优先级：user override > task > book > long_term > discipline default；逐字段覆盖并保留 trace/conflict。

- [ ] 测试：三层档案；兼容合并；冲突按范围解析；明确覆盖被记录；模糊冲突给诊断不擅自覆盖；快照不可变、同 job 复用；未批准 gap 不能改长期目标。

### Task 9: 公共 API 汇总

**Files:**
- Create: `lib/hce/index.js`
- Test: 全部 HCE 测试

**Interfaces:**
- 重新导出 §13.2 全部 API + `HCE_MODEL_VERSION`。

- [ ] 所有 API 返回 `{ok, object|errors, validation}`，不返回不透明字符串。

### Task 10: 迁移往返与回归

**Files:**
- Create: `test/hce-migration-check.mjs`
- Create: `reports/hce/phase1-test-results.json`

- [ ] 建含全部类型的临时库 → `exportKnowledgeBase` knowledge_only → 解压到另一临时根 → HCE 对象/快照/引用/学习快照完整；无绝对路径/密钥。
- [ ] 运行 `scripts/run-tests.mjs` 全量；记录通过/失败/未测试/需真实 Harness 验证项。
- [ ] 旧模块回归：卡片/claim/schema/genealogy/linguistics/relation 行为不变。

### Task 11: 交付报告

**Files:**
- Create: `reports/hce/phase1-data-model-report.md`, `reports/hce/phase1-compatibility-report.md`, `reports/hce/phase1-test-results.json`

- [ ] 报告区分通过/失败/未测试/需真实 Harness；含文件变更清单与回滚说明。
- [ ] 明确 Phase 2+ 未实现项（RCA/ETSD/PCD 算法）。
