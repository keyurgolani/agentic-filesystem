# Agentic Filesystem worker (agentic-filesystem-worker:local). Build context: the repo root.
# libvips with HEIC (libheif + libde265), exiftool, poppler, numpy / scipy / scikit-learn, imagehash.
# Targets (compose: AFS_WORKER_TARGET):
#   cpu   (default) + ONNX Runtime (CPU), tokenizers and OpenCV: the built-in SigLIP 2 and YuNet providers
#   gpu   + onnxruntime-gpu with the CUDA 13 and cuDNN 9 wheels (no CUDA base image needed); use with
#         compose.gpu-nvidia.yaml, which also reserves the GPU
#   slim  no ONNX Runtime: photos run on rules (or an optional Immich ML service)
# ONNX Runtime 1.3x ships Microsoft 1DS telemetry (to mobile.events.data.microsoft.com): it is switched
# off here (ORT_DISABLE_TELEMETRY=1) and again in code (providers/onnx_siglip2.py). The app sends nothing.
# Every Python wheel is pinned by hash (worker/requirements/*.txt, scripts/gen-requirements.sh).
# Models and static tools are never baked in: the installer puts them in data/models and data/tools
# after the admin's consent (manifests/*.json).
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim AS os
RUN apt-get update \
 && apt-get install -y --no-install-recommends libvips42 libheif1 libde265-0 libimage-exiftool-perl poppler-utils tini \
 && rm -rf /var/lib/apt/lists/*
ENV UV_SYSTEM_PYTHON=1 UV_NO_CACHE=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 ORT_DISABLE_TELEMETRY=1 \
    PATH=/data/tools/bin:/usr/local/bin:/usr/bin:/bin \
    AFS_MODELS_DIR=/data/models AFS_TOOLS_DIR=/data/tools AFS_MANIFESTS_DIR=/app/manifests
WORKDIR /app

FROM os AS deps-slim
COPY worker/requirements/base.txt /app/requirements.txt
RUN uv pip install --system --require-hashes -r /app/requirements.txt

FROM os AS deps-gpu
COPY worker/requirements/gpu.txt /app/requirements.txt
RUN uv pip install --system --require-hashes -r /app/requirements.txt

FROM os AS deps-cpu
COPY worker/requirements/onnx.txt /app/requirements.txt
RUN uv pip install --system --require-hashes -r /app/requirements.txt

FROM deps-slim AS slim
# The settings resolver and the plan validator are shared with the applier (stdlib only).
COPY applier/afs_apply ./afs_apply
COPY schemas ./schemas
COPY manifests ./manifests
COPY worker/afs_worker ./afs_worker
COPY worker/tests ./tests
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "afs_worker.server"]

FROM deps-gpu AS gpu
COPY applier/afs_apply ./afs_apply
COPY schemas ./schemas
COPY manifests ./manifests
COPY worker/afs_worker ./afs_worker
COPY worker/tests ./tests
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "afs_worker.server"]

FROM deps-cpu AS cpu
COPY applier/afs_apply ./afs_apply
COPY schemas ./schemas
COPY manifests ./manifests
COPY worker/afs_worker ./afs_worker
COPY worker/tests ./tests
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "afs_worker.server"]
