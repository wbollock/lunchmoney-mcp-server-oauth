#!/bin/sh
# Reads rendered manifests on stdin. Fails if any image is not pinned by a real digest.
#   kustomize build deploy | ./deploy/check-digest.sh
set -eu
images=$(grep -E '^\s+image:' | awk '{print $2}')
[ -n "$images" ] || { echo "no images found"; exit 1; }
for i in $images; do
  case "$i" in
    *@sha256:0000000000000000000000000000000000000000000000000000000000000000) echo "placeholder digest: $i"; exit 1 ;;
    *@sha256:[0-9a-f]*) [ "${#i}" -gt 70 ] || { echo "short digest: $i"; exit 1; } ;;
    *) echo "not pinned by digest: $i"; exit 1 ;;
  esac
done
echo "all images pinned by digest"
