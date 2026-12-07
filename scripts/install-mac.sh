#!/bin/bash
set -euo pipefail

if [[ $(uname -s) != Darwin ]]; then
  printf '%s\n' 'This installer runs on macOS.' >&2
  exit 1
fi

if ! command -v node >/dev/null || ! command -v npm >/dev/null ||
  ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
  printf '%s\n' 'Install Node.js 22.19.0 or newer with npm, then run this script again.' >&2
  exit 1
fi

project_dir=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
launcher_dir=${1:-"$HOME/Applications"}
launcher="$launcher_dir/Yxdkp Terminal.command"
marker='# Yxdkp Terminal source launcher'

if [[ -L "$launcher" ]] || { [[ -e "$launcher" ]] && { [[ ! -f "$launcher" ]] || ! grep -Fxq -- "$marker" "$launcher"; }; }; then
  printf 'An existing file is in the way: %s\n' "$launcher" >&2
  exit 1
fi

cd -- "$project_dir"
npm ci --include=dev

mkdir -p -- "$launcher_dir"
temporary_launcher=$(mktemp "$launcher_dir/.yxdkp-launcher.XXXXXX")
trap 'rm -f -- "$temporary_launcher"' EXIT
{
  printf '#!/bin/bash\n%s\nset -e\n' "$marker"
  printf 'export PATH=%q:%q:"$PATH"\n' "$(dirname -- "$(command -v node)")" "$(dirname -- "$(command -v npm)")"
  printf 'cd -- %q\nexec npm run app\n' "$project_dir"
} > "$temporary_launcher"
chmod 755 "$temporary_launcher"
mv -f -- "$temporary_launcher" "$launcher"
printf 'Open %s to start Yxdkp Terminal. Keep the source directory in place.\n' "$launcher"
