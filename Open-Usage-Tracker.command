#!/usr/bin/env bash
set -euo pipefail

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
REPO_ROOT="$(dirname "${SCRIPT_PATH}")"

exec "${REPO_ROOT}/bin/open-usage-tracker.command" "$@"
