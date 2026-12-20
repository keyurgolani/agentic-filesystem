# Benchmarks

Measured on one test machine (2026-11-21): a 16 GB GPU, a NAS over SMB, Immich ML and Ollama on the same network. Your numbers will differ.

### Photos organizer

Measured on this host (2026-11-21, GPU and Ollama idle): Immich ML alone **28 photos/s** with faces
(32 without) at 1024 px; a 500-photo sample of 11 MB camera JPEGs ran end to end at **5.4
photos/s** (61 MB/s, reading the NAS is the limit); 738 mixed phone photos (HEIC, PNG) at
**14 photos/s**. A re-scan after applying a plan took 0.06 s and read 0 bytes.

### Volumes

Measured on this host (2026-11-21, test instance, *All volumes*): the first full crawl indexed
**2,856,045 entries in 822 s** (13.7 min; 24 folders unreadable as uid 1000): `/home` 1.01 M
(dot-folders skipped), `/mnt/data` 0.57 M, `/srv/nas/media` 1.28 M, the other shares a few hundred.
The NAS shares alone (the default) take about 12 min for 1.56 M entries. Nightly crawls of
unchanged folders are faster.

### Built-in SigLIP 2 against Immich ML (shadow comparison, 2026-11-21)

The same 500 camera photos (497 decoded), the same model (SigLIP 2 So400m/16 at 384 px) in two packagings:
Immich's OpenCLIP export through its ML service, and the ONNX export run by the worker (fp16, CUDA, RTX-class
16 GB GPU). Reading the NAS limited the run to 3.8 photos/s; the numbers below are the embedding calls alone.

| Measure | Result | Switch threshold (Q11) |
|---|---|---|
| cosine between the two vectors of a photo | mean 0.9905, p5 0.9827, min 0.9717 | (report only) |
| zero-shot top-1 agreement over the 10 folders | 99.2 % (the sample is mostly one folder) | (report only) |
| text tower (8 prompts, canonicalized) | cosine 1.0000 to Immich's | (report only) |
| search: top-10 overlap for 5 fixed queries | 9, 9, 10, 8, 9 of 10 | >= 7 of 10: pass |
| held-out precision per folder | not measurable: no labelled photos yet | <= 2 points below Immich: open |
| photos/s, ONNX GPU with YuNet faces | 24.5 | >= 10: pass |
| photos/s, Immich ML with antelopev2 faces | 14.9 | |
| photos/s on the CPU: Base/16-256 / So400m | 6.7 / 0.78 (29 photos) | >= 1 for the CPU default: pass |
| face buckets (0, 1, 2+) YuNet at 0.8 vs antelopev2 | 92.4 % agree | (report only) |

A 60-photo analysis job on the built-in model ran end to end with no Immich URL set; a re-embed of its 57
analyses into Immich's space and back switched the active space both ways.

### A live run on the synthetic benchmark (Claude-first wave 4, WP-C13b)

The offline benchmark (`python3 worker/tests/bench/run.py`) plays recorded agent outputs. A live run asks the real agent:
only ever on the synthetic library (no one's real files), on a throwaway instance, through the background runner.

1. Generate the library: `python3 -c "from tests.bench import generate; generate.generate('<volume>/bench')"` (from `worker/`).
2. Start a throwaway instance on that volume with the runner on (compose profile `agent`), sign in with its own throwaway
   password, start an organization of the library from its Claude card at **Samples**, depth **Quick** (about $0.75 of
   API-equivalent spend at CLAUDE-ENGINE.md §5.1's prices; Thorough about $2.20 for 1k items).
3. When its queue is done, score it: the profile against the gold (`tests.bench.run.score_profile`), the review verdicts
   against the gold classes, the leaks (ledger rows of sensitive items: must be 0) and the spend
   (`GET /api/v1/organizations/<org>/spend`), and record it: `node scripts/live-eval.mjs --record result.json`.

