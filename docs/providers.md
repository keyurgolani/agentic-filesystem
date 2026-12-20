# Providers, tools and models

## Providers (`worker/afs_worker/providers`)

The worker asks a registry for a capability (`embed.image`, `embed.text`, `face.detect`, `llm.chat`,
`vlm.chat`, `embed.text.doc`, `video.probe`, `video.keyframes`, …). Each provider offers capabilities
with a model, an embedding space, a device, its VRAM need, whether it is local, and its licence
(`GET /api/v1/capabilities`, `afs capabilities`, Settings -> AI & Tools). The registry picks: the admin's pin
(`providers.embed.image`, `providers.face.detect`, `providers.llm.chat`, `providers.vlm.chat`,
`providers.embed.text.doc`, `providers.ocr.recognize`, `providers.asr.transcribe`, `providers.geo.reverse`: a
provider, a model, a connection's id or `id/model`), then health, then locality, then built-in before optional,
then the provider's own preference for this device. Cloud offers are left out of a capability unless it is in
`providers.cloud_allowed` (set by choosing a cloud service for it in Settings -> AI & Tools -> Choices) or
`providers.allow_remote` (env only) is on; even then a cloud offer is used only when pinned, never picked over
a local one, and a request about a sensitive, protected or Local only item goes to the best local offer instead
(`providers.route`, `providers/gate.py`; docs/integrations.md, "Choices for every capability").

| Provider | Offers | Notes |
|---|---|---|
| `onnx-siglip2` (built-in) | `embed.image`, `embed.text` | SigLIP 2 through ONNX Runtime. GPU: So400m/16-384 fp16 (about 2.6 GB VRAM); CPU: Base/16-256. Text is lower-cased and stripped of punctuation, as the model was trained (it matches Immich's text tower exactly) |
| `yunet` (built-in) | `face.detect` | OpenCV YuNet (MIT), CPU |
| `ppocr` (built-in, Claude-first wave 3) | `ocr.recognize` | PaddleOCR's PP-OCR models (Apache-2.0) through ONNX Runtime, in numpy and OpenCV (no extra packages): `ppocr-v5-server` (the PP-OCRv5 server detector, about 90 MB, for a GPU) or `ppocr-mobile` (the PP-OCRv3 mobile detector, about 10 MB, for the CPU), both with the PP-OCRv5 English recogniser; the one built for this device is offered first. Measured here: about 0.2 s per screenshot on the GPU (0.13 s warm), about 0.45 s on the CPU |
| `ffmpeg` | `video.probe`, `video.keyframes` | the LGPL build the installer puts in `data/tools/bin` |
| `immich-ml` (optional) | `embed.image`, `embed.text`, `face.detect` | the Immich ML integration (`worker/afs_worker/integrations/immich_ml.py`): offered only while an immich-ml integration is enabled (the one `AFS_IMMICH_ML_URL` configures counts as enabled); never the default while a built-in offer exists; its face models (InsightFace) are for non-commercial research only |
| `ollama` | `llm.chat`, `vlm.chat`, `embed.text.doc` | from `/api/tags`; `/api/ps` is the GPU tenancy signal; its address follows the enabled Ollama integration (`AFS_OLLAMA_URL` is one) |
| `integrations` | `llm.chat`, `vlm.chat`, `embed.text.doc`, `asr.transcribe`, `ocr.recognize`, `geo.reverse` | every other enabled AI integration: more Ollama instances, OpenAI-compatible servers (LM Studio, llama.cpp, vLLM, LocalAI, Jan, KoboldCpp, Xinference, TEI, Docker Model Runner; the admin tags what each model is for), OpenAI-audio transcription services, Nominatim and Photon, and the cloud services an admin enabled (offers with `local: false`, from the models the admin chose or the catalog's suggestion; no model list is fetched from a cloud service); the offer's provider is the integration's id (docs/integrations.md) |
| `geonames` (built-in data) | `geo.reverse` | the GeoNames cities file; place names on this machine (`providers.place_name` uses it first) |

**Embedding spaces.** Photos keep one active space (`provider:model@revision:precision:prep`). Analyses,
prompt vectors and the trained head belong to it, and vectors of different spaces are never compared.
The active space moves to a newly available provider by itself only while it holds no analyses; otherwise
`embeddings.reembed` fills the new space for every analysed photo (re-reading them), switches, retrains the
head from your labels (labels are keyed by content, so nothing needs re-labelling) and reclassifies.
`embeddings.shadow` compares two spaces on a fixed sample without touching any prediction
(`POST /api/photos/embeddings/shadow`). With no provider at all, photos run on rules only.

**Privacy.** ONNX Runtime 1.3x ships Microsoft telemetry; the worker switches it off
(`ORT_DISABLE_TELEMETRY=1` and `disable_telemetry_events()`). Hugging Face libraries run offline.

## Tools and models: scan, consent, installer

- **Scan** (`afs_worker/tools/scan.py`; at start, daily, Settings -> Tools -> Rescan, `afs tools scan`): the
  binaries the worker can run (image or `data/tools`), ONNX Runtime's execution providers, OpenCV, GPUs,
  installed models and tools (their receipts), AI servers, and the capabilities still missing with the
  manifest entries that would unlock them. It warns when a GPU is visible but a provider runs on the CPU.
- **Trusted sources** (`manifests/models.json`, `manifests/tools.json`): every file pinned by URL (or
  repository and commit), size and sha256. `allowed_hosts` lists where downloads may come from, including
  redirects (a host covers its subdomains).
- **Data downloads:** a tool entry may be data rather than a program (`"data": true`, install `type: zip` with the
  `files` to keep). The first is `geonames-cities1000` (decision 7): GeoNames' towns over 1,000 people for event place
  names, offered as `geo.reverse` (provider `geonames`). GeoNames republishes the file daily, so its pin is one
  day's copy; refresh `url`, `size`, `sha256` and `version` together to take a newer one.
- **Consent.** An agent may ask (`afs ask --install <id> --thread <t> --reason … [--evidence file.json]`): a
  card appears in the thread and in Settings -> Tools with the size, source, licence, what it unlocks and
  the agent's evidence. Only a signed-in admin answers (Download, Not now, Never ask); agent, runner,
  applier and worker credentials get 403. A consent covers one manifest entry's hash.
- **Installer service** (compose service `installer-service`, profile `installer`, on in `.env.example`'s
  `COMPOSE_PROFILES`; decision 6 of the redesign): `python -m afs_worker.tools.install serve`, always on. The
  admin's **Install** in the app (Settings → AI & Tools, or a download card) is the consent and hands the request to
  the service, which picks it up within seconds. It runs only what a click handed to it: a request approved earlier
  (before installs moved into the app, or while no installer ran) is never started on its own; it shows as
  "Approved, not installed yet" with **Install now** (Settings and Activity). The service claims the request (`POST /api/v1/internal/installs/:id/claim`: only one runner ever
  runs a request), downloads from the pinned source, verifies every file and reports bytes, total, speed and time
  left (Settings and Activity show a bar and the numbers). A failed download is tried again three times (2, 5 and
  15 s apart); a refusal (a checksum, a size, a host) is never retried. It reaches only the hosts the manifests allow
  (every redirect is checked) and says it is alive every few seconds (`POST /api/v1/internal/installer/heartbeat`);
  while it is, the app hands installs to it. The host command appears in the app only after a failure ("Only if
  retrying keeps failing").
- **Installer, one-shot** (compose service `installer`, profile `tools`), the alternative. When the installer
  service is not running, the admin's Install starts it through the host applier service:
  `docker compose run --rm -T --no-deps installer run <id>` in the deployment folder, and the card shows the
  progress and the result live (**Install now** runs a request approved earlier). By hand:
  `docker compose run --rm installer` (or `afs tools install <id>`, which refuses with `consent_required` until the
  admin said yes). Either way it installs every approved request it claims: HTTPS only, allowed hosts only,
  size-capped, sha256-verified, staged in a `.partial` folder and moved into `data/models/<id>/<revision>` or
  `data/tools/<id>/<version>` with a `receipt.json` and a `current` link; a failure leaves nothing behind.
  `AFS_DOWNLOAD_CACHE` (a folder of verified files, `by-sha256/<hash>`) is used instead of the network when it holds
  the file, and a new download is added to it when it is writable. Removal: Remove in the app (the installer
  service, or the host applier service runs `installer remove-pending`; without either,
  `docker compose run --rm installer remove-pending`).
- **GPU image.** `AFS_WORKER_TARGET=gpu` with `compose.gpu-nvidia.yaml`: onnxruntime-gpu with the CUDA 13
  and cuDNN 9 wheels (no CUDA base image); about 3.4 GB.
