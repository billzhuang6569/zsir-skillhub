#!/usr/bin/env bash
# Run INSIDE a manylinux2014 native-architecture container, with Rust on PATH.
# Output is a validation candidate; signing/publication is a separate release step.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?Usage: build-linux-cli.sh OUTPUT_DIRECTORY}
mkdir -p "$out"
out=$(cd "$out" && pwd)
if ! command -v python3 >/dev/null && [[ -x /opt/python/cp311-cp311/bin/python3 ]]; then
  export PATH="/opt/python/cp311-cp311/bin:$PATH"
fi
[[ $(uname -s) == Linux ]] || { echo 'GNU Linux required' >&2; exit 1; }
case $(uname -m) in
  x86_64) target=x86_64-unknown-linux-gnu; arch=x86_64 ;;
  aarch64) target=aarch64-unknown-linux-gnu; arch=aarch64 ;;
  *) echo 'Unsupported architecture' >&2; exit 1 ;;
esac
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$out/target}
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-1}
export SKILLHUB_CHANNEL=official
cd "$root/desktop/src-tauri"
cargo tree --locked -p skillhub-cli --target "$target" --prefix none > "$out/cargo-tree-$arch.txt"
# openssl-probe is a pure-Rust system CA path detector, not OpenSSL linkage.
if grep -Ei '^(tauri([-_[:space:]]|$)|wry |gtk|gdk|webkit|openssl(-sys)? |native-tls|libappindicator)' "$out/cargo-tree-$arch.txt"; then
  echo 'Forbidden GUI/OpenSSL dependency' >&2; exit 1
fi
cargo build --locked --release -p skillhub-cli --target "$target"
binary="$CARGO_TARGET_DIR/$target/release/skillhub"
readelf -d "$binary" > "$out/elf-dynamic-$arch.txt"
readelf --version-info "$binary" > "$out/elf-versions-$arch.txt"
if grep -Ei '(NEEDED.*(ssl|crypto|gtk|gdk|webkit|tauri))' "$out/elf-dynamic-$arch.txt"; then
  echo 'Forbidden dynamic dependency' >&2; exit 1
fi
python3 - "$out/elf-versions-$arch.txt" <<'PY'
import re, sys
versions = {tuple(map(int, value.split('.'))) for value in re.findall(r'GLIBC_([0-9.]+)', open(sys.argv[1]).read())}
if not versions or max(versions) > (2, 17):
    raise SystemExit('GLIBC baseline exceeds 2.17: ' + str(sorted(versions)))
print('GLIBC_GATE_PASSED maximum=' + '.'.join(map(str, max(versions))))
PY
smoke_root=$(mktemp -d)
trap 'rm -rf "$smoke_root"' EXIT
mkdir -p "$smoke_root/home" "$smoke_root/tmp"
# Drop root for the smoke even when the container build itself runs as root.
if [[ $(id -u) == 0 ]]; then
  chmod 755 "$smoke_root"
  chown -R "$(id -u nobody):$(id -g nobody)" "$smoke_root/home" "$smoke_root/tmp"
  cp "$binary" "$smoke_root/skillhub"
  chmod 755 "$smoke_root/skillhub"
  runner=(runuser -u nobody --)
  smoke_binary="$smoke_root/skillhub"
else
  runner=()
  smoke_binary="$binary"
fi
"${runner[@]}" test -w "$smoke_root/home"
for command in '--version' 'status --json' 'agent list --json'; do
  # These fixed argument lists contain no user-controlled shell syntax.
  read -r -a arguments <<< "$command"
  "${runner[@]}" env -i HOME="$smoke_root/home" TMPDIR="$smoke_root/tmp" PATH=/usr/bin:/bin "$smoke_binary" "${arguments[@]}"
done
cp "$binary" "$out/skillhub-linux-$arch"
echo "LINUX_CLI_GATE_PASSED target=$target minGlibc=2.17"
