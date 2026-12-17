#!/usr/bin/env bash
set -euo pipefail

# Resolve symlinks to locate the real project root even when double-clicked from Finder or Desktop alias.
resolve_script_path() {
  local target="$1"
  while [[ -L "${target}" ]]; do
    local dir
    dir="$(cd -P "$(dirname "${target}")" && pwd)"
    target="$(readlink "${target}")"
    if [[ "${target}" != /* ]]; then
      target="${dir}/${target}"
    fi
  done
  local final_dir
  final_dir="$(cd -P "$(dirname "${target}")" && pwd)"
  echo "${final_dir}/$(basename "${target}")"
}

SCRIPT_PATH="$(resolve_script_path "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "${SCRIPT_PATH}")"
PLUGIN_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"

# Augment PATH for macOS Finder double-click launches where login shell PATH is minimal.
export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.volta/bin:${HOME}/.asdf/shims:${HOME}/.local/share/mise/shims:${HOME}/.fnm/current/bin:${PATH:-/usr/bin:/bin}"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  local candidates=(
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "${HOME}/.volta/bin/node"
    "${HOME}/.asdf/shims/node"
    "${HOME}/.local/share/mise/shims/node"
    "${HOME}/.fnm/current/bin/node"
  )

  for candidate in "${candidates[@]}"; do
    if [[ -x "${candidate}" ]]; then
      echo "${candidate}"
      return 0
    fi
  done

  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    local nvm_node
    nvm_node="$(find "${HOME}/.nvm/versions/node" -maxdepth 3 -path "*/bin/node" -perm -111 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "${nvm_node}" && -x "${nvm_node}" ]]; then
      echo "${nvm_node}"
      return 0
    fi
  fi

  for brew_node in /opt/homebrew/opt/node*/bin/node /usr/local/opt/node*/bin/node; do
    if [[ -x "${brew_node}" ]]; then
      echo "${brew_node}"
      return 0
    fi
  done

  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "[agy-usage-tracker] 错误：未找到 Node.js (>=22.5)。请先安装 Node.js 或将其加入 PATH。" >&2
  exit 1
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
export PATH="${NODE_DIR}:${PATH}"

cd "${PLUGIN_ROOT}"

echo "=== Antigravity Usage Tracker ==="
echo "项目目录: ${PLUGIN_ROOT}"
echo "Node 版本: $("${NODE_BIN}" -v)"

if [[ ! -f "${PLUGIN_ROOT}/dist/standalone.html" ]]; then
  echo "[agy-usage-tracker] 未检测到 dist/standalone.html，正在执行首次构建..."
  if command -v npm >/dev/null 2>&1; then
    npm run build
  else
    "${NODE_BIN}" "${PLUGIN_ROOT}/scripts/build.mjs"
  fi
fi

"${NODE_BIN}" "${PLUGIN_ROOT}/scripts/open.mjs" "$@"
echo "[agy-usage-tracker] 完成！仪表盘已在默认浏览器中打开。"
