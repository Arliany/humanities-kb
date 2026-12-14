# sqlite-vec（`vec0.dll`）来源说明

| 项 | 值 |
| --- | --- |
| 扩展 | SQLite `vec0` 虚表（向量检索） |
| 包 | `sqlite-vec-windows-x64@0.1.9`（npm） |
| 上游仓库 | https://github.com/asg017/sqlite-vec |
| 许可证（包元数据） | MIT OR Apache-2.0 |
| 取得时间 | 2026-12-02 |
| 文件 | `vendor/sqlite-vec/vec0.dll`（289,280 字节） |
| SHA-256 | `FCF98662A7AD9DCE394B96A88F91032047823831B951C76636787C312A6476E6` |

## 用途

`lib/search/index.js` 在打开索引时用 `node:sqlite` 的 `loadExtension()` 加载本 DLL，把向量检索从「每次查询把整张 `embeddings` 表读进 JS 堆再逐条算余弦」改为在 SQLite 的 C 代码里扫描。

## 行为说明

- `vec0` 在 0.1.9 是**精确全量扫描**（不是近似索引），结果与逐条余弦扫描一致，召回无损失。
- 扩展或 DLL 缺失、加载失败时，插件自动退回原来的精确扫描路径（`vectorSearchExact`），不报错、不丢数据。
- 向量是派生数据：`indexes/hkb.sqlite` 里新增的 `vec_data` / `vec_map` 可随时从 `embeddings` 表重建。
