#!/bin/sh
# humanities-kb · 提交/推送前的硬拦截
#
# 用法：check-secrets.sh staged|all
#   staged —— 只查本次要提交的文件（pre-commit 用）
#   all    —— 查版本库里所有文件（pre-push 用）
#
# 退出码 0 = 放行；1 = 有阻断项。
# 只依赖 git 与 grep（GitHub Desktop 自带的 git 环境里都有）。
# 紧急放行（不推荐）：git commit --no-verify / git push --no-verify
set -u

mode=${1:-staged}
FLAG=".git/.hkb-hook-flag"
: >"$FLAG" 2>/dev/null || FLAG="/tmp/.hkb-hook-flag.$$"
: >"$FLAG" 2>/dev/null || exit 0

if ! command -v grep >/dev/null 2>&1; then
  echo "[hooks] 当前环境缺少 grep，跳过自动检查。" >&2
  echo "[hooks] 请在项目目录双击 check-release.cmd 手动自检后再推送。" >&2
  exit 0
fi

# `sk-` keys are only matched when not preceded by a word character, otherwise a
# normal filename like `ask-coordinated-reasoning-check.mjs` is a false positive.
SECRET='(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}'
MAX_BYTES=5242880

blocked_path() {
  f=$1
  case "$f" in
    tmp/*|backups/*|*.sqlite|*.sqlite-shm|*.sqlite-wal|*.tgz|*.log|*/panel.json|.credentials*|*/.credentials*|.env|*.env)
      echo "  [阻断] 不该入库的路径：$f" >&2
      echo x >>"$FLAG"
      ;;
  esac
}

if [ "$mode" = "staged" ]; then
  list=$(git -c core.quotepath=false diff --cached --name-only --diff-filter=ACM)
else
  list=$(git -c core.quotepath=false ls-files)
fi

# 1) 路径规则
printf '%s\n' "$list" | while IFS= read -r f; do
  [ -n "$f" ] && blocked_path "$f"
done

# 2) 密钥
if [ "$mode" = "staged" ]; then
  printf '%s\n' "$list" | while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.dll|*.pdf|*.png|*.jpg|*.jpeg|*.zip|*.docx|*.woff|*.woff2|*.ttf) continue ;;
    esac
    sz=$(git cat-file -s ":$f" 2>/dev/null || echo 0)
    if [ "${sz:-0}" -gt "$MAX_BYTES" ] 2>/dev/null; then
      echo "  [阻断] 文件超过 5MB：$f" >&2
      echo x >>"$FLAG"
    fi
    hit=$(git show ":$f" 2>/dev/null | grep -aInE "$SECRET" | grep -v 'sk-legacy-plaintext')
    if [ -n "${hit:-}" ]; then
      echo "  [阻断] $f 疑似密钥 / 私钥：" >&2
      printf '%s\n' "$hit" >&2
      echo x >>"$FLAG"
    fi
  done
else
  hit=$(git grep -InE "$SECRET" -- . | grep -v 'sk-legacy-plaintext')
  if [ -n "${hit:-}" ]; then
    echo "  [阻断] 以下文件疑似含密钥 / 私钥：" >&2
    printf '%s\n' "$hit" >&2
    echo x >>"$FLAG"
  fi
fi

if [ -s "$FLAG" ]; then
  echo "" >&2
  echo "已停止：上面这些内容不该进入公开仓库。" >&2
  echo "处理办法：git restore --staged <文件>；若真泄漏过凭据，先去对应平台轮换密钥。" >&2
  echo "确认为测试夹具时可放行：git commit --no-verify" >&2
  exit 1
fi

exit 0
