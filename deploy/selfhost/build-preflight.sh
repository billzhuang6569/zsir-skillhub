#!/usr/bin/env bash
# Read-only check; no host Node dependency and no chmod of the checkout/secrets.
check_build_inputs() (
  set -euo pipefail
  cd "$1" || return 1
  local line source index warning=false
  local -a fields
  [[ -r server/Dockerfile && -r server/Dockerfile.dockerignore ]] || {
    printf 'SkillHub: build precheck failed: missing or unreadable Docker build definition.\n' >&2; return 1;
  }
  while IFS= read -r line; do
    [[ $line == 'COPY '* && $line != *'--from='* ]] || continue
    read -r -a fields <<< "$line"
    for ((index=1; index<${#fields[@]}-1; index++)); do
      source=${fields[index]}
      [[ -e $source && -r $source ]] || {
        printf 'SkillHub: build precheck failed: missing or unreadable build input.\n' >&2; return 1;
      }
      # Match the Dockerfile ignore exclusions for these source trees.
      if ! find "$source" \( -name node_modules -o -name '*.test.*' -o -name '*.log' -o -name .env -o \( -name '.env.*' ! -name .env.example \) \) -prune -o \
        -exec sh -c 'for p do if [ -d "$p" ]; then [ -r "$p" ] && [ -x "$p" ] || exit 1; else cat "$p" >/dev/null || exit 1; fi; done' sh {} + >/dev/null 2>&1; then
        printf 'SkillHub: build precheck failed: build input cannot be read or traversed.\n' >&2; return 1
      fi
      if [[ -n $(find "$source" \( -type f ! -perm -004 -o -type d ! -perm -005 \) -print -quit) ]]; then warning=true; fi
    done
  done <server/Dockerfile
  if [[ $warning == true ]]; then
    printf 'SkillHub: restrictive build input permissions detected; continuing with image-only runtime normalization. Host permissions and private configuration are unchanged.\n' >&2
  fi
)
