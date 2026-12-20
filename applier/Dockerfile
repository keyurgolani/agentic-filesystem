# Agentic Filesystem applier (agentic-filesystem-applier:local): the only part that changes files.
# Python stdlib only. Build context: the repo root. Runs `afs-apply serve` (compose profile applier).
FROM python:3.12-alpine
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY applier/afs_apply ./applier/afs_apply
COPY applier/bin ./applier/bin
COPY schemas ./schemas
# `docker compose exec applier afs-apply undo <plan>` (the undo hint in a thread)
RUN ln -s /app/applier/bin/afs-apply /usr/local/bin/afs-apply
USER 1000:1000
ENTRYPOINT ["python3", "/app/applier/bin/afs-apply"]
CMD ["serve"]
