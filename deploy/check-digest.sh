#!/bin/sh
# Reads rendered manifests on stdin. Fails unless every image is pinned by a real sha256 digest:
# exactly 64 lowercase hex characters, and not the all-zero placeholder.
#   kustomize build deploy | ./deploy/check-digest.sh
set -eu
images=$(grep -E '^[[:space:]]+image:' | awk '{print $2}')
[ -n "$images" ] || { echo "no images found"; exit 1; }
for i in $images; do
  i=$(printf '%s' "$i" | tr -d "'\"")  # compose files quote the image string
  case "$i" in
    *@sha256:*) digest=${i##*@sha256:} ;;
    *) echo "not pinned by digest: $i"; exit 1 ;;
  esac
  printf '%s' "$digest" | grep -Eq '^[0-9a-f]{64}$' || { echo "malformed digest (need 64 lowercase hex characters): $i"; exit 1; }
  printf '%s' "$digest" | grep -Eq '^0{64}$' && { echo "placeholder digest: $i"; exit 1; }
done
echo "all images pinned by digest"
