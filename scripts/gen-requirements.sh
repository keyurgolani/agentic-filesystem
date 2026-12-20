#!/bin/sh
# Regenerate the worker's hashed requirement sets from worker/requirements/*.in (uv in a container;
# nothing is installed on the host). The Dockerfile installs them with --require-hashes.
#   base.txt  base.in                (the slim image: libvips, numpy, scikit-learn, imagehash)
#   onnx.txt  base.in + onnx.in      (the default image: + onnxruntime, tokenizers, OpenCV)
#   gpu.txt   base.in + gpu.in       (the gpu target: onnxruntime-gpu with the CUDA 13 + cuDNN wheels)
set -eu
cd "$(dirname "$0")/../worker/requirements"
docker run --rm -v "$PWD":/w -w /w ghcr.io/astral-sh/uv:python3.12-bookworm-slim sh -c '
  set -e
  P="--quiet --generate-hashes --python-version 3.12 --python-platform x86_64-manylinux_2_28 --no-header"
  uv pip compile $P base.in -o base.txt
  uv pip compile $P base.in onnx.in -o onnx.txt
  uv pip compile $P base.in gpu.in -o gpu.txt'
